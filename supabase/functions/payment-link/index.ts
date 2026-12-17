// Public GET returns prices. Order detail and creation both require the buyer's Telegram identity.
import { authorize, corsPreflight, jsonResponse } from '../_shared/auth.ts';
import { db } from '../_shared/db.ts';
import { PACKAGES } from '../_shared/packages.ts';
import { envAdminIds } from '../_shared/admins.ts';
import { smileAccess } from '../_shared/smile-release.ts';
import { PaymentLinkError } from '../_shared/payment-link.ts';
import { issuePaymentLink, paymentStatus } from '../_shared/payment-orders.ts';
import { readJsonBody } from '../_shared/http-body.ts';

interface Body {
  packageId?: string;
  requestKey?: string;
  /** true — пакет покупается в подарок: после оплаты придёт код, а не генерации. */
  gift?: boolean;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsPreflight();

  const query = new URL(req.url).searchParams;
  if (req.method === 'GET' && !query.has('orderId')) return jsonResponse({ packages: PACKAGES });
  if (!['GET', 'POST'].includes(req.method)) return jsonResponse({ error: 'method' }, { status: 405 });

  const auth = await authorize(req);
  if ('response' in auth) return auth.response;
  const tg = auth.user;

  if (req.method === 'GET') {
    try {
      return jsonResponse(await paymentStatus(tg.id, query.get('orderId') ?? ''));
    } catch (e) {
      if (e instanceof PaymentLinkError) return jsonResponse({ error: e.code }, { status: e.status });
      return jsonResponse({ error: 'payment_unavailable' }, { status: 503 });
    }
  }
  let body: Body;
  try {
    body = await readJsonBody<Body>(req, 2048);
    if (typeof body.packageId !== 'string' || (body.gift !== undefined && typeof body.gift !== 'boolean')) {
      throw new Error('invalid_input');
    }
  } catch {
    return jsonResponse({ error: 'bad_body' }, { status: 400 });
  }
  const { error: profileError } = await db.from('users').upsert(
    {
      id: tg.id,
      username:      tg.username      ?? null,
      first_name:    tg.first_name    ?? null,
      last_name:     tg.last_name     ?? null,
      photo_url:     tg.photo_url     ?? null,
      language_code: tg.language_code ?? 'ru',
      last_seen_at:  new Date().toISOString(),
    },
    { onConflict: 'id', ignoreDuplicates: false },
  );

  // Забаненному ссылку не выдаём: иначе он оплатит, вебхук честно начислит
  // кредиты, а тратить их он не сможет — и придётся возвращать деньги.
  if (profileError) return jsonResponse({ error: 'profile_unavailable' }, { status: 503 });
  const { data: userRow, error: readError } = await db
    .from('users').select('banned,is_admin,smile_tester').eq('id', tg.id).maybeSingle();
  if (readError || !userRow) return jsonResponse({ error: 'profile_unavailable' }, { status: 503 });
  if (userRow.banned) return jsonResponse({ error: 'banned' }, { status: 403 });

  try {
    const link = await issuePaymentLink(tg.id, body.packageId, `@${tg.username ?? tg.id}`, body.gift === true,
      smileAccess(tg.id, envAdminIds(), userRow).paid, body.requestKey);
    return jsonResponse({ ok: true, ...link });
  } catch (e) {
    if (e instanceof PaymentLinkError) {
      if (e.code === 'not_configured') {
        console.error('PRODAMUS_FORM_URL не задан — выдать ссылку нечем');
      }
      return jsonResponse({ error: e.code, ...e.extra }, { status: e.status });
    }
    throw e;
  }
});
