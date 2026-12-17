import { db } from './db.ts';
import { packageById } from './packages.ts';
import { buildPaymentLink, PaymentLinkError } from './payment-link.ts';

export const REQUEST_KEY = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
export const ORDER_REF = /^lf2-[a-f0-9]{24}$/;

interface Order {
  order_ref: string;
  package_id: string;
  credits: number;
  price_rub: number;
  gift: boolean;
  first_payment_id: string | null;
  review_at: string | null;
}

function status(row: Order) {
  return {
    orderId: row.order_ref, packageId: row.package_id, gift: row.gift,
    priceRub: Number(row.price_rub), credits: row.credits, paid: !!row.first_payment_id,
    review: !row.first_payment_id && !!row.review_at,
  };
}

export async function paymentStatus(userId: number, orderId: string) {
  if (!ORDER_REF.test(orderId)) throw new PaymentLinkError('order_not_found', 404);
  const { data, error } = await db.from('payment_orders')
    .select('order_ref,package_id,credits,price_rub,gift,first_payment_id,review_at')
    .eq('user_id', userId).eq('order_ref', orderId).maybeSingle();
  if (error) throw new PaymentLinkError('payment_unavailable', 503);
  if (!data) throw new PaymentLinkError('order_not_found', 404);
  const info = status(data);
  if (!info.gift || !info.paid) return info;
  const result = await db.from('gifts').select('claimed_at,claimed_by')
    .eq('buyer_id', userId).eq('order_id', data.first_payment_id).maybeSingle();
  if (result.error || !result.data) throw new PaymentLinkError('payment_unavailable', 503);
  return { ...info, giftClaimed: !!(result.data.claimed_at || result.data.claimed_by) };
}

// Store an immutable quote before returning a URL. A lost reply uses the same
// buyer + request key, even when the current catalogue price has since changed.
export async function issuePaymentLink(
  userId: number, packageId: string, customerLabel: string, gift = false, paidSmile = false,
  requestKey: string = crypto.randomUUID(),
) {
  const pkg = packageById(packageId);
  if (!pkg) throw new PaymentLinkError('unknown_package', 400);
  if (!Number.isSafeInteger(userId) || userId < 1 || typeof requestKey !== 'string' ||
    !REQUEST_KEY.test(requestKey)) throw new PaymentLinkError('bad_input', 400);
  const { data, error } = await db.rpc('open_payment_order', {
    p_user_id: userId, p_request_key: requestKey,
    p_package_id: pkg.id, p_credits: pkg.credits, p_price: pkg.priceRub, p_gift: gift,
  });
  if (error || !data) {
    if (error?.message === 'banned') throw new PaymentLinkError('banned', 403);
    if (error?.message === 'idempotency_conflict') throw new PaymentLinkError('idempotency_conflict', 409);
    throw new PaymentLinkError('payment_unavailable', 503);
  }
  const info = status(data);
  if (info.paid || info.review) return { ...info, url: '' };
  return { ...info, ...buildPaymentLink(userId, packageId, customerLabel, gift, paidSmile, info) };
}
