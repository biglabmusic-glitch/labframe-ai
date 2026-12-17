// POST /admin — единый роутер для админ-действий.
// Доступ только юзерам из env ADMIN_IDS (telegram_id через запятую).
//
// Body: { action: 'stats' | 'users' | 'grant-credits' | 'grants' | 'send-message' | 'ban', ... }
//
// Намеренно одна функция вместо 6 — меньше деплоев, проще поддерживать.
import { authorize, corsPreflight, jsonResponse } from '../_shared/auth.ts';
import { db } from '../_shared/db.ts';
import { sendMessage } from '../_shared/telegram.ts';
import { providerFinance, snapshotProviderBalance } from '../_shared/balance.ts';
import { PaymentLinkError } from '../_shared/payment-link.ts';
import { issuePaymentLink, REQUEST_KEY } from '../_shared/payment-orders.ts';
import { STEP_GOALS, STEP_LABELS, type StepId } from '../_shared/funnel.ts';
import { envAdminIds } from '../_shared/admins.ts';
import { smileAccess } from '../_shared/smile-release.ts';
import { createSmileInvite, listSmileInvites, revokeSmileInvite, SmileInviteError } from '../_shared/smile-invites.ts';
import { resilienceStatus } from '../_shared/resilience-status.ts';

interface AdminBody {
  action:
    | 'stats'
    | 'refresh-provider-balance'
    | 'users'
    | 'grant-credits'
    | 'send-message'
    | 'ban'
    | 'set-admin'
    | 'set-smile-tester'
    | 'create-smile-invite'
    | 'list-smile-invites'
    | 'revoke-smile-invite'
    | 'payment-link'
    | 'payments'
    | 'profile-link'
    | 'grants';
  // зависит от action — валидируем внутри switch
  userId?: number;
  credits?: number;
  /** За что начислили — пишется в журнал. */
  reason?: string;
  requestKey?: string;
  message?: string;
  banned?: boolean;
  isAdmin?: boolean;
  smileTester?: boolean;
  label?: string;
  inviteId?: string;
  packageId?: string;
  search?: string;
  limit?: number;
  offset?: number;
}


// Админ = в env ADMIN_IDS (bootstrap) ИЛИ флаг is_admin в БД (назначенные).
async function isAdmin(telegramId: number): Promise<boolean> {
  const { data, error } = await db.from('users').select('is_admin, banned').eq('id', telegramId).maybeSingle();
  if (error || data?.banned) return false;
  return envAdminIds().includes(telegramId) || data?.is_admin === true;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsPreflight();
  if (req.method !== 'POST') return jsonResponse({ error: 'method' }, { status: 405 });

  const auth = await authorize(req);
  if ('response' in auth) return auth.response;
  const tg = auth.user;

  if (!await isAdmin(tg.id)) {
    return jsonResponse({ error: 'not_admin' }, { status: 403 });
  }

  let body: AdminBody;
  try { body = await req.json(); }
  catch { return jsonResponse({ error: 'bad_json' }, { status: 400 }); }

  switch (body.action) {
    case 'stats': {
      const started = performance.now();
      const stats = await getStats();
      const duration = Math.round(performance.now() - started);
      console.info('admin_stats_ms', duration);
      return jsonResponse(stats, { headers: { 'Server-Timing': `stats;dur=${duration}` } });
    }
    case 'refresh-provider-balance': {
      const snapshot = await snapshotProviderBalance().catch(() => ({ error: 'balance_unavailable' }));
      return jsonResponse(snapshot.error ? { error: snapshot.error } : { ok: true }, { status: snapshot.error ? 503 : 200 });
    }
    case 'users':         return jsonResponse(await listUsers(body.search ?? '', body.limit ?? 50, body.offset ?? 0));
    case 'grant-credits': return handleGrantCredits(body, tg.id);
    case 'grants':        return listGrants(body);
    case 'send-message':  return handleSendMessage(body);
    case 'ban':           return handleBan(body);
    case 'set-admin':     return handleSetAdmin(body, tg.id);
    case 'set-smile-tester': return handleSetSmileTester(body);
    case 'create-smile-invite': return handleSmileInvite(() => createSmileInvite(tg.id, body.label));
    case 'list-smile-invites': return handleSmileInvite(() => listSmileInvites());
    case 'revoke-smile-invite': return handleSmileInvite(() => revokeSmileInvite(body.inviteId));
    case 'payment-link':  return handlePaymentLink(body);
    case 'payments':      return listPayments(body.limit ?? 50);
    case 'profile-link':  return handleProfileLink(body, tg.id);
    default:              return jsonResponse({ error: 'unknown_action' }, { status: 400 });
  }
});

