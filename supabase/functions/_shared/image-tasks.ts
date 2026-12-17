import { BodyError, readBodyBytes, readTextBody } from "./http-body.ts";
import { Buffer } from "node:buffer";
import type { ImageInput } from "./image-contracts.ts";

export type ImageProvider =
  | "polza"
  | "replicate-flux"
  | "replicate-nano"
  | "fal";
export interface ImageRoute {
  provider: ImageProvider;
  model: string;
}
export type ImageTask = { status: "pending"; id: string } | {
  status: "done";
  id?: string;
  url: string;
};
export class ImageTaskError extends Error {
  constructor(
    public code: string,
    public definitive: boolean,
    public canFallback = false,
  ) {
    super(code);
  }
}
export const providerFamily = (
  provider: ImageProvider,
): "polza" | "replicate" | "fal" =>
  provider.startsWith("replicate") ? "replicate" : provider as "polza" | "fal";
const REPLICATE_NANO_2 = "google/nano-banana-2";
const TASK_ID = /^[a-zA-Z0-9_-]{1,128}$/;
export const FAL_FILL_MODEL = "fal-ai/flux-pro/v1/fill";
const FAL_MODELS = [
  "fal-ai/flux-pro/kontext",
  "fal-ai/nano-banana/edit",
  FAL_FILL_MODEL,
];

export function imageRoute(name: string): ImageRoute | null {
  if (name === "polza" && Deno.env.get("POLZA_API_KEY")) {
    return {
      provider: "polza",
      model: Deno.env.get("POLZA_IMAGE_MODEL") ??
        "google/gemini-3.1-flash-image-preview",
    };
  }
  if (name === "replicate-nano-2" && Deno.env.get("REPLICATE_API_TOKEN")) {
    // Reuse the existing DB provider and Replicate health bucket; keep the exact model.
    return { provider: "replicate-nano", model: REPLICATE_NANO_2 };
  }
  if (
    ["flux-kontext", "replicate-flux", "nano-banana", "replicate-nano"]
      .includes(name) &&
    Deno.env.get("REPLICATE_API_TOKEN")
  ) {
    const nano = name === "nano-banana" || name === "replicate-nano";
    return {
      provider: nano ? "replicate-nano" : "replicate-flux",
      model: nano ? "google/nano-banana" : "black-forest-labs/flux-kontext-pro",
    };
  }
  if (name === "fal" && Deno.env.get("FAL_KEY")) {
    const model = Deno.env.get("FAL_IMAGE_MODEL") ?? "fal-ai/flux-pro/kontext";
    if (
      !["fal-ai/flux-pro/kontext", "fal-ai/nano-banana/edit"].includes(model)
    ) {
      throw new ImageTaskError("provider_config", true);
    }
    return { provider: "fal", model };
  }
  return null;
}

export function imageRoutes(): ImageRoute[] {
  const selected = Deno.env.get("IMAGE_PROVIDER") ?? "auto";
  const primaryName = selected === "auto"
    ? Deno.env.get("REPLICATE_API_TOKEN") ? "flux-kontext" : "polza"
    : selected;
  const configuredBackup = Deno.env.get("IMAGE_BACKUP_PROVIDER");
  const backupName = primaryName === "polza" &&
      (!configuredBackup || ["flux-kontext", "replicate-flux", "nano-banana", "replicate-nano"].includes(configuredBackup))
    ? "replicate-nano-2"
    : configuredBackup ?? "polza";
  return [
    imageRoute(primaryName),
    backupName === "none" ? null : imageRoute(backupName),
  ]
    .filter((route, index, all): route is ImageRoute =>
      route !== null &&
      all.findIndex((x) => x?.provider === route.provider) === index
    );
}

function apiBase(route: ImageRoute): string {
  if (route.provider === "polza") {
    const base = new URL(
      Deno.env.get("POLZA_MEDIA_BASE_URL") ?? "https://polza.ai/api/v1",
    );
    if (
      base.protocol !== "https:" ||
      !["polza.ai", "api.polza.ai"].includes(base.hostname) ||
      base.username || base.password || base.port || base.search || base.hash
    ) {
      throw new ImageTaskError("provider_config", true);
    }
    return base.href.replace(/\/$/, "");
  }
  if (route.provider === "fal" && !FAL_MODELS.includes(route.model)) {
    throw new ImageTaskError("provider_config", true);
  }
  return route.provider === "fal"
    ? "https://queue.fal.run"
    : "https://api.replicate.com/v1";
}

