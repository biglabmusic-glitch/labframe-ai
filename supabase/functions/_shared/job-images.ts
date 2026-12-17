import { db } from './db.ts';
import type { ImageInput } from './image-contracts.ts';
import {
  type ImageProvider,
  type ImageRoute,
  imageRoute,
  imageRoutes,
  ImageTaskError,
  pollImageTask,
  providerFamily,
  providerImageUrl,
  submitImageTask,
} from './image-tasks.ts';
import { boundedInt } from './job-input.ts';
import { chooseImageRoute } from './image-routing.ts';

interface Attempt {
  id: string;
  attempt_no: number;
  provider: ImageProvider;
  model: string;
  status: 'starting' | 'pending' | 'succeeded' | 'failed' | 'unknown';
  provider_task_id: string | null;
  result_url: string | null;
  error_code: string | null;
}
export type JobImage = { status: 'pending' } | {
  status: 'done';
  imageUrl: string;
  provider: string;
  durationMs: number;
};

// A worker may restart between persisting a rejection and closing the job.
// Only the same explicit rejection that permitted failover may do so on resume.
function allowsBackup(attempt: Attempt): boolean {
  if (attempt.error_code === 'provider_failed') return true;
  return !attempt.provider_task_id &&
    /^(account_(401|402|403)|provider_rate_limit|provider_not_configured)$/.test(attempt.error_code ?? '');
}

// Keep the only copy of an acknowledged task in memory across a short DB outage.
// Retry the same fenced PATCH, never the corresponding paid provider request.
async function persistProgress(attempt: Attempt, values: Partial<Attempt>) {
  const patch = { ...values, updated_at: new Date().toISOString() };
  for (let write = 0; write < 3; write++) {
    const { data, error, status } = await db.from('ai_image_attempts').update(patch)
      .eq('id', attempt.id).eq('status', attempt.status).select('id');
    // A stale worker or a lost PATCH reply can leave zero matching rows.
    // Defer for a fresh read instead of using an unconfirmed result.
    if (!error && data?.[0]?.id === attempt.id) return;
    if (status && status < 500 && status !== 408 && status !== 429) break;
    if (write < 2) await new Promise((resolve) => setTimeout(resolve, 200 * (write + 1)));
  }
  throw new Error('attempt_save_unavailable');
}

async function health(route: ImageRoute, success: boolean, code?: string) {
  const { error } = await db.rpc('record_ai_provider_result', {
    p_provider: providerFamily(route.provider),
    p_success: success,
    p_error_code: code ?? null,
  });
  if (error) console.error('provider health write unavailable', error.code);
}