async function handleSmileInvite(action: () => Promise<unknown>): Promise<Response> {
  try {
    return jsonResponse(await action(), { headers: { 'Cache-Control': 'no-store', Pragma: 'no-cache' } });
  } catch (error) {
    return jsonResponse({ error: error instanceof SmileInviteError ? error.code : 'invite_unavailable' }, {
      status: error instanceof SmileInviteError ? error.status : 503,
      headers: { 'Cache-Control': 'no-store', Pragma: 'no-cache' },
    });
  }
}

// Ставка налога на профессиональный доход при расчётах с физлицами.
const NPD_RATE = 0.04;

/**
 * Комиссия из уведомления Продамуса. Числа приходят строками, поле называется
 * по-разному в разных версиях — берём первое подходящее.
 */
function commissionOf(raw: unknown): number {
  if (!raw || typeof raw !== 'object') return 0;
  const obj = raw as Record<string, unknown>;
  for (const key of ['commission_sum', 'commission', 'commissionSum']) {
    const v = obj[key];
    const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 0;
}

// ─── stats ────────────────────────────────────────────────────────────────
async function getStats() {
  // Параллельно для скорости.
  const [
    totalUsers,
    newUsers7d,
    jobs7d,
    jobsDone7d,
    feedbacks,
    tokens7d,
    recentErrors,
    agentFallback7d,
    recentFailures,
    allPayments,
    topUsers,
    byDay,
    doneTotal,
    zeroCredits,
    referredCount,
    referralPaidCount,
    jobUserIds,
    fin7,
    fin30,
    resilience,
    funnel,
  ] = await Promise.all([
    countWhere('users', () => db.from('users').select('id', { count: 'exact', head: true })),
    countWhere('users', () => db.from('users').select('id', { count: 'exact', head: true }).gte('created_at', sinceISO(7))),
    countWhere('jobs',  () => db.from('jobs').select('id',  { count: 'exact', head: true }).gte('created_at', sinceISO(7))),
    countWhere('jobs',  () => db.from('jobs').select('id',  { count: 'exact', head: true }).gte('created_at', sinceISO(7)).eq('status', 'done')),
    db.from('jobs')
      .select('feedback')
      .gte('created_at', sinceISO(30))
      .not('feedback', 'is', null)
      .then((r) => r.data ?? []),
    db.from('ai_calls')
      .select('prompt_tokens, completion_tokens')
      .gte('created_at', sinceISO(7))
      .then((r) => (r.data ?? []).reduce((s, c) => s + (c.prompt_tokens ?? 0) + (c.completion_tokens ?? 0), 0)),
    // Ошибки, которые реально видел клиент. Откат агента на стандартный промт
    // сюда не берём: работа при нём доводится до конца и человек получает
    // картинку, а список из-за таких записей забивался так, что настоящие сбои
    // в нём терялись — восемь строк шума на две значимых.
    db.from('ai_calls')
      .select('provider, error, created_at')
      .eq('ok', false)
      .neq('model', 'fallback')
      .order('created_at', { ascending: false })
      .limit(10)
      .then((r) => r.data ?? []),
    // Сам откат никуда не деваем — показываем числом: если он вдруг случается
    // почти на каждой работе, персонализация фактически не работает.
    countWhere('ai_calls', () => db.from('ai_calls').select('id', { count: 'exact', head: true }).eq('model', 'fallback').gte('created_at', sinceISO(7))),
    // Упавшие работы — с причиной и владельцем, чтобы можно было написать человеку.
    db.from('jobs')
      .select('id, user_id, error_message, created_at')
      .eq('status', 'failed')
      .gte('created_at', sinceISO(7))
      .order('created_at', { ascending: false })
      .limit(10)
      .then((r) => r.data ?? []),
    // Все платежи разом: их пока сотни, агрегировать в SQL смысла нет.
    // Понадобится — заменим на представление с суммами по периодам.
    db.from('payments')
      .select('amount_rub, credits, created_at, user_id, raw')
      .then((r) => r.data ?? []),
    db.from('jobs')
      .select('user_id')
      .gte('created_at', sinceISO(7))
      .then((r) => topN(r.data ?? [], 'user_id', 5)),
    db.from('jobs')
      .select('created_at, status')
      .gte('created_at', sinceISO(14))
      .then((r) => bucketByDay(r.data ?? [])),
    countWhere('jobs', () => db.from('jobs').select('id', { count: 'exact', head: true }).eq('status', 'done')),
    countWhere('users', () => db.from('users').select('id', { count: 'exact', head: true }).eq('credits', 0)),
    countWhere('users', () => db.from('users').select('id', { count: 'exact', head: true }).not('referred_by', 'is', null)),
    countWhere('referrals', () => db.from('referrals').select('id', { count: 'exact', head: true }).eq('status', 'paid')),
    allRows<{ id: string; user_id: number }>((from, to) =>
      db.from('jobs').select('id, user_id').order('id').range(from, to))
      .then((rows) => new Set((rows ?? []).map((row) => row.user_id))),
    providerFinance(7),
    providerFinance(30),
    resilienceStatus(),
    funnelStats(),
  ]);

  // Имена к упавшим работам: по голому id человека не узнать, а без username
  // на странице не зайти к нему в профиль.
  const failedIds = [...new Set(recentFailures.map((f) => f.user_id))];
  const payerIds = [...new Set(allPayments.map((payment) => payment.user_id))];
  const [{ data: failedUsers }, freeDone] = await Promise.all([
    failedIds.length
      ? db.from('users').select('id, username, first_name').in('id', failedIds)
      : Promise.resolve({ data: [] as Array<{ id: number; username: string | null; first_name: string | null }> }),
    payerIds.length > 0
      ? countWhere('jobs', () => db.from('jobs').select('id', { count: 'exact', head: true })
        .eq('status', 'done').not('user_id', 'in', `(${payerIds.join(',')})`))
      : Promise.resolve(doneTotal),
  ]);
  const failedById = new Map((failedUsers ?? []).map((u) => [u.id, u]));
  const failuresWithNames = recentFailures.map((f) => ({
    ...f,
    username:   failedById.get(f.user_id)?.username ?? null,
    first_name: failedById.get(f.user_id)?.first_name ?? null,
  }));

  const liked    = feedbacks.filter((f) => f.feedback === 'liked').length;
  const disliked = feedbacks.filter((f) => f.feedback === 'disliked').length;
  const total    = liked + disliked;

  // Выручка. Считаем здесь, а не в SQL, потому что платежи уже в памяти.
  const sumRub = (rows: Array<{ amount_rub: number | string }>) =>
    rows.reduce((acc, r) => acc + Number(r.amount_rub ?? 0), 0);
  const since = (days: number) => {
    const from = sinceISO(days);
    return allPayments.filter((p) => p.created_at >= from);
  };

  const revenueTotal = sumRub(allPayments);
  const payments30d = since(30);
  const revenue30d = sumRub(payments30d);

  // ─── Себестоимость и настоящая маржа ────────────────────────────────────
  //
  // Считаем арифметикой, а не моделью: в деньгах нужна определённость, а
  // пересказ тех же чисел своими словами её не добавляет.
  //
  // Комиссию Продамус кладёт в уведомление, оно целиком сохранено в payments.raw.
  // Налог — НПД 4%, ставка задана явно: у самозанятого она зависит от того, кто
  // платит, и угадывать её нельзя.
  const commissionTotal = allPayments.reduce(
    (acc, p) => acc + commissionOf(p.raw), 0,
  );
  const taxTotal = revenueTotal * NPD_RATE;

  // Сколько работ довели до результата — по ним и делим расход, чтобы получить
  // себестоимость одной генерации.

  // ─── Воронка ────────────────────────────────────────────────────────────
  //
  // Один счётчик «всего пользователей» ничего не объясняет: важно, где именно
  // люди останавливаются. Шаги: зарегистрировался → сделал первую работу →
  // израсходовал баланс → заплатил.
  const activated = jobUserIds.size;
  const payers = payerIds.length;

  // Opening the dashboard only reads saved measurements. A slow provider must
  // not block the admin; the Money tab has an explicit live-balance refresh.

  return {
    totalUsers,
    resilience,
    newUsers7d,
    jobs7d,
    successRate7d: jobs7d > 0 ? Math.round((jobsDone7d / jobs7d) * 100) : 0,
    likeRate30d: total > 0 ? Math.round((liked / total) * 100) : null,
    tokens7d,
    recentErrors,
    agentFallback7d,
    recentFailures: failuresWithNames,
    topUsers,
    byDay,

    revenueTotal,
    revenue7d:  sumRub(since(7)),
    revenue30d,
    paymentsTotal: allPayments.length,
    payments30d: payments30d.length,
    // Средний чек — по всем платежам за всё время: на малых числах помесячный
    // прыгает так, что смотреть на него бесполезно.
    avgCheck: allPayments.length > 0 ? Math.round(revenueTotal / allPayments.length) : 0,
    creditsSold: allPayments.reduce((acc, p) => acc + Number(p.credits ?? 0), 0),

    // Экономика по провайдеру моделей. Расход и пополнения выведены из истории
    // замеров остатка: провайдер отдаёт только «сколько сейчас».
    providerBalance:  fin30.balance,
    providerCurrency: fin30.currency,
    // Вся сумма на счёте и зарезервированное — чтобы понимать, почему остаток
    // расходится с личным кабинетом провайдера, и когда его сняли.
    providerTotal:    fin30.total,
    providerReserved: fin30.reserved,
    providerMeasuredAt: fin30.measuredAt,
    providerSpent7d:  fin7.spent,
    providerSpent30d: fin30.spent,
    providerToppedUp30d: fin30.toppedUp,
    // Потрачено за всё время — приходит от провайдера, замеры не нужны.
    providerSpentTotal: fin30.spentTotal,
    // Маржа за 30 дней. Пока замеров меньше двух, расход неизвестен, и
    // разность выродилась бы в саму выручку — цифра выглядела бы правдой,
    // не будучи ею. В таком случае честнее не показывать ничего.
    //
    // Расход берём только по моделям: хостинг, комиссия Продамуса и налог
    // сюда не входят, так что это верхняя граница, а не чистая прибыль.
    margin30d: fin30.spent !== null ? revenue30d - fin30.spent : null,
    // Маржа за всё время. Считается сразу: и выручка, и накопленный расход
    // известны без всякой истории замеров.
    marginTotal: fin30.spentTotal !== null ? revenueTotal - fin30.spentTotal : null,

    // Комиссия Продамуса и налог — реальные вычеты, без них «маржа» завышена.
    commissionTotal: Math.round(commissionTotal),
    taxTotal: Math.round(taxTotal),
    // Чистыми: выручка минус модели, комиссия и налог. Хостинг пока бесплатный,
    // появится платный — добавим сюда же.
    netTotal: fin30.spentTotal !== null
      ? Math.round(revenueTotal - fin30.spentTotal - commissionTotal - taxTotal)
      : null,

    // Воронка: где именно теряются люди.
    activated,                              // дошли до первой генерации
    neverGenerated: totalUsers - activated,  // зарегистрировались и пропали
    zeroCredits,                            // упёрлись в нулевой баланс
    payers,                                 // заплатили хоть раз
    referredCount,                          // применили промокод или пришли по ссылке
    referralPaidCount,                      // из них дошли до оплаты

    // Себестоимость одной генерации и доля, сожжённая теми, кто не платил.
    doneTotal,
    freeDone,
    costPerGeneration: fin30.spentTotal !== null && doneTotal > 0
      ? Math.round((fin30.spentTotal / doneTotal) * 100) / 100
      : null,
    freeSpend: fin30.spentTotal !== null && doneTotal > 0
      ? Math.round((fin30.spentTotal / doneTotal) * freeDone)
      : null,
    // По одному-двум замерам расход считать рано: показываем, на чём основано.
    financePoints: fin30.points,
    // Почему остаток не удалось снять. Видно прямо на экране: искать это
    // в логах функции ровно тогда, когда кончаются деньги, — плохая идея.
    providerError: null,

    funnel,
  };
}

// ─── автоворонка ──────────────────────────────────────────────────────────
// Сколько сообщений ушло на каждом шаге и сколько человек после него сделали
// то, ради чего оно писалось. Так видно, какой текст работает, а какой только
// раздражает.

// Сколько ждём действия после сообщения, чтобы засчитать его сообщению.
const FUNNEL_WINDOW_MS: Record<'open' | 'job' | 'payment', number> = {
  open:    3 * 86400_000,
  job:     3 * 86400_000,
  payment: 7 * 86400_000,
};

async function funnelStats() {
  const messages = await allRows((from, to) =>
    db.from('funnel_messages').select('id, user_id, step, status, sent_at').order('id').range(from, to));
  // Таблицы ещё нет — миграция 0023 не накатана. Экран админки не роняем.
  if (messages === null) return null;

  const [blocked, optedOut] = await Promise.all([
    countWhere('users', () => db.from('users').select('id', { count: 'exact', head: true }).not('bot_blocked_at', 'is', null)),
    countWhere('users', () => db.from('users').select('id', { count: 'exact', head: true }).not('funnel_opt_out_at', 'is', null)),
  ]);

  // Всё, что нужно для «сработало»: когда открыл приложение, когда делал
  // работы и когда платил — только по тем, кому писали.
  const ids = [...new Set(messages.map((m) => m.user_id))];
  const opened = new Map<number, number>();
  const jobTimes = new Map<number, number[]>();
  const payTimes = new Map<number, number[]>();
  const push = (map: Map<number, number[]>, id: number, iso: string) => {
    const list = map.get(id) ?? [];
    list.push(Date.parse(iso));
    map.set(id, list);
  };

  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    const [users, jobs, payments] = await Promise.all([
      allRows((from, to) => db.from('users').select('id, consent_at').in('id', chunk).order('id').range(from, to)),
      allRows((from, to) => db.from('jobs').select('id, user_id, created_at').in('user_id', chunk).order('id').range(from, to)),
      allRows((from, to) => db.from('payments').select('order_id, user_id, created_at').in('user_id', chunk).order('order_id').range(from, to)),
    ]);
    for (const u of users ?? []) if (u.consent_at) opened.set(Number(u.id), Date.parse(u.consent_at));
    for (const j of jobs ?? []) push(jobTimes, Number(j.user_id), j.created_at);
    for (const p of payments ?? []) push(payTimes, Number(p.user_id), p.created_at);
  }

  const steps = (Object.keys(STEP_LABELS) as StepId[]).map((step) => {
    const rows = messages.filter((m) => m.step === step);
    const delivered = rows.filter((m) => m.status === 'sent');
    const goal = STEP_GOALS[step];

    let converted: number | null = null;
    if (goal) {
      converted = delivered.filter((m) => {
        const id = Number(m.user_id);
        const from = Date.parse(m.sent_at);
        const to = from + FUNNEL_WINDOW_MS[goal];
        const inWindow = (t: number) => t > from && t <= to;
        if (goal === 'open') return inWindow(opened.get(id) ?? 0);
        const times = (goal === 'job' ? jobTimes : payTimes).get(id) ?? [];
        return times.some(inWindow);
      }).length;
    }

    return {
      step,
      label: STEP_LABELS[step],
      goal,
      sent: delivered.length,
      failed: rows.length - delivered.length,
      converted,
    };
  });

  return { steps, blocked, optedOut };
}

