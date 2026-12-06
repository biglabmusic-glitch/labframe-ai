import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { buildPaymentLink } from './payment-link.ts';

Deno.test('the release updates Prodamus copy without altering the package or exposing it before release', () => {
  const keys = ['SMILE_PUBLIC_RELEASE', 'PRODAMUS_FORM_URL'];
  const prior = keys.map((key) => Deno.env.get(key));
  Deno.env.set('PRODAMUS_FORM_URL', 'https://checkout.example');
  try {
    for (const released of [false, true]) {
      Deno.env.set('SMILE_PUBLIC_RELEASE', released ? '1' : '0');
      for (const gift of [false, true]) {
        const link = buildPaymentLink(12345, 'p50', 'Тест', gift);
        const product = gift ? '50 генераций LabFrame AI в подарок' : '50 генераций LabFrame AI';
        const params = new URL(link.url).searchParams;
        assertEquals(params.get('products[0][name]'), released ? product + ' — фото работ и примерка улыбки' : product);
        assertEquals(params.get('products[0][price]'), '1500');
        assertEquals(link.credits, 50);
        assertEquals(link.orderId.startsWith(gift ? 'lfg-' : 'lf-'), true);
      }
    }
  } finally {
    keys.forEach((key, i) => {
      const value = prior[i];
      if (value === undefined) Deno.env.delete(key);
      else Deno.env.set(key, value);
    });
  }
});
