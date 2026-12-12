// Private, per-owner jobs. Telegram delivery is a separate choice for each new image.
import { composePortrait, FRAME_LIMIT, inspectPortrait } from '../_shared/smile-portrait.ts';
import { deliveryChoice } from '../_shared/smile-delivery.ts';
import { backgroundEnabled, internalRequest, readWorkerJob, restoreSettings, enqueue, claimSubmission, acknowledged, restoreTask, rememberIssue, type IssueStage, cancelDelivery, notifyOwner } from './worker.ts';
import { authorize, corsPreflight, jsonResponse } from '../_shared/auth.ts';
import { CURRENT_CONSENT_VERSION } from '../_shared/legal-consent.ts';
import { smileGiftState } from '../_shared/smile-gift.ts';
import { envAdminIds } from '../_shared/admins.ts';
import { db } from '../_shared/db.ts';
import {createFalSmileTask,pollFalSmileTask,smileProviderConfig} from '../_shared/smile-fal.ts';
import {boundedInt} from '../_shared/job-input.ts';
import { deriveSmileKey, decryptSmileBytes, encryptSmileBytes, smileEncryption } from '../_shared/smile-crypto.ts';
import { SMILE_GENERATION_COST, smileAccess } from '../_shared/smile-release.ts';
import {
  compositeSmile, createSmileTask, decodeSmileInputs, pollSmileTask, readSmileBytes, recoverSmileManifest,
  safeSmileError, SmileError, smilePaths, smileProviderInputs,
  SMILE_MAX_BYTES, SMILE_CIPHER_OVERHEAD, SMILE_TIMEOUT_MS, SMILE_PREPARED_TTL_MS,
  validateSmileSettings, withSmileSignal, type SmileManifest, type SmileSettings,
} from '../_shared/smile-preview.ts';

const BUCKET = 'photos';
const RESULT_TTL_SEC = 5 * 60;
const IO_TIMEOUT_MS = 20_000;
type Paths = ReturnType<typeof smilePaths>;
type BillingState = 'reserved' | 'charged' | 'refunded';
type ActiveSmile = SmileManifest & { billing?: BillingState };

async function jobKey(userId: number, jobId: string): Promise<Uint8Array> {
  const secret = Deno.env.get('SMILE_ENCRYPTION_KEY');
  if (!secret) throw new SmileError('not_configured', 503);
  return await deriveSmileKey(secret, userId, jobId);
}

function io<T>(promise: PromiseLike<T>, signal = AbortSignal.timeout(IO_TIMEOUT_MS)): Promise<T> {
  return withSmileSignal(promise, signal);
}

async function readBody(req: Request): Promise<Record<string, unknown>> {
  try {
    const bytes = await readSmileBytes(new Response(req.body, { headers: req.headers }), 16 * 1024, AbortSignal.timeout(10_000));
    const body: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('body');
    return body as Record<string, unknown>;
  } catch { throw new SmileError('bad_json'); }
}

async function saveManifest(paths: Paths, manifest: SmileManifest, upsert = true, signal?: AbortSignal) {
  const { error } = await io(db.storage.from(BUCKET).upload(paths.manifest, JSON.stringify(manifest), {
    upsert, contentType: 'application/json', cacheControl: '0',
  }), signal);
  if (error) throw new SmileError('storage_error', 503);
}

async function download(path: string, code: string, signal?: AbortSignal): Promise<Blob> {
  const { data, error } = await io(db.storage.from(BUCKET).download(path), signal);
  if (error || !data) throw new SmileError(code, code === 'job_not_found' ? 404 : 400);
  return data;
}

async function loadManifest(paths: Paths, userId: number, jobId: string): Promise<SmileManifest> {
  const blob = await download(paths.manifest, 'job_not_found');
  if (blob.size > 2048) throw new SmileError('job_not_found', 404);
  try {
    const manifest = JSON.parse(await blob.text()) as SmileManifest;
    if (manifest.version !== 2 || manifest.userId !== userId || manifest.jobId !== jobId ||
      !['prepared', 'processing', 'done', 'failed'].includes(manifest.status) ||
      !Number.isFinite(manifest.createdAt) || !Number.isFinite(manifest.updatedAt) ||
      !Number.isFinite(manifest.consentAt) || manifest.consentAt <= 0 ||
      (manifest.startedAt !== undefined && !Number.isFinite(manifest.startedAt)) ||
      (manifest.providerId !== undefined && !/^[a-zA-Z0-9_-]{1,128}$/.test(manifest.providerId)) ||
      (manifest.providerName !== undefined && !['polza','fal'].includes(manifest.providerName)) ||
      (manifest.generationCost !== undefined && manifest.generationCost !== 0 && manifest.generationCost !== SMILE_GENERATION_COST) ||
      (manifest.providerModel !== undefined && (typeof manifest.providerModel!=='string' || manifest.providerModel.length>200))) throw new Error('manifest');
    return manifest;
  } catch { throw new SmileError('job_not_found', 404); }
}

