import type { InlineButton } from './telegram.ts';

// Existing gifts have a six-character suffix. Never repair a malformed
// bearer link by stripping arbitrary characters from it.
export function isGiftCode(value: unknown): value is string {
  return typeof value === 'string' && /^DAR-(?:[A-Z0-9]{6}|[A-Z0-9]{16})$/.test(value);
}

type Gift = { code: string; credits: number };

export function sendGiftLink(buyerId: number, code: string, credits: number): Promise<void> {
  return sendGiftLinks(buyerId, [{ code, credits }]);
}

/** Send only to the purchaser. Never include credentials or API responses in errors. */
export async function sendGiftLinks(buyerId: number, gifts: Gift[], next?: string): Promise<void> {
  const bot = (Deno.env.get('BOT_USERNAME') || 'labframe_ai_bot').trim().replace(/^@/, '');
  const token = Deno.env.get('BOT_TOKEN')?.trim();
  if (!Number.isSafeInteger(buyerId) || buyerId <= 0 || !token || !/^[A-Za-z0-9_]{5,32}$/.test(bot) ||
    !gifts.length || gifts.length > 5 ||
    gifts.some(g => !isGiftCode(g.code) || !Number.isSafeInteger(g.credits) || g.credits <= 0)) {
    throw new Error('gift_delivery_invalid');
  }
  const lines = [
    gifts.length === 1 ? 'Подарок готов 🎁' : 'Ваши неактивированные подарки 🎁',
    'Перешлите ссылку получателю. Генерации получит тот, кто первым активирует подарок в боте.',
  ];
  const buttons: InlineButton[][] = [];
  for (const [i, gift] of gifts.entries()) {
    const link = `https://t.me/${bot}?start=gift_${gift.code}`;
    const n = gifts.length === 1 ? '' : `${i + 1}. `;
    lines.push(`${n}${gift.credits} генераций\n${link}\nКод для команды /gift — ${gift.code}`);
    const share = new URLSearchParams({ url: link, text: `Дарю тебе ${gift.credits} генераций в LabFrame 🎁` });
    buttons.push([{ text: `${n}Отправить подарок · ${gift.credits}`, url: `https://t.me/share/url?${share}` }]);
  }
  lines.push('Подарок бессрочный. Найти неактивированные подарки можно по команде /gifts.');
  if (next) buttons.push([{ text: 'Ещё подарки', callback_data: `gifts:${next}` }]);
  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(8_000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: buyerId,
      text: lines.join('\n\n'),
      link_preview_options: { is_disabled: true },
      allow_paid_broadcast: false,
      reply_markup: { inline_keyboard: buttons },
    }),
  }).catch(() => null);
  const body = await res?.json().catch(() => null);
  if (!res?.ok || body?.ok !== true) throw new Error('gift_delivery_unconfirmed');
}
