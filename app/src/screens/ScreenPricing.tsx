import { useCallback, useEffect, useRef, useState } from 'react';
import { Screen } from '../components/Screen';
import { ScreenIntro } from '../components/ScreenIntro';
import { IconCheck } from '../components/primitives/icons';
import { useMainButton } from '../telegram/useMainButton';
import { useBackButton } from '../telegram/useBackButton';
import { useRouter } from '../router/Router';
import { WebApp } from '../telegram/webapp';
import { BOT_TG, PACKAGES, pluralGenerations } from '../lib/plans';
import { createPaymentLink, getPaymentStatus, isBackendReady, type PaymentLink, type PaymentStatus } from '../api/client';
import { rememberCheckout, resumeCheckout, validateOrder, type Checkout } from '../lib/checkout';
import { newRequestKey } from '../lib/job-request';
import { PromoCodeField } from '../components/PromoCodeField';
import { useApp } from '../state/AppContext';
import { SUPPORT_URL } from '../constants';
import '../styles/smile-release.css';

const openGifts = () => WebApp.openTelegramLink(`https://t.me/${BOT_TG.replace(/^@/, '')}?start=gifts`);

export function ScreenPricing() {
  const { user } = useApp();
  return <Pricing key={user.telegramId} owner={user.telegramId ?? 0} />;
}

