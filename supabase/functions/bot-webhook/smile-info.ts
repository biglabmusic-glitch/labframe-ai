export const SMILE_INFO_BUTTON = '🦷 О примерке улыбки';
export const SMILE_APP_URL = 'https://t.me/labframe_ai_bot/app?startapp=try_smile';

export function requestedSmileInfo(text: string, ownPrivateChat: boolean): boolean {
  if (!ownPrivateChat) return false;
  return text === SMILE_INFO_BUTTON ||
    /^\/(?:smile(?:@labframe_ai_bot)?|start(?:@labframe_ai_bot)?\s+smile_info)$/i.test(text);
}

// Only fixed text is formatted as Telegram HTML. Never insert profile or chat text.
export const WELCOME_INFO = `<b>«А как будет выглядеть моя улыбка?»</b>

Теперь вы можете показать это пациенту прямо на консультации 🦷

Сделайте фото улыбки в LabFrame, выберите форму и оттенок зубов. Через пару минут покажите на экране «до» и «после». Вместе с пациентом обсудите, что ему нравится и что он хотел бы изменить, ещё до начала работы.

<b>🎁 Первую примерку дарим. Пополнять баланс не нужно.</b>

Каждая следующая примерка — 3 генерации LabFrame. Результат можно сохранить и отправить пациенту.

Примерка — визуализация, результат лечения может отличаться. Для работы с фото пациента нужно его письменное согласие на обработку и передачу фрагмента улыбки внешнему AI за рубежом.`;

export async function replyWithSmileInfo(
  chatId: number,
  gift: 'available' | 'charged' | 'reserved' | 'unavailable',
  token: string,
  transport: typeof fetch = fetch,
) {
  if (!Number.isSafeInteger(chatId) || chatId <= 0 || !token) throw new Error('invalid_recipient');
  const text = gift === 'available' ? WELCOME_INFO
    : gift === 'reserved' ? 'Ваша бесплатная примерка уже обрабатывается. В приложении можно проверить её статус.'
    : gift === 'charged' ? 'Бесплатная примерка уже использована. Каждая следующая стоит 3 генерации LabFrame.'
    : 'Уточнить доступность бесплатной примерки пока не удалось. Проверьте стоимость в приложении перед запуском.';
  const button = gift === 'available' ? 'Примерить улыбку бесплатно' : 'Открыть примерку';
  const response = await transport('https://api.telegram.org/bot' + token + '/sendMessage', {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId, text, parse_mode: 'HTML', allow_paid_broadcast: false,
      reply_markup: { inline_keyboard: [[{ text: button, url: SMILE_APP_URL }]] },
    }),
  }).catch(() => null);
  const payload = await response?.json().catch(() => null);
  if (!response?.ok || !payload?.ok) throw new Error('smile_info_delivery_unconfirmed');
}