/** Выборка целиком: PostgREST отдаёт не больше 1000 строк за раз. null — запрос не удался. */
// deno-lint-ignore no-explicit-any
async function allRows<T = any>(
  query: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: unknown }>,
): Promise<T[] | null> {
  const all: T[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await query(from, from + 999);
    if (error) return null;
    all.push(...(data ?? []));
    if (!data || data.length < 1000) return all;
  }
}

// ─── payments ─────────────────────────────────────────────────────────────
// История покупок: кто, что и когда купил. Нужна, чтобы разбирать споры
// («я платил, ничего не пришло») и просто видеть, чем берут.
async function listPayments(limit: number) {
  const { data, error } = await db
    .from('payments')
    .select('order_id, user_id, package_id, credits, amount_rub, created_at')
    .order('created_at', { ascending: false })
    .limit(Math.min(Math.max(limit, 1), 200));

  if (error) return jsonResponse({ error: error.message }, { status: 500 });
  const rows = data ?? [];

  // Имена покупателей забираем одним запросом на всю страницу, а не по одному
  // на строку: иначе полсотни лишних круговых поездок до базы.
  const ids = [...new Set(rows.map((r) => r.user_id))];
  const { data: users } = ids.length
    ? await db.from('users').select('id, username, first_name').in('id', ids)
    : { data: [] as Array<{ id: number; username: string | null; first_name: string | null }> };
  const byId = new Map((users ?? []).map((u) => [u.id, u]));

  return jsonResponse({
    payments: rows.map((r) => ({
      orderId:   r.order_id,
      userId:    r.user_id,
      username:  byId.get(r.user_id)?.username ?? null,
      firstName: byId.get(r.user_id)?.first_name ?? null,
      packageId: r.package_id,
      credits:   r.credits,
      amountRub: Number(r.amount_rub),
      createdAt: r.created_at,
    })),
  });
}

