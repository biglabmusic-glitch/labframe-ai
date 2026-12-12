import { timingSafeEqual } from "node:crypto";
import { db } from "../_shared/db.ts";
import {
  decryptSmileBytes,
  encryptSmileBytes,
} from "../_shared/smile-crypto.ts";
import {
  deliverSmile,
  deliveryChoice,
  type SmileDelivery,
} from "../_shared/smile-delivery.ts";
import {
  safeSmileError,
  SmileError,
  type SmileSettings,
  validateSmileSettings,
} from "../_shared/smile-preview.ts";

export const backgroundEnabled = () => Deno.env.get("SMILE_BACKGROUND") === "1";
export function internalRequest(req: Request) {
  const enc = new TextEncoder();
  const expected = enc.encode(Deno.env.get("INTERNAL_SECRET") || "");
  const actual = enc.encode(req.headers.get("x-internal-secret") || "");
  return expected.length > 0 && actual.length === expected.length &&
    timingSafeEqual(expected, actual);
}

export async function enqueue(
  id: string,
  key: Uint8Array,
  settings: SmileSettings,
  delivery: SmileDelivery,
) {
  const bytes = new TextEncoder().encode(JSON.stringify(settings));
  const cipher = await encryptSmileBytes(bytes, key, id, "settings");
  const { error } = await db.from("smile_dispatch").insert({
    job_id: id,
    payload: btoa(String.fromCharCode(...cipher)),
    ...(delivery==="portrait-v2"?{portrait_requested_at:new Date().toISOString()}:{}),
    delivery,
  });
  if (error) throw new SmileError("storage_error", 503);
}
export async function restoreSettings(
  payload: string,
  key: Uint8Array,
  id: string,
) {
  const data = await decryptSmileBytes(
    Uint8Array.from(atob(payload), (c) => c.charCodeAt(0)),
    key,
    id,
    "settings",
  );
  return validateSmileSettings(JSON.parse(new TextDecoder().decode(data)));
}
// Claim after local preflight, immediately before the only billable network operation.
export async function claimSubmission(id: string) {
  const { data, error } = await db.from("smile_dispatch").update({
    submitted_at: new Date().toISOString(),
    payload: null,
  })
    .eq("job_id", id).is("submitted_at", null).not("payload", "is", null)
    .select("job_id").maybeSingle();
  if (error) throw new SmileError("storage_error", 503);
  return !!data;
}
export async function acknowledged(id: string, task: string, key: Uint8Array) {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(task)) throw new SmileError("provider_response", 502);
  const encrypted = await encryptSmileBytes(new TextEncoder().encode(task), key, id, "task");
  const { data, error } = await db.rpc("remember_smile_task", {
    p_job: id, p_cipher: btoa(String.fromCharCode(...encrypted)),
  }).abortSignal(AbortSignal.timeout(5000));
  if (error || data !== true) throw new SmileError("storage_error", 503);
}

export async function restoreTask(id: string, key: Uint8Array) {
  const { data, error } = await db.from("smile_dispatch")
    .select("task_cipher").eq("job_id", id).maybeSingle();
  if (error) throw new SmileError("storage_error", 503);
  if (!data?.task_cipher) return null;
  try {
    const cipher = Uint8Array.from(atob(data.task_cipher), (c) => c.charCodeAt(0));
    const task = new TextDecoder().decode(await decryptSmileBytes(cipher, key, id, "task"));
    if (/^[a-zA-Z0-9_-]{1,128}$/.test(task)) return task;
  } catch { /* Never accept an unauthenticated provider handle. */ }
  throw new SmileError("invalid_encryption", 503);
}

export type IssueStage = "prepare" | "submit" | "ack" | "poll" | "download" | "compose" | "worker";
export async function rememberIssue(id: string, stage: IssueStage, error: unknown, terminal = false) {
  // Only dictionary codes and HTTP status. No payload, provider text, task ID or signed URLs.
  try {
    const code = safeSmileError(error).code;
    const status = error instanceof SmileError ? error.providerStatus : undefined;
    const { error: writeError } = await db.from("smile_dispatch").update({
      issue_code: code, issue_stage: stage, issue_at: new Date().toISOString(),
      issue_http: status && status >= 400 && status <= 599 ? status : null,
      issue_terminal: terminal,
    }).eq("job_id", id).eq("issue_terminal", false).abortSignal(AbortSignal.timeout(2500));
    if (writeError) console.warn("smile diagnostic unavailable", stage, code);
  } catch { console.warn("smile diagnostic unavailable", stage); }
}
export async function readWorkerJob(id: string) {
  const { data: bill, error } = await db.from("smile_generation_billing")
    .select("user_id,state,generations,expires_at")
    .eq("job_id", id).maybeSingle();
  if (error) throw new SmileError("storage_error", 503);
  if (!bill || !Number.isSafeInteger(bill.user_id) || bill.user_id <= 0) {
    return null;
  }
  const { data: work, error: workError } = await db.from("smile_dispatch")
    .select("queued_at,payload,submitted_at,delivery,receipt").eq("job_id", id)
    .maybeSingle();
  if (workError) throw new SmileError("storage_error", 503);
  return {
    owner: Number(bill.user_id),
    cost: Number(bill.generations),
    state: String(bill.state),
    expires: Date.parse(bill.expires_at),
    payload: work?.submitted_at ? null : work?.payload as string | null,
    mode: deliveryChoice(work?.delivery),
    receipt: work?.receipt as string | undefined,
    pending: work?.receipt === "pending" &&
      Date.parse(work.queued_at) > Date.now() - 3600000,
  };
}
export async function cancelDelivery(id: string) {
  const { error } = await db.from("smile_dispatch").update({
    receipt: "cancelled",
    payload: null,
  }).eq("job_id", id).eq("receipt", "pending");
  if (error) throw new SmileError("storage_error", 503);
}

export async function notifyOwner(
  id: string,
  loadResult: (owner: number, full: boolean) => Promise<Uint8Array>,
) {
  const job = await readWorkerJob(id);
  if (
    !job || !job.pending || job.mode === "none" ||
    !["charged", "refunded"].includes(job.state)
  ) return;
  const failed = job.state === "refunded";
  const png = !failed && (job.mode === "photo-v1" || job.mode === "portrait-v2")
    ? await loadResult(job.owner, job.mode === "portrait-v2")
    : undefined;
  const { data: user, error: userError } = await db.from("users").select(
    "banned,bot_blocked_at,consent_version,consent_at",
  )
    .eq("id", job.owner).maybeSingle();
  if (userError) throw new SmileError("storage_error", 503);
  if (
    !user || user.banned !== false || user.bot_blocked_at || !user.consent_at ||
    user.consent_version !== 3
  ) {
    await cancelDelivery(id);
    return;
  }
  const { data: claim, error } = await db.from("smile_dispatch").update({
    receipt: "sending",
    receipt_at: new Date().toISOString(),
  })
    .eq("job_id", id).eq("delivery", job.mode).eq("receipt", "pending").select(
      "job_id",
    ).maybeSingle();
  if (error) throw new SmileError("storage_error", 503);
  if (!claim) return;
  const receipt = await deliverSmile(
    { ...job, id, failed },
    Deno.env.get("BOT_TOKEN") || "",
    png,
  );
  const { error: saveError } = await db.from("smile_dispatch").update({
    receipt: receipt.status,
    receipt_at: new Date().toISOString(),
    message_id: receipt.status === "sent" ? receipt.messageId : null,
  }).eq("job_id", id).eq("receipt", "sending");
  if (saveError) throw new SmileError("storage_error", 503);
}
