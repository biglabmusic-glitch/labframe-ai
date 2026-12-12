import { useEffect, useRef, useState } from 'react';
import { IconTooth } from './primitives/icons';
import { BOT_TG, pluralGenerations } from '../lib/plans';
import { WebApp } from '../telegram/webapp';
import '../styles/smile-release.css';

const seenInSession = new Set<string>();

export function SmileReleaseNotice({ accountId, cost, gift, onTry }: {
  accountId: number;
  cost: number;
  gift?: boolean;
  onTry: () => void;
}) {
  const key = `labframe.update.smile-launch.v3:${accountId}`;
  const [dismissed, setDismissed] = useState(() => {
    try { return seenInSession.has(key) || localStorage.getItem(key) === '1'; }
    catch { return seenInSession.has(key); }
  });
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const sheet = dialog.current;
    if (!sheet || dismissed || sheet.open) return;
    if (typeof sheet.showModal === 'function') sheet.showModal();
    else sheet.setAttribute('open', '');
  }, [dismissed]);

  function dismiss() {
    seenInSession.add(key);
    try { localStorage.setItem(key, '1'); } catch { /* session fallback */ }
    setDismissed(true);
  }

  if (dismissed) return null;
  return <dialog ref={dialog} className="smile-release-dialog" aria-labelledby="smile-release-title"
    aria-describedby="smile-release-description" onCancel={(event) => { event.preventDefault(); dismiss(); }}>
    <div className="smile-release-mark" aria-hidden="true"><IconTooth size={30} /></div>
    <p className="smile-release-kicker">Обновление LabFrame</p>
    <h2 id="smile-release-title">Примерка улыбки</h2>
    <p id="smile-release-description">Покажите пациенту возможную улыбку прямо на консультации. Сделайте фото, выберите форму и оттенок зубов, а затем вместе сравните «до» и «после».</p>
    <div className="smile-release-price">
      <strong>{gift ? 'Первая примерка бесплатно' : `1 примерка улыбки = ${cost} ${pluralGenerations(cost)} LabFrame`}</strong>
      {gift && <span>Дальше — {cost} {pluralGenerations(cost)} за каждую примерку. Для первой пополнять баланс не нужно.</span>}
      {!gift && <span>Баланс общий с фото работ. Загрузка фото и скачивание результата бесплатны.</span>}
    </div>
    <button type="button" className="smile-release-action" onClick={() => { dismiss(); onTry(); }}>{gift ? 'Примерить бесплатно' : 'Примерить улыбку'}</button>
    {gift && <button type="button" className="smile-release-dismiss" onClick={() => {
      const link = `https://t.me/${BOT_TG}?start=smile_info`;
      if (WebApp?.openTelegramLink) WebApp.openTelegramLink(link);
      else window.location.assign(link);
    }}>Получить описание примерки в боте</button>}
    <button type="button" className="smile-release-dismiss" onClick={dismiss}>Позже</button>
  </dialog>;
}
