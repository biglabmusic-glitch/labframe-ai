// Only a separate authenticated request can record both explicit choices.
import { authorize, corsPreflight, jsonResponse } from '../_shared/auth.ts';
import { db } from '../_shared/db.ts';
import { BodyError, readJsonBody } from '../_shared/http-body.ts';
import { acceptsCurrentDocuments, CURRENT_CONSENT_VERSION } from '../_shared/legal-consent.ts';

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsPreflight();
  if (req.method !== 'POST') return jsonResponse({ error: 'method' }, { status: 405 });
  const auth = await authorize(req);
  if ('response' in auth) return auth.response;
  try {
    const body = await readJsonBody<Record<string, unknown>>(req, 512);
    if (!acceptsCurrentDocuments(body)) {
      return jsonResponse({ error: 'consent_update_required' }, { status: 409 });
    }
  } catch (error) {
    return jsonResponse({ error: 'invalid_request' }, { status: error instanceof BodyError ? error.status : 400 });
  }

  const { data: consentAt, error } = await db.rpc('record_labframe_consent_v3', {
    p_user_id: auth.user.id,
  });
  if (error || typeof consentAt !== 'string') {
    return jsonResponse({ error: 'save_failed' }, { status: 503 });
  }
  return jsonResponse({ ok: true, consentAt, version: CURRENT_CONSENT_VERSION });
});
