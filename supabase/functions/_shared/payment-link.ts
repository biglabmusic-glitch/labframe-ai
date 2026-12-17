// Сборка ссылки на оплату Продамуса — общая для админского и пользовательского входа.
//
// У Продамуса ссылка — это просто URL с параметрами, никакого вызова API и
// токена не нужно. Новые ссылки собирает issuePaymentLink после записи заказа.
//
// Цена уходит в ссылке параметром, и покупатель может подправить её в адресной
// строке до оплаты. Сумму сверяем с ценой на момент выдачи ссылки.
import { PACKAGES, buildOrderId, packageById } from './packages.ts';
import { smilePublicReleaseEnabled } from './smile-release.ts';

export interface PaymentLink {
  url: string;
  orderId: string;
  credits: number;
  priceRub: number;
}

/** Ошибка сборки ссылки с уже готовым HTTP-статусом для ответа. */
export class PaymentLinkError extends Error {
  constructor(
    public code: string,
    public status: number,
    public extra: Record<string, unknown> = {},
  ) {
    super(code);
  }
}

/**
 * Собирает ссылку на оплату пакета.
 *
 * customerLabel попадает в customer_extra — это подпись заказа в кабинете
 * Продамуса, чтобы владелец видел, кто платил. На начисление она не влияет:
 * вебхук берёт получателя строго из order_id.
 */
export function buildPaymentLink(
  tgId: number,
  packageId: string,
  customerLabel: string,
  gift = false,
  paidSmile = false,
  saved?: { orderId: string; credits: number; priceRub: number },
): PaymentLink {
  const pkg = saved ?? packageById(packageId);
  if (!pkg) {
    throw new PaymentLinkError('unknown_package', 400, { known: PACKAGES.map((p) => p.id) });
  }

  // Базовый адрес формы вида https://<магазин>.payform.ru — из env, потому что
  // он появится только после регистрации в Продамусе и может смениться.
  const formUrl = (Deno.env.get('PRODAMUS_FORM_URL') ?? '').replace(/\/+$/, '');
  if (!/^https:\/\/[^\s?#@]+$/i.test(formUrl)) throw new PaymentLinkError('not_configured', 500);

  const orderId = saved?.orderId ?? buildOrderId(tgId, packageId, gift);

  const q = new URLSearchParams({
    order_id: orderId,
    customer_extra: gift
      ? `Подарок: ${pkg.credits} генераций, оплатил ${customerLabel}`
      : `Пакет ${pkg.credits} генераций для ${customerLabel}`,
    do: 'pay',
  });
  const product = gift ? `${pkg.credits} генераций LabFrame AI в подарок` : `${pkg.credits} генераций LabFrame AI`;
  // A gift recipient may not be invited to the private pilot.
  const showSmile = paidSmile && (!gift || smilePublicReleaseEnabled());
  q.set('products[0][name]', showSmile ? `${product} — фото работ и примерки. 1 примерка улыбки = 3 генерации` : product);
  q.set('products[0][price]', String(pkg.priceRub));
  q.set('products[0][quantity]', '1');

  return {
    url: `${formUrl}/?${q.toString()}`,
    orderId,
    credits: pkg.credits,
    priceRub: pkg.priceRub,
  };
}