export async function advanceJobImage(
  jobId: string,
  workerToken: string,
  input: ImageInput,
  testProvider?: string,
  pollUntil = 0,
): Promise<JobImage> {
  const { data, error } = await db.from('ai_image_attempts').select('*').eq('job_id', jobId).order(
    'attempt_no',
    { ascending: false },
  ).limit(1);
  if (error) throw new Error('storage_unavailable');
  const previous = data?.[0] as Attempt | undefined;
  if (previous?.status === 'succeeded' && previous.result_url) {
    return {
      status: 'done',
      imageUrl: providerImageUrl(previous.result_url),
      provider: `${previous.provider}:${previous.model}`,
      durationMs: 0,
    };
  }
  if (previous?.status === 'failed' && !allowsBackup(previous)) {
    throw new Error(previous.error_code ?? 'image_providers_unavailable');
  }
  // Starting without an id means an earlier process died around POST. Never POST it again.
  if (previous && ['starting', 'unknown'].includes(previous.status)) {
    if (previous.status === 'starting') {
      const { error: unknownError } = await db.from('ai_image_attempts').update({
        status: 'unknown',
        error_code: 'submission_unknown',
        updated_at: new Date().toISOString(),
      }).eq('id', previous.id).eq('status', 'starting');
      if (unknownError) throw new Error('storage_unavailable');
      await health(previous, false, 'submission_unknown');
    }
    // There is no task id to poll. Waiting until the watchdog cannot recover it.
    // Preserve the ambiguous attempt for reconciliation and refund the job now.
    throw new Error('provider_submission_unknown');
  }

  let attempt = previous;
  let submitting = false;
  if (!attempt || attempt.status === 'failed') {
    if (attempt && attempt.attempt_no >= 2) throw new Error('image_providers_unavailable');
    const forced = testProvider ? imageRoute(testProvider) : null;
    const routes = (testProvider ? forced ? [forced] : [] : imageRoutes()).filter((route) =>
      !attempt || route.provider !== attempt.provider
    );
    const { data: providers, error: healthError } = await db.from('ai_provider_health').select(
      'provider,open_until,last_error_code,last_failure_at',
    );
    if (healthError) throw new Error('provider_health_unavailable');
    const route = chooseImageRoute(routes, testProvider ? [] : providers ?? []);
    if (!route) throw new Error('image_providers_unavailable');
    const { data: created, error: createError } = await db.rpc('begin_image_attempt', {
      p_job_id: jobId,
      p_worker_token: workerToken,
      p_provider: route.provider,
      p_model: route.model,
      p_daily_limit: boundedInt(Deno.env.get('AI_MAX_ATTEMPTS_PER_DAY'), 200, 10000),
    });
    if (createError || !created?.[0]) {
      throw new Error(
        createError?.message === 'provider_daily_limit'
          ? 'provider_daily_limit'
          : 'attempt_unavailable',
      );
    }
    attempt = created[0] as Attempt;
    submitting = true;
  }
  if (!attempt) throw new Error('attempt_unavailable');
  if (!submitting && !attempt.provider_task_id) throw new Error('provider_submission_unknown');
  const route: ImageRoute = { provider: attempt.provider, model: attempt.model };
  const t0 = Date.now();
  try {
    let result = submitting
      ? await submitImageTask(route, input, undefined, route.provider === 'polza' ? attempt.id : undefined)
      : await pollImageTask(route, attempt.provider_task_id!);
    if (result.status === 'pending') {
      if (submitting) {
        // A closed WebView leaves only the minute-based queue sweep. Save the
        // ID before waiting, then do a few GETs inside the existing lease.
        await persistProgress(attempt, {
          status: 'pending', provider_task_id: result.id, result_url: null, error_code: null,
        });
        attempt = { ...attempt, status: 'pending', provider_task_id: result.id };
        submitting = false;
      }
      await health(route, true);
      for (let poll = 0; poll < 4 && Date.now() + 4000 <= pollUntil; poll++) {
        await new Promise((resolve) => setTimeout(resolve, 4000));
        if (Date.now() > pollUntil) break;
        result = await pollImageTask(route, attempt.provider_task_id!);
        if (result.status === 'done') break;
      }
      if (result.status === 'pending') return { status: 'pending' };
    }
    await persistProgress(attempt, {
      status: 'succeeded',
      provider_task_id: result.id ?? attempt.provider_task_id,
      result_url: result.url,
      error_code: null,
    });
    await health(route, true);
    return {
      status: 'done',
      imageUrl: result.url,
      provider: `${route.provider}:${route.model}`,
      durationMs: Date.now() - t0,
    };
  } catch (error) {
    if (!(error instanceof ImageTaskError)) throw error;
    await health(route, false, error.code);
    // A GET error, even HTTP 401/402/403/404, cannot prove the paid task failed.
    // Only a terminal failure reported by the task permits a new submission.
    if (!submitting && error.code !== 'provider_failed') return { status: 'pending' };
    const unknown = submitting && !error.definitive;
    await persistProgress(attempt, {
      status: unknown ? 'unknown' : 'failed',
      error_code: error.code,
    });
    if (unknown) throw new Error('provider_submission_unknown');
    if (error.canFallback && attempt.attempt_no < 2) return { status: 'pending' };
    throw new Error(error.code);
  }
}
