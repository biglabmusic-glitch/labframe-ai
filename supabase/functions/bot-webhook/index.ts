// POST /bot-webhook — личный чат Telegram, пакеты, подарки и поддержка.
//
// Покупка идёт БЕЗ ввода команд. Пакеты живут в постоянной клавиатуре над полем
// ввода: она не исчезает после нажатия, поэтому человек один раз её получает и
// дальше всегда покупает в одно касание. Команды (/kupit и синонимы) оставлены
// как запасной вход — например, если пользователь клавиатуру свернул.
//
// Telegram считает апдейт доставленным по коду 2xx и повторяет при ошибке,
// поэтому наружу почти всегда отдаём 200: повтор всё равно не починит ни
// незаданный секрет, ни отвалившийся sendMessage, а очередь засорит.
import { db } from '../_shared/db.ts';
import { PACKAGES, type CreditPackage } from '../_shared/packages.ts';
import { isGiftCode, sendGiftLinks } from '../_shared/gift-message.ts';
import { PaymentLinkError } from '../_shared/payment-link.ts';
import { issuePaymentLink } from '../_shared/payment-orders.ts';
import { envAdminIds } from '../_shared/admins.ts';
import { smileAccess, smilePublicReleaseEnabled } from '../_shared/smile-release.ts';
import { smileGiftState } from '../_shared/smile-gift.ts';
import { replyWithSmileInfo, requestedSmileInfo, SMILE_INFO_BUTTON } from './smile-info.ts';
import { applyReferral, parseStartParam } from '../_shared/referral.ts';
import { CALLBACK_PACKAGES, CALLBACK_STOP, communityLinks } from '../_shared/funnel.ts';
import { supportButton, supportUrl } from '../_shared/support.ts';
import { answerCallbackQuery, sendMessage, type InlineButton, type Markup } from '../_shared/telegram.ts';

/** Кнопка под сообщением, открывающая мини-апп с авторизацией. */
function openAppButton(text = 'Открыть LabFrame'): InlineButton {
  return { text, web_app: { url: Deno.env.get('WEBAPP_URL') ?? 'https://labframe-ai.vercel.app/' } };
}

const WELCOME_BODY =
  'LabFrame превращает фото зубной работы в готовый пост для соцсетей: ' +
  'чистый фон, логотип лаборатории и подпись с хэштегами. На всё уходит минута.\n\n' +
  'Первые генерации — бесплатно. Нажмите кнопку ниже и загрузите работу 👇';

const WELCOME_TEXT = `Здравствуйте! ${WELCOME_BODY}`;

// Старые сообщения с inline-кнопками остаются в чатах у тех, кто уже жал их
// до перехода на постоянную клавиатуру. Обработчик колбэков держим ради них.
const CALLBACK_PREFIX = 'buy:';

// Команды-синонимы. В меню BotFather регистрируется только латиница, поэтому
// основная — /kupit, с описанием «Купить генерации» по-русски.
const MENU_COMMANDS = ['/start', '/kupit', '/купить', '/buy'];

// Команды поддержки — на случай, если человек ищет её не кнопкой, а набором.
const SUPPORT_COMMANDS = ['/support', '/paysupport', '/помощь', '/help'];

/**
 * Подпись кнопки пакета. Одна функция и для сборки клавиатуры, и для разбора
 * нажатия — иначе подпись и разбор разъедутся при первой же правке текста.
 */
function packageLabel(p: CreditPackage): string {
  return `${p.credits} за ${p.priceRub} ₽`;
}

/** Пробелы и регистр Telegram не меняет, но пользователь может переслать текст. */
function normalize(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, ' ');
}

function packageByLabel(text: string): CreditPackage | undefined {
  const t = normalize(text);
  return PACKAGES.find((p) => normalize(packageLabel(p)) === t);
}

// Кнопка, раскрывающая пакеты. Отдельной строкой над ними: пока человек не
// собрался покупать, три цены в клавиатуре только занимают экран.
const PAY_BUTTON = '💳 Оплатить генерации';
const GIFT_BUTTON = '🎁 Подарить';
const SUPPORT_BUTTON = '🆘 Поддержка';