async function countWhere(_label: string, run: () => unknown): Promise<number> {
  const r = await run() as { count: number | null };
  return r.count ?? 0;
}

function sinceISO(days: number): string {
  return new Date(Date.now() - days * 86400_000).toISOString();
}

function topN(rows: { user_id: number }[], key: 'user_id', n: number) {
  const counts: Record<number, number> = {};
  for (const r of rows) counts[r[key]] = (counts[r[key]] ?? 0) + 1;
  return Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([uid, c]) => ({ userId: Number(uid), jobs: c }));
}

function bucketByDay(rows: { created_at: string; status: string }[]) {
  const buckets: Record<string, { total: number; done: number }> = {};
  for (const r of rows) {
    const d = r.created_at.slice(0, 10);
    if (!buckets[d]) buckets[d] = { total: 0, done: 0 };
    buckets[d].total++;
    if (r.status === 'done') buckets[d].done++;
  }
  return Object.entries(buckets)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, v]) => ({ day, ...v }));
}

// ─── users list ────────────────────────────────────────────────────────────
// Колонки запрашиваем строкой, чтобы при отсутствии is_admin (миграция 0009
// ещё не применена) откатиться на набор без неё — список не должен пропадать.
const COLS_WITH_ADMIN = 'id, username, first_name, last_name, credits, banned, is_admin, last_seen_at, created_at';
const COLS_WITH_SMILE = `${COLS_WITH_ADMIN}, smile_tester`;
const COLS_NO_ADMIN   = 'id, username, first_name, last_name, credits, banned, last_seen_at, created_at';