async function settleBilling(manifest: SmileManifest, failed = false): Promise<BillingState | 'none'> {
  if (manifest.generationCost === undefined) return 'none';
  const { data, error } = await io(db.rpc('settle_smile_generations', {
    p_user_id: manifest.userId, p_job_id: manifest.jobId, p_failed: failed,
  }));
  if (error || !['reserved', 'charged', 'refunded', 'none'].includes(data)) throw new SmileError('storage_error', 503);
  return data;
}

async function reserveBilling(manifest: SmileManifest) {
  const { data, error } = await io(db.rpc('reserve_smile_quote', {
    p_user_id: manifest.userId, p_job_id: manifest.jobId, p_expected: manifest.generationCost,
  }));
  if (!error && data?.state === 'gift_pending') throw new SmileError('smile_gift_pending', 409);
  if (!error && data?.state === 'price_changed') throw new SmileError('smile_price_changed', 409);
  if (!error && data?.state === 'denied') throw new SmileError('permission_required', 403);
  if (error || !data || !['started', 'reserved', 'charged', 'refunded', 'insufficient_generations'].includes(data.state)) {
    throw new SmileError('storage_error', 503);
  }
  return { state: data.state, balance: Number.isInteger(data.balance) ? data.balance as number : undefined };
}

async function recover(paths: Paths, manifest: SmileManifest): Promise<ActiveSmile> {
  const { data: files, error } = await io(db.storage.from(BUCKET).list(paths.base, { limit: 10 }));
  if (error || !files) throw new SmileError('storage_error', 503);
  const resultExists = files.some((file) => file.name === 'result.enc');
  const markerExists = files.some((file) => file.name === 'running.json');
  let markerStartedAt: number | null = null;
  if (markerExists) {
    const marker = await download(paths.running, 'storage_error');
    if (marker.size > 256) throw new SmileError('storage_error', 503);
    try {
      const value = JSON.parse(await marker.text());
      if (value.deleted === true) throw new SmileError('job_not_found', 404);
      if (!Number.isFinite(value.startedAt) || value.startedAt <= 0) throw new Error('marker');
      markerStartedAt = value.startedAt;
    } catch (error) { if (error instanceof SmileError) throw error; throw new SmileError('storage_error', 503); }
  }
  // Recovery is a read-only projection: marker/result are already durable. A
  // Storage upsert has no compare-and-swap; persisting this potentially stale
  // snapshot could erase a newer provider acknowledgement or terminal status.
  const recovered = recoverSmileManifest(manifest, markerStartedAt, resultExists);
  if (manifest.generationCost === undefined) return recovered;

  const billing = await settleBilling(manifest, recovered.status === 'failed');
  if (billing === 'refunded') return { ...recovered, billing, status: 'failed',
    errorCode: recovered.errorCode ?? 'processing_failed' };
  if (billing === 'charged') return { ...recovered, billing, status: 'done', errorCode: undefined };
  if (billing === 'reserved') return { ...recovered, billing, status: 'processing' };
  if (recovered.status !== 'prepared') throw new SmileError('storage_error', 503);
  return recovered;
}

