import { BodyError, readBodyBytes } from './http-body.ts';

const PART = 128 * 1024;
const SMALL_PART = 16 * 1024;
const LIMIT = 20 * 1024 * 1024;
type FileRequest = RequestInit & { client?: Deno.HttpClient };
class InterruptedRange extends Error {}
export function stalledFileRange(error: unknown): boolean {
  return error instanceof InterruptedRange || (error instanceof BodyError && error.code === 'body_timeout');
}

/**
 * Private, immutable Polza CDN results only. Short reads avoid restarting an
 * entire image on an interrupted connection. Never attach the API key and
 * never accept bytes from different versions of an object.
 */
export async function fetchImageFile(url: string, init: FileRequest, fetcher: typeof fetch = fetch,
  mode: 'standard' | 'smile' | 'small' = 'standard'): Promise<Response> {
  if (new URL(url).origin !== 'https://s3.polza.ai') return fetcher(url, init);
  const small = mode === 'small';
  const part = small ? SMALL_PART : PART;
  const cancel = new AbortController();
  const signal = init.signal ? AbortSignal.any([init.signal, cancel.signal]) : cancel.signal;
  const get = (start: number, end: number, etag?: string, deadline = signal) => fetcher(url, {
    ...init, signal: deadline, method: 'GET', redirect: 'error',
    headers: { Range: `bytes=${start}-${end}`, ...(etag ? { 'If-Match': etag } : {}),
      ...(small ? { Connection: 'close' } : {}) },
  });
  const first = await get(0, part - 1, undefined, small ? AbortSignal.any([signal,AbortSignal.timeout(4500)]) : signal);
  if (first.status !== 206) {
    if (![400, 403, 416].includes(first.status)) return first;
    await first.body?.cancel().catch(() => {});
    return fetcher(url, init);
  }
  const etag = first.headers.get('etag') || '';
  const header = first.headers.get('content-range') || '';
  const size = Number(/^bytes 0-\d+\/(\d+)$/.exec(header)?.[1]);
  if (!Number.isSafeInteger(size) || size < 1 || size > LIMIT) {
    await first.body?.cancel().catch(() => {});
    throw new Error('invalid file size');
  }
  if (!/^"[^"]{1,128}"$/.test(etag)) {
    await first.body?.cancel().catch(() => {});
    return fetcher(url, init);
  }
  const bytes = new Uint8Array(size);
  const read = async (res: Response, start: number, end: number) => {
    if (res.status !== 206 || res.headers.get('etag') !== etag ||
        res.headers.get('content-range') !== `bytes ${start}-${end}/${size}` ||
        !['', 'identity'].includes(res.headers.get('content-encoding') || '')) {
      await res.body?.cancel().catch(() => {});
      throw new Error('inconsistent file range');
    }
    const length = end - start + 1;
    if (Number(res.headers.get('content-length')) > length) {
      await res.body?.cancel().catch(() => {});
      throw new Error('invalid range size');
    }
    const chunk = await readBodyBytes(res, length, mode === 'standard' ? 9000 : 3500);
    if (chunk.length !== length) throw new InterruptedRange('short file range');
    bytes.set(chunk, start);
  };
  try {
    await read(first, 0, Math.min(part, size) - 1);
    let cursor = part;
    // Normal transfers use at most 32 more GETs. On a stalled route the
    // connection itself can stop after ~24 KiB even across successive GETs.
    // Only the bounded recovery pass uses short, independent HTTP/1.1 reads.
    const stride = small ? part : Math.max(part, Math.ceil((size - part) / 32));
    async function worker() {
      while (cursor < size) {
        const start = cursor;
        cursor += stride;
        const end = Math.min(size, cursor) - 1;
        for (let attempt = 0; ; attempt++) {
          signal.throwIfAborted();
          // The body timer alone cannot release a worker waiting on headers.
          const deadline = small ? AbortSignal.any([signal, AbortSignal.timeout(4500)]) : signal;
          try {
            const response = await get(start, end, etag, deadline);
            if (response.status === 408 || response.status >= 500) {
              await response.body?.cancel().catch(() => {});
              throw new TypeError('temporary file service error');
            }
            await read(response, start, end);
            break;
          } catch (error) {
            // A timed-out or truncated range can be read again with If-Match.
            // Never combine bytes when the version or byte boundaries differ.
            const transient = deadline.aborted || error instanceof TypeError || stalledFileRange(error);
            if (attempt >= (small ? 2 : 1) || signal.aborted || !transient) throw error;
          }
        }
      }
    }
    await Promise.all(Array.from({ length: small ? 8 : 3 }, worker));
    signal.throwIfAborted();
    return new Response(bytes, { headers: { 'content-length': String(size) } });
  } finally { cancel.abort(); }
}
