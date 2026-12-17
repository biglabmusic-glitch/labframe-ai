// Реферальные хелперы. Чистые функции (без БД) тестируются в referral_test.ts.
import { db } from './db.ts';

// Безопасный алфавит без похожих символов (0/O, 1/I/L).
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** Приводим код к каноничному виду: upper-case, только [A-Z0-9-]. */
export function normalizeCode(raw: string): string {
  return (raw ?? '').toUpperCase().replace(/[^A-Z0-9-]/g, '');
}

/** start_param приходит как 'ref_<CODE>'. Возвращаем нормализованный код или ''. */
export function parseStartParam(sp: string | undefined | null): string {
  if (!sp) return '';
  if (!sp.startsWith('ref_')) return '';
  return normalizeCode(sp.slice('ref_'.length));
}

/** Генерим код формата ZUB-XXXX (4 символа из безопасного алфавита). */
export function generateRefCode(): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  let s = '';
  for (const b of bytes) s += ALPHABET[b % ALPHABET.length];
  return `ZUB-${s}`;
}

/** Гарантирует наличие ref_code у юзера. Возвращает код. */
export async function ensureRefCode(userId: number): Promise<string> {
  const { data } = await db.from('users').select('ref_code').eq('id', userId).maybeSingle();
  if (data?.ref_code) return data.ref_code;

  // До 5 попыток на случай коллизии unique-индекса.
  for (let i = 0; i < 5; i++) {
    const code = generateRefCode();
    const { error } = await db.from('users').update({ ref_code: code }).eq('id', userId);
    if (!error) return code;
  }
  throw new Error('ensureRefCode: too many collisions');
}

function envInt(name: string, def: number): number {
  const v = Number(Deno.env.get(name));
  return Number.isFinite(v) && v > 0 ? v : def;
}

export interface ApplyResult {
  ok: boolean;
  already?: boolean;
  reason?: string;
}

/**
 * Привязывает referee к коду. Все анти-абьюз правила здесь.
 * Мягкие отказы (ok:false, reason) — не ошибки сервера.
 */
export async function applyReferral(refereeId: number, rawCode: string): Promise<ApplyResult> {
  const code = normalizeCode(rawCode);
  if (!code) return { ok: false, reason: 'empty_code' };

  const { data, error } = await db.rpc('bind_referral_once', {
    p_referee_id: refereeId,
    p_code: code,
    p_window_days: Math.floor(envInt('REFERRAL_NEW_USER_WINDOW_DAYS', 30)),
  });
  if (error || typeof data?.ok !== 'boolean') return { ok: false, reason: 'insert_failed' };
  return data;
}

// Both bonuses are granted by settle_payment, in the same transaction as the payment.
export function referralBonuses() {
  return {
    referrer: Math.floor(envInt('REFERRER_BONUS', 10)),
    referee: Math.floor(envInt('REFEREE_BONUS', 5)),
  };
}

/** Сводка по рефералам юзера — для /me. */
export async function referralStats(userId: number): Promise<{
  referralsCount: number;
  referralsPaid: number;
}> {
  const { count: total } = await db
    .from('referrals')
    .select('id', { count: 'exact', head: true })
    .eq('referrer_id', userId);
  const { count: paid } = await db
    .from('referrals')
    .select('id', { count: 'exact', head: true })
    .eq('referrer_id', userId)
    .eq('status', 'paid');
  return { referralsCount: total ?? 0, referralsPaid: paid ?? 0 };
}