async function statusResponse(paths: Paths, manifest: ActiveSmile): Promise<Response> {
  const billing = manifest.billing ? { billing: manifest.billing, generationCost: manifest.generationCost } : {};
  if (manifest.status === 'done') {
    const { data, error } = await io(db.storage.from(BUCKET).createSignedUrl(paths.result, RESULT_TTL_SEC));
    if (error || !data) throw new SmileError('storage_error', 503);
    return privateJson({
      jobId: manifest.jobId, status: 'done', resultUrl: data.signedUrl,
      encryption: smileEncryption(await jobKey(manifest.userId, manifest.jobId)),
      ...(fullFrameEnabled() ? {portraitEnabled:true,portraitReceipt:await portraitReceipt(manifest).catch(()=>undefined)} : {}),
      ...billing,
    });
  }
  return privateJson({
    jobId: manifest.jobId,
    status: manifest.status,
    ...billing,
    ...(manifest.status === 'processing' ? { stage: manifest.providerId ? 'processing' :
      Date.now() - (manifest.startedAt ?? manifest.createdAt) > SMILE_TIMEOUT_MS ? 'confirmation_pending' : 'submitting' } : {}),
    ...(manifest.status === 'failed' ? {
      error: safeSmileError(new SmileError(manifest.errorCode ?? 'processing_failed')).code,
      message: safeSmileError(new SmileError(manifest.errorCode ?? 'processing_failed')).message,
    } : {}),
  });
}

function privateJson(body: unknown, status = 200): Response {
  return jsonResponse(body, { status, headers: { 'Cache-Control': 'no-store', Pragma: 'no-cache' } });
}

/** В отличие от общего fail-open helper, сбой лимита пилота запрещает платный вызов. */
async function requireRate(userId: number, action: string, limit: number, windowSec=3600) {
  const { data, error } = await io(db.rpc('hit_rate_limit', {
    p_user_id: userId, p_action: action, p_limit: limit, p_window_sec: windowSec,
  }));
  if (error || typeof data !== 'boolean') throw new SmileError('storage_error', 503);
  if (!data) throw new SmileError(action === 'smile-daily-budget' ? 'smile_daily_limit' : 'rate_limited', 429);
}

async function removeJob(paths: Paths): Promise<void> {
  const { error } = await io(db.storage.from(BUCKET).remove([
    // running.json — маленькая tombstone/оплаченный замок. Не удаляем её здесь:
    // generate мог уже прочитать prepared, а signed upload ещё может быть действителен.
    // Отдельный sweep удалит оставшиеся метаданные после истечения срока загрузки.
    paths.photo, paths.mask, paths.result, paths.manifest, paths.frame,
  ]));
  if (error) throw new SmileError('storage_error', 503);
}

async function loadJobInputs(paths: Paths, manifest: SmileManifest, signal: AbortSignal) {
    const [photo, mask] = await Promise.all([
      download(paths.photo, 'missing_upload', signal), download(paths.mask, 'missing_upload', signal),
    ]);
    if (photo.size > SMILE_MAX_BYTES + SMILE_CIPHER_OVERHEAD || mask.size > SMILE_MAX_BYTES + SMILE_CIPHER_OVERHEAD) {
      throw new SmileError('image_too_large');
    }
    const key = await jobKey(manifest.userId, manifest.jobId);
    let photoBytes: Uint8Array, maskBytes: Uint8Array;
    try {
      [photoBytes, maskBytes] = await Promise.all([
        decryptSmileBytes(new Uint8Array(await photo.arrayBuffer()), key, manifest.jobId, 'photo'),
        decryptSmileBytes(new Uint8Array(await mask.arrayBuffer()), key, manifest.jobId, 'mask'),
      ]);
    } catch { throw new SmileError('invalid_encryption'); }
    const inputs = await withSmileSignal(decodeSmileInputs(
      photoBytes, maskBytes,
    ), signal);
    return { inputs, key };
}

async function completeJob(paths: Paths, manifest: SmileManifest, generated: Uint8Array, signal: AbortSignal,
  loaded?: Awaited<ReturnType<typeof loadJobInputs>>) {
    const { inputs, key } = loaded ?? await loadJobInputs(paths, manifest, signal);
    const result = await withSmileSignal(compositeSmile(inputs, generated), signal);
    const encryptedResult = await encryptSmileBytes(result, key, manifest.jobId, 'result');
    signal.throwIfAborted();
    const current = await recover(paths, await loadManifest(paths, manifest.userId, manifest.jobId));
    if (current.status === 'done' || current.status === 'failed') return;
    const { error } = await io(db.storage.from(BUCKET).upload(paths.result, encryptedResult, {
      upsert: false, contentType: 'application/octet-stream', cacheControl: '0',
    }), signal);
    if (error) {
      // Concurrent status checks may finish the same provider result. First wins.
      const existing = await recover(paths, await loadManifest(paths, manifest.userId, manifest.jobId));
      if (existing.status === 'done') return;
      throw new SmileError('storage_error', 503);
    }
    await settleBilling(manifest);
    await saveManifest(paths, { ...manifest, status: 'done', updatedAt: Date.now() });
    // Deletion may win after the preflight but before our writes finish.
    // The persistent tombstone keeps late bytes inaccessible; remove them as well.
    try { await recover(paths, await loadManifest(paths, manifest.userId, manifest.jobId)); }
    catch (error) {
      if (error instanceof SmileError && error.code === 'job_not_found') await removeJob(paths);
      throw error;
    }
}

