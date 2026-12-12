import { WebApp } from '../telegram/webapp';
export { readSmileJobId, rememberSmileJobId } from './smile-job-id';
import { decryptSmileImage, encryptSmileImage, type SmileEncryption, type SmileImageKind } from './smile-crypto';

export const UPPER_TEETH = [16, 15, 14, 13, 12, 11, 21, 22, 23, 24, 25, 26] as const;
export const SMILE_SHADES = [
  'BL1', 'BL2', 'BL3', 'BL4', 'A1', 'A2', 'A3', 'A3.5', 'A4',
  'B1', 'B2', 'B3', 'B4', 'C1', 'C2', 'C3', 'C4', 'D2', 'D3', 'D4',
] as const;

export type SmileShade = typeof SMILE_SHADES[number];
export type SmileShape = 'natural' | 'original' | 'square' | 'triangular' | 'rounded';
export type SmileRehabilitationMode = 'total' | 'front';
export interface SmileSettings {
  rehabilitationMode?: SmileRehabilitationMode;
  shade?: SmileShade;
  teeth: number[];
  shades: Record<string, string>;
  shape: SmileShape;
  zenithMode: 'preserve' | 'allow';
  zenithInstruction?: string;
  translucency: 'none' | 'natural';
  imageResolution?: '1K' | '2K';
}
export interface NormalizedSmilePhoto {
  blob: Blob;
  width: number;
  height: number;
}
export interface SmilePreparedJob {
  background?: boolean;
  portraitEnabled?: boolean;
  jobId: string;
  photo: { uploadUrl: string; path: string };
  mask: { uploadUrl: string; path: string };
  encryption: SmileEncryption;
  rehabilitationModes?: SmileRehabilitationMode[];
  shapes?: SmileShape[];
  generationCost?: number;
}
export interface SmileJobStatus {
  portraitEnabled?: boolean;
  portraitReceipt?: string;
  generationCost?: number;
  jobId: string;
  status: 'prepared' | 'processing' | 'done' | 'failed';
  stage?: 'submitting' | 'processing' | 'confirmation_pending';
  resultUrl?: string;
  encryption?: SmileEncryption;
  error?: string;
  billing?: 'reserved' | 'charged' | 'refunded';
  balance?: number;
}

const API_BASE = import.meta.env.VITE_API_BASE_URL ?? '';
const ANON_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY ?? '';
const REQUEST_TIMEOUT_MS = 25_000;

export function isSmilePreviewReady(): boolean {
  return Boolean(API_BASE);
}

export class SmilePreviewError extends Error {
  constructor(public code: string, public status = 0, public balance?: number) {
    super(code);
    this.name = 'SmilePreviewError';
  }
}

async function timedFetch(url: string, init: RequestInit, outerSignal?: AbortSignal, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Response> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (outerSignal?.aborted) controller.abort();
  else outerSignal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, timeoutMs);
  try {
    // In particular, never retry a generate POST after a network timeout.
    return await fetch(url, { ...init, signal: controller.signal, cache: 'no-store' });
  } finally {
    clearTimeout(timer);
    outerSignal?.removeEventListener('abort', abort);
  }
}

async function request<T>(body: unknown, signal?: AbortSignal): Promise<T> {
  if (!API_BASE) throw new SmilePreviewError('not_configured');
  const response = await timedFetch(`${API_BASE.replace(/\/+$/, '')}/smile-preview`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-telegram-initdata': WebApp?.initData ?? '',
      ...(ANON_KEY ? { apikey: ANON_KEY, Authorization: `Bearer ${ANON_KEY}` } : {}),
    },
    body: JSON.stringify(body),
  }, signal);
  if (!response.ok) {
    const payload: { error?: unknown; code?: unknown; balance?: unknown } = await response.json().catch(() => ({}));
    const code = typeof payload.error === 'string' ? payload.error :
      typeof payload.code === 'string' ? payload.code : 'request_failed';
    const balance = typeof payload.balance === 'number' && Number.isInteger(payload.balance) ? payload.balance : undefined;
    throw new SmilePreviewError(code, response.status, balance);
  }
  return response.json() as Promise<T>;
}