export function providerImageUrl(value: unknown): string {
  if (typeof value !== "string" || value.length > 8192) {
    throw new ImageTaskError("provider_response", false);
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ImageTaskError("provider_response", false);
  }
  const allowed = ["polza.ai", "replicate.delivery", "fal.media"];
  if (
    url.protocol !== "https:" || url.username || url.password || url.port ||
    !allowed.some((domain) =>
      url.hostname === domain || url.hostname.endsWith(`.${domain}`)
    )
  ) {
    throw new ImageTaskError("provider_response", false);
  }
  return url.href;
}

type SubmitOutcome = "config" | "network" | "request_timeout" | "http" |
  "body_timeout" | "body_limit" | "body_invalid" | "body_io" |
  "unconfirmed" | "provider_failed" | "task_id" | "inline_result";

interface PolzaSubmitTrace {
  attemptId: string;
  outcome: SubmitOutcome;
  transport?: "http1";
  prepareMs?: number;
  sourceMode?: "inline" | "url";
  inlineKiB?: number;
  rejectedField?: string;
  headersMs?: number;
  bodyMs?: number;
  submitMs?: number;
  httpStatus?: number;
  providerRequestId?: string;
}

// Only recognized opaque identifiers; never log URLs, raw headers, or response text.
const CORRELATION_ID = /^(?:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|[a-f0-9]{32})$/i;
const durationMs = (start: number) =>
  Math.max(0, Math.min(120_000, Math.round(performance.now() - start)));

function emitPolzaSubmit(trace: PolzaSubmitTrace) {
  try {
    console.info("polza_photo_submit", JSON.stringify(trace));
  } catch {
    // Observability must not change processing outcomes.
  }
}

// Error details can contain the photo, signed URL or prompt. Keep only a
// recognized schema field. Missing or unreadable details do not affect retries.
async function rejectedField(response: Response): Promise<string> {
  try {
    const body = JSON.parse(await readTextBody(response, 16 * 1024, 1000));
    const field = body?.error?.param ?? body?.error?.field ?? body?.field;
    if (typeof field === "string") {
      const match = /^(?:input\.)?(images|prompt|aspect_ratio|max_images|output_format|model)(?:\[\d+\]|\.\d+)?(?:\.(?:data|type))?$/.exec(field);
      if (match) return match[1];
    }
  } catch { /* no diagnostic field */ }
  return "unknown";
}