async function failJob(paths: Paths, manifest: SmileManifest, error: unknown) {
    const safe = safeSmileError(error);
    console.error('smile-preview failed:', safe.code);
  // A visible failure is reconciled on the next status request or cleanup if
  // the ledger is briefly unreachable. Settlement itself is idempotent.
  const billing = await settleBilling(manifest, true).catch(() => null);
  if (billing === 'charged') return;
    await loadManifest(paths, manifest.userId, manifest.jobId)
      .then(async (latest) => {
        const active = await recover(paths, latest);
        if (active.status !== 'done') await saveManifest(paths, { ...active, status: 'failed', errorCode: safe.code, updatedAt: Date.now() });
      }).catch(() => {});
}

async function runJob(paths: Paths, manifest: SmileManifest, settings: SmileSettings, durable = false) {
  const signal = AbortSignal.timeout(SMILE_TIMEOUT_MS);
  let submitted=false;
  let stage: IssueStage = 'prepare';
  try {
    const loaded = await loadJobInputs(paths, manifest, signal);
    const cropped = await withSmileSignal(smileProviderInputs(loaded.inputs), signal);
    if (durable && !await claimSubmission(manifest.jobId)) return;
    submitted=true;
    stage = 'submit';
    const persist = async (id: string) => {
      stage = 'ack';
      manifest = { ...manifest, providerId: id, updatedAt: Date.now() };
      // Two independent writes. Either copy is sufficient for a later GET.
      // An unavailable queue must not prevent saving a valid manifest.
      const writes = await Promise.allSettled([
        saveManifest(paths, manifest),
        ...(durable ? [acknowledged(manifest.jobId, id, loaded.key)] : []),
      ]);
      if (writes.every((entry) => entry.status === 'rejected')) {
        await saveManifest(paths, manifest);
      } else if (durable && writes.some((entry) => entry.status === 'rejected')) {
        await rememberIssue(manifest.jobId, 'ack', new SmileError('storage_error', 503));
      }
    };
    const task = manifest.providerName==='fal' ? await createFalSmileTask({photoData:cropped.photo,maskData:cropped.mask,settings,signal,model:manifest.providerModel}) : await createSmileTask({
      photoData: cropped.photo, maskData: cropped.mask, settings,
      apiKey: Deno.env.get('POLZA_API_KEY')!,
      model: manifest.providerModel || Deno.env.get('POLZA_SMILE_MODEL') || Deno.env.get('POLZA_IMAGE_MODEL') || 'google/gemini-3.1-flash-image-preview',
      baseUrl: Deno.env.get('POLZA_MEDIA_BASE_URL') || undefined,
      signal,
      onAccepted: persist,
      onDownload: () => { stage = 'download'; },
    });
    if (task.id && manifest.providerId !== task.id) await persist(task.id);
    if (task.status === 'done') {
      stage = 'compose';
      await completeJob(paths, manifest, task.image, signal, loaded);
    }
  } catch (error) {
    const code = safeSmileError(error).code;
    const pending = submitted
      ? ['provider_unavailable','provider_response','timeout','storage_error'].includes(code)
      : durable && ['storage_error','timeout','missing_upload'].includes(code);
    if (durable) await rememberIssue(manifest.jobId, stage, error, !pending);
    if (pending) {
      // Resume acknowledged tasks by ID; an unacknowledged POST may already be
      // paid as well. Neither download failures nor timeouts can resubmit it.
      console.warn('smile-preview waiting:', manifest.providerId ? 'accepted-task' : 'submission-unconfirmed', code,
        error instanceof SmileError ? error.providerStatus ?? 0 : 0);
      return;
    }
    await failJob(paths, manifest, error);
  }
}

