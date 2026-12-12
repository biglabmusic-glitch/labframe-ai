import { readBodyBytes } from './http-body.ts';

const PART = 128 * 1024;
const LIMIT = 20 * 1024 * 1024;
type FileRequest = RequestInit & { client?: Deno.HttpClient };

/**
 * Private, immutable Polza CDN results only. Short reads avoid restarting an
 * entire image on an interrupted connection. Never attach the API key and
 * never accept bytes from different versions of an object.
 */
export async function fetchImageFile(url: string, init: FileRequest, fetcher: typeof fetch = fetch): Promise<Response> {
  if (new URL(url).origin !== 'https://s3.polza.ai') return fetcher(url, init);
  const cancel = new AbortController();
  const signal = init.signal ? AbortSignal.any([init.signal, cancel.signal]) : cancel.signal;
  const get = (start: number, end: number, etag?: string) => fetcher(url, {
    ...init, signal, method: 'GET', redirect: 'error',
    headers: { Range: `bytes=${start}-${end}`, ...(etag ? { 'If-Match': etag } : {}) },
  });
  const first = await get(0, PART - 1);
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
    const chunk = await readBodyBytes(res, length, 9000);
    if (chunk.length !== length) throw new Error('short file range');
    bytes.set(chunk, start);
  };
  try {
    await read(first, 0, Math.min(PART, size) - 1);
    let cursor = PART;
    // At most three simultaneous requests and 32 subsequent parts even for
    // a maximum-size result. Retry a broken part once within the same deadline.
    const stride = Math.max(PART, Math.ceil((size - PART) / 32));
    async function worker() {
      while (cursor < size) {
        const start = cursor;
        cursor += stride;
        const end = Math.min(size, cursor) - 1;
        for (let attempt = 0; ; attempt++) {
          signal.throwIfAborted();
          try {
            const response = await get(start, end, etag);
            await read(response, start, end);
            break;
          } catch (error) {
            if (attempt || signal.aborted || !(error instanceof TypeError)) throw error;
          }
        }
      }
    }
    await Promise.all([worker(), worker(), worker()]);
    signal.throwIfAborted();
    return new Response(bytes, { headers: { 'content-length': String(size) } });
  } finally { cancel.abort(); }
}