async function providerJson(
  route: ImageRoute,
  url: string,
  body?: unknown,
  fetcher: typeof fetch = fetch,
  trace?: PolzaSubmitTrace,
): Promise<Record<string, unknown>> {
  const family = providerFamily(route.provider);
  const key = Deno.env.get(
    family === "polza"
      ? "POLZA_API_KEY"
      : family === "fal"
      ? "FAL_KEY"
      : "REPLICATE_API_TOKEN",
  );
  if (!key) throw new ImageTaskError("provider_not_configured", true, true);
  let response: Response;
  const start = trace ? performance.now() : 0;
  let signal: AbortSignal | undefined;
  try {
    signal = AbortSignal.timeout(body === undefined ? 25_000 : 60_000);
    response = await fetcher(url, {
      method: body === undefined ? "GET" : "POST",
      redirect: "error",
      // Submission may include provider-side input preparation even in async
      // mode. A 25s cutoff discarded its only task id during the Nov 3 incident.
      signal,
      headers: {
        Authorization: `${family === "fal" ? "Key" : "Bearer"} ${key}`,
        "Content-Type": "application/json",
        ...(family === "fal"
          ? {
            "X-Fal-Store-IO": "0",
            "X-Fal-Object-Lifecycle-Preference":
              '{"expiration_duration_seconds":3600}',
          }
          : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    if (trace) {
      trace.headersMs = durationMs(start);
      trace.outcome = signal?.aborted ? "request_timeout" : "network";
    }
    throw new ImageTaskError("provider_unavailable", false);
  }
  if (trace) {
    trace.headersMs = durationMs(start);
    trace.httpStatus = response.status;
    for (const header of ["x-request-id", "x-trace-id"]) {
      const id = response.headers.get(header);
      if (id && CORRELATION_ID.test(id)) {
        trace.providerRequestId = id;
        break;
      }
    }
  }
  if (!response.ok) {
    if (trace) trace.outcome = "http";
    if (trace && [400, 422].includes(response.status)) {
      trace.rejectedField = await rejectedField(response);
    }
    void response.body?.cancel().catch(() => {});
    const account = [401, 402, 403].includes(response.status);
    const transientPoll = body === undefined && [408, 425, 429].includes(response.status);
    const rejected = response.status >= 400 && response.status < 500 && !transientPoll;
    throw new ImageTaskError(
      account
        ? `account_${response.status}`
        : response.status === 429
        ? "provider_rate_limit"
        : `provider_http_${response.status}`,
      rejected,
      !transientPoll && (account || response.status === 429),
    );
  }
  const bodyStart = trace ? performance.now() : 0;
  try {
    const value = JSON.parse(await readTextBody(response, 256 * 1024, 10_000));
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new SyntaxError();
    }
    return value;
  } catch (error) {
    if (trace) {
      trace.outcome = signal?.aborted ||
          error instanceof BodyError && error.code === "body_timeout"
        ? "body_timeout"
        : error instanceof BodyError && error.code === "body_too_large"
        ? "body_limit"
        : error instanceof SyntaxError ||
            error instanceof BodyError && error.code === "bad_encoding"
        ? "body_invalid"
        : "body_io";
    }
    throw new ImageTaskError("provider_response", false);
  } finally {
    if (trace) trace.bodyMs = durationMs(bodyStart);
  }
}

function task(route: ImageRoute, data: Record<string, unknown>): ImageTask {
  const id = data.id;
  if (["failed", "canceled", "cancelled"].includes(String(data.status))) {
    throw new ImageTaskError("provider_failed", true, true);
  }
  const validId = typeof id === "string" && TASK_ID.test(id);
  if (data.error) {
    if (validId) return { status: "pending", id };
    throw new ImageTaskError("provider_response", false);
  }
  let output: unknown;
  if (route.provider === "polza") {
    const nested = data.data;
    output = Array.isArray(nested)
      ? (nested[0] as { url?: string } | undefined)?.url
      : nested && typeof nested === "object"
      ? (nested as { url?: string }).url
      : undefined;
    output ??= Array.isArray(data.output) ? data.output[0] : data.output;
  } else output = Array.isArray(data.output) ? data.output[0] : data.output;
  if (output) {
    return {
      status: "done",
      url: providerImageUrl(output),
      ...(validId ? { id } : {}),
    };
  }
  // An acknowledgement can arrive before a status or result is available.
  if (validId) return { status: "pending", id };
  throw new ImageTaskError("provider_response", false);
}

// Avoid a second, cross-region fetch by the model provider for normal studio
// photos. Only fetch our own short-lived signed object, never a user URL.
// The legacy URL transport remains available before submission for large or
// unsupported files and transient storage errors. Never retry a media POST.
async function studioPhoto(value: string, fetcher: typeof fetch): Promise<string> {
  const origin = Deno.env.get("SUPABASE_URL");
  if (!origin || !value.startsWith("https://")) return value;
  let response: Response | undefined;
  try {
    const url = new URL(value);
    if (
      url.origin !== new URL(origin).origin || url.username || url.password ||
      !url.searchParams.get("token") ||
      !/^\/storage\/v1\/object\/sign\/photos\/\d+\/[A-Za-z0-9_.-]+\.(?:jpe?g|png|webp)$/i.test(url.pathname)
    ) return value;
    response = await fetcher(url.href, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(6000),
    });
    if (response.status !== 200) return value;
    const bytes = await readBodyBytes(response, 4 * 1024 * 1024, 6000);
    const mime = bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
      ? "image/jpeg"
      : bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71
      ? "image/png"
      : String.fromCharCode(...bytes.subarray(0, 4)) === "RIFF" &&
          String.fromCharCode(...bytes.subarray(8, 12)) === "WEBP"
      ? "image/webp"
      : null;
    return mime ? "data:" + mime + ";base64," + Buffer.from(bytes).toString("base64") : value;
  } catch {
    return value;
  } finally {
    void response?.body?.cancel().catch(() => {});
  }
}

export async function submitImageTask(
  route: ImageRoute,
  input: ImageInput,
  fetcher?: typeof fetch,
  ordinaryAttemptId?: string,
): Promise<ImageTask> {
  const base = apiBase(route);
  const aspect = input.aspectRatio ??
    { "4x5": "4:5", "1x1": "1:1", "9x16": "9:16" }[input.format];
  if (route.provider === "polza") {
    const trace: PolzaSubmitTrace | undefined =
      ordinaryAttemptId && CORRELATION_ID.test(ordinaryAttemptId)
        ? { attemptId: ordinaryAttemptId, outcome: "config" }
        : undefined;
    const prepStart = trace ? performance.now() : 0;
    const photo = await studioPhoto(input.photoUrl, fetcher ?? fetch);
    if (trace) {
      trace.prepareMs = durationMs(prepStart);
      trace.sourceMode = photo.startsWith("data:") ? "inline" : "url";
      if (trace.sourceMode === "inline") trace.inlineKiB = Math.ceil(photo.length / 1024);
    }
    const submitStart = trace ? performance.now() : 0;
    let client: Deno.HttpClient | undefined;
    try {
      // Large inline requests have stalled before acknowledgement over HTTP/2.
      // Select the transport BEFORE the only billable POST. Never resend it.
      client = Deno.createHttpClient({ http1: true, http2: false });
      if (trace) trace.transport = "http1";
      const send: typeof fetch = (url, init) => (fetcher ?? fetch)(url, { ...init, client });
      const data = await providerJson(route, `${base}/media`, {
        model: route.model,
        async: true,
        input: {
          prompt: input.prompt,
          aspect_ratio: aspect,
          max_images: 1,
          images: [photo, ...input.referenceImages ?? []].map((
            data,
          ) => ({
            type: data.startsWith("data:") ? "base64" : "url",
            data,
          })),
          // Ordinary photo jobs used JPEG before the queue rewrite. Forced PNG
          // made results several MB larger and prolonged the CDN/storage stage.
          output_format: "jpeg",
        },
      }, send, trace);
      if (trace) trace.outcome = "unconfirmed";
      const result = task(route, data);
      if (trace) trace.outcome = result.id ? "task_id" : "inline_result";
      return result;
    } catch (error) {
      if (trace && error instanceof ImageTaskError && error.code === "provider_failed") {
        trace.outcome = "provider_failed";
      }
      throw error;
    } finally {
      // providerJson consumes the acknowledgement before the connection closes.
      client?.close();
      if (trace) {
        trace.submitMs = durationMs(submitStart);
        emitPolzaSubmit(trace);
      }
    }
  }
  if (route.provider === "fal") {
    const fill = route.model === FAL_FILL_MODEL;
    // Fill is intentionally excluded from IMAGE_PROVIDER's ordinary routes:
    // it requires an explicit mask and must not turn a reference into a mask.
    if (fill && !input.maskUrl) {
      throw new ImageTaskError("provider_config", true);
    }
    const data = await providerJson(route, `${base}/${route.model}`, {
      prompt: input.prompt,
      num_images: 1,
      output_format: "png",
      ...(fill
        ? {
          image_url: input.photoUrl,
          mask_url: input.maskUrl,
          enhance_prompt: false,
        }
        : { aspect_ratio: aspect }),
      ...(!fill && route.model.includes("flux-pro")
        ? { image_url: input.photoUrl }
        : !fill
        ? { image_urls: [input.photoUrl, ...input.referenceImages ?? []] }
        : {}),
    }, fetcher);
    if (typeof data.request_id !== "string" || !TASK_ID.test(data.request_id)) {
      throw new ImageTaskError("provider_response", false);
    }
    return { status: "pending", id: data.request_id };
  }
  return task(
    route,
    await providerJson(route, `${base}/models/${route.model}/predictions`, {
      input: route.provider === "replicate-nano"
        ? {
          prompt: input.prompt,
          image_input: [input.photoUrl],
          output_format: "jpg",
          ...(route.model === REPLICATE_NANO_2
            ? {
              aspect_ratio: aspect,
              resolution: "1K",
              google_search: false,
              image_search: false,
            }
            : {}),
        }
        : {
          prompt: input.prompt,
          input_image: input.photoUrl,
          aspect_ratio: aspect,
          output_format: "jpg",
          safety_tolerance: 2,
          prompt_upsampling: false,
        },
    }, fetcher),
  );
}

export async function pollImageTask(
  route: ImageRoute,
  id: string,
  fetcher?: typeof fetch,
): Promise<ImageTask> {
  if (!TASK_ID.test(id)) throw new ImageTaskError("provider_response", false);
  const base = apiBase(route);
  if (route.provider === "fal") {
    const endpoint = `${base}/${
      route.model.split("/").slice(0, 2).join("/")
    }/requests/${id}`;
    const data = await providerJson(
      route,
      `${endpoint}/status`,
      undefined,
      fetcher,
    );
    if (data.error) throw new ImageTaskError("provider_failed", true, true);
    if (["IN_QUEUE", "IN_PROGRESS"].includes(String(data.status))) {
      return { status: "pending", id };
    }
    if (data.status !== "COMPLETED") {
      throw new ImageTaskError("provider_response", false);
    }
    const result = await providerJson(route, endpoint, undefined, fetcher);
    const images = result.images as { url?: unknown }[] | undefined;
    if (result.error) throw new ImageTaskError("provider_failed", true, true);
    return { status: "done", id, url: providerImageUrl(images?.[0]?.url) };
  }
  const data = await providerJson(
    route,
    route.provider === "polza"
      ? `${base}/media/${id}`
      : `${base}/predictions/${id}`,
    undefined,
    fetcher,
  );
  // Do not accept another job's result or replace a previously confirmed ID.
  if (data.id != null && data.id !== id) throw new ImageTaskError("provider_response", false);
  if (data.error && !["failed", "canceled", "cancelled"].includes(String(data.status))) {
    throw new ImageTaskError("provider_response", false);
  }
  return task(route, data);
}
