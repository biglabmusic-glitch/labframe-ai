import { assertEquals, assertRejects } from 'https://deno.land/std@0.224.0/assert/mod.ts';
for (
  const name of [
    'SUPABASE_ANON_KEY',
    'SUPABASE_SERVICE_ROLE_KEY',
    'BOT_TOKEN',
    'POLZA_API_KEY',
    'REPLICATE_API_TOKEN',
  ]
) Deno.env.set(name, 'test');
Deno.env.set('SUPABASE_URL', 'http://localhost');
Deno.env.set('IMAGE_PROVIDER', 'polza');
Deno.env.delete('IMAGE_BACKUP_PROVIDER');
let attempts: Record<string, unknown>[] = [];
let provider: (url: string, init?: RequestInit) => Promise<Response>;
let saveFails = false;
let failNextWrite = false;
let lostWriteReply = false;
const json = (v: unknown, status = 200) =>
  new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (url, init) => {
  const target = String(url);
  if (!target.startsWith('http://localhost')) return provider(target, init);
  if (target.includes('/rpc/record_ai_provider_result')) return json(null);
  if (target.includes('/ai_provider_health')) return json([]);
  if (target.includes('/rpc/begin_image_attempt')) {
    const body = JSON.parse(String(init?.body));
    const attempt = {
      id: `a${attempts.length + 1}`,
      attempt_no: attempts.length + 1,
      provider: body.p_provider,
      model: body.p_model,
      status: 'starting',
      provider_task_id: null,
      result_url: null,
    };
    attempts.push(attempt);
    return json([attempt]);
  }
  if (target.includes('/ai_image_attempts')) {
    if (init?.method === 'PATCH') {
      if (saveFails || failNextWrite) {
        failNextWrite = false;
        return json({ code: 'TEST', message: 'temporary write failure' }, 503);
      }
      const id = new URL(target).searchParams.get('id')?.replace('eq.', '');
      const current = attempts.find(a => a.id === id);
      if (!current || new URL(target).searchParams.get('status') !== 'eq.' + current.status) return json([]);
      Object.assign(current, JSON.parse(String(init.body)));
      if (lostWriteReply) {
        lostWriteReply = false;
        return json({ code: 'TEST', message: 'lost reply' }, 503);
      }
      return json([{ id }]);
    }
    return json(attempts.length ? [attempts[attempts.length - 1]] : []);
  }
  throw new Error('unexpected database request');
};
const { advanceJobImage } = await import('./job-images.ts');
const input = {
  photoUrl: 'https://example.com/input.png',
  prompt: 'test',
  style: 'clean',
  format: '4x5',
} as const;
function reset() {
  attempts = [];
  saveFails = false;
  failNextWrite = false;
  lostWriteReply = false;
}

Deno.test('worker restart polls the persisted id and reuses an already completed image', async () => {
  reset();
  let posts = 0;
  let gets = 0;
  provider = async (_url, init) => {
    if (init?.method === 'POST') {
      posts++;
      return json({ id: 'same-task', status: 'pending' });
    }
    gets++;
    return json({
      id: 'same-task',
      status: 'completed',
      data: { url: 'https://storage.polza.ai/result.png' },
    });
  };
  assertEquals((await advanceJobImage('job', 'token', input)).status, 'pending');
  assertEquals((await advanceJobImage('job', 'new-token', input)).status, 'done');
  assertEquals((await advanceJobImage('job', 'third-token', input)).status, 'done');
  assertEquals({ posts, gets }, { posts: 1, gets: 1 });
  assertEquals(attempts[0].provider_task_id, 'same-task');
});
Deno.test('an ambiguous submit is never sent again, including to a backup', async () => {
  reset();
  let calls = 0;
  provider = () => {
    calls++;
    return Promise.reject(new Error('connection lost'));
  };
  await assertRejects(() => advanceJobImage('job', 'token', input), Error, 'provider_submission_unknown');
  assertEquals(attempts[0].status, 'unknown');
  await assertRejects(() => advanceJobImage('job', 'new-token', input), Error, 'provider_submission_unknown');
  assertEquals(calls, 1);
  assertEquals(attempts.length, 1);
});
Deno.test('losing the task-id write does not make a restart submit again', async () => {
  reset();
  let posts = 0;
  provider = () => {
    posts++;
    return Promise.resolve(json({ id: 'accepted-task', status: 'pending' }));
  };
  saveFails = true;
  await assertRejects(
    () => advanceJobImage('job', 'token', input),
    Error,
    'attempt_save_unavailable',
  );
  saveFails = false;
  await assertRejects(() => advanceJobImage('job', 'new-token', input), Error, 'provider_submission_unknown');
  assertEquals(posts, 1);
  assertEquals(attempts[0].status, 'unknown');
});
Deno.test('a transient poll failure retains its task instead of starting a backup', async () => {
  reset();
  attempts = [{
    id: 'a1',
    attempt_no: 1,
    provider: 'polza',
    model: 'test',
    status: 'pending',
    provider_task_id: 'paid-task',
    result_url: null,
  }];
  let posts = 0;
  provider = async (_url, init) => {
    if (init?.method === 'POST') posts++;
    return json({}, 503);
  };
  assertEquals((await advanceJobImage('job', 'token', input)).status, 'pending');
  assertEquals(attempts[0].status, 'pending');
  assertEquals(posts, 0);
});
Deno.test('a definitive account rejection allows exactly one recorded fallback attempt', async () => {
  reset();
  let posts = 0;
  provider = async (url, init) => {
    if (init?.method === 'POST') posts++;
    if (url.includes('polza')) return json({}, 402);
    return json({ id: 'rep-task', status: 'starting', output: null }, 201);
  };
  await advanceJobImage('job', 'token', input);
  assertEquals(attempts[0].status, 'failed');
  await advanceJobImage('job', 'new-token', input);
  assertEquals(attempts.length, 2);
  assertEquals(attempts[1].provider, 'replicate-nano');
  assertEquals(attempts[1].model, 'google/nano-banana-2');
  assertEquals(posts, 2);
});

