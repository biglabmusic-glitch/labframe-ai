const JOB_STORAGE_KEY = 'labframe.smilePreview.jobId';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TTL = 24 * 60 * 60_000;

/** A hint only. The server always authorizes the signed Telegram owner. */
export function smileResultId(start: string): string | null {
  const id = start.startsWith('try_result_') ? start.slice('try_result_'.length) : '';
  return UUID.test(id) ? id : null;
}

export function readSmileJobId(accountId?: number, allowLegacy = false): string | null {
  if (!accountId) return null;
  const key = JOB_STORAGE_KEY + '.' + accountId;
  try {
    const entry = JSON.parse(localStorage.getItem(key) || 'null');
    if (entry && typeof entry.id === 'string' && UUID.test(entry.id) && Number.isSafeInteger(entry.until)) {
      if (entry.until > Date.now() && entry.until <= Date.now() + TTL) return entry.id;
      localStorage.removeItem(key);
      if (sessionStorage.getItem(key) === entry.id) sessionStorage.removeItem(key);
    }
  } catch { /* Session storage still works in some private browsers. */ }
  try {
    const id = sessionStorage.getItem(key) ?? (allowLegacy ? sessionStorage.getItem(JOB_STORAGE_KEY) : null);
    return id && UUID.test(id) ? id : null;
  } catch { return null; }
}

/** Only a scoped opaque ID and expiry, never a URL, key or photo. */
export function rememberSmileJobId(accountId: number | undefined, id: string | null, onlyIf?: string): void {
  if (!accountId) return;
  const key = JOB_STORAGE_KEY + '.' + accountId;
  if (onlyIf && readSmileJobId(accountId, true) !== onlyIf) return;
  try {
    if (id && UUID.test(id)) localStorage.setItem(key, JSON.stringify({id, until:Date.now()+TTL}));
    else localStorage.removeItem(key);
  } catch { /* Keep a session-only fallback. */ }
  try {
    if (id && UUID.test(id)) sessionStorage.setItem(key, id);
    else sessionStorage.removeItem(key);
    sessionStorage.removeItem(JOB_STORAGE_KEY);
  } catch { /* Storage may be unavailable in a WebView. */ }
}