const PICK_TEXT =
  'Выберите пакет — кнопки ниже.\n\n' +
  'Генерации не сгорают. Обычная работа стоит 1, с декором — 3.';

const GIFT_PICK_TEXT =
  'Какой пакет дарим? Кнопки ниже.\n\n' +
  'После оплаты пришлю ссылку — перешлите её тому, кому дарите. ' +
  'Подарок бессрочный. Если потеряете ссылку, отправьте /gifts.';

// Подпись кнопки подарочного пакета: та же цена, но с подарком впереди, чтобы
// нажатие нельзя было спутать с обычной покупкой.
function giftLabel(p: CreditPackage): string {
  return `🎁 ${packageLabel(p)}`;
}

function giftPackageByLabel(text: string): CreditPackage | undefined {
  const t = normalize(text);
  return PACKAGES.find((p) => normalize(giftLabel(p)) === t);
}

// Кнопки запуска мини-аппа в этой клавиатуре БЫТЬ НЕ ДОЛЖНО.
//
// Мини-апп, открытый кнопкой обычной клавиатуры, работает по другому протоколу:
// он не получает подписанных данных о пользователе и не может доказать, кто его
// открыл. Авторизация падает, баланс приходит нулём, и человек видит «генерации
// закончились» при полном счёте.
//
// Приложение открывается синей кнопкой меню чата — она рядом с полем ввода,
// видна всегда и запускается правильным способом. Дублировать её здесь незачем.
// Под сообщениями — другое дело: inline-кнопка web_app авторизацию передаёт.

/** Клавиатура оплаты: кнопка «Оплатить» и строка пакетов. */
function buyKeyboard(): Markup {
  return {
    keyboard: [
      [PAY_BUTTON, GIFT_BUTTON, ...(supportUrl() ? [SUPPORT_BUTTON] : [])],
      PACKAGES.map(packageLabel),
      ...(smilePublicReleaseEnabled() ? [[SMILE_INFO_BUTTON]] : []),
    ],
  };
}

/** Та же клавиатура, но нижняя строка — подарочные пакеты. */
function giftKeyboard(): Markup {
  return {
    keyboard: [
      [PAY_BUTTON, GIFT_BUTTON, ...(supportUrl() ? [SUPPORT_BUTTON] : [])],
      PACKAGES.map(giftLabel),
      ...(smilePublicReleaseEnabled() ? [[SMILE_INFO_BUTTON]] : []),
    ],
  };
}

interface TgFrom {
  id: number;
  username?: string;
  first_name?: string;
  last_name?: string;
  language_code?: string;
}

interface Update {
  update_id?: number;
  message?: {
    text?: string;
    chat?: { id: number; type?: string };
    from?: TgFrom;
    photo?: unknown[];
    document?: unknown;
  };
  callback_query?: { id: string; data?: string; from?: TgFrom; message?: { chat?: { id: number; type?: string } } };
  /** Человек заблокировал бота (kicked) или разблокировал (member). */
  my_chat_member?: {
    chat?: { id: number; type?: string };
    new_chat_member?: { status?: string };
  };
}

// The buyer is part of the DB key. Preserve Telegram's update ID across
// webhook redelivery, with a separate namespace from random WebApp keys.
function paymentKey(updateId?: number): string | undefined {
  if (updateId === undefined || !Number.isSafeInteger(updateId) || updateId < 0) return undefined;
  const hex = updateId.toString(16).padStart(16, '0');
  return `7467626f-${hex.slice(0, 4)}-4000-8000-${hex.slice(4)}`;
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return new Response('method', { status: 405 });

  // Единственная защита эндпоинта: секрет, который Telegram шлёт в заголовке.
  // Без него любой желающий слал бы сюда поддельные апдейты и заставлял бота
  // писать в произвольные чаты. Не задан — отказываемся работать совсем.
  const expected = Deno.env.get('TG_WEBHOOK_SECRET') ?? '';
  if (!expected) {
    console.error('TG_WEBHOOK_SECRET не задан — апдейты не принимаем');
    return new Response('not_configured', { status: 500 });
  }
  if (req.headers.get('X-Telegram-Bot-Api-Secret-Token') !== expected) {
    console.error('чужой запрос на bot-webhook: секрет не совпал');
    return new Response('forbidden', { status: 403 });
  }

  let update: Update;
  try {
    update = await req.json();
  } catch {
    return new Response('bad_json', { status: 400 });
  }

  try {
    if (update.callback_query) await onCallback(update.callback_query, paymentKey(update.update_id));
    else if (update.message) await onMessage(update.message, paymentKey(update.update_id));
    else if (update.my_chat_member) await onChatMember(update.my_chat_member);
  } catch {
    // Ошибка Telegram или PostgREST может содержать код подарка или токен.
    console.error('bot_webhook_failed');
  }

  return new Response('ok');
});