// Форма строки одинакова для обоих наборов колонок; is_admin опционален, потому что
// в COLS_NO_ADMIN его нет. Явный тип нужен, чтобы map ниже не получал implicit any.
interface AdminUserRow {
  id: number;
  username: string | null;
  first_name: string | null;
  last_name: string | null;
  credits: number | null;       // остаток генераций (миграция 0016)
  banned: boolean | null;
  is_admin?: boolean | null;
  smile_tester?: boolean | null;
  last_seen_at: string | null;
  created_at: string | null;
}

type UsersQueryResult = { data: AdminUserRow[] | null; error: { message: string } | null };

async function listUsers(search: string, limit: number, offset = 0) {
  const size = Math.min(limit, 200);
  const run = (cols: string) => {
    let q = db
      .from('users')
      // Просим точное число подходящих строк: по нему и понятно, есть ли ещё.
      // Приём «взять на одну строку больше» тут не сработал, а заодно точный
      // счётчик отвечает на вопрос «а сколько их всего» — раньше его не было.
      .select(cols, { count: 'exact' })
      .order('last_seen_at', { ascending: false, nullsFirst: false })
      .range(offset, offset + size - 1);

    if (search) {
      const num = Number(search);
      if (Number.isFinite(num) && /^\d+$/.test(search.trim())) {
        q = q.eq('id', num);
      } else {
        // Сначала вырезаем символы, имеющие смысл в синтаксисе фильтров PostgREST
        // (',' разделяет условия, '()' группируют, '*' — wildcard, '\' — escape) —
        // иначе админ мог бы дописать произвольные фильтры в .or(). Затем экранируем
        // LIKE-wildcards. Для обычных имён/username это поведение не меняет.
        const esc = search
          .replace(/[,()*\\]/g, ' ')
          .replace(/[%_]/g, (m) => '\\' + m);
        // Значения В КАВЫЧКАХ: без них PostgREST разбирает фильтр по запятым и
        // скобкам внутри самого значения, и поиск по имени с кириллицей или
        // пробелом молча не находил ничего.
        q = q.or(
          `username.ilike."%${esc}%",first_name.ilike."%${esc}%",last_name.ilike."%${esc}%"`,
        );
      }
    }
    return q;
  };

  // Приводим к общей форме: select() со строкой колонок не даёт статического типа строки.
  let { data, error, count } = await run(COLS_WITH_SMILE) as unknown as UsersQueryResult & { count: number | null };
  if (error) {
    ({ data, error, count } = await run(COLS_WITH_ADMIN) as unknown as UsersQueryResult & { count: number | null });
  }
  if (error) {
    // Скорее всего нет колонки is_admin — пробуем без неё, чтобы список жил.
    ({ data, error, count } = await run(COLS_NO_ADMIN) as unknown as UsersQueryResult & { count: number | null });
  }
  if (error) return { items: [], error: error.message };

  // Считаем jobs для каждого user-а одним запросом.
  const ids = (data ?? []).map((u) => u.id);
  const counts: Record<number, number> = {};
  if (ids.length) {
    const { data: jobs } = await db.from('jobs').select('user_id').in('user_id', ids);
    for (const j of jobs ?? []) counts[j.user_id] = (counts[j.user_id] ?? 0) + 1;
  }

  const rows = data ?? [];
  const total = count ?? offset + rows.length;
  return {
    total,
    hasMore: offset + rows.length < total,
    items: rows.map((u) => ({
      id:           u.id,
      username:     u.username ?? null,
      firstName:    u.first_name ?? null,
      lastName:     u.last_name ?? null,
      credits:      u.credits ?? 0,
      banned:       u.banned ?? false,
      isAdmin:      u.is_admin ?? false,
      smileTester:  u.smile_tester ?? false,
      envAdmin:     envAdminIds().includes(u.id),
      lastSeenAt:   u.last_seen_at,
      createdAt:    u.created_at,
      jobsTotal:    counts[u.id] ?? 0,
    })),
  };
}