async function resumeJob(paths: Paths, manifest: ActiveSmile, worker = false): Promise<ActiveSmile> {
  if (manifest.status !== 'processing' || !manifest.providerId) return manifest;
  let stage: IssueStage = 'poll';
  try {
    // The private worker can finish both CDN attempts plus composition while
    // an interactive request still respects the shorter response budget.
    const signal = AbortSignal.timeout(worker ? 70_000 : 20_000);
    const task = manifest.providerName==='fal' ? await pollFalSmileTask(manifest.providerId,signal,manifest.providerModel) : await pollSmileTask({
      id: manifest.providerId, apiKey: Deno.env.get('POLZA_API_KEY')!,
      baseUrl: Deno.env.get('POLZA_MEDIA_BASE_URL') || undefined, signal,
      onDownload: () => { stage = 'download'; },
    });
    // Pending polls do not mutate storage. The next request reconciles any concurrent
    // completion. Only freshly reconciled terminal jobs can return download links.
    if (task.status !== 'done') return manifest;
    stage = 'compose';
    await completeJob(paths, manifest, task.image, signal);
  } catch (error) {
    const code = safeSmileError(error).code;
    // Transient polling failures must never lose a paid task or create another one.
    const terminal = !['provider_unavailable', 'provider_response', 'timeout', 'storage_error'].includes(code);
    if (backgroundEnabled() && manifest.generationCost !== undefined) {
      await rememberIssue(manifest.jobId, stage, error, terminal);
    }
    if (terminal) await failJob(paths, manifest, error);
  }
  return await recover(paths, await loadManifest(paths, manifest.userId, manifest.jobId));
}

const fullFrameEnabled = () => backgroundEnabled() && Deno.env.get('SMILE_TELEGRAM_PORTRAIT') === '1';

async function readFrame(paths:Paths,owner:number,id:string) {
  const object=await download(paths.frame,'missing_upload');
  if(object.size>FRAME_LIMIT+SMILE_CIPHER_OVERHEAD)throw new SmileError('image_too_large');
  return decryptSmileBytes(new Uint8Array(await object.arrayBuffer()),await jobKey(owner,id),id,'frame');
}

async function portraitReceipt(manifest:SmileManifest) {
  const task=await readWorkerJob(manifest.jobId);
  if (task && task.owner!==manifest.userId) throw new SmileError('permission_required',403);
  return task?.mode==='portrait-v2'?task.receipt:undefined;
}

async function handlePortrait(paths:Paths,current:ActiveSmile,body:Record<string,unknown>) {
  if(!fullFrameEnabled() || current.generationCost===undefined || body.portraitConsent!=='portrait-v2')
    throw new SmileError('permission_required',403);
  const finished=current.status==='done' && current.billing==='charged';
  if(!finished && current.status!=='prepared')throw new SmileError('processing_active',409);
  const jobId=current.jobId, userId=current.userId;
  const receipt=finished?await portraitReceipt(current):undefined;
  if(receipt)return privateJson({receipt});
  if(body.action==='portrait-upload'){
    await requireRate(userId,'smile-portrait',40);
    const {data:files,error:listError}=await io(db.storage.from(BUCKET).list(paths.base,{limit:10}));
    if(listError||!files)throw new SmileError('storage_error',503);
    if(files.some(f=>f.name==='frame.enc')){
      inspectPortrait(await readFrame(paths,userId,jobId));
      return privateJson({jobId,stored:true});
    }
    const {data,error}=await io(db.storage.from(BUCKET).createSignedUploadUrl(paths.frame,{upsert:false}));
    if(error||!data)throw new SmileError('storage_error',503);
    return privateJson({jobId,uploadUrl:data.signedUrl,encryption:smileEncryption(await jobKey(userId,jobId))});
  }
  if(!finished)throw new SmileError('result_missing',409);
  inspectPortrait(await readFrame(paths,userId,jobId));
  const {data,error}=await io(db.rpc('request_smile_portrait',{p_owner:userId,p_job:jobId}));
  if(error||typeof data!=='string')throw new SmileError('storage_error',503);
  if(data==='denied')throw new SmileError('permission_required',403);
  return privateJson({receipt:data});
}