export function prepareSmileJob(signal?: AbortSignal, expectedProvider:'polza'|'fal'='polza',
  confirmedCost?: number): Promise<SmilePreparedJob> {
  return request({ action: 'prepare', consent: true, expectedProvider, confirmedCost }, signal);
}

export function generateSmilePreview(jobId: string, settings: SmileSettings, signal?: AbortSignal,
  confirmedCost?: number, delivery?: 'link-v1' | 'portrait-v2'): Promise<SmileJobStatus> {
  return request({ action: 'generate', jobId, settings, confirmedCost, delivery,
    ...(delivery==='portrait-v2'?{portraitConsent:'portrait-v2'}:{}) }, signal);
}

export async function uploadTelegramFrame(jobId:string, frame:Blob, signal?:AbortSignal, progress?:(n:number)=>void) {
  const info = await request<{jobId?:string; encryption?:SmileEncryption; uploadUrl?:string; receipt?:string; stored?:boolean}>(
    {action:'portrait-upload',jobId,portraitConsent:'portrait-v2'},signal);
  if (info.receipt) return info.receipt;
  if (info.jobId !== jobId) throw new SmilePreviewError('upload_failed');
  if (!info.stored) {
    if (!info.uploadUrl || !info.encryption) throw new SmilePreviewError('upload_failed');
    await uploadSmilePng(info.uploadUrl,frame,info.encryption,jobId,'frame',signal,progress);
  }
}
export function sendExistingPortrait(jobId:string, signal?:AbortSignal) {
  return request<{receipt:string}>({action:'portrait-send',jobId,portraitConsent:'portrait-v2'},signal);
}

export function latestSmileJob(signal: AbortSignal): Promise<{jobId: string | null; status?: 'done' | 'processing'}> {
  return request({action:'latest'}, signal);
}

export function getSmileJobStatus(jobId: string, signal?: AbortSignal): Promise<SmileJobStatus> {
  return request({ action: 'status', jobId }, signal);
}

export function deleteSmileJob(jobId: string, signal?: AbortSignal): Promise<{ deleted: true }> {
  return request({ action: 'delete', jobId }, signal);
}

export async function uploadSmilePng(
  url: string, blob: Blob, encryption: SmileEncryption, jobId: string, kind: SmileImageKind, signal?: AbortSignal,
  onProgress?: (fraction: number) => void,
): Promise<void> {
  let ciphertext: Blob;
  try {
    ciphertext = await encryptSmileImage(blob, encryption, jobId, kind);
  } catch {
    throw new SmilePreviewError('encryption_unavailable');
  }
  signal?.throwIfAborted();
  // A signed storage URL carries its own scoped permission; do not send Telegram or API credentials.
  if (onProgress) {
    await new Promise<void>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      let settled = false;
      const abort = () => xhr.abort();
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', abort);
        xhr.onload = xhr.onerror = xhr.ontimeout = xhr.onabort = null;
        xhr.upload.onprogress = null;
        if (error) reject(error); else { onProgress(1); resolve(); }
      };
      xhr.open('PUT', url);
      xhr.timeout = 60_000;
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable && event.total > 0 && !signal?.aborted) onProgress(Math.min(0.99, event.loaded / event.total));
      };
      xhr.onload = () => finish(xhr.status >= 200 && xhr.status < 300 ? undefined : new SmilePreviewError('upload_failed', xhr.status));
      xhr.onerror = xhr.ontimeout = () => finish(new SmilePreviewError('upload_failed'));
      xhr.onabort = () => finish(new DOMException('Aborted', 'AbortError'));
      signal?.addEventListener('abort', abort, { once: true });
      try { onProgress(0); xhr.send(ciphertext); } catch (error) {
        finish(error instanceof Error ? error : new SmilePreviewError('upload_failed'));
      }
    });
    return;
  }
  const response = await timedFetch(url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: ciphertext,
  }, signal, 60_000);
  if (!response.ok) throw new SmilePreviewError('upload_failed', response.status);
}