// ─── actions ───────────────────────────────────────────────────────────────

// A lost response can be retried only with the same operation key.
// The ledger row and the balance update commit together.
async function handleGrantCredits(body: AdminBody, adminId: number) {
  if (!body.userId || !Number.isSafeInteger(body.userId) || body.userId < 1 ||
      !body.credits || !Number.isSafeInteger(body.credits) || body.credits < 1 || body.credits > 2147483647 ||
      (body.reason !== undefined && typeof body.reason !== 'string') ||
      typeof body.requestKey !== 'string' || !REQUEST_KEY.test(body.requestKey)) {
    return jsonResponse({ error: 'bad_input' }, { status: 400 });
  }
  const { data, error } = await db.rpc('grant_credits_once', {
    p_admin_id: adminId, p_user_id: body.userId, p_delta: body.credits,
    p_reason: body.reason?.trim().slice(0, 200) || null, p_request_key: body.requestKey,
  });
  if (error || typeof data?.credits !== 'number') {
    const code = error?.message;
    if (code === 'user_not_found') return jsonResponse({ error: code }, { status: 404 });
    if (code === 'idempotency_conflict') return jsonResponse({ error: code }, { status: 409 });
    if (code === 'bad_input') return jsonResponse({ error: code }, { status: 400 });
    return jsonResponse({ error: 'grant_unavailable' }, { status: 503 });
  }
  return jsonResponse({ ok: true, credits: data.credits, duplicate: data.duplicate });
}