function Pricing({ owner }: { owner: number }) {
  const { back, push } = useRouter();
  const { user, refreshBalance } = useApp();
  const [order, setOrder] = useState(() => resumeCheckout(owner));
  const [selected, setSelected] = useState(order?.packageId ?? 'p50');
  const [gift, setGift] = useState(order?.gift ?? false);
  const [phase, setPhase] = useState<'waiting' | 'review' | 'paid' | 'claimed'>('waiting');
  const [busy, setBusy] = useState<'open' | 'check' | null>(null);
  const [error, setError] = useState('');
  const [balance, setBalance] = useState<'checking' | 'confirmed' | 'stale'>('checking');
  const active = useRef<AbortController | null>(null);
  const smileCost = user.smileGenerationCost;
  const sel = PACKAGES.find(p => p.id === selected)!;
  const canBuy = Boolean(owner && isBackendReady());
  const paid = phase === 'paid' || phase === 'claimed';

  useEffect(() => {
    window.scrollTo({ top: 0, behavior: 'auto' });
    return () => { active.current?.abort(); active.current = null; };
  }, []);

  const reloadBalance = useCallback(() => {
    setBalance('checking');
    void refreshBalance().then(ok => setBalance(ok ? 'confirmed' : 'stale'));
  }, [refreshBalance]);

  // The callback's result controls this order only. Never infer payment from
  // a balance change: other purchases, refunds and gifts can arrive anytime.
  const reconcile = useCallback((intent: Checkout, result: PaymentStatus | PaymentLink) => {
    validateOrder(intent, result);
    if (result.review) {
      setPhase('review');
      return true;
    }
    if (result.paid !== true) return false;
    setPhase(result.giftClaimed ? 'claimed' : 'paid');
    rememberCheckout(owner, null);
    if (!intent.gift) reloadBalance();
    return true;
  }, [owner, reloadBalance]);

  const check = useCallback(async (intent: Checkout, manual = false) => {
    if (!intent.orderId || active.current || document.hidden) return;
    const controller = new AbortController();
    active.current = controller;
    if (manual) setBusy('check');
    try {
      const status = await getPaymentStatus(intent.orderId, controller.signal);
      if (controller.signal.aborted) return;
      if (status.gift !== intent.gift || status.packageId !== intent.packageId ||
          typeof status.paid !== 'boolean') throw new Error('order_mismatch');
      const settled = reconcile(intent, status);
      setError('');
      return settled;
    } catch {
      if (!controller.signal.aborted) setError('Не удалось проверить заказ. Если деньги списаны, не платите повторно.');
    } finally {
      if (active.current === controller) {
        active.current = null;
        setBusy(null);
      }
    }
  }, [reconcile]);

  useEffect(() => {
    if (!order?.orderId || phase !== 'waiting') return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    let generation = 0;
    const poll = async (cycle: number, remaining: number) => {
      if (document.hidden) return;
      const done = await check(order);
      if (!stopped && cycle === generation && !done && remaining > 0) {
        timer = setTimeout(() => void poll(cycle, remaining - 1), 3000);
      }
    };
    const onReturn = () => {
      clearTimeout(timer);
      void poll(++generation, 5);
    };
    onReturn();
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    return () => {
      stopped = true;
      clearTimeout(timer);
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [order, phase, check]);

  async function openCheckout() {
    if (!canBuy || phase !== 'waiting' || active.current) return;
    // An explicit resume after returning from checkout must first check for
    // a late provider notification. Never open a second payment as a fallback.
    if (order?.orderId && (await check(order, true)) !== false) return;
    const intent = order ?? { packageId: selected, gift, credits: sel.count, priceRub: sel.price, requestKey: newRequestKey() };
    const controller = new AbortController();
    active.current = controller;
    setBusy('open');
    setError('');
    rememberCheckout(owner, intent);
    setOrder(intent);
    window.scrollTo({ top: 0, behavior: 'auto' });
    try {
      const link = await createPaymentLink(intent.packageId, intent.gift, intent.requestKey, controller.signal);
      if (controller.signal.aborted) return;
      const settled = reconcile(intent, link);
      const current = { ...intent, orderId: link.orderId };
      if (!settled || link.review) rememberCheckout(owner, current);
      setOrder(current);
      if (!settled) {
        const url = new URL(link.url);
        if (url.protocol !== 'https:' || url.username || url.password) throw new Error('invalid_checkout');
        WebApp.openLink(link.url);
      }
    } catch (e) {
      if (controller.signal.aborted) return;
      const message = e instanceof Error ? e.message : '';
      setError(/^40[13] /.test(message)
        ? 'Оплата недоступна. Откройте приложение заново или напишите в поддержку.'
        : 'Не удалось открыть оплату. Повторная попытка продолжит тот же заказ.');
    } finally {
      if (active.current === controller) {
        active.current = null;
        setBusy(null);
      }
    }
  }

  function choosePackage() {
    active.current?.abort();
    active.current = null;
    rememberCheckout(owner, null);
    setOrder(null);
    setPhase('waiting');
    setError('');
    setBusy(null);
    setBalance('checking');
  }

  useBackButton(back);
  useMainButton({
    text: busy === 'open' ? 'Готовим оплату…' : busy === 'check' ? 'Проверяем оплату…'
      : phase === 'review' ? 'Написать в поддержку'
      : paid ? gift ? 'Мои подарки' : 'Готово'
      : order?.orderId ? 'Проверить оплату'
      : order ? 'Продолжить заказ'
      : !canBuy ? 'Оплата недоступна'
      : gift ? `Подарить ${sel.count} за ${sel.price.toLocaleString('ru-RU')} ₽`
      : `Купить ${sel.count} ${pluralGenerations(sel.count)} · ${sel.price.toLocaleString('ru-RU')} ₽`,
    progress: Boolean(busy),
    enabled: canBuy && !busy,
    onClick: () => {
      if (phase === 'review') WebApp.openTelegramLink(SUPPORT_URL);
      else if (paid) gift ? openGifts() : back();
      else if (order?.orderId) void check(order, true);
      else void openCheckout();
    },
  });

  if (order) {
    const waiting = !paid && phase !== 'review';
    return (
      <Screen>
        <ScreenIntro
          title={phase === 'review' ? 'Платёж на проверке' : paid ? 'Оплата подтверждена'
            : !order.orderId ? busy ? 'Готовим заказ' : 'Заказ не подтверждён' : 'Ожидаем подтверждения'}
          sub={`${gift ? 'В подарок' : 'Себе'} · ${order.credits} ${pluralGenerations(order.credits)} · ${order.priceRub.toLocaleString('ru-RU')} ₽`}
        />
        <section className="smile-package-usage" aria-live="polite">
          {phase === 'review' ? <p>Нужно сверить данные заказа. Не оплачивайте его повторно. Сообщите номер заказа поддержке.</p>
            : paid ? gift ? <p>{phase === 'claimed' ? 'Подарок уже активирован.' : 'Ссылка и код доступны в личном чате с ботом в разделе «Мои подарки».'}</p>
              : <p>Пакет зачислен на ваш баланс. Можно вернуться к работе.</p>
            : order.orderId && <p>После оплаты подтверждение может прийти с задержкой. Если деньги списаны, не оплачивайте заказ повторно.</p>}
          {paid && !gift && <p style={{ marginTop: 10 }}>
            {balance === 'checking' ? 'Уточняем баланс…' : balance === 'stale' ? 'Пока не удалось обновить баланс.'
              : `На балансе ${user.credits} ${pluralGenerations(user.credits)}.`}
          </p>}
          {error && <p role="alert" style={{ marginTop: 10, color: '#F4B19A' }}>{error}</p>}
          {order.orderId && <p style={{ marginTop: 10, overflowWrap: 'anywhere' }}>Заказ {order.orderId}</p>}
          {paid && !gift && balance === 'stale' && <button type="button" className="labframe-terms-link" onClick={reloadBalance}>Обновить баланс</button>}
          {phase === 'review' && <button type="button" className="smile-release-dismiss" disabled={!!busy} onClick={() => void check(order, true)}>Проверить статус</button>}
          {waiting && order.orderId && <button type="button" className="smile-release-dismiss" disabled={!!busy} onClick={() => void openCheckout()}>Открыть тот же заказ</button>}
        </section>
        {waiting && <button type="button" className="labframe-terms-link" onClick={() => WebApp.openTelegramLink(SUPPORT_URL)}>Помощь с оплатой</button>}
        {phase !== 'review' && <button type="button" className="smile-release-dismiss" disabled={!!busy} onClick={choosePackage}>Вернуться к пакетам</button>}
      </Screen>
    );
  }

  return (
    <Screen>
      <ScreenIntro
        title="Пакеты генераций"
        sub={smileCost ? 'Один баланс для фото работ и примерки улыбки. Генерации не сгорают.'
          : 'Платите только за обработки. Пакет не сгорает — тратьте когда удобно.'}
      />

      {smileCost && <section className="smile-package-usage" aria-labelledby="package-usage-heading">
        <h2 id="package-usage-heading">На что хватит генераций</h2>
        {user.smileGiftAvailable && <p>У вас есть 1 бесплатная примерка. Для неё не нужно покупать пакет.</p>}
        <dl>
          <div><dt>Фото работы</dt><dd>1 генерация</dd></div>
          <div><dt>Фото с декором</dt><dd>3 генерации</dd></div>
          <div><dt>{user.smileGiftAvailable ? 'Следующая примерка' : '1 примерка улыбки'}</dt><dd>= {smileCost} {pluralGenerations(smileCost)}</dd></div>
        </dl>
        <p>Например, с баланса в 20 генераций можно сделать 6 примерок и 2 обычных фото работ.</p>
      </section>}
      <button type="button" onClick={() => push('terms')} className="labframe-terms-link">Правила оплаты, списания и возврата</button>

      <div style={{ padding: '0 16px 14px' }}>
        <div
          className="mono"
          style={{ fontSize: 11, color: 'var(--c-on-dark-3)', letterSpacing: 0.4 }}
        >
          НА БАЛАНСЕ: {user.credits} {pluralGenerations(user.credits)}
        </div>
      </div>

      {/* Себе или в подарок — переключатель, а не отдельный экран: пакеты и цены
          те же, меняется только адресат генераций. */}
      <div style={{ padding: '0 16px 14px', display: 'flex', gap: 6 }}>
        {([false, true] as const).map((mode) => (
          <button
            key={String(mode)}
            type="button"
            onClick={() => setGift(mode)}
            style={{
              flex: 1,
              padding: '9px 12px',
              borderRadius: 999,
              fontSize: 12.5,
              fontWeight: 600,
              fontFamily: 'inherit',
              cursor: 'pointer',
              border: gift === mode ? 'none' : '1px solid var(--c-line)',
              background: gift === mode ? 'var(--c-accent)' : 'transparent',
              color: gift === mode ? 'var(--c-ink)' : 'var(--c-on-dark-2)',
            }}
          >
            {mode ? '🎁 В подарок' : 'Себе'}
          </button>
        ))}
      </div>

      {gift && (
        <div
          style={{
            margin: '0 16px 14px',
            padding: 12,
            borderRadius: 14,
            background: 'rgba(147,213,225,0.08)',
            border: '1px solid rgba(147,213,225,0.22)',
            fontSize: 12.5,
            lineHeight: 1.5,
            color: 'var(--c-on-dark-2)',
          }}
        >
          После оплаты перешлите ссылку получателю. Он сможет забрать подарок в боте.
          Срок действия подарка не ограничен.
          <button type="button" className="labframe-terms-link" style={{ marginBottom: 0 }}
            onClick={openGifts}>Мои подарки</button>
        </div>
      )}

      <div style={{ padding: '0 16px 18px', display: 'flex', flexDirection: 'column', gap: 8 }}>
        {PACKAGES.map((p) => {
          const isSelected = p.id === selected;
          return (
            <div
              key={p.id}
              role="button"
              tabIndex={0}
              aria-pressed={isSelected}
              onClick={() => setSelected(p.id)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setSelected(p.id); }
              }}
              style={{
                padding: 18,
                borderRadius: 22,
                background: isSelected ? 'var(--c-accent)' : 'var(--c-card-d)',
                color: isSelected ? 'var(--c-ink)' : 'var(--c-on-dark)',
                border: isSelected ? 'none' : '1px solid var(--c-line)',
                position: 'relative',
                cursor: 'pointer',
              }}
            >
              {p.recommended && !isSelected && (
                <div
                  style={{
                    position: 'absolute',
                    top: 14,
                    right: 14,
                    fontSize: 10,
                    fontWeight: 700,
                    letterSpacing: 0.8,
                    padding: '4px 10px',
                    background: 'rgba(147,213,225,0.18)',
                    color: 'var(--c-accent)',
                    borderRadius: 999,
                  }}
                >
                  ВЫГОДНО
                </div>
              )}
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, marginBottom: 4 }}>
                <div style={{ fontSize: 17, fontWeight: 600, letterSpacing: -0.3 }}>
                  {p.count} {pluralGenerations(p.count)}
                </div>
                <div style={{ fontSize: 11, opacity: 0.65 }}>· {p.perUnit} ₽ за генерацию</div>
              </div>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 4, marginBottom: 12 }}>
                <span style={{ fontSize: 32, fontWeight: 600, letterSpacing: -1.2 }}>
                  {p.price.toLocaleString('ru-RU')}
                </span>
                <span style={{ fontSize: 13, opacity: 0.55 }}>₽</span>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                {p.points.map((pt) => (
                  <div
                    key={pt}
                    style={{ display: 'flex', gap: 8, alignItems: 'flex-start', fontSize: 12.5 }}
                  >
                    <span style={{ marginTop: 2, opacity: 0.75 }}>
                      <IconCheck size={13} />
                    </span>
                    <span style={{ opacity: 0.85 }}>{gift && pt.endsWith('на баланс') ? `${p.count} генераций получателю` : pt}</span>
                  </div>
                ))}
              </div>
              {smileCost && isSelected && <p className="smile-package-rate">
                <strong>До {Math.floor(p.count / smileCost)} примерок</strong> из этого пакета, если тратить его только на улыбки.
              </p>}
            </div>
          );
        })}
      </div>

      {/* Промокод здесь же: момент оплаты — когда бонус мотивирует сильнее всего,
          и при этом первой оплаты ещё не было, значит привязка ещё возможна. */}
      {!gift && <div style={{ padding: '0 16px 18px' }}>
        <PromoCodeField hint="После оплаты вы и пригласивший получите бонусные генерации." />
      </div>}

      <div
        style={{
          padding: '0 16px 24px',
          fontSize: 12,
          color: 'var(--c-on-dark-3)',
          lineHeight: 1.5,
        }}
      >
        {!canBuy
          ? 'Покупка временно недоступна. Напишите нам, если нужны генерации.'
          : gift ? 'После оплаты ссылка и код появятся в разделе «Мои подарки» в боте.'
          : 'После подтверждения оплаты генерации появятся на вашем балансе.'}
      </div>
    </Screen>
  );
}
