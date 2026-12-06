const JOB_STORAGE_KEY = 'labframe.smilePreview.jobId';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function readSmileJobId(): string | null {
  try {
    const id = sessionStorage.getItem(JOB_STORAGE_KEY);
    return id && UUID.test(id) ? id : null;
  } catch {
    return null;
  }
}

/** Store the opaque ID only. Reconstructing a preview uses separate local storage. */
export function rememberSmileJobId(id: string | null): void {
  try {
    if (id && UUID.test(id)) sessionStorage.setItem(JOB_STORAGE_KEY, id);
    else sessionStorage.removeItem(JOB_STORAGE_KEY);
  } catch { /* Storage may be unavailable in a WebView. */ }
}