/** Последние ручные начисления человеку — для карточки в админке. */
async function listGrants(body: AdminBody) {
  if (!body.userId) return jsonResponse({ error: 'bad_input' }, { status: 400 });
  const { data, error } = await db
    .from('credit_grants')
    .select('delta, reason, admin_id, created_at')
    .eq('user_id', body.userId)
    .order('created_at', { ascending: false })
    .limit(20);
  if (error) return jsonResponse({ error: error.message }, { status: 500 });
  return jsonResponse({
    grants: (data ?? []).map((g) => ({
      delta: g.delta,
      reason: g.reason,
      adminId: g.admin_id,
      createdAt: g.created_at,
    })),
  });
}

async function handleSendMessage(body: AdminBody) {
  if (!body.userId || !body.message?.trim()) {
    return jsonResponse({ error: 'bad_input' }, { status: 400 });
  }
  try {
    await sendMessage(body.userId, body.message.trim());
    return jsonResponse({ ok: true });
  } catch (e) {
    return jsonResponse({ error: e instanceof Error ? e.message : 'send_failed' }, { status: 500 });
  }
}

// Кнопка «Посетить профиль» для человека без username.
//
// С username мини-апп открывает t.me/username сам. Без него остаётся только
// ссылка по id — tg://user?id=… — а её Telegram открывает лишь из кнопки под
// сообщением бота: мини-апп такую ссылку открыть не может. Поэтому бот
// присылает админу эту кнопку в чат.
async function handleProfileLink(body: AdminBody, callerId: number) {
  if (!body.userId) return jsonResponse({ error: 'bad_input' }, { status: 400 });

  const { data: user } = await db
    .from('users').select('id, username, first_name, last_name').eq('id', body.userId).maybeSingle();
  if (!user) return jsonResponse({ error: 'user_not_found' }, { status: 404 });

  const name = [user.first_name, user.last_name].filter(Boolean).join(' ') || 'без имени';
  const title = `${name}${user.username ? ` @${user.username}` : ''} · id ${user.id}`;

  try {
    await sendMessage(callerId, `Профиль: ${title}`, {
      inline: [[{ text: 'Открыть профиль', url: `tg://user?id=${user.id}` }]],
    });
    return jsonResponse({ ok: true, restricted: false });
  } catch (e) {
    // Telegram отказывается ставить такую кнопку, если человек запретил
    // ссылаться на свой аккаунт в настройках приватности. Обойти это нельзя —
    // говорим прямо, чтобы админ не искал ошибку у нас.
    const message = e instanceof Error ? e.message : String(e);
    if (!message.includes(' 400:')) {
      return jsonResponse({ error: message }, { status: 500 });
    }
    console.error('кнопка профиля не прошла:', message);
    try {
      await sendMessage(
        callerId,
        `Профиль: ${title}\n\nОткрыть его по id Telegram не даёт: человек закрыл это ` +
        'в настройках приватности, а username у него нет. Написать ему можно из ' +
        'админки — кнопкой «Отправить сообщение».',
      );
    } catch (e2) {
      return jsonResponse({ error: e2 instanceof Error ? e2.message : 'send_failed' }, { status: 500 });
    }
    return jsonResponse({ ok: true, restricted: true });
  }
}

