// The provider may retry until HTTP 200. A signed success is acknowledged
// only after durable settlement, duplicate recognition, or a recorded review.
import { jsonResponse } from '../_shared/auth.ts';
import { db } from '../_shared/db.ts';
import { generateGiftCode, parseOrderId } from '../_shared/packages.ts';
import { isPaymentSignature, PAYMENT_BODY_MAX_BYTES, parsePhpFormBody, verifySignature, type PhpValue } from '../_shared/prodamus.ts';
import { BodyError, readTextBody } from '../_shared/http-body.ts';
import { referralBonuses } from '../_shared/referral.ts';
import { sendGiftLink } from '../_shared/gift-message.ts';
import { sendMessage } from '../_shared/telegram.ts';
import { notifyAdmins } from '../_shared/admins.ts';

Deno.serve(async (req) => {
  if (req.method !== 'POST') return jsonResponse({ error: 'method' }, { status: 405 });

  const secret = Deno.env.get('PRODAMUS_SECRET') ?? '';
  if (!secret) {
    // Секрет не задан — принять платёж мы не можем, но и подтверждать нельзя:
    // 500 заставит Продамус повторить, когда секрет появится.
    console.error('PRODAMUS_SECRET не задан — уведомление не обработано');
    return jsonResponse({ error: 'not_configured' }, { status: 500 });
  }

  const signature = req.headers.get('Sign');
  if (!isPaymentSignature(signature)) return jsonResponse({ error: 'bad_signature' }, { status: 403 });
  let data: Record<string, PhpValue>;
  try {
    data = parsePhpFormBody(await readTextBody(req, PAYMENT_BODY_MAX_BYTES));
  } catch (e) {
    return jsonResponse({ error: e instanceof BodyError ? e.code : 'bad_body' },
      { status: e instanceof BodyError ? e.status : 400 });
  }

  const ok = await verifySignature(data, signature, secret);
  if (!ok) {
    console.error('payment webhook: invalid signature');
    return jsonResponse({ error: 'bad_signature' }, { status: 403 });
  }

  if (data.payment_status !== 'success') return jsonResponse({ ok: true, ignored: true });

  // The provider ID identifies a payment. The order number identifies the
  // checkout link. Old payforms put our order number in order_id instead.
  const providerId = typeof data.order_id === 'string' ? data.order_id : '';
  const ref = data.order_num === undefined || data.order_num === '' ? providerId
    : typeof data.order_num === 'string' ? data.order_num : '';
  const legacy = parseOrderId(ref);
  const bonuses = referralBonuses();
  const code = generateGiftCode();
  const { data: receipt, error } = await db.rpc('settle_payment', {
    p_provider_id: providerId,
    p_order_ref: ref,
    p_amount: typeof data.sum === 'string' ? data.sum : '',
    p_raw: data,
    p_legacy: legacy ? {
      user_id: legacy.tgId, package_id: legacy.pkg.id, credits: legacy.pkg.credits,
      price_rub: legacy.pkg.priceRub, gift: legacy.gift,
    } : null,
    p_gift_code: code, p_referrer_bonus: bonuses.referrer, p_referee_bonus: bonuses.referee,
  });
  if (error || !receipt || !['duplicate', 'review', 'applied'].includes(receipt.status)) {
    console.error('payment settlement unavailable', error?.code ?? 'invalid_receipt');
    return jsonResponse({ error: 'apply_failed' }, { status: 503 });
  }
  if (receipt.status === 'duplicate') return jsonResponse({ ok: true, duplicate: true });
  if (receipt.status === 'review') {
    if (receipt.review_id) {
      console.warn('payment needs review', receipt.reason, receipt.review_id);
      deliver(notifyAdmins(`Требуется сверка оплаты. Запись ${receipt.review_id}. Причина — ${receipt.reason}. Автоматического начисления не было.`));
    }
    return jsonResponse({ ok: true, review: true });
  }

  const buyer = Number(receipt.user_id);
  if (receipt.gift) {
    deliver(sendGiftLink(buyer, code, receipt.credits).catch(() => {
      console.warn('gift notification unconfirmed');
      return notifyAdmins(`Покупатель ${buyer} может получить оплаченный подарок через /gifts. Доставка сообщения не подтверждена.`);
    }));
    deliver(notifyAdmins(`🎁 Покупатель ${buyer} оплатил подарок на ${receipt.credits} генераций за ${receipt.price_rub} ₽.`));
    return jsonResponse({ ok: true, gift: true });
  }
  const extra = receipt.referrer_id ? ` Бонус за приглашение — ещё ${bonuses.referee}.` : '';
  deliver(sendMessage(buyer, `Оплата прошла, спасибо! Зачислено ${receipt.credits} генераций.${extra} На балансе ${receipt.balance}. Генерации не сгорают.`));
  if (receipt.referrer_id) {
    deliver(sendMessage(Number(receipt.referrer_id),
      `Приглашённый вами человек оплатил первый пакет. Вам начислено ${bonuses.referrer} генераций.`));
  }
  deliver(notifyAdmins(`💰 Покупатель ${buyer} оплатил ${receipt.credits} генераций за ${receipt.price_rub} ₽. На балансе ${receipt.balance}.`));
  return jsonResponse({ ok: true, credited: receipt.credits });
});

// Never delay payment acknowledgement for Telegram delivery. Gift recovery
// always reads the original row in the buyer's private /gifts chat.
function deliver(task: Promise<unknown>) {
  const done = task.catch(() => console.warn('payment notification unconfirmed'));
  const edge = (globalThis as typeof globalThis & { EdgeRuntime?: { waitUntil: (p: Promise<unknown>) => void } }).EdgeRuntime;
  if (edge) edge.waitUntil(done);
}
