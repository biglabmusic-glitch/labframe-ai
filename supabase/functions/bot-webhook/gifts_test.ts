import { assert, assertEquals, assertRejects } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { sendGiftLink } from '../_shared/gift-message.ts';

// Use the real webhook and PostgREST query builder. Neither Telegram nor
// Supabase receives a request, even when an assertion fails.
Deno.test('Telegram gift claims and private recovery of paid links', async (test) => {
  const original = { fetch, serve: Deno.serve, error: console.error, log: console.log };
  const origin = 'https://gift-fixture.invalid';
  const settings = {
    SUPABASE_URL: origin, SUPABASE_SERVICE_ROLE_KEY: 'fixture', SUPABASE_ANON_KEY: 'fixture',
    BOT_TOKEN: 'fixture', TG_WEBHOOK_SECRET: 'fixture', BOT_USERNAME: '@labframe_ai_bot',
    PRODAMUS_FORM_URL: 'https://checkout.invalid',
  };
  const old = Object.keys(settings).map(k => [k, Deno.env.get(k)] as const);
  for (const [k, v] of Object.entries(settings)) Deno.env.set(k, v);
  const buyer = 100, recipient = 200;
  const legacy = 'DAR-ABCD23', modern = 'DAR-ABCDEF23456789GH';
  const rows = Array.from({ length: 7 }, (_, n) => ({
    id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa' + n,
    code: n === 0 ? legacy : n === 1 ? modern : 'DAR-ABCDF' + n,
    buyer_id: buyer, claimed_at: null, claimed_by: null, credits: 20,
  }));
  const logs: string[] = [], dbCalls: URL[] = [], unexpected: string[] = [];
  const messages: { chat_id: number; text: string; link_preview_options?: { is_disabled: boolean };
    reply_markup?: { inline_keyboard: { callback_data?: string; url?: string }[][] } }[] = [];
  const claims = new Map<string, number>();
  const orders: { p_request_key: string; p_user_id: number; p_gift: boolean }[] = [];
  let fault = '';
  let handler!: (req: Request) => Promise<Response>;
  Deno.serve = ((callback: typeof handler) => { handler = callback; return {}; }) as unknown as typeof Deno.serve;
  console.log = console.error = (...args: unknown[]) => logs.push(args.join(' '));
  const rejected = () => Response.json({ message: modern, ok: false }, { status: 503 });
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const body = req.method === 'POST' ? await req.json() : {};
    if (url.origin === 'https://api.telegram.org') {
      if (url.pathname === '/botfixture/answerCallbackQuery') return Response.json({ ok: true });
      if (url.pathname !== '/botfixture/sendMessage') unexpected.push(req.url);
      if (fault === 'telegram' && body.text.includes('gift_DAR-')) return rejected();
      if (fault === 'offline') throw new Error(modern);
      messages.push(body);
      return Response.json({ ok: true });
    }
    if (url.origin !== origin) { unexpected.push(req.url); return rejected(); }
    dbCalls.push(url);
    const p = url.searchParams;
    switch (url.pathname) {
      case '/rest/v1/users':
        if (fault === 'profile') return rejected();
        if (req.method === 'POST') return Response.json({ banned: fault === 'banned' });
        if (fault === 'buyer') return rejected();
        return Response.json([{ credits: 23, banned: false, is_admin: false, smile_tester: false }]);
      case '/rest/v1/gifts': {
        if (fault === 'list') return rejected();
        if (fault === 'owner') return Response.json([{ ...rows[0], buyer_id: 300 }]);
        if (fault === 'claimed') return Response.json([{ ...rows[0], claimed_at: '2026-10-10' }]);
        const after = p.get('id')?.replace(/^gt\./, '') ?? '';
        return Response.json(rows.filter(g => g.id > after && 'eq.' + g.buyer_id === p.get('buyer_id') &&
          !claims.has(g.code)).slice(0, Number(p.get('limit'))));
      }
      case '/rest/v1/rpc/claim_gift':
        if (fault === 'claim') return rejected();
        if (!rows.some(g => g.code === body.p_code) || claims.has(body.p_code)) return Response.json([]);
        claims.set(body.p_code, body.p_user_id);
        if (fault === 'lost') throw new Error(modern);
        return Response.json([{ buyer_id: buyer, credits: 20, package_id: 'p20' }]);
      case '/rest/v1/rpc/gift_claimed_by_me':
        if (fault === 'status') return rejected();
        return Response.json(claims.get(body.p_code) === body.p_user_id);
      case '/rest/v1/rpc/open_payment_order':
        orders.push(body);
        if (fault === 'order') return rejected();
        return Response.json({
          order_ref: 'lf2-012345678901234567890123', package_id: 'p20',
          credits: 20, price_rub: 700, gift: body.p_gift,
          first_payment_id: fault === 'paid' ? 'first' : null,
          review_at: fault === 'review' ? 'now' : null,
        });
      default:
        unexpected.push(url.pathname);
        return rejected();
    }
  };
  async function update(payload: unknown, secret = 'fixture') {
    const res = await handler(new Request('https://fixture.invalid/', {
      method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': secret }, body: JSON.stringify(payload),
    }));
    assertEquals(res.status, secret === 'fixture' ? 200 : 403);
    assert(!/DAR-/.test(await res.text()));
  }
  const message = (text: string, id = buyer, type = 'private', chatId = id) =>
    update({ message: { text, from: { id }, chat: { type, id: chatId } } });
  const callback = (data: string, id = buyer, type = 'private') =>
    update({ callback_query: { id: 'test', data, from: { id }, message: { chat: { id, type } } } });
  try {
    await import('./index.ts');
    await test.step('ignore groups, mismatched identities and unsigned updates', async () => {
      await update({}, 'wrong');
      await message('/gifts', buyer, 'group');
      await message('/start gift_' + legacy, buyer, 'supergroup');
      await message('/gift ' + modern, recipient, 'private', buyer);
      await message('/start giftbuy_p20', buyer, 'channel');
      await callback('gifts:' + rows[0].id, buyer, 'group');
      assertEquals([dbCalls.length, messages.length], [0, 0]);
    });
    await test.step('failed or banned profiles never buy, redeem or disclose a gift', async () => {
      for (fault of ['profile', 'banned']) {
        await message('/gifts');
        await message('/start gift_' + modern);
        await message('/start giftbuy_p20');
      }
      fault = 'buyer';
      await message('/start giftbuy_p20');
      assert(dbCalls.every(url => url.pathname.endsWith('/users')));
      assert(!JSON.stringify(messages).includes('DAR-'));
      assert(!JSON.stringify(messages).includes('checkout.invalid'));
      assertEquals(messages.length, 7);
      fault = '';
    });
    await test.step('recovery returns only the owner’s outstanding links with a stable cursor', async () => {
      await message('/start gifts');
      const first = messages.at(-1)!;
      assertEquals(first.chat_id, buyer);
      assert(first.link_preview_options?.is_disabled);
      assert(first.text.includes('https://t.me/labframe_ai_bot?start=gift_' + modern));
      assertEquals(first.text.match(/start=gift_/g)?.length, 5);
      const buttons = first.reply_markup!.inline_keyboard;
      assertEquals(new URL(buttons[0][0].url!).searchParams.get('url'), 'https://t.me/labframe_ai_bot?start=gift_' + legacy);
      const next = buttons.at(-1)![0].callback_data!;
      assertEquals(next, 'gifts:' + rows[4].id);
      await callback(next);
      assertEquals(messages.at(-1)!.text.match(/start=gift_/g)?.length, 2);
      await callback(next, recipient);
      await message('/gifts', recipient);
      assert(!JSON.stringify(messages.slice(-2)).includes('DAR-'));
      for (const url of dbCalls.filter(u => u.pathname.endsWith('/gifts'))) {
        assertEquals(url.searchParams.get('claimed_at'), 'is.null');
        assertEquals(url.searchParams.get('claimed_by'), 'is.null');
      }
      assertEquals(claims.size, 0);
    });
    await test.step('delivery errors expose no API response and /gifts resends the same code', async () => {
      for (fault of ['list', 'owner', 'claimed', 'telegram']) {
        await message('/gifts');
        assert(!JSON.stringify(messages.at(-1)).includes('DAR-'));
      }
      for (fault of ['offline', 'telegram']) {
        const error = await assertRejects(() => sendGiftLink(buyer, modern, 20), Error, 'gift_delivery_unconfirmed');
        assert(!error.message.includes(modern));
      }
      fault = '';
      await sendGiftLink(buyer, modern, 20);
      await message('/gifts');
      assert(messages.slice(-2).every(m => m.chat_id === buyer && m.text.includes(modern)));
      assertEquals(claims.size, 0);
    });
    await test.step('reject bad codes, then acknowledge a legacy gift only once', async () => {
      for (const input of ['/gift', '/gift DAR-ABC', '/gift ' + legacy + '!', '/gift ' + modern + ' extra']) {
        await message(input, recipient);
      }
      assert(!dbCalls.some(u => u.pathname.includes('/rpc/')));
      await message('/start gift_' + legacy, recipient);
      assertEquals(claims.get(legacy), recipient);
      assert(messages.at(-2)!.text.includes('Всего теперь 23'));
      assertEquals(messages.at(-1)!.chat_id, buyer);
      const count = messages.length;
      await message('/gift ' + legacy.toLowerCase(), recipient);
      assert(messages.at(-1)!.text.includes('уже активировали'));
      await message('/gift ' + legacy, 300);
      assert(messages.at(-1)!.text.includes('Код не найден'));
      assertEquals(messages.length, count + 2);
      assert(!JSON.stringify(messages.slice(-2)).includes('DAR-'));
      assertEquals(claims.size, 1);
    });
    await test.step('a lost claim reply can be checked safely with the same long code', async () => {
      fault = 'claim';
      await message('/gift ' + modern, recipient);
      assert(!claims.has(modern));
      fault = 'lost';
      await message('/gift ' + modern, recipient);
      assertEquals(claims.get(modern), recipient);
      assert(messages.at(-1)!.text.includes('Не удалось подтвердить'));
      fault = 'status';
      await message('/gift ' + modern, recipient);
      assert(messages.at(-1)!.text.includes('Не удалось проверить'));
      fault = '';
      await message('/gift ' + modern, recipient);
      assert(messages.at(-1)!.text.includes('уже активировали'));
      await message('/gifts');
      assert(!messages.at(-1)!.text.includes(modern));
      assert(!messages.at(-1)!.text.includes(legacy));
      assertEquals(claims.size, 2);
    });
    await test.step('the same Telegram update reopens a quote and never offers another payment after confirmation', async () => {
      const purchase = (id: number, text = '/start giftbuy_p20') => update({
        update_id: id, message: { text, from: { id: buyer }, chat: { id: buyer, type: 'private' } },
      });
      await purchase(451);
      await purchase(451);
      const link = messages.at(-1)!.reply_markup!.inline_keyboard[0][0].url!;
      assertEquals(new URL(link).searchParams.get('order_id'), 'lf2-012345678901234567890123');
      await purchase(452, '/start buy_p20');
      assertEquals(orders.map(o => o.p_gift), [true, true, false]);
      assert(orders.every(o => o.p_user_id === buyer));
      assertEquals(orders[0].p_request_key, orders[1].p_request_key);
      assert(orders[0].p_request_key !== orders[2].p_request_key);
      for (fault of ['paid', 'review', 'order']) {
        await purchase(451);
        const response = messages.at(-1)!;
        assert(!JSON.stringify(response).includes('checkout.invalid'));
        if (fault === 'paid') assert(response.text.includes('/gifts'));
        if (fault === 'review') assert(response.text.includes('проверяется'));
      }
      assertEquals(claims.size, 2);
    });
    assertEquals(unexpected, []);
    assert(!logs.join(' ').includes('DAR-'));
    assert(dbCalls.every(url => !url.href.includes('DAR-')));
  } finally {
    globalThis.fetch = original.fetch;
    Deno.serve = original.serve;
    console.error = original.error;
    console.log = original.log;
    for (const [name, value] of old) {
      if (value === undefined) Deno.env.delete(name);
      else Deno.env.set(name, value);
    }
  }
});
