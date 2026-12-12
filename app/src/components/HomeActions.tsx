import { IconArrow, IconCam, IconTooth } from './primitives/icons';
import { useApp } from '../state/AppContext';
import { useRouter } from '../router/Router';
import { readSmileJobId } from '../lib/smile-job-id';
import { pluralGenerations } from '../lib/plans';
import '../styles/home-actions.css';

function Action({ smile, title, price, hint, onClick }: {
  smile?: boolean; title: string; price: string; hint: string; onClick: () => void;
}) {
  const Art = smile ? IconTooth : IconCam;
  return (
    <button type="button" className="lf-action" onClick={onClick}>
      <span className="lf-action-top">
        <span className="lf-action-price mono">{price}</span>
        <span className="lf-action-go" aria-hidden="true"><IconArrow size={17} /></span>
      </span>
      <span className="lf-action-title">{title}</span>
      <span className="lf-action-hint">{hint}</span>
      <span className="lf-action-art" aria-hidden="true"><Art size={32} /></span>
    </button>
  );
}

export function HomeActions() {
  const { user, resetDraft } = useApp();
  const { push } = useRouter();
  const canOpen = user.canSmilePreview || Boolean(readSmileJobId(user.telegramId));
  const cost = user.smileGenerationCost;
  const price = cost ? cost + ' ' + pluralGenerations(cost) : 'Тестовый доступ';
  return (
    <div className="lf-actions">
      <Action title="Фото работы" price="1 генерация" hint="Выберите свет, фон и оформление"
        onClick={() => { resetDraft(); push('upload'); }} />
      {canOpen && <Action smile title="Примерка улыбки"
        price={user.smileGiftAvailable ? 'Первая бесплатно' : price}
        hint={user.smileGiftAvailable && cost ? 'Далее — ' + price + ' за примерку' : 'Подберите форму и оттенок зубов'}
        onClick={() => push('smile-preview')} />}
    </div>
  );
}