async function onMessage(msg: NonNullable<Update['message']>, requestKey?: string) {
  const text = (msg.text ?? '').trim();
  const from = msg.from;
  const chatId = msg.chat?.id;
  if (!from || !Number.isSafeInteger(from.id) || from.id <= 0 ||
    msg.chat?.type !== 'private' || chatId !== from.id) return;

  // Прислали фото работы прямо в чат — частая ошибка новичка. Молчание здесь
  // выглядит как поломка, поэтому показываем, куда его загружать.
  if (!text) {
    if (!(msg.photo || msg.document)) return;
    if (await blocked(from, chatId)) return;
    await sendMessage(
      chatId,
      'Фото работ загружаются в приложении — там же выбирается фон, формат и подпись. ' +
      'Нажмите кнопку ниже 👇',
      { inline: [[openAppButton('Загрузить работу')]] },
    );
    return;
  }

  if (smilePublicReleaseEnabled() && requestedSmileInfo(text, true)) {
    if (await blocked(from, chatId)) return;
    await replyWithSmileInfo(chatId, await smileGiftState(from.id), Deno.env.get('BOT_TOKEN')?.trim() ?? '');
    return;
  }

  // Нажатие кнопки пакета — обычное текстовое сообщение с подписью кнопки.
  // Подарочные проверяем первыми: их подпись содержит обычную целиком.
  const giftPkg = giftPackageByLabel(text);
  if (giftPkg) {
    if (await blocked(from, chatId)) return;
    await sendPaymentLink(from, chatId, giftPkg.id, true, requestKey);
    return;
  }

  const pkg = packageByLabel(text);
  if (pkg) {
    if (await blocked(from, chatId)) return;
    await sendPaymentLink(from, chatId, pkg.id, false, requestKey);
    return;
  }

  // Нажали «Подарить» — раскрываем подарочные пакеты.
  if (normalize(text) === normalize(GIFT_BUTTON)) {
    if (await blocked(from, chatId)) return;
    await sendMessage(chatId, GIFT_PICK_TEXT, giftKeyboard());
    return;
  }

  // Нажали «Оплатить» — раскрываем пакеты прямо в клавиатуре.
  if (normalize(text) === normalize(PAY_BUTTON)) {
    if (await blocked(from, chatId)) return;
    await sendMessage(chatId, PICK_TEXT, buyKeyboard());
    return;
  }

  // Поддерживаем также форму /команда@имя_бота.
  const cmd = normalize(text).split(/[\s@]/)[0];
  const [, payload = '', ...extra] = text.split(/\s+/);

  if (cmd === '/gifts' || (cmd === '/start' && payload === 'gifts')) {
    if (await blocked(from, chatId)) return;
    await listGifts(from.id);
    return;
  }

  if (cmd === '/gift' || (cmd === '/start' && payload.startsWith('gift_'))) {
    if (await blocked(from, chatId)) return;
    const code = cmd === '/gift' ? payload : payload.slice('gift_'.length);
    await claimGift(from, chatId, extra.length ? '' : code);
    return;
  }

  // Поддержка: кнопка клавиатуры или команда.
  if (normalize(text) === normalize(SUPPORT_BUTTON) || SUPPORT_COMMANDS.includes(cmd)) {
    if (await blocked(from, chatId)) return;
    await sendSupport(chatId);
    return;
  }

  if (!MENU_COMMANDS.includes(cmd)) {
    await replyToFreeText(from, chatId);
    return;
  }

  // Переход из мини-аппа с уже выбранным пакетом: t.me/<bot>?start=buy_p50.
  if (cmd === '/start' && payload.startsWith('buy_')) {
    if (await blocked(from, chatId)) return;
    await sendPaymentLink(from, chatId, payload.slice('buy_'.length).toLowerCase(), false, requestKey);
    return;
  }

  // Покупка подарка из мини-аппа. Префикс свой, а не gift_: тем помечена
  // ссылка на активацию, и путать оплату с выдачей генераций нельзя.
  if (cmd === '/start' && payload.startsWith('giftbuy_')) {
    if (await blocked(from, chatId)) return;
    await sendPaymentLink(from, chatId, payload.slice('giftbuy_'.length).toLowerCase(), true, requestKey);
    return;
  }

  // Переход по пригласительной ссылке t.me/<bot>?start=ref_ZUB-XXXX.
  //
  // Мини-апп свои ссылки шлёт через startapp и разбирает сам, но код гуляет и
  // по чатам обычной ссылкой на бота — раньше её было некому прочитать, и
  // приглашение просто терялось. Теперь /start наш, и терять больше нечего.
  if (cmd === '/start' && payload.startsWith('ref_')) {
    if (await blocked(from, chatId)) return;
    const res = await applyReferral(from.id, parseStartParam(payload));
    // По приглашению приходят новички — им нужен не только ответ про бонус,
    // но и объяснение, что это за бот, и кнопка входа.
    await sendMessage(chatId, `${referralReply(res)}\n\n${WELCOME_BODY}`, {
      inline: [[openAppButton()]],
    });
    return;
  }

  if (await blocked(from, chatId)) return;

  // /start — первое, что видит новичок. Раньше здесь было «можно докупить
  // генерации»: человеку, который ещё ничего не пробовал, продавали пакеты.
  // Теперь объясняем, что делает бот, и ведём одной кнопкой в приложение.
  // Клавиатура оплаты появится, когда он сам пойдёт покупать.
  if (cmd === '/start') {
    const support = supportButton('Поддержка');
    await sendMessage(chatId, WELCOME_TEXT, {
      inline: support.length ? [[openAppButton()], support] : [[openAppButton()]],
    });
    return;
  }

  // Команду покупки набирают те, кто уже решился, — им сразу раскрываем пакеты.
  await sendMessage(chatId, PICK_TEXT, buyKeyboard());
}

