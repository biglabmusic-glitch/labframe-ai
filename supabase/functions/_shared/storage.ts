// Утилиты для работы со Storage: подписанные URL для входного фото,
// загрузка готовых картинок.
import { db } from './db.ts';
import { fetchImageFile, stalledFileRange } from './polza-file.ts';
import { env } from './env.ts';
import { BodyError, readBodyBytes } from './http-body.ts';

// Сколько браузер и Telegram держат картинку в кеше, не спрашивая снова.
//
// Готовая работа и её миниатюра лежат по пути с id работы и больше не
// меняются, поэтому их можно кешировать надолго. Раньше стоял час по
// умолчанию: главный экран с историей из 24 картинок заново скачивал их при
// каждом открытии приложения — это тот самый исходящий трафик, в который
// упёрся бесплатный тариф Supabase.
const IMMUTABLE_CACHE = '31536000';

// Скачивание не должно висеть бесконечно: функция оборвётся по своему лимиту,
// и настоящая причина потеряется.
const FETCH_TIMEOUT_MS = 60_000;
// The normal pass stays cheap (128 KiB or larger ranges). Only a broken
// transfer gets a second pass with independent 16 KiB reads. Both passes
// together fit inside one minute of the worker's renewed two-minute lease.
const CDN_FIRST_MS = 8_000;
const CDN_RECOVERY_MS = FETCH_TIMEOUT_MS - CDN_FIRST_MS;

export async function signUrl(bucket: string, path: string, ttlSec = 60 * 10): Promise<string> {
  const { data, error } = await db.storage.from(bucket).createSignedUrl(path, ttlSec);
  if (error || !data) throw new Error(`signUrl ${bucket}/${path}: ${error?.message}`);
  return data.signedUrl;
}

/** Тянет файл в память. */
export async function fetchBytes(url: string): Promise<Uint8Array> {
  let location: URL;
  try { location = new URL(url); }
  catch { throw new Error('fetchBytes invalid_location'); }
  const owned = location.origin === new URL(env.SUPABASE_URL).origin && location.pathname.startsWith('/storage/v1/object/');
  const provider = ['polza.ai','replicate.delivery','fal.media'].some((host) => location.hostname === host || location.hostname.endsWith(`.${host}`));
  if (location.username || location.password || (!owned && (!provider || location.protocol !== 'https:' || location.port))) {
    throw new Error('fetchBytes invalid_location');
  }
  // Keep every download failure in the retryable storage category. In particular,
  // fetch() throws a raw TimeoutError on a slow provider CDN: passing that through
  // used to fail a job permanently after its paid image had already succeeded.
  // process-job retries this same saved result URL; its watchdog bounds retries.
  // Limit the download workaround to this CDN. Close the HTTP/1 client
  // only after consuming or cancelling the body.
  const started = performance.now();
  const polzaCdn = location.hostname === 's3.polza.ai';
  let mode: 'standard' | 'small' = 'standard';
  for (let attempt = 0; ; attempt++) {
    let client: Deno.HttpClient | undefined;
    let res: Response | undefined;
    let phase = 'headers';
    const timeoutMs = !polzaCdn ? FETCH_TIMEOUT_MS
      : attempt === 0 ? CDN_FIRST_MS : mode === 'small' ? CDN_RECOVERY_MS : 25_000;
    const deadline = performance.now() + timeoutMs;
    try {
      try {
        if (polzaCdn) client = Deno.createHttpClient({ http1: true, http2: false });
        res = await fetchImageFile(url, {
          signal: AbortSignal.timeout(timeoutMs),
          redirect: 'error',
          ...(client ? { client } : {}),
        }, undefined, mode);
      } catch (error) {
        // fetchImageFile assembles 206 responses before returning. Reject
        // bad metadata/changed objects rather than retrying them as network errors.
        if (error instanceof BodyError) throw new Error(`fetchBytes ${error.code}`);
        if (stalledFileRange(error)) throw new Error('fetchBytes short_range');
        if (error instanceof Error &&
          ['invalid file size', 'invalid range size', 'inconsistent file range'].includes(error.message)) {
          throw new Error('fetchBytes invalid_range');
        }
        const timeout = error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name);
        throw new Error(timeout ? 'fetchBytes timeout' : 'fetchBytes network');
      }
      if (!res.ok) throw new Error(`fetchBytes http_${res.status}`);
      // A successfully assembled range response is always 200. A stray 206
      // from a server ignoring the full-file fallback must never be saved.
      if (polzaCdn && res.status !== 200) throw new Error('fetchBytes invalid_range');
      phase = 'body';
      let bytes: Uint8Array;
      try {
        bytes = await readBodyBytes(res, 20 * 1024 * 1024, Math.max(1, deadline - performance.now()));
      } catch (error) {
        const timeout = error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name);
        const reason = error instanceof BodyError ? error.code : timeout ? 'timeout' : 'body_unavailable';
        throw new Error(`fetchBytes ${reason}`);
      }
      if (polzaCdn) {
        const declared = res.headers.get('content-length');
        const identity = ['', 'identity'].includes(res.headers.get('content-encoding') || '');
        if (!bytes.length || (identity && declared !== null && Number(declared) !== bytes.length)) {
          throw new Error('fetchBytes short_range');
        }
        console.info('polza_photo_download', { mode, bytes: bytes.length, elapsedMs: Math.round(performance.now() - started) });
      }
      return bytes;
    } catch (error) {
      if (polzaCdn && attempt === 0 && error instanceof Error) {
        if (/^fetchBytes (timeout|network|body_timeout|body_unavailable|short_range)$/.test(error.message)) {
          mode = 'small';
          continue;
        }
        // A busy server gets a normal retry, not hundreds of short requests.
        if (/^fetchBytes http_(5\d\d|429|408)$/.test(error.message)) continue;
      }
      if (polzaCdn) console.error('result download deferred', { phase, mode, elapsedMs: Math.round(performance.now() - started) });
      throw error;
    } finally {
      if (res && !res.bodyUsed) await res.body?.cancel().catch(() => {});
      client?.close();
    }
  }
}

/** Кладёт готовую картинку в bucket — с долгим кешем, она не меняется. */
export async function uploadBytes(
  bucket: string,
  path: string,
  bytes: Uint8Array,
  contentType = 'image/jpeg',
): Promise<string> {
  const { error } = await db.storage.from(bucket).upload(path, bytes, {
    upsert: true,
    contentType,
    cacheControl: bucket === 'results' ? '3600' : IMMUTABLE_CACHE,
  });
  if (error) throw new Error(`uploadBytes: ${error.message}`);
  return path;
}