async function handleBan(body: AdminBody) {
  if (!body.userId || typeof body.banned !== 'boolean') {
    return jsonResponse({ error: 'bad_input' }, { status: 400 });
  }
  const { error } = await db.from('users').update({ banned: body.banned }).eq('id', body.userId);
  if (error) return jsonResponse({ error: error.message }, { status: 500 });
  return jsonResponse({ ok: true });
}

async function handleSetAdmin(body: AdminBody, callerId: number) {
  if (!body.userId || typeof body.isAdmin !== 'boolean') {
    return jsonResponse({ error: 'bad_input' }, { status: 400 });
  }
  // Снять админку с env-админа нельзя: ADMIN_IDS всё равно вернёт ему доступ,
  // так что это была бы вводящая в заблуждение «галочка». Сообщаем явно.
  if (!body.isAdmin && envAdminIds().includes(body.userId)) {
    return jsonResponse({ error: 'env_admin_protected' }, { status: 400 });
  }
  // Защита от случайного саморазжалования (чтобы не выпасть из админки).
  if (!body.isAdmin && body.userId === callerId) {
    return jsonResponse({ error: 'cannot_demote_self' }, { status: 400 });
  }
  const { error } = await db.from('users').update({ is_admin: body.isAdmin }).eq('id', body.userId);
  if (error) return jsonResponse({ error: error.message }, { status: 500 });
  return jsonResponse({ ok: true });
}

async function handleSetSmileTester(body: AdminBody) {
  if (typeof body.userId !== 'number' || !Number.isSafeInteger(body.userId) || body.userId <= 0 ||
      typeof body.smileTester !== 'boolean') {
    return jsonResponse({ error: 'bad_input' }, { status: 400 });
  }
  const { data: user, error: lookupError } = await db.from('users')
    .select('id, banned').eq('id', body.userId).maybeSingle();
  if (lookupError) return jsonResponse({ error: 'tester_update_failed' }, { status: 503 });
  if (!user) return jsonResponse({ error: 'user_not_found' }, { status: 404 });
  if (body.smileTester && user.banned) {
    return jsonResponse({ error: 'user_banned' }, { status: 400 });
  }
  const { data: updated, error } = await db.from('users')
    .update({ smile_tester: body.smileTester }).eq('id', body.userId).select('id').maybeSingle();
  if (error) return jsonResponse({ error: 'tester_update_failed' }, { status: 503 });
  if (!updated) return jsonResponse({ error: 'user_not_found' }, { status: 404 });
  return jsonResponse({ ok: true, smileTester: body.smileTester });
}

// ─── payment-link ─────────────────────────────────────────────────────────
// Ручная выдача ссылки: владелец собирает её на любого юзера и шлёт в чат.
// Обычный покупатель получает такую же ссылку сам, через функцию payment-link —
// сборщик у них общий (_shared/payment-link.ts), чтобы прайс и формат order_id
// не разъехались между двумя входами.
async function handlePaymentLink(body: AdminBody) {
  if (!body.userId) {
    return jsonResponse({ error: 'userId required' }, { status: 400 });
  }

  const { data: user, error } = await db
    .from('users').select('id,username,banned,is_admin,smile_tester').eq('id', body.userId).maybeSingle();
  if (error) return jsonResponse({ error: 'profile_unavailable' }, { status: 503 });
  if (!user) return jsonResponse({ error: 'user_not_found' }, { status: 404 });
  if (user.banned) return jsonResponse({ error: 'banned' }, { status: 403 });

  try {
    const link = await issuePaymentLink(
      body.userId,
      body.packageId ?? '',
      `@${user.username ?? user.id}`,
      false, smileAccess(body.userId, envAdminIds(), user).paid,
    );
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
}
