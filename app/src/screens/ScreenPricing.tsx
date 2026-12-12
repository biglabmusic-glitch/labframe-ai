import { useEffect, useState } from 'react';
import { Screen } from '../components/Screen';
import { ScreenIntro } from '../components/ScreenIntro';
import { IconCheck } from '../components/primitives/icons';
import { useMainButton } from '../telegram/useMainButton';
import { useBackButton } from '../telegram/useBackButton';
import { useRouter } from '../router/Router';
import { WebApp } from '../telegram/webapp';
import { BOT_TG, PACKAGES, buyLink, giftLink, pluralGenerations } from '../lib/plans';
import { api, createPaymentLink } from '../api/client';
import { PromoCodeField } from '../components/PromoCodeField';
import { useApp } from '../state/AppContext';
import '../styles/smile-release.css';

/**
 * Покупка пакета генераций. Кнопка запрашивает у бэкенда ссылку Продамуса и
 * открывает её сразу — покупателю не нужно никуда переходить. После оплаты
 * вебхук начисляет генерации сам, владелец в сделке не участвует.
 *
 * Про правила Telegram: внутри мини-аппов он разрешает продавать цифровые
 * товары только за Stars, и раньше кнопка уводила в чат с ботом именно поэтому.
 * Прямая ссылка быстрее, но это сознательное отступление от правила. Путь через
 * бота никуда не делся и остаётся запасным — если бэкенд не ответит, уходим туда.
 */
export function ScreenPricing() {
  const [selected, setSelected] = useState<string>('p50');
  const { back, push } = useRouter();
  const { user, setUser } = useApp();
  const smileCost = user.smileGenerationCost;
  const sel = PACKAGES.find((p) => p.id === selected)!;
  const canBuy = BOT_TG !== '';
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [paymentBalance, setPaymentBalance] = useState<number | null>(null);
  // Подарок — тот же пакет и та же оплата, разница только в том, кому достанутся
  // генерации: себе на баланс или в код, который человек перешлёт другому.
  const [gift, setGift] = useState(false);

  useEffect(() => { window.scrollTo({ top: 0, behavior: 'auto' }); }, []);

  useEffect(() => {
    if (!smileCost || paymentBalance === null) return;
    let active = true;
    let latest = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;
    // The checkout can return before the Prodamus notification reaches the server.
    const refresh = async (remaining: number) => {
      clearTimeout(retry);
      if (document.hidden) return;
      const request = ++latest;
      const profile = await api.me().catch(() => null);
      if (!active || request !== latest) return;
      if (profile?.user && profile.user.telegramId === user.telegramId) {
        setUser({ credits: profile.user.credits });
        if (profile.user.credits > paymentBalance) {
          setPaymentBalance(null);
          return;
        }
      }
      if (remaining > 0) retry = setTimeout(() => void refresh(remaining - 1), 3000);
    };
    const onReturn = () => void refresh(5);
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    retry = setTimeout(onReturn, 3000);
    return () => {
      active = false;
      clearTimeout(retry);
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [paymentBalance, setUser, smileCost, user.telegramId]);

  useBackButton(back);
  useMainButton({
    text: busy
      ? 'Готовим оплату…'
      : !canBuy
        ? 'Скоро'
        : gift
          ? `Подарить ${sel.count} за ${sel.price.toLocaleString('ru-RU')} ₽`
          : smileCost
            ? `Купить ${sel.count} ${pluralGenerations(sel.count)} · ${sel.price.toLocaleString('ru-RU')} ₽`
            : `Купить ${sel.count} за ${sel.price.toLocaleString('ru-RU')} ₽`,
    progress: busy,
    enabled: canBuy && !busy,
    onClick: () => {
      if (!canBuy || busy) return;
      setBusy(true);
      setFailed(false);
      setPaymentBalance(gift ? null : user.credits);
      createPaymentLink(sel.id, gift)
        .then(({ url }) => WebApp?.openLink?.(url))
        .catch(() => {
          // Бэкенд не ответил — уводим в бота: там та же покупка живёт
          // независимым путём, человек не остаётся ни с чем.
          setFailed(true);
          WebApp?.openTelegramLink?.(gift ? giftLink(sel) : buyLink(sel));
        })
        .finally(() => setBusy(false));
    },
  });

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
          После оплаты бот пришлёт ссылку. Перешлите её тому, кому дарите — он откроет,
          и генерации окажутся у него на балансе. Подарок бессрочный, а вам придёт
          сообщение, когда его заберут.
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
                    <span style={{ opacity: 0.85 }}>{pt}</span>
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
      <div style={{ padding: '0 16px 18px' }}>
        <PromoCodeField hint="После оплаты вы и пригласивший получите бонусные генерации." />
      </div>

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
          : failed
            ? 'Не получилось открыть оплату — открываем бота, купить можно там.'
            : 'Нажмите кнопку внизу — откроется страница оплаты. После оплаты генерации появятся на балансе автоматически.'}
      </div>
    </Screen>
  );
}
