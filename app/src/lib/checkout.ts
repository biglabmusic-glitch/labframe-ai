import type { PaymentLink, PaymentStatus } from '../api/client';
import { PACKAGES } from './plans';
import { newRequestKey } from './job-request';

export interface Checkout {
  requestKey: string;
  packageId: string;
  gift: boolean;
  credits: number;
  priceRub: number;
  orderId?: string;
}

const ORDER_REF = /^lf2-[a-f0-9]{24}$/;

// A checkout retry survives navigation and a WebView reload. Never persist the
// payment URL, the gift code, or a client-side assertion that an order was paid.
const memory = new Map<string, string>();
function read(slot: string) {
  if (memory.has(slot)) return memory.get(slot);
  try { return sessionStorage.getItem(slot); } catch { return null; }
}
function write(slot: string, value: string) {
  memory.set(slot, value);
  try {
    if (value) sessionStorage.setItem(slot, value);
    else sessionStorage.removeItem(slot);
  } catch { /* restricted WebView */ }
}

export function rememberCheckout(owner: number, order: Checkout | null) {
  write(`labframe.checkout:${owner}`, order ? JSON.stringify(order) : '');
}

export function resumeCheckout(owner: number): Checkout | null {
  try {
    const item = JSON.parse(read(`labframe.checkout:${owner}`) || 'null');
    if (!item || !PACKAGES.some(p => p.id === item.packageId) ||
      typeof item.gift !== 'boolean' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(item.requestKey) ||
      !Number.isSafeInteger(item.credits) || item.credits <= 0 ||
      !Number.isSafeInteger(item.priceRub) || item.priceRub <= 0 ||
      (item.orderId !== undefined && !ORDER_REF.test(item.orderId))) return null;
    return item;
  } catch { return null; }
}

// A concurrent top-up, refund or activation is not a checkout confirmation.
export function validateOrder(order: Checkout, response: PaymentLink | PaymentStatus) {
  if (!response || typeof response.orderId !== 'string' || !ORDER_REF.test(response.orderId) ||
      (order.orderId && order.orderId !== response.orderId) ||
      response.credits !== order.credits || response.priceRub !== order.priceRub ||
      ('packageId' in response && response.packageId !== order.packageId) ||
      ('gift' in response && response.gift !== order.gift)) throw new Error('order_mismatch');
}

// Preserve one admin intent through a lost response and an explicit retry.
// The reason may contain support details, so only its digest belongs in storage.
export async function grantIntent(admin: number, user: number, credits: number, reason: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(reason.trim()));
  const slot = `labframe.grant:${admin}:${user}:${credits}:${Array.from(new Uint8Array(digest)).join('.')}`;
  const key = read(slot) || newRequestKey();
  write(slot, key);
  return { key, complete: () => write(slot, '') };
}