/** Связь с живым человеком. */
async function sendSupport(chatId: number) {
  const support = supportButton('Написать в поддержку');
  if (support.length) {
    await sendMessage(
      chatId,
      'Поддержка LabFrame — живой человек, не бот.\n\n' +
      'Напишите, что случилось: не пришла картинка, не начислились генерации, ' +
      'вопрос по оплате. Ответим и разберёмся.',
      { inline: [support] },
    );
    return;
  }

  // Адрес поддержки не задан — не отправляем человека в пустоту.
  await sendMessage(
    chatId,
    'Поддержка временно недоступна. Опишите вопрос в нашем канале — ответим там.',
    { inline: [communityButtons()] },
  );
}

/** Кнопка сообщества — там же, куда зовём задавать вопросы. */
function communityButtons(): InlineButton[] {
  const ask = communityLinks({
    webAppUrl: '',
    channelUrl: Deno.env.get('CHANNEL_URL') || undefined,
    chatUrl: Deno.env.get('CHAT_URL') || undefined,
  }).at(-1);
  return ask ? [{ text: ask.label, url: ask.url }] : [];
}

/**
 * Ответ на произвольный текст. Сообщения боту никто не читает, и молчание
 * выглядит как поломка — говорим об этом прямо и показываем, куда идти.
 */