/** Download ciphertext without application credentials; show decrypted pixels from an in-memory Blob. */
export async function loadSmileResult(result: SmileJobStatus, signal?: AbortSignal): Promise<string> {
  return URL.createObjectURL(await loadSmileResultBlob(result, signal));
}

/** A crop job is restored into the original locally, after this existing decryption step. */
export async function loadSmileResultBlob(result: SmileJobStatus, signal?: AbortSignal): Promise<Blob> {
  if (!result.resultUrl || !result.encryption) throw new SmilePreviewError('missing_result');
  const response = await timedFetch(result.resultUrl, { method: 'GET' }, signal, 60_000);
  if (!response.ok) throw new SmilePreviewError('download_failed', response.status);
  const ciphertext = await response.blob();
  if (ciphertext.size > 20 * 1024 * 1024 + 29) throw new SmilePreviewError('invalid_encrypted_image');
  try {
    const image = await decryptSmileImage(ciphertext, result.encryption, result.jobId, 'result');
    signal?.throwIfAborted();
    return image;
  } catch {
    throw new SmilePreviewError('decryption_failed');
  }
}

/** Local cropping and final composition use these exact pixels, after orientation and resizing. */
export async function normalizeSmilePhoto(file: Blob, onProgress?: (value: number) => void,
  reflectHorizontally = false): Promise<NormalizedSmilePhoto> {
  if (file.size > 20 * 1024 * 1024) throw new SmilePreviewError('photo_too_large');
  if (file.type && !file.type.startsWith('image/')) throw new SmilePreviewError('unsupported_image');
  const url = URL.createObjectURL(file);
  try {
    onProgress?.(10);
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new SmilePreviewError('unsupported_image'));
      img.src = url;
    });
    onProgress?.(45);
    if (!image.naturalWidth || !image.naturalHeight) throw new SmilePreviewError('unsupported_image');
    const scale = Math.min(1, 1600 / Math.max(image.naturalWidth, image.naturalHeight));
    const width = Math.max(1, Math.round(image.naturalWidth * scale));
    const height = Math.max(1, Math.round(image.naturalHeight * scale));
    if (width < 64 || height < 64) throw new SmilePreviewError('image_dimensions');
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) throw new SmilePreviewError('canvas_unavailable');
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, width, height);
    // The decoder has already applied EXIF. Only reflect when the user asks.
    if (reflectHorizontally) context.setTransform(-1, 0, 0, 1, width, 0);
    context.drawImage(image, 0, 0, width, height);
    onProgress?.(75);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new SmilePreviewError('canvas_unavailable');
    if (blob.size > 20 * 1024 * 1024) throw new SmilePreviewError('photo_too_large');
    onProgress?.(100);
    return { blob, width, height };
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function downloadSmilePng(blob: Blob, url: string, jobId: string): Promise<void> {
  if (blob.type !== 'image/png' || !url.startsWith('blob:')) throw new SmilePreviewError('download_failed');
  const filename = `smile-preview-${jobId}.png`;
  // Pass the locally composed PNG to the system save sheet during the tap.
  const mobile = ['ios', 'android', 'android_x'].includes(WebApp?.platform ?? '') ||
    window.matchMedia('(pointer: coarse)').matches;
  if (mobile && typeof File === 'function' && navigator.canShare && navigator.share) {
    const file = new File([blob], filename, { type: 'image/png' });
    try {
      if (navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file] });
        return;
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return;
      // Some embedded browsers disallow the share sheet. Try a local download.
    }
  }
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
}

