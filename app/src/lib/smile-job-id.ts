const JOB_STORAGE_KEY = 'labframe.smilePreview.jobId';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function readSmileJobId(accountId?: number, allowLegacy = false): string | null {
  if (!accountId) return null;
  try {
    const id = sessionStorage.getItem(`${JOB_STORAGE_KEY}.${accountId}`) ??
      (allowLegacy ? sessionStorage.getItem(JOB_STORAGE_KEY) : null);
    return id && UUID.test(id) ? id : null;
  } catch {
    return null;
  }
}

/** Store the opaque ID only. Reconstructing a preview uses separate local storage. */
export function rememberSmileJobId(accountId: number | undefined, id: string | null): void {
  if (!accountId) return;
  try {
    const key = `${JOB_STORAGE_KEY}.${accountId}`;
    if (id && UUID.test(id)) sessionStorage.setItem(key, id);
    else sessionStorage.removeItem(key);
    sessionStorage.removeItem(JOB_STORAGE_KEY);
  } catch { /* Storage may be unavailable in a WebView. */ }
}
