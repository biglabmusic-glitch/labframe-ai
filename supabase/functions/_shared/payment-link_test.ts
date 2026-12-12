import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { buildPaymentLink } from './payment-link.ts';
import { smileAccess } from './smile-release.ts';

Deno.test('the release updates Prodamus copy without altering the package or exposing it before release', () => {
  const keys = ['SMILE_PUBLIC_RELEASE', 'SMILE_PILOT_BILLING', 'PRODAMUS_FORM_URL'];
  const prior = keys.map((key) => Deno.env.get(key));
  Deno.env.set('PRODAMUS_FORM_URL', 'https://checkout.example');
  try {
    for (const released of [false, true]) {
      Deno.env.set('SMILE_PUBLIC_RELEASE', released ? '1' : '0');
      for (const pilot of [false, true]) {
        Deno.env.set('SMILE_PILOT_BILLING', pilot ? '1' : '0');
        for (const invited of [false, true]) {
          const access = smileAccess(12345, [], { banned: false, smile_tester: invited });
          assertEquals(access.allowed, released || invited);
          assertEquals(access.paid, released || (pilot && invited));
          for (const gift of [false, true]) {
            const link = buildPaymentLink(12345, 'p50', 'Тест', gift, access.paid);
            const product = gift ? '50 генераций LabFrame AI в подарок' : '50 генераций LabFrame AI';
            const params = new URL(link.url).searchParams;
            const mention = released || (pilot && invited && !gift);
            assertEquals(params.get('products[0][name]'), mention ? product + ' — фото работ и примерки. 1 примерка улыбки = 3 генерации' : product);
            assertEquals(params.get('products[0][price]'), '1500');
            assertEquals(link.credits, 50);
            assertEquals(link.orderId.startsWith(gift ? 'lfg-' : 'lf-'), true);
          }
        }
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
