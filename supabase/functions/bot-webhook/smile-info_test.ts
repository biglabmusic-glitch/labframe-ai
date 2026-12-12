import { assertEquals, assertRejects } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { requestedSmileInfo, SMILE_INFO_BUTTON, replyWithSmileInfo, WELCOME_INFO } from './smile-info.ts';

Deno.test('smile info only responds to an explicit request in a personal chat', () => {
  for (const text of ['/smile', '/start smile_info', SMILE_INFO_BUTTON, '/smile@labframe_ai_bot']) {
    assertEquals(requestedSmileInfo(text, true), true);
    assertEquals(requestedSmileInfo(text, false), false);
  }
  for (const text of ['/start', '/start buy_p50', '/stop', '/start smile_invite', '/smile@unrelated', 'привет']) {
    assertEquals(requestedSmileInfo(text, true), false);
  }
});

Deno.test('gift message uses the agreed text, an app link and no paid broadcast', async () => {
  for (const state of ['available','reserved','charged','unavailable'] as const) {
    let sent = 0;
    await replyWithSmileInfo(100, state, 'test', ((_url: unknown, init: RequestInit) => {
      const body = JSON.parse(init.body as string);
      const button = body.reply_markup.inline_keyboard[0][0];
      assertEquals(body.text === WELCOME_INFO, state === 'available');
      assertEquals(body.chat_id, 100);
      assertEquals(body.allow_paid_broadcast, false);
      assertEquals(button.url, 'https://t.me/labframe_ai_bot/app?startapp=try_smile');
      assertEquals(button.text === 'Примерить улыбку бесплатно', state === 'available');
      sent++;
      return Promise.resolve(Response.json({ok:true}));
    }) as typeof fetch);
    assertEquals(sent,1);
  }
  let attempts = 0;
  await assertRejects(() => replyWithSmileInfo(100,'available','test', (async () => {
    attempts++; throw new Error('transport');
  }) as typeof fetch), Error, 'smile_info_delivery_unconfirmed');
  assertEquals(attempts,1);
});