async function processBackground(req:Request):Promise<Response> {
  if(!internalRequest(req)||!backgroundEnabled())return privateJson({error:'forbidden'},403);
  let activeId: string | undefined;
  try {
    const {action,jobId}=await readBody(req);
    if(action!=='worker'||typeof jobId!=='string'||!/^([a-f0-9-]){36}$/.test(jobId))return privateJson({error:'bad_job'},400);
    const job=await readWorkerJob(jobId);
    if(!job)return privateJson({state:'absent'});
    if (job.state === 'reserved') activeId = jobId;
    const paths=smilePaths(job.owner,jobId);
    const {data:bucket,error}=await db.storage.getBucket(BUCKET);
    if(error||!bucket||bucket.public!==false)throw new SmileError('private_storage_required',503);
    if(job.state==='reserved') {
      const raw=await loadManifest(paths,job.owner,jobId);
      if(raw.generationCost!==job.cost)throw new SmileError('storage_error',503);
      const active=await recover(paths,raw);
      if (active.status === 'processing' && !active.providerId && !job.payload) {
        const task = await restoreTask(jobId, await jobKey(job.owner, jobId));
        if (task) active.providerId = task;
      }
      if(active.status==='processing' && active.providerId) {
        await resumeJob(paths,active,true);
      } else if(active.status==='processing' && job.payload && job.expires>Date.now()+60000) {
        const settings=await restoreSettings(job.payload,await jobKey(job.owner,jobId),jobId);
        await runJob(paths,raw,settings,true);
      }
    }
    if(job.mode==='portrait-v2' && !fullFrameEnabled()) return privateJson({state:'paused'});
    await notifyOwner(jobId,async(owner,full)=>{
      const manifest=await recover(paths,await loadManifest(paths,owner,jobId));
      if(manifest.status!=='done'||manifest.billing!=='charged'||manifest.generationCost!==job.cost)
        throw new SmileError('result_missing');
      const cipher=await download(paths.result,'result_missing');
      if(cipher.size>SMILE_MAX_BYTES+SMILE_CIPHER_OVERHEAD)throw new SmileError('image_too_large');
      const png=await decryptSmileBytes(new Uint8Array(await cipher.arrayBuffer()),await jobKey(owner,jobId),jobId,'result');
      if(!full)return png;
      return composePortrait(await readFrame(paths,owner,jobId),png);
    });
    if(job.mode==='portrait-v2') {
      const latest=await readWorkerJob(jobId);
      if(latest && !latest.pending && latest.receipt!=='sending') {
        await db.storage.from(BUCKET).remove([paths.frame]);
      }
    }
    return privateJson({ok:true});
  } catch (error) {
    if (activeId) await rememberIssue(activeId, 'worker', error);
    return privateJson({error:safeSmileError(error).code},503);
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsPreflight();
  if (req.method !== 'POST') return privateJson({ error: 'method' }, 405);
  if (req.headers.has('x-internal-secret')) return await processBackground(req);
  const auth = await authorize(req);
  if ('response' in auth) return auth.response;
  const userId = auth.user.id;
  try {
    const { data: row, error: permissionError } = await io(db.from('users').select('is_admin, banned, smile_tester, consent_at, consent_version').eq('id', userId).maybeSingle());
    if (permissionError) throw new SmileError('auth_unavailable', 503);
    if (row?.banned) throw new SmileError('banned', 403);
    const { paid: paidRelease, allowed } = smileAccess(userId, envAdminIds(), row);
    const body = await readBody(req);
    const existingJobAction = body.action === 'status' || body.action === 'delete';
    if (!allowed && !existingJobAction) throw new SmileError('not_admin', 403);
    const { data: bucket, error: bucketError } = await io(db.storage.getBucket(BUCKET));
    if (bucketError || !bucket || bucket.public !== false) throw new SmileError('private_storage_required', 503);

    const portraitAction=body.action==='portrait-upload'||body.action==='portrait-send';
    if ((portraitAction || body.action === 'prepare' || body.action === 'generate' || body.action === 'latest') && (!row?.consent_at || row.consent_version !== CURRENT_CONSENT_VERSION)) {
      throw new SmileError('permission_required', 403);
    }
    if (body.action === 'latest') {
      // Only the authenticated owner's job pointer. No photos or signed links until they open it.
      const { data, error } = await io(db.from('smile_generation_billing').select('job_id,state')
        .eq('user_id',userId).in('state',['reserved','charged'])
        .gt('expires_at',new Date(Date.now()-SMILE_PREPARED_TTL_MS).toISOString())
        .order('expires_at',{ascending:false}).limit(5));
      if (error || !data) throw new SmileError('storage_error',503);
      for (const item of data) {
        try {
          const paths=smilePaths(userId,item.job_id);
          const manifest=await loadManifest(paths,userId,item.job_id);
          if (Date.now()-manifest.createdAt>SMILE_PREPARED_TTL_MS) continue;
          const current=await recover(paths,manifest);
          if (current.status==='processing'||current.status==='done') {
            return privateJson({jobId:item.job_id,status:current.status});
          }
        } catch (error) {
          if (!(error instanceof SmileError && error.code==='job_not_found')) throw error;
        }
      }
      return privateJson({jobId:null});
    }
    if (body.action === 'prepare') {
      if (body.consent !== true) throw new SmileError('permission_required');
      let generationCost: number | undefined;
      if (paidRelease) {
        const gift = await io(smileGiftState(userId));
        if (gift === 'unavailable') throw new SmileError('storage_error', 503);
        if (gift === 'reserved') throw new SmileError('smile_gift_pending', 409);
        generationCost = gift === 'available' ? 0 : SMILE_GENERATION_COST;
        if (body.confirmedCost !== generationCost) throw new SmileError('smile_price_changed', 409);
      }
      const provider=smileProviderConfig();
      if((body.expectedProvider??'polza')!==provider.providerName)throw new SmileError('processor_changed',409);
      await requireRate(userId, 'smile-prepare', 60);
      const jobId = crypto.randomUUID();
      const encryption = smileEncryption(await jobKey(userId, jobId));
      const paths = smilePaths(userId, jobId);
      const now = Date.now();
      await saveManifest(paths, {
        version: 2, jobId, userId, status: 'prepared', createdAt: now, updatedAt: now, consentAt: now,...provider,
        ...(paidRelease ? { generationCost } : {}),
      }, false);
      const [photo, mask] = await Promise.all([
        io(db.storage.from(BUCKET).createSignedUploadUrl(paths.photo, { upsert: false })),
        io(db.storage.from(BUCKET).createSignedUploadUrl(paths.mask, { upsert: false })),
      ]);
      if (photo.error || mask.error || !photo.data || !mask.data) throw new SmileError('storage_error', 503);
      return privateJson({ jobId, encryption, background:paidRelease && backgroundEnabled(), portraitEnabled:paidRelease && fullFrameEnabled(), rehabilitationModes: ['total', 'front'], shapes: ['natural', 'original', 'square', 'triangular', 'rounded'],
        ...(paidRelease ? { generationCost } : {}),
        photo: { uploadUrl: photo.data.signedUrl, path: paths.photo }, mask: { uploadUrl: mask.data.signedUrl, path: paths.mask } });
    }

    const paths = smilePaths(userId, body.jobId);
    let manifest: SmileManifest;
    try { manifest = await loadManifest(paths, userId, body.jobId as string); }
    catch (error) {
      if (!allowed) throw new SmileError('not_admin', 403);
      if (body.action === 'delete' && error instanceof SmileError && error.code === 'job_not_found') {
        await removeJob(paths);
        return privateJson({ deleted: true });
      }
      throw error;
    }
    // A rollout pause closes new public jobs. Owners can still recover prior paid results.
    if (!allowed && manifest.generationCost === undefined) throw new SmileError('not_admin', 403);
    if (Date.now() - manifest.createdAt > SMILE_PREPARED_TTL_MS) {
      await settleBilling(manifest, true);
      await removeJob(paths);
      if (body.action === 'delete') return privateJson({ deleted: true });
      throw new SmileError('expired', 410);
    }
    const current = await recover(paths, manifest);
    if (portraitAction) return await handlePortrait(paths,current,body);
    if (body.action === 'delete') {
      if (current.status === 'processing') throw new SmileError('processing_active', 409);
      if (current.status === 'prepared') {
        // Тот же atomic insert, что у generate: только один из них может победить.
        const { error: lockError } = await io(db.storage.from(BUCKET).upload(paths.running, JSON.stringify({
          startedAt: Date.now(), deleted: true,
        }), { upsert: false, contentType: 'application/json', cacheControl: '0' }));
        if (lockError) {
          const locked = await recover(paths, await loadManifest(paths, userId, current.jobId));
          if (locked.status === 'processing') throw new SmileError('processing_active', 409);
          if (locked.status === 'prepared') throw new SmileError('storage_error', 503);
        }
      }
      if (backgroundEnabled() && manifest.generationCost!==undefined) await cancelDelivery(manifest.jobId);
      const { error: tombstoneError } = await io(db.storage.from(BUCKET).upload(paths.running, JSON.stringify({
        startedAt: Date.now(), deleted: true,
      }), { upsert: true, contentType: 'application/json', cacheControl: '0' }));
      if (tombstoneError) throw new SmileError('storage_error', 503);
      await removeJob(paths);
      return privateJson({ deleted: true });
    }
    if (body.action === 'status') return await statusResponse(paths, await resumeJob(paths, current));
    if (body.action !== 'generate') return privateJson({ error: 'unknown_action' }, 400);
    // Повторный generate только возвращает состояние, даже если body.settings уже другие.
    if (current.status !== 'prepared') return await statusResponse(paths, current);
    if (paidRelease !== (manifest.generationCost !== undefined) ||
      (paidRelease && body.confirmedCost !== manifest.generationCost)) throw new SmileError('smile_price_changed', 409);
    const settings = validateSmileSettings(body.settings);
    if (!Deno.env.get('POLZA_API_KEY')) throw new SmileError('not_configured', 503);
    const runtime = (globalThis as unknown as { EdgeRuntime?: { waitUntil: (work: Promise<unknown>) => void } }).EdgeRuntime;
    const durable=paidRelease && backgroundEnabled();
    const delivery=deliveryChoice(body.delivery);
    if(delivery==='portrait-v2') {
      if(!fullFrameEnabled()||body.portraitConsent!=='portrait-v2')throw new SmileError('permission_required',403);
      // Verify that the encrypted frame belongs to this job before reserving any credits.
      inspectPortrait(await readFrame(paths,userId,manifest.jobId));
    }
    if (delivery!=='none' && (!durable||!settings.rehabilitationMode)) throw new SmileError('runtime_unavailable',503);
    if (!durable && !runtime?.waitUntil) throw new SmileError('runtime_unavailable', 503);
    await requireRate(userId, 'smile-generate', 20);
    await requireRate(0,'smile-daily-budget',boundedInt(Deno.env.get('SMILE_GENERATIONS_PER_DAY'),100,10000),86400);
    const reservation = paidRelease ? await reserveBilling(manifest) : null;
    if (reservation?.state === 'insufficient_generations') {
      return privateJson({ error: 'insufficient_generations', balance: reservation.balance }, 402);
    }
    if (reservation && reservation.state !== 'started') {
      return await statusResponse(paths, await recover(paths, await loadManifest(paths, userId, manifest.jobId)));
    }
    const startedAt = Date.now();
    // Уникальная вставка в Storage — атомарный замок, общий для всех Edge isolates.
    const processing: SmileManifest = { ...manifest, status: 'processing', startedAt, updatedAt: startedAt };
    try {
      const { error: markerError } = await io(db.storage.from(BUCKET).upload(paths.running, JSON.stringify({ startedAt }), {
        upsert: false, contentType: 'application/json', cacheControl: '0',
      }));
      if (markerError) {
        if (reservation) throw new SmileError('storage_error', 503);
        return await statusResponse(paths, await recover(paths, await loadManifest(paths, userId, manifest.jobId)));
      }
      await saveManifest(paths, processing);
    } catch (error) {
      // The request that claimed this job has not contacted the provider yet.
      if (reservation) await failJob(paths, processing, error);
      throw error;
    }
    if(durable) {
      // A committed insert also schedules the first worker in the same DB transaction.
      // An ambiguous response must never fall back to a second submission.
      await enqueue(manifest.jobId,await jobKey(userId,manifest.jobId),settings,delivery);
    } else runtime!.waitUntil(runJob(paths, processing, settings));
    return privateJson({ jobId: manifest.jobId, status: 'processing',
      ...(reservation ? { billing: 'reserved', balance: reservation.balance, generationCost: manifest.generationCost } : {}) });
  } catch (error) {
    const safe = safeSmileError(error);
    return privateJson({ error: safe.code, message: safe.message }, error instanceof SmileError ? error.status : 503);
  }
});