export function smileErrorMessage(error: unknown): string {
  if (error instanceof SmilePreviewError) {
    if (error.status === 401) return 'Откройте мини-приложение заново через Telegram, чтобы подтвердить вход.';
    if (error.code === 'permission_required') return 'Откройте LabFrame заново и подтвердите обновлённые согласия до запуска примерки.';
    if (error.status === 403) return 'Не удалось подтвердить доступ к примерке. Откройте LabFrame заново.';
    if (error.code === 'smile_daily_limit') return 'На сегодня лимит примерок исчерпан. Попробуйте позже. Подарок и баланс сохранены.';
    if (error.status === 429) return 'Слишком много запросов. Подождите немного перед следующей попыткой.';
    if (error.code === 'job_not_found' || error.code === 'expired') return 'Эта примерка уже удалена или срок её хранения истёк. Можно создать новую.';
    if (error.status === 404 || error.code === 'not_configured' || /disabled|not_enabled/.test(error.code)) {
      return 'Пилот ещё не включён на сервере. Параметры можно подготовить, но генерация пока недоступна.';
    }
    if (error.code === 'photo_too_large') return 'Выберите фото размером до 20 МБ.';
    if (error.code === 'image_dimensions') return 'Выберите фото, у которого ширина и высота не меньше 64 пикселей.';
    if (error.code === 'unsupported_image') return 'Не удалось открыть фото. Сохраните его в JPEG или PNG и попробуйте снова.';
    if (error.code === 'canvas_unavailable') return 'Браузер не смог подготовить фото. Попробуйте открыть приложение заново.';
    if (error.code === 'upload_failed') return 'Фото или маска не загрузились. Проверьте соединение.';
    if (error.code === 'encryption_unavailable') return 'Браузер не смог зашифровать фото. Обновите Telegram или откройте приложение на другом устройстве.';
    if (/decryption|encrypted_image/.test(error.code)) return 'Не удалось расшифровать результат. Проверьте статус примерки ещё раз.';
    if (error.code === 'processor_changed') return 'Сервис обработки изменился. Откройте примерку заново и проверьте условия перед согласием.';
    if (error.code === 'smile_update_required') return 'Новые режимы примерки ещё не включены на сервере. Попробуйте позже; фото не отправлено.';
    if (error.code === 'bad_settings') return 'Проверьте настройки улыбки. Уберите из описания имена, контакты и ссылки.';
    if (error.code === 'smile_gift_pending') return 'Бесплатная примерка уже создаётся. Дождитесь её завершения. Генерации не списаны.';
    if (error.code === 'smile_price_changed') return 'Откройте LabFrame заново, чтобы загрузить актуальные условия примерки.';
    if (error.code === 'insufficient_generations') return 'Для примерки нужно 3 генерации. Пополните баланс.';
    if (error.code === 'job_processing' || error.status === 409) return 'Примерка ещё обрабатывается. Дождитесь завершения, затем удалите её.';
    if (error.code === 'download_failed') return 'Не удалось скачать PNG. Обновите временную ссылку и попробуйте ещё раз.';
    if (error.code === 'timeout') return 'Время ожидания модели истекло. Проверьте статус этой примерки перед новой попыткой.';
    if (error.code === 'provider_failed') return 'AI не смог обработать снимок. Попробуйте другую фотографию.';
    if (error.code === 'provider_rejected') return 'Сервис AI отклонил запрос. Попробуйте позже или обратитесь к администратору.';
    if (error.code === 'provider_response' || error.code === 'processing_failed') return 'Не удалось применить ответ AI. Изображение не изменено; можно создать новую примерку.';
    if (error.code === 'provider_unavailable') return 'AI временно недоступен. Позже проверьте статус этой же примерки.';
    if (error.code === 'output_dimensions') return 'AI изменил пропорции фрагмента. Результат не применён, чтобы не исказить фото.';
    if (error.code === 'output_alignment') return 'AI сместил или изменил детали вокруг зубов. Результат отклонён. Создайте новую примерку.';
    if (/mask/.test(error.code)) return 'Проверьте маску: выделите только разрешённую для изменения область.';
    if (/settings|teeth|shade|zenith|instruction|shape/.test(error.code)) return 'Проверьте выбранные зубы, оттенки и указание для зенитов.';
  }
  return 'Не удалось получить ответ. Проверьте соединение и статус примерки перед новым запуском.';
}