async function replyToFreeText(from: TgFrom, chatId: number) {
  if (await blocked(from, chatId)) return;
  // Спрашивать людям лучше там, где им ответят: в чате, если он отдельный,
  // иначе в канале с обсуждением под постами.
  const ask = communityLinks({
    webAppUrl: '',
    channelUrl: Deno.env.get('CHANNEL_URL') || undefined,
    chatUrl: Deno.env.get('CHAT_URL') || undefined,
  }).at(-1);

  const support = supportButton();
  const buttons: InlineButton[] = [openAppButton()];
  if (ask) buttons.push({ text: ask.label, url: ask.url });

  const where = support.length
    ? 'а с вопросом пишите в поддержку — там живой человек.'
    : ask
      ? `а вопрос можно задать ${ask.where} — там ответят.`
      : '';

  await sendMessage(
    chatId,
    'Я бот и сообщения не читаю 🙂\n\n' +
    (where ? `Работы загружаются в приложении, ${where}` : 'Работы загружаются в приложении — кнопка ниже.'),
    { inline: support.length ? [buttons, support] : [buttons] },
  );
}

/** Заблокировал бота — не пишем ему. Разблокировал — снова можно. */
async function onChatMember(m: NonNullable<Update['my_chat_member']>) {
  const chatId = m.chat?.id;
  const status = m.new_chat_member?.status;
  if (!chatId || m.chat?.type !== 'private') return;

  if (status === 'kicked') {
    await db.from('users').update({ bot_blocked_at: new Date().toISOString() }).eq('id', chatId);
  } else if (status === 'member') {
    await db.from('users').update({ bot_blocked_at: null }).eq('id', chatId);
  }
}

