import type { JobResult } from '../api/client';

// The router passes no parameters. Keep the last poll response only during
// the transition to Result. Signed URLs must never go into sessionStorage.
let handoff: { owner: number; job: JobResult } | undefined;

export function handOffCompletedJob(owner: number | undefined, job: JobResult) {
  handoff = owner && job.status === 'done' ? { owner, job } : undefined;
  try { sessionStorage.setItem('labframe.lastJobId', job.id); }
  catch { /* The in-memory response is sufficient in a restricted WebView. */ }
}

export function initialResult(owner: number | undefined) {
  if (handoff && handoff.owner === owner) return { id: handoff.job.id, job: handoff.job };
  // Opening a job from history always uses the owner's authenticated GET.
  let id: string | null = null;
  try { id = sessionStorage.getItem('labframe.lastJobId'); } catch { /* no history */ }
  return { id, job: null };
}

// Release on commit, not while rendering (React may render twice).
export function releaseCompletedJob(job: JobResult | null) {
  if (handoff?.job === job) handoff = undefined;
}
