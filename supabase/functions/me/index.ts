// GET /me — вернёт профиль текущего пользователя (по Telegram initData)
// и upsert его в таблицу users при первом запросе.
// Бренд возвращается в camelCase (фронт не должен заниматься маппингом),
// логотип — как подписанный URL из bucket 'brand' (TTL сутки).
import { authorize, corsPreflight, jsonResponse } from '../_shared/auth.ts';
import { db } from '../_shared/db.ts';
import { signUrl } from '../_shared/storage.ts';
import { ensureRefCode, referralStats } from '../_shared/referral.ts';
import { redeemSmileInvite } from '../_shared/smile-invites.ts';
import { SMILE_GENERATION_COST, smileAccess } from '../_shared/smile-release.ts';
import { smileGiftState } from '../_shared/smile-gift.ts';
import { envAdminIds } from '../_shared/admins.ts';

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsPreflight();

  const auth = await authorize(req);
  if ('response' in auth) return auth.response;
  const tg = auth.user;

  // upsert user
  const { error: upsertError } = await db.from('users').upsert(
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
  if (upsertError) {
    return jsonResponse({ error: 'user_unavailable' }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
  }

  // authorize() has verified the signature over this exact initData string.
  // Never grant access from initDataUnsafe, a URL query or a client-provided body.
  const startParam = new URLSearchParams(req.headers.get('x-telegram-initdata') ?? '').get('start_param') ?? '';
  const smileInviteStatus = startParam.startsWith('smile_')
    ? (await redeemSmileInvite(startParam, tg.id)).status
    : undefined;

  // ADMIN_IDS — «супер-админ bootstrap»: такие id всегда админы. Синхронизируем
  // флаг в БД, чтобы админы реально отражались в Supabase (а не только в env).
  // Никогда не сбрасываем is_admin в false отсюда — снятие только через /admin.
  const adminIds = envAdminIds();
  const envIsAdmin = adminIds.includes(tg.id);

  // Эти запросы друг от друга не зависят — отправляем разом. По очереди это
  // четыре круга до базы, и на холодном старте функции они складывались в
  // заметную паузу: пользователь всё это время смотрел на пустой баланс.
  const [{ data: user }, { data: brand }, refStats, gift] = await Promise.all([
    db.from('users').select('*').eq('id', tg.id).single(),
    db.from('brand').select('*').eq('user_id', tg.id).maybeSingle(),
    // Таблиц рефералов может не быть до миграции — /me из-за этого не валим.
    referralStats(tg.id).catch(() => ({ referralsCount: 0, referralsPaid: 0 })),
    smileGiftState(tg.id),
    // Синхронизация флага админа в БД. Результат не читаем: ниже isAdmin всё
    // равно считается с учётом envIsAdmin, так что гонка с select безопасна.
    // Колонки is_admin могло ещё не быть — глушим ошибку.
    envIsAdmin
      ? db.from('users').update({ is_admin: true }).eq('id', tg.id).then(() => {}, () => {})
      : Promise.resolve(),
  ]);

  // Реф-код генерим только при первом заходе, поэтому он вне общей пачки:
  // обычно его уже видно в user и лишний запрос не нужен.
  let refCode = user?.ref_code as string | undefined;
  try {
    if (!refCode) refCode = await ensureRefCode(tg.id);
  } catch { /* не валим /me из-за реф-кода */ }

  // Маппим бренд в camelCase + подписываем логотип (если есть).
  let brandOut: Record<string, unknown> | null = null;
  if (brand) {
    let logoUrl: string | undefined;
    if (brand.logo_path) {
      try {
        logoUrl = await signUrl('brand', brand.logo_path, 60 * 60 * 24);
      } catch {
        // если лого пропал из storage — просто не возвращаем url, бренд остальной не теряем
      }
    }
    brandOut = {
      masterName:    brand.master_name ?? undefined,
      labName:       brand.lab_name ?? undefined,
      defaultStyle:  brand.default_style ?? undefined,
      logoPlacement: brand.logo_placement ?? 'bottom-right',
      hashtags:      brand.hashtags ?? [],
      logoUrl,
      logoFileName:  brand.logo_path ? brand.logo_path.split('/').pop() : undefined,
      fontId:        brand.font_id ?? undefined,
    };
  }

  // isAdmin = флаг из БД (назначаемые админы) ИЛИ env ADMIN_IDS (bootstrap).
  // Фронт показывает админ-плашку по этому флагу.
  const isAdmin = Boolean(user?.is_admin) || envIsAdmin;
  const smile = smileAccess(tg.id, adminIds, user);

  return jsonResponse({
    user: user ? {
      telegramId: user.id,
      username:   user.username ?? undefined,
      firstName:  user.first_name ?? undefined,
      lastName:   user.last_name ?? undefined,
      photoUrl:   user.photo_url ?? undefined,
      credits:    user.credits ?? 0,
      isAdmin,
      canSmilePreview: smile.allowed,
      ...(smile.paid ? { smileGenerationCost: SMILE_GENERATION_COST, smileGiftAvailable: gift !== 'charged' } : {}),
      smileProvider: Deno.env.get('SMILE_PROVIDER')==='fal'?'fal':'polza',
      smileInviteStatus,
      // Согласие на обработку персональных данных: фронт по нему решает,
      // показывать ли экран согласия при входе.
      consentAt:      user.consent_at ?? null,
      consentVersion: user.consent_version ?? null,
      refCode:        refCode ?? null,
      referralsCount: refStats.referralsCount,
      referralsPaid:  refStats.referralsPaid,
    } : null,
    brand: brandOut,
  }, { headers: { 'Cache-Control': 'no-store' } });
});