Deno.test('temporary write loss retries the same acknowledgement, never the paid POST', async () => {
  reset();
  let posts = 0;
  provider = (_url, init) => {
    if (init?.method === 'POST') posts++;
    return Promise.resolve(json({ id: 'durable-id', status: 'pending' }));
  };
  failNextWrite = true;
  await advanceJobImage('job', 'token', input);
  assertEquals(attempts[0].provider_task_id, 'durable-id');
  await advanceJobImage('job', 'again', input);
  assertEquals(posts, 1);
});

Deno.test('paid task survives poll errors and a wrong response ID without changing model or source', async () => {
  reset();
  const queue = [json({ id: 'paid', status: 'pending' }), ...[401, 402, 403, 404, 429, 503].map(s => json({}, s)),
    json({ id: 'paid', error: 'temporary' }), json({ id: 'wrong', status: 'failed' }),
    json({ id: 'wrong', status: 'completed', data: { url: 'https://s3.polza.ai/wrong.jpg' } }),
    json({ id: 'paid', status: 'completed', data: { url: 'https://s3.polza.ai/right.jpg' } })];
  const methods: string[] = [];
  provider = (url, init) => {
    methods.push(init!.method!);
    if (init?.method === 'GET') assertEquals(url.endsWith('/media/paid'), true);
    return Promise.resolve(queue.shift()!);
  };
  while (queue.length > 1) {
    assertEquals((await advanceJobImage('job', 'resume', input)).status, 'pending');
    assertEquals(attempts[0].provider_task_id, 'paid');
    assertEquals(attempts[0].status, 'pending');
  }
  const result = await advanceJobImage('job', 'resume', input);
  assertEquals(result.status === 'done' && result.imageUrl, 'https://s3.polza.ai/right.jpg');
  assertEquals(methods.filter(m => m === 'POST').length, 1);
  assertEquals(attempts.length, 1);
});

Deno.test('a restart after invalid input cannot turn HTTP 400 into paid failover', async () => {
  reset();
  let posts = 0;
  provider = () => { posts++; return Promise.resolve(json({}, 400)); };
  for (const token of ['token', 'restart']) {
    await assertRejects(() => advanceJobImage('job', token, input), Error, 'provider_http_400');
  }
  assertEquals(posts, 1);
});

Deno.test('a lost PATCH reply and ambiguous 2xx with an ID both resume only that paid task', async () => {
  reset();
  lostWriteReply = true;
  const methods: string[] = [];
  provider = async (url, init) => {
    methods.push(init!.method!);
    if (init?.method === 'POST') return json({ id: 'ack', status: 'pending', error: 'busy' });
    assertEquals(url.endsWith('/media/ack'), true);
    return json({ id: 'ack', status: 'completed', data: { url: 'https://s3.polza.ai/result.jpg' } });
  };
  await assertRejects(() => advanceJobImage('job', 'lease', input), Error, 'attempt_save_unavailable');
  assertEquals(attempts[0].provider_task_id, 'ack');
  assertEquals((await advanceJobImage('job', 'resume', input)).status, 'done');
  assertEquals(methods, ['POST', 'GET']);
});

Deno.test('a short task completes inside its lease after persisting the ID, even with no owner polling', async () => {
  reset();
  const calls: string[] = [];
  provider = async (url, init) => {
    calls.push(init!.method!);
    if (init?.method === 'POST') return json({ id: 'short', status: 'pending' });
    assertEquals(attempts[0].provider_task_id, 'short');
    assertEquals(attempts[0].status, 'pending');
    assertEquals(url.endsWith('/media/short'), true);
    return json({ id: 'short', status: 'completed', data: { url: 'https://s3.polza.ai/ready.jpg' } });
  };
  const result = await advanceJobImage('job', 'lease', input, undefined, Date.now() + 10_000);
  assertEquals(result.status, 'done');
  assertEquals(attempts[0].status, 'succeeded');
  assertEquals(calls, ['POST', 'GET']);
});

Deno.test('a short poll window yields immediately if there is no time for another GET', async () => {
  reset();
  const calls: string[] = [];
  provider = async (_url, init) => {
    calls.push(init!.method!);
    return json({ id: 'slow', status: 'pending' });
  };
  const result = await advanceJobImage('job', 'lease', input, undefined, Date.now() + 200);
  assertEquals(result.status, 'pending');
  assertEquals(attempts[0].provider_task_id, 'slow');
  assertEquals(calls, ['POST']);
});