async function onCallback(cq: NonNullable<Update['callback_query']>, requestKey?: string) {
  const from = cq.from;
  const chatId = cq.message?.chat?.id;
  const data = cq.data ?? '';
  if (!from || !Number.isSafeInteger(from.id) || from.id <= 0 ||
    cq.message?.chat?.type !== 'private' || chatId !== from.id) return;

  // «Не присылать советы» под сообщением воронки. Отвечаем всплывашкой,
  // а не новым сообщением: человек как раз просил писать ему поменьше.
  if (data === CALLBACK_STOP) {
    if (from) {
      await db.from('users').update({ funnel_opt_out_at: new Date().toISOString() }).eq('id', from.id);
    }
    await answerCallbackQuery(cq.id, 'Хорошо, больше не пришлю советы');
    return;
  }

  await answerCallbackQuery(cq.id).catch(() => {});
  const next = /^gifts:([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/i.exec(data);
  if (next) {
    if (await blocked(from, chatId)) return;
    await listGifts(from.id, next[1]);
    return;
  }

  // «Выбрать пакет» под сообщением воронки — показываем пакеты и заодно
  // ставим клавиатуру оплаты, чтобы в следующий раз она была под рукой.
  if (data === CALLBACK_PACKAGES) {
    if (await blocked(from, chatId)) return;
    await sendMessage(chatId, PICK_TEXT, buyKeyboard());
    return;
  }

  if (!data.startsWith(CALLBACK_PREFIX)) return;
  if (await blocked(from, chatId)) return;

  await sendPaymentLink(from, chatId, data.slice(CALLBACK_PREFIX.length), false, requestKey);
}

/** Человеческий ответ на попытку применить приглашение. */
function referralReply(res: { ok: boolean; already?: boolean; reason?: string }): string {
  if (res.already) return 'Приглашение уже применено. Бонус придёт после первой оплаты.';
  if (res.ok) return 'Приглашение принято. После первой оплаты вам и пригласившему начислим бонусные генерации.';

  switch (res.reason) {
    case 'self':         return 'Нельзя пригласить самого себя.';
    case 'bad_code':     return 'Такого промокода нет — проверьте ссылку.';
    case 'already_paid': return 'Приглашение доступно только до первой оплаты.';
    case 'too_old':      return 'Приглашение доступно только новым пользователям.';
    default:             return 'Не получилось применить приглашение. Попробуйте позже.';
  }
}

/** Собирает ссылку и отправляет её кнопкой «Оплатить». */
async function sendPaymentLink(from: TgFrom, chatId: number, packageId: string, gift: boolean, requestKey?: string) {
  try {
    const { data: buyer, error } = await db.from('users').select('banned,is_admin,smile_tester').eq('id', from.id).maybeSingle();
    if (error || buyer?.banned !== false) {
      await sendMessage(chatId, 'Сейчас не удалось подтвердить доступ к оплате. Попробуйте позже или напишите /support.');
      return;
    }
    const link = await issuePaymentLink(from.id, packageId, `@${from.username ?? from.id}`, gift,
      smileAccess(from.id, envAdminIds(), buyer).paid, requestKey);
    if (!link.url) {
      await sendMessage(chatId, link.review
        ? 'Платёж проверяется. Не оплачивайте заказ повторно. Если нужна помощь, напишите /support.'
        : gift ? 'Подарок уже оплачен. Получить неактивированные ссылки можно командой /gifts.'
        : 'Этот заказ уже оплачен. Проверьте баланс в приложении.');
      return;
    }

    await sendMessage(
      chatId,
      gift
        ? `Подарок: ${link.credits} генераций за ${link.priceRub} ₽.\n\n` +
          'Нажмите кнопку ниже — откроется страница оплаты. Сразу после оплаты ' +
          'пришлю ссылку для получателя. Восстановить её можно командой /gifts.'
        : `Пакет: ${link.credits} генераций за ${link.priceRub} ₽.\n\n` +
          'Нажмите кнопку ниже — откроется страница оплаты. ' +
          'Генерации зачислятся автоматически сразу после оплаты.',
      { inline: [[{ text: `Оплатить ${link.priceRub} ₽`, url: link.url }]] },
    );
  } catch (e) {
    if (e instanceof PaymentLinkError) {
      if (e.code === 'not_configured') {
        console.error('PRODAMUS_FORM_URL не задан — продать не можем');
      }
      await sendMessage(
        chatId,
        e.code === 'unknown_package'
          ? 'Такого пакета нет — выберите кнопкой ниже.'
          : 'Оплата временно недоступна. Попробуйте позже или напишите /support.',
        gift ? giftKeyboard() : buyKeyboard(),
      );
      return;
    }
    console.error('payment_link_unavailable');
    await sendMessage(chatId, 'Не удалось открыть оплату. Если вы уже заплатили, не платите ещё раз. Напишите /support.');
  }
}

/**
 * Заводит юзера в БД (чтобы было кому начислять, когда придёт оплата)
 * и отсекает забаненных: иначе он оплатит, кредиты начислятся, а потратить
 * их он не сможет — и деньги придётся возвращать.
 */
async function blocked(from: TgFrom, chatId: number): Promise<boolean> {
  const { data, error } = await db.from('users').upsert(
    {
      id: from.id,
      username:      from.username      ?? null,
      first_name:    from.first_name    ?? null,
      last_name:     from.last_name     ?? null,
      language_code: from.language_code ?? 'ru',
      last_seen_at:  new Date().toISOString(),
      // Написал сам — значит, снова доступен, даже если раньше блокировал.
      bot_blocked_at: null,
    },
    { onConflict: 'id', ignoreDuplicates: false },
  ).select('banned').single();
  if (error || typeof data?.banned !== 'boolean') {
    console.error('bot_profile_unavailable');
    await sendMessage(chatId, 'Не удалось проверить аккаунт. Повторите запрос через минуту.');
    return true;
  }
  if (data.banned) {
    const support = supportButton();
    await sendMessage(chatId, 'Доступ к этому аккаунту ограничен.', support.length ? { inline: [support] } : undefined);
    return true;
  }
  return false;
}

// UUID pagination keeps later pages reachable even if an earlier gift is
// claimed. The cursor is only a position, never proof of purchase.
async function listGifts(buyerId: number, after?: string) {
  const limit = 5;
  let query = db.from('gifts').select('id,buyer_id,claimed_at,claimed_by,code,credits')
    .eq('buyer_id', buyerId).is('claimed_at', null).is('claimed_by', null)
    .order('id').limit(limit + 1);
  if (after) query = query.gt('id', after);
  const { data, error } = await query;
  if (error || !Array.isArray(data) ||
    data.some(g => g.buyer_id !== buyerId || g.claimed_at !== null || g.claimed_by !== null)) {
    console.error('gift_list_unavailable');
    await sendMessage(buyerId, 'Не удалось проверить подарки. Повторите /gifts через минуту.');
    return;
  }
  if (!data.length) {
    await sendMessage(buyerId, after
      ? 'Больше подарков нет. Обновить список можно командой /gifts.'
      : 'Пока нет неактивированных подарков. Если вы только что оплатили подарок, повторите /gifts через минуту. Если он не появится, напишите /support.');
    return;
  }
  try {
    await sendGiftLinks(buyerId, data.slice(0, limit), data.length > limit ? data[limit - 1].id : undefined);
  } catch {
    console.error('gift_redelivery_unconfirmed');
    await sendMessage(buyerId, 'Подарки сохранены. Если ссылки не пришли, повторите /gifts через минуту.');
  }
}

/**
 * Активация подарка по коду из ссылки.
 *
 * Весь замок — в claim_gift: обновление строки проходит, только пока подарок
 * никем не взят. Двое, открывшие ссылку одновременно, не получат генерации
 * дважды, а второму честно скажем, что подарок уже забрали.
 */
async function claimGift(from: TgFrom, chatId: number, rawCode: string) {
  const code = rawCode.trim().toUpperCase();
  if (!isGiftCode(code)) {
    await sendMessage(chatId, 'Проверьте код подарка. Откройте ссылку целиком или отправьте /gift и код через пробел.', {
      inline: [[openAppButton()]],
    });
    return;
  }

  const params = { p_code: code, p_user_id: from.id };
  const { data, error } = await db.rpc('claim_gift', params);
  if (error) {
    console.error('gift_claim_unconfirmed');
    await sendMessage(chatId, 'Не удалось подтвердить активацию. Откройте ту же ссылку через минуту. Повторного начисления не будет.');
    return;
  }

  const gift = Array.isArray(data) ? data[0] : data;
  if (!gift) {
    // This also recovers an ambiguous response if the first claim committed
    // but the network failed before the recipient saw the confirmation.
    const result = await db.rpc('gift_claimed_by_me', params);
    if (result.error || typeof result.data !== 'boolean') {
      console.error('gift_status_unavailable');
      await sendMessage(chatId, 'Не удалось проверить активацию. Откройте ту же ссылку через минуту.');
      return;
    }
    await sendMessage(
      chatId,
      result.data
        ? 'Вы уже активировали этот подарок. Генерации были зачислены на ваш баланс.'
        : 'Код не найден или подарок уже активирован. Если это ошибка, напишите в поддержку.',
      { inline: [[openAppButton()], ...(supportButton().length ? [supportButton()] : [])] },
    );
    return;
  }

  if (!Number.isSafeInteger(gift.buyer_id) || gift.buyer_id <= 0 ||
    !Number.isSafeInteger(gift.credits) || gift.credits <= 0) {
    console.error('gift_claim_invalid_response');
    await sendMessage(chatId, 'Проверьте баланс в приложении или откройте ссылку ещё раз.');
    return;
  }

  const { data: me } = await db.from('users').select('credits').eq('id', from.id).maybeSingle();

  await sendMessage(
    chatId,
    `Подарок ваш 🎁\n\nНа баланс зачислено ${gift.credits} генераций.` +
    (typeof me?.credits === 'number' ? ` Всего теперь ${me.credits}.` : '') +
    `\n\n${WELCOME_BODY}`,
    { inline: [[openAppButton('Открыть и попробовать')]] },
  ).catch(() => console.error('gift_confirmation_unconfirmed'));

  // Дарителю — что подарок дошёл. Без имени получателя: человек мог переслать
  // ссылку кому угодно, и раскрывать, кто именно её открыл, мы не вправе.
  try {
    await sendMessage(
      Number(gift.buyer_id),
      `Ваш подарок забрали 🎁\n\n${gift.credits} генераций ушли адресату. Спасибо, что делитесь LabFrame.`,
    );
  } catch {
    console.error('gift_buyer_notice_unconfirmed');
  }
}
