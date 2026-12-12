// Run in its own Deno process: this suite replaces fetch and captures Deno.serve.
// Authentication is real Telegram HMAC over a fixture token, never a production bypass.
import { assert, assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { Image } from 'https://deno.land/x/imagescript@1.2.17/mod.ts';
import { decryptSmileImage, encryptSmileImage } from '../../../app/src/lib/smile-crypto.ts';

const fixtureToken = '123456:local-smile-api-fixture';
const origin = 'https://smile-api-fixture.invalid';

async function signedInitData(id: number): Promise<string> {
  const pairs: [string, string][] = [
    ['auth_date', String(Math.floor(Date.now() / 1000))],
    ['user', JSON.stringify({ id, first_name: 'Fixture' })],
  ];
  const encoder = new TextEncoder();
  const secret = await crypto.subtle.importKey('raw', encoder.encode('WebAppData'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const secretBytes = await crypto.subtle.sign('HMAC', secret, encoder.encode(fixtureToken));
  const key = await crypto.subtle.importKey('raw', secretBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const hashBytes = await crypto.subtle.sign('HMAC', key, encoder.encode(pairs.map(([name, value]) => `${name}=${value}`).sort().join('\n')));
  const hash = [...new Uint8Array(hashBytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return new URLSearchParams([...pairs, ['hash', hash]]).toString();
}

function asBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}

function copiedBuffer(bytes: Uint8Array): ArrayBuffer {
  return new Uint8Array(bytes).buffer;
}

Deno.test('smile API: real auth, closed access, encrypted upload → crop → encrypted result, ownership and delete', async (test) => {
  const originalFetch = globalThis.fetch;
  const originalServe = Deno.serve;
  const environment = {
    INTERNAL_SECRET:'fixture-internal', SMILE_BACKGROUND:'0', SMILE_TELEGRAM_PORTRAIT:'0',
    SUPABASE_URL: origin, SUPABASE_ANON_KEY: 'fixture-anon', SUPABASE_SERVICE_ROLE_KEY: 'fixture-service',
    REPLICATE_API_TOKEN: 'fixture-replicate', POLZA_API_KEY: 'fixture-polza', BOT_TOKEN: fixtureToken,
    ADMIN_IDS: '101', SMILE_ENCRYPTION_KEY: btoa('m'.repeat(32)), POLZA_MEDIA_BASE_URL: 'https://polza.ai/api/v1',
    SMILE_PUBLIC_RELEASE: '0', SMILE_PILOT_BILLING: '0',
  };
  const previous = new Map(Object.keys(environment).map((name) => [name, Deno.env.get(name)]));
  for (const [name, value] of Object.entries(environment)) Deno.env.set(name, value);
  const objects = new Map<string, Uint8Array>();
  const queue=new Map<string,Record<string,string>>();
  const sentImages:Uint8Array[]=[];
  const outgoing:{to:number;photo:boolean;spoiler:boolean;markup:string}[]=[];
  const ledger = new Map<string, { user: number; price: number; state: 'reserved' | 'charged' | 'refunded' }>();
  const balances = new Map<number, number>();
  let handler: ((request: Request) => Promise<Response>) | undefined;
  let permissionsFail = false, bucketPublic = false, providerCalls = 0;
  let providerReady = false, providerReadFail = false;
  let providerSubmissionMode: 'pending' | 'inline' | 'rejected' | 'unknown' = 'pending';
  let providerOutput = '';
  const providerRequests: { input: { images: { type: string; data: string }[]; prompt: string } }[] = [];
  let beforeObjectInsert: ((path: string, bytes: Uint8Array) => Promise<void>) | undefined;
  let afterObjectList: ((prefix: string) => Promise<void>) | undefined;
  const work: Promise<unknown>[] = [];
  const runtime = globalThis as unknown as { EdgeRuntime?: { waitUntil: (promise: Promise<unknown>) => void } };
  const previousRuntime = runtime.EdgeRuntime;
  runtime.EdgeRuntime = { waitUntil: (promise) => { work.push(promise); } };
  Deno.serve = ((candidate: unknown) => {
    handler = candidate as typeof handler;
    return {};
  }) as typeof Deno.serve;

  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin === origin && url.pathname === '/rest/v1/users') {
      if (permissionsFail) return Response.json({ message: 'fixture database unavailable' }, { status: 503 });
      const id = Number(url.searchParams.get('id')?.replace('eq.', ''));
      return Response.json(id === 105 ? [] : [{ is_admin: id === 101, smile_tester: id === 102 || id === 104, banned: id === 104,bot_blocked_at:null,consent_at:new Date().toISOString(),consent_version:id === 106 ? 2 : 3 }]);
    }
    if(url.origin===origin && url.pathname==='/rest/v1/rpc/request_smile_portrait'){
      const {p_owner,p_job}=await request.json();
      const bill=ledger.get(p_job);
      if(bill?.user!==p_owner || bill?.state!=='charged') return Response.json('denied');
      Object.assign(queue.get(p_job)!,{delivery:'portrait-v2',receipt:'pending'});
      return Response.json('pending');
    }
    if (url.origin === origin && url.pathname === '/rest/v1/rpc/remember_smile_task') {
      const {p_job, p_cipher} = await request.json();
      const row = queue.get(p_job);
      if (!row?.submitted_at || row.accepted_at || ledger.get(p_job)?.state !== 'reserved') return Response.json(false);
      Object.assign(row, {task_cipher:p_cipher, accepted_at:new Date().toISOString()});
      return Response.json(true);
    }
    if(url.origin===origin && url.pathname==='/rest/v1/smile_dispatch') {
      if(request.method==='POST'){
        const row=await request.json();
        if(queue.has(row.job_id))return new Response(null,{status:409});
        queue.set(row.job_id,{...row,queued_at:new Date().toISOString(),receipt:'pending'});
        return new Response(null,{status:201});
      }
      const id=url.searchParams.get('job_id')?.slice(3)??'';
      const row=queue.get(id);
      if(!row)return Response.json([]);
      if(request.method==='PATCH'){
        const patch=await request.json();
        if(url.searchParams.has('submitted_at')&&row.submitted_at||url.searchParams.has('payload')&&!row.payload||
          ['receipt','delivery'].some(k=>url.searchParams.has(k)&&url.searchParams.get(k)!=='eq.'+row[k])) {
          return new Response(JSON.stringify({details:'The result contains 0 rows'}),{status:406,headers:{'Content-Type':'application/json'}});
        }
        Object.assign(row,patch);
        if(!url.searchParams.has('select'))return new Response(null,{status:204});
        return Response.json(row);
      }
      return Response.json([row]);
    }
    if(url.hostname==='api.telegram.org'){
      const form=await request.formData();
      const to=Number(form.get('chat_id'));
      const photo=form.get('photo') instanceof Blob;
      if(photo)sentImages.push(new Uint8Array(await (form.get('photo') as Blob).arrayBuffer()));
      outgoing.push({to,photo,spoiler:form.get('has_spoiler')==='true',markup:String(form.get('reply_markup'))});
      return Response.json({ok:true,result:{message_id:25,chat:{type:'private',id:to},photo:photo?[{}]:undefined}});
    }
    if(url.origin===origin && url.pathname==='/rest/v1/smile_generation_billing' && url.searchParams.has('job_id')){
      const b=ledger.get(url.searchParams.get('job_id')!.slice(3));
      return Response.json(b?[{user_id:b.user,state:b.state,generations:b.price,expires_at:new Date(Date.now()+660000).toISOString()}]:[]);
    }
    if (url.origin === origin && url.pathname === '/rest/v1/smile_generation_billing') {
      const user = Number(url.searchParams.get('user_id')?.replace('eq.', ''));
      if (url.searchParams.get('select')==='job_id,state') {
        return Response.json([...ledger].reverse().filter(([,r])=>r.user===user && r.state!=='refunded')
          .map(([job_id,r])=>({job_id,state:r.state})).slice(0,5));
      }
      const gift = [...ledger.values()].find(row => row.user === user && row.price === 0 && row.state !== 'refunded');
      return Response.json(user === 107 ? (gift ? [{ state: gift.state }] : []) : [{ state: 'charged' }]);
    }
    if (url.origin === origin && url.pathname === '/rest/v1/rpc/hit_rate_limit') return Response.json(true);
    if (url.origin === origin && url.pathname.startsWith('/rest/v1/rpc/') &&
      ['reserve_smile_quote', 'settle_smile_generations'].some((rpc) => url.pathname.endsWith('/' + rpc))) {
      const { p_user_id: user, p_job_id: id, p_expected: price, p_failed: failed } = await request.json();
      const existing = ledger.get(id);
      const balance = balances.get(user) ?? 0;
      if (url.pathname.endsWith('/reserve_smile_quote')) {
        if (existing) return Response.json({ state: existing.user === user ? existing.state : 'unavailable' });
        if (user === 107 && [...ledger.values()].some(r => r.user === user && r.state === 'reserved' && r.price === 0))
          return Response.json({ state: 'gift_pending', balance });
        if (balance < price) return Response.json({ state: 'insufficient_generations', balance });
        ledger.set(id, { user, price, state: 'reserved' }); balances.set(user, balance - price);
        return Response.json({ state: 'started', balance: balance - price });
      }
      if (!existing || existing.user !== user) return Response.json('none');
      if (existing.state === 'reserved') {
        if (objects.has(`${user}/smile-pilot/${id}/result.enc`)) existing.state = 'charged';
        else if (failed) { existing.state = 'refunded'; balances.set(user, balance + existing.price); }
      }
      return Response.json(existing.state);
    }
    if (url.origin === origin && url.pathname === '/storage/v1/bucket/photos') return Response.json({ id: 'photos', name: 'photos', public: bucketPublic });
    if (url.origin === origin && url.pathname === '/storage/v1/object/list/photos') {
      const { prefix } = await request.json();
      const files = [...objects.keys()].filter((path) => path.startsWith(`${prefix}/`)).map((path) => ({ name: path.slice(prefix.length + 1) }));
      await afterObjectList?.(prefix);
      return Response.json(files);
    }
    if (url.origin === origin && url.pathname === '/storage/v1/object/photos' && request.method === 'DELETE') {
      const { prefixes } = await request.json();
      for (const path of prefixes) objects.delete(path);
      return Response.json([]);
    }
    if (url.origin === origin && url.pathname.startsWith('/storage/v1/object/upload/sign/photos/')) {
      return Response.json({ url: url.pathname.replace('/storage/v1', '') + '?token=fixture', token: 'fixture' });
    }
    if (url.origin === origin && url.pathname.startsWith('/storage/v1/object/sign/photos/') && request.method === 'POST') {
      return Response.json({ signedURL: url.pathname.replace('/storage/v1', '') + '?token=fixture' });
    }
    const storagePrefix = '/storage/v1/object/photos/';
    const readPrefix = '/storage/v1/object/authenticated/photos/';
    const signedPrefix = '/storage/v1/object/sign/photos/';
    if (url.origin === origin && request.method === 'GET' && (url.pathname.startsWith(readPrefix) || url.pathname.startsWith(signedPrefix) || url.pathname.startsWith(storagePrefix))) {
      const prefix = url.pathname.startsWith(readPrefix) ? readPrefix : url.pathname.startsWith(signedPrefix) ? signedPrefix : storagePrefix;
      const path = decodeURIComponent(url.pathname.slice(prefix.length));
      return objects.has(path) ? new Response(copiedBuffer(objects.get(path)!)) : Response.json({ message: 'not found' }, { status: 404 });
    }
    if (url.origin === origin && url.pathname.startsWith(storagePrefix) && request.method === 'POST') {
      const path = decodeURIComponent(url.pathname.slice(storagePrefix.length));
      const bytes = new Uint8Array(await request.arrayBuffer());
      await beforeObjectInsert?.(path, bytes);
      if (objects.has(path) && request.headers.get('x-upsert') !== 'true') return Response.json({ message: 'exists' }, { status: 409 });
      objects.set(path, bytes);
      return Response.json({ Key: `photos/${path}`, Id: 'fixture' });
    }
    if (url.hostname === 'polza.ai' && url.pathname === '/api/v1/media') {
      providerCalls++;
      if (providerSubmissionMode === 'rejected') return new Response(null, { status: 422 });
      if (providerSubmissionMode === 'unknown') throw new TypeError('fixture lost submission response');
      const payload = await request.json();
      providerRequests.push(payload);
      assertEquals(payload.async, true);
      assert(!JSON.stringify(payload).includes(origin));
      assert(!JSON.stringify(payload).includes(environment.SMILE_ENCRYPTION_KEY));
      const image = await Image.decode(Uint8Array.from(atob(payload.input.images[0].data.split(',')[1]), (char) => char.charCodeAt(0)));
      assert(image.width < 64 && image.height < 64, 'the provider receives only the selected crop');
      image.fill(0x112233ff);
      providerOutput = `data:image/png;base64,${asBase64(await image.encode())}`;
      return Response.json(providerSubmissionMode === 'inline'
        ? { id: 'aig_fixture', status: 'completed', data: { url: 'https://polza.ai/fixture-result.png' } }
        : { id: 'aig_fixture', status: 'pending' });
    }
    if (url.hostname === 'polza.ai' && url.pathname === '/fixture-result.png') return new Response(null, { status: 503 });
    if (url.hostname === 'polza.ai' && url.pathname === '/api/v1/media/aig_fixture') {
      if (providerReadFail) return Response.json({ error: 'unavailable' }, { status: 503 });
      return Response.json(providerReady ? { status: 'completed', data: { url: providerOutput } }
        : { id: 'aig_fixture', status: 'processing' });
    }
    throw new Error(`Unexpected fixture request: ${request.method} ${url.origin}${url.pathname}`);
  };

  try {
    await import('./index.ts');
    assert(handler);
    const call = async (id: number, body: unknown, authenticated = true) => handler!(new Request(`${origin}/functions/v1/smile-preview`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(authenticated ? { 'x-telegram-initdata': await signedInitData(id) } : {}) },
      body: JSON.stringify(body),
    }));
    await test.step('authentication and permission failures deny access', async () => {
      assertEquals((await call(101, { action: 'prepare', consent: true }, false)).status, 401);
      for (const id of [103, 104, 105]) assertEquals((await call(id, { action: 'prepare', consent: true })).status, 403);
      permissionsFail = true;
      assertEquals((await call(101, { action: 'prepare', consent: true })).status, 503);
      permissionsFail = false;
      bucketPublic = true;
      assertEquals((await call(101, { action: 'prepare', consent: true })).status, 503);
      bucketPublic = false;
      assertEquals(providerCalls, 0);
      assertEquals(objects.size, 0);
    });
    let prepared: { jobId: string; photo: { path: string }; mask: { path: string }; rehabilitationModes: string[]; shapes: string[]; encryption: { algorithm: 'AES-GCM'; key: string } };
    await test.step('an invited tester prepares an encrypted private job', async () => {
      const response = await call(102, { action: 'prepare', consent: true });
      assertEquals(response.status, 200);
      assertEquals(response.headers.get('cache-control'), 'no-store');
      prepared = await response.json();
      assertEquals(prepared.rehabilitationModes, ['total', 'front']);
      assertEquals(prepared.shapes, ['natural', 'original', 'square', 'triangular', 'rounded']);
      assert(prepared.photo.path.endsWith('/source.enc'));
      assert(prepared.mask.path.endsWith('/mask.enc'));
      assertEquals(atob(prepared.encryption.key).length, 32);
      assert(prepared.encryption.key !== environment.SMILE_ENCRYPTION_KEY);
      const photo = new Image(64, 64).fill(0xaabbccff);
      const mask = new Image(64, 64).fill(0x000000ff);
      for (let y = 40; y < 46; y++) for (let x = 20; x < 32; x++) mask.setPixelAt(x + 1, y + 1, 0xffffffff);
      for (const [kind, image, path] of [['photo', photo, prepared.photo.path], ['mask', mask, prepared.mask.path]] as const) {
        const blob = await encryptSmileImage(new Blob([copiedBuffer(await image.encode())]), prepared.encryption, prepared.jobId, kind);
        objects.set(path, new Uint8Array(await blob.arrayBuffer()));
      }
    });
    await test.step('another participant cannot read or delete this job', async () => {
      assertEquals((await call(101, { action: 'status', jobId: prepared.jobId })).status, 404);
      const count = objects.size;
      assertEquals((await call(101, { action: 'delete', jobId: prepared.jobId })).status, 200);
      assertEquals(objects.size, count);
    });
    await test.step('generation preserves protected pixels and stores only encrypted output', async () => {
      const response = await call(102, {
        action: 'generate', jobId: prepared.jobId,
        settings: { teeth: [11], shades: { '11': 'BL1' }, shape: 'original', zenithMode: 'preserve', translucency: 'natural' },
      });
      assertEquals(response.status, 200);
      await Promise.all(work);
      const manifestPath = prepared.photo.path.replace('source.enc', 'manifest.json');
      const manifest = JSON.parse(new TextDecoder().decode(objects.get(manifestPath)));
      assertEquals(manifest.providerId, 'aig_fixture');
      // Survive the old 100-second worker timeout / 150-second stale cutoff.
      manifest.startedAt = Date.now() - 180_000;
      objects.set(manifestPath, new TextEncoder().encode(JSON.stringify(manifest)));
      assertEquals((await (await call(102, { action: 'status', jobId: prepared.jobId })).json()).status, 'processing');
      providerReadFail = true;
      assertEquals((await (await call(102, { action: 'status', jobId: prepared.jobId })).json()).status, 'processing');
      providerReadFail = false;
      providerReady = true;
      const statusResponse = await call(102, { action: 'status', jobId: prepared.jobId });
      const status = await statusResponse.json();
      assertEquals(status.status, 'done');
      assertEquals(providerCalls, 1);
      assertEquals(providerRequests[0].input.images.length, 2, 'legacy jobs retain their photo and mask contract');
      assert(providerRequests[0].input.prompt.includes('Leave the lower teeth'));
      const resultPath = `${prepared.photo.path.slice(0, -'source.enc'.length)}result.enc`;
      const cipher = objects.get(resultPath);
      assert(cipher);
      assertEquals(cipher[0], 1);
      const plain = await decryptSmileImage(new Blob([copiedBuffer(cipher)]), status.encryption, prepared.jobId, 'result');
      const image = await Image.decode(new Uint8Array(await plain.arrayBuffer()));
      assertEquals(image.getPixelAt(1, 1), 0xaabbccff);
      assertEquals(image.getPixelAt(22, 42), 0x112233ff);
      const repeated = await call(102, { action: 'generate', jobId: prepared.jobId });
      assertEquals((await repeated.json()).status, 'done');
      assertEquals(providerCalls, 1);
    });
    await test.step('deletion removes source, mask, result and metadata', async () => {
      assertEquals((await call(102, { action: 'delete', jobId: prepared.jobId })).status, 200);
      const remaining = [...objects.keys()].filter((path) => path.startsWith(`102/smile-pilot/${prepared.jobId}/`));
      assert(remaining.every((path) => path.endsWith('/running.json')), 'only a non-image deletion lock may remain');
      assertEquals((await call(102, { action: 'status', jobId: prepared.jobId })).status, 404);
    });
    await test.step('delete wins an atomic race against a delayed generation lock', async () => {
      const preparedResponse = await call(102, { action: 'prepare', consent: true });
      assertEquals(preparedResponse.status, 200);
      const job = await preparedResponse.json();
      let reached!: () => void, release!: () => void;
      const lockReached = new Promise<void>((resolve) => { reached = resolve; });
      const lockReleased = new Promise<void>((resolve) => { release = resolve; });
      beforeObjectInsert = async (path, bytes) => {
        if (path === `102/smile-pilot/${job.jobId}/running.json` && !JSON.parse(new TextDecoder().decode(bytes)).deleted) {
          reached();
          await lockReleased;
        }
      };
      const pending = call(102, {
        action: 'generate', jobId: job.jobId,
        settings: { teeth: [11], shades: { '11': 'BL1' }, shape: 'original', zenithMode: 'preserve', translucency: 'natural' },
      });
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([lockReached, new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => reject(new Error('generation did not reach the fixture lock')), 2000);
        })]);
        clearTimeout(timeout);
        assertEquals((await call(102, { action: 'delete', jobId: job.jobId })).status, 200);
      } finally {
        clearTimeout(timeout);
        release();
        beforeObjectInsert = undefined;
      }
      assertEquals((await pending).status, 404);
      assertEquals(providerCalls, 1);
      const remaining = [...objects.keys()].filter((path) => path.startsWith(`102/smile-pilot/${job.jobId}/`));
      assertEquals(remaining, [`102/smile-pilot/${job.jobId}/running.json`]);
    });
    await test.step('deletion cannot be undone by a status check finishing at the same time', async () => {
      const job = await (await call(102, { action: 'prepare', consent: true })).json();
      const photo = new Image(64, 64).fill(0xaabbccff), mask = new Image(64, 64).fill(0x000000ff);
      for (let y = 40; y < 46; y++) for (let x = 20; x < 32; x++) mask.setPixelAt(x + 1, y + 1, 0xffffffff);
      for (const [kind, image, path] of [['photo', photo, job.photo.path], ['mask', mask, job.mask.path]] as const) {
        const encrypted = await encryptSmileImage(new Blob([copiedBuffer(await image.encode())]), job.encryption, job.jobId, kind);
        objects.set(path, new Uint8Array(await encrypted.arrayBuffer()));
      }
      await call(102, { action: 'generate', jobId: job.jobId, settings: {
        teeth: [11], shades: { '11': 'BL1' }, shape: 'original', zenithMode: 'preserve', translucency: 'natural',
      } });
      await Promise.all(work);
      let reached!: () => void, release!: () => void;
      const reachedPromise = new Promise<void>((resolve) => { reached = resolve; });
      const releasedPromise = new Promise<void>((resolve) => { release = resolve; });
      let paused = false;
      beforeObjectInsert = async (path, bytes) => {
        if (!paused && path === `102/smile-pilot/${job.jobId}/manifest.json` && JSON.parse(new TextDecoder().decode(bytes)).status === 'done') {
          paused = true; reached(); await releasedPromise;
        }
      };
      const finishing = call(102, { action: 'status', jobId: job.jobId });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([reachedPromise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('finish lock not reached')), 2000); })]);
        assertEquals((await call(102, { action: 'delete', jobId: job.jobId })).status, 200);
      } finally { clearTimeout(timer); release(); beforeObjectInsert = undefined; }
      assertEquals((await finishing).status, 404);
      assertEquals((await call(102, { action: 'status', jobId: job.jobId })).status, 404);
      const remaining = [...objects.keys()].filter((path) => path.startsWith(`102/smile-pilot/${job.jobId}/`));
      assertEquals(remaining, [`102/smile-pilot/${job.jobId}/running.json`]);
      assertEquals(providerCalls, 2);
    });
    await test.step('crop modes advertise support and process both arches with one provider photo', async () => {
      for (const rehabilitationMode of ['total', 'front'] as const) {
        const response = await call(102, { action: 'prepare', consent: true });
        assertEquals(response.status, 200);
        const job = await response.json();
        assertEquals(job.rehabilitationModes, ['total', 'front']);
        const source = new Image(64, 64).fill(0xaabbccff);
        const mask = new Image(64, 64).fill(0x000000ff);
        for (let y = 36; y < 40; y++) for (let x = 22; x < 34; x++) mask.setPixelAt(x + 1, y + 1, 0xffffffff);
        for (let y = 44; y < 48; y++) for (let x = 23; x < 33; x++) mask.setPixelAt(x + 1, y + 1, 0xffffffff);
        for (const [kind, image, path] of [['photo', source, job.photo.path], ['mask', mask, job.mask.path]] as const) {
          const encrypted = await encryptSmileImage(new Blob([copiedBuffer(await image.encode())]), job.encryption, job.jobId, kind);
          objects.set(path, new Uint8Array(await encrypted.arrayBuffer()));
        }
        const callsBefore = providerCalls;
        const baseSettings = { rehabilitationMode, shape: 'rounded', zenithMode: 'preserve', translucency: 'natural' };
        const invalid = await call(102, { action: 'generate', jobId: job.jobId, settings: baseSettings });
        assertEquals(invalid.status, 400, 'a missing shared shade must fail before a paid request');
        assertEquals(providerCalls, callsBefore);
        const generated = await call(102, { action: 'generate', jobId: job.jobId, settings: { ...baseSettings, shade: 'A1' } });
        assertEquals(generated.status, 200);
        await Promise.all(work);
        assertEquals(providerCalls, callsBefore + 1);
        const request = providerRequests.at(-1)!;
        assertEquals(request.input.images.length, 1);
        assertEquals(request.input.images[0].type, 'base64');
        assert(request.input.prompt.includes('BOTH the UPPER and LOWER jaws'));
        assert(request.input.prompt.includes('COMMON SHADE: A1'));
        assert(!request.input.prompt.includes('Leave the lower teeth'));
        assert(!request.input.prompt.includes('SECOND image'));
        if (rehabilitationMode === 'front') {
          assert(request.input.prompt.includes('from canine to canine inclusive'));
          assert(request.input.prompt.includes('ALL premolars and molars on BOTH sides of BOTH jaws'));
        } else assert(request.input.prompt.includes('change ALL already visible teeth'));
        const status = await (await call(102, { action: 'status', jobId: job.jobId })).json();
        assertEquals(status.status, 'done');
        const resultPath = `${job.photo.path.slice(0, -'source.enc'.length)}result.enc`;
        const encryptedResult = objects.get(resultPath);
        assert(encryptedResult);
        const plain = await decryptSmileImage(new Blob([copiedBuffer(encryptedResult)]), status.encryption, job.jobId, 'result');
        const result = await Image.decode(new Uint8Array(await plain.arrayBuffer()));
        assertEquals(result.getPixelAt(28, 39), 0x112233ff, 'upper interior uses generated pixels');
        assertEquals(result.getPixelAt(28, 47), 0x112233ff, 'lower interior uses generated pixels');
        assertEquals(result.getPixelAt(1, 1), source.getPixelAt(1, 1));
        assertEquals((await (await call(102, { action: 'generate', jobId: job.jobId })).json()).status, 'done');
        assertEquals(providerCalls, callsBefore + 1, 'status and repeat clicks cannot generate twice');
        assertEquals((await call(102, { action: 'delete', jobId: job.jobId })).status, 200);
        assertEquals((await call(102, { action: 'status', jobId: job.jobId })).status, 404);
      }
    });
    await test.step('download recovery retains provider ID; rejected and unacknowledged submissions remain distinct', async () => {
      for (const submissionMode of ['inline', 'rejected', 'unknown'] as const) {
        providerSubmissionMode = submissionMode;
        const job = await (await call(102, { action: 'prepare', consent: true })).json();
        const photo = new Image(64, 64).fill(0xaabbccff), mask = new Image(64, 64).fill(0x000000ff);
        for (let y = 40; y < 46; y++) for (let x = 20; x < 32; x++) mask.setPixelAt(x + 1, y + 1, 0xffffffff);
        for (const [kind, image, path] of [['photo', photo, job.photo.path], ['mask', mask, job.mask.path]] as const) {
          const cipher = await encryptSmileImage(new Blob([copiedBuffer(await image.encode())]), job.encryption, job.jobId, kind);
          objects.set(path, new Uint8Array(await cipher.arrayBuffer()));
        }
        const callsBefore = providerCalls;
        await call(102, { action: 'generate', jobId: job.jobId, settings: {
          teeth: [11], shades: { '11': 'BL1' }, shape: 'original', zenithMode: 'preserve', translucency: 'natural',
        } });
        await Promise.all(work);
        const path = job.photo.path.replace('source.enc', 'manifest.json');
        const manifest = JSON.parse(new TextDecoder().decode(objects.get(path)));
        if (submissionMode === 'inline') {
          assertEquals(manifest.providerId, 'aig_fixture'); assertEquals(manifest.status, 'processing');
          providerReady = true;
          assertEquals((await (await call(102, { action: 'status', jobId: job.jobId })).json()).status, 'done');
        } else if (submissionMode === 'rejected') {
          assertEquals(manifest.status, 'failed'); assertEquals(manifest.errorCode, 'provider_rejected');
        } else {
          assertEquals(manifest.status, 'processing'); assertEquals(manifest.providerId, undefined);
          manifest.startedAt = Date.now() - 75_000;
          objects.set(path, new TextEncoder().encode(JSON.stringify(manifest)));
          const runningPath = job.photo.path.replace('source.enc', 'running.json');
          objects.set(runningPath, new TextEncoder().encode(JSON.stringify({ startedAt: manifest.startedAt })));
          const stillSubmitting = await (await call(102, { action: 'status', jobId: job.jobId })).json();
          assertEquals(stillSubmitting.status, 'processing'); assertEquals(stillSubmitting.stage, 'submitting');
          manifest.startedAt = Date.now() - 180_000;
          objects.set(path, new TextEncoder().encode(JSON.stringify(manifest)));
          objects.set(job.photo.path.replace('source.enc', 'running.json'), new TextEncoder().encode(JSON.stringify({ startedAt: manifest.startedAt })));
          const status = await (await call(102, { action: 'status', jobId: job.jobId })).json();
          assertEquals(status.status, 'processing'); assertEquals(status.stage, 'confirmation_pending');
        }
        assertEquals(providerCalls, callsBefore + 1, 'recovery never creates a second generation');
      }
      providerSubmissionMode = 'pending';
    });
    await test.step('a stale recovery cannot erase an acknowledgement or a completed manifest', async () => {
      for (const terminal of [false, true]) {
        providerReady = false;
        const job = await (await call(102, { action: 'prepare', consent: true })).json();
        const photo = new Image(64, 64).fill(0xaabbccff), mask = new Image(64, 64).fill(0x000000ff);
        for (let y = 40; y < 46; y++) for (let x = 20; x < 32; x++) mask.setPixelAt(x + 1, y + 1, 0xffffffff);
        for (const [kind, image, path] of [['photo', photo, job.photo.path], ['mask', mask, job.mask.path]] as const) {
          const cipher = await encryptSmileImage(new Blob([copiedBuffer(await image.encode())]), job.encryption, job.jobId, kind);
          objects.set(path, new Uint8Array(await cipher.arrayBuffer()));
        }
        const base = `102/smile-pilot/${job.jobId}`, manifestPath = `${base}/manifest.json`;
        let generationReached!: () => void, releaseGeneration!: () => void;
        let recoveryReached!: () => void, releaseRecovery!: () => void;
        const generationPaused = new Promise<void>((resolve) => { generationReached = resolve; });
        const generationReleased = new Promise<void>((resolve) => { releaseGeneration = resolve; });
        const recoveryPaused = new Promise<void>((resolve) => { recoveryReached = resolve; });
        const recoveryReleased = new Promise<void>((resolve) => { releaseRecovery = resolve; });
        const waitFor = async (promise: Promise<void>) => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([promise, new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error('recovery race barrier not reached')), 2000);
            })]);
          } finally { clearTimeout(timer); }
        };
        let writePaused = false, listPaused = false;
        beforeObjectInsert = async (path, bytes) => {
          if (!writePaused && path === manifestPath && JSON.parse(new TextDecoder().decode(bytes)).status === 'processing') {
            // The atomic running marker exists, but this request has not yet
            // replaced prepared. Another status request can read that old state.
            writePaused = true; generationReached(); await generationReleased;
          }
        };
        const callsBefore = providerCalls;
        const generating = call(102, { action: 'generate', jobId: job.jobId, settings: {
          teeth: [11], shades: { '11': 'A1' }, shape: 'original', zenithMode: 'preserve', translucency: 'natural',
        } });
        let staleStatus: Promise<Response> | undefined;
        try {
          await waitFor(generationPaused);
          afterObjectList = async (prefix) => {
            if (!listPaused && prefix === base) {
              // Snapshot contains running.json, but no result. Hold this stale
              // recovery until the actual worker persists its acknowledgement.
              listPaused = true; recoveryReached(); await recoveryReleased;
            }
          };
          staleStatus = call(102, { action: 'status', jobId: job.jobId });
          await waitFor(recoveryPaused);
          releaseGeneration();
          assertEquals((await generating).status, 200);
          await Promise.all(work);
          assertEquals(JSON.parse(new TextDecoder().decode(objects.get(manifestPath))).providerId, 'aig_fixture');
          if (terminal) {
            providerReady = true;
            assertEquals((await (await call(102, { action: 'status', jobId: job.jobId })).json()).status, 'done');
          }
          releaseRecovery();
          assertEquals((await staleStatus).status, 200);
          const durable = JSON.parse(new TextDecoder().decode(objects.get(manifestPath)));
          assertEquals(durable.providerId, 'aig_fixture', 'a stale status read cannot discard the paid task ID');
          assertEquals(durable.status, terminal ? 'done' : 'processing', 'a stale status read cannot replace terminal state');
          providerReady = true;
          assertEquals((await (await call(102, { action: 'status', jobId: job.jobId })).json()).status, 'done');
          assertEquals(providerCalls, callsBefore + 1, 'recovery keeps polling the original task');
          assertEquals((await call(102, { action: 'delete', jobId: job.jobId })).status, 200);
        } finally {
          releaseGeneration(); releaseRecovery();
          beforeObjectInsert = undefined; afterObjectList = undefined;
          await generating;
          await staleStatus;
        }
      }
    });
    await test.step('closed paid pilot requires a price confirmation for admins and invitees and denies other accounts', async () => {
      Deno.env.set('SMILE_PILOT_BILLING', '1');
      try {
        for (const id of [101, 102]) {
          assertEquals((await call(id, { action: 'prepare', consent: true })).status, 409);
          const prepared = await call(id, { action: 'prepare', consent: true, confirmedCost: 3 });
          assertEquals(prepared.status, 200);
          const job = await prepared.json();
          assertEquals(job.generationCost, 3);
          assertEquals((await call(id, { action: 'delete', jobId: job.jobId })).status, 200);
        }
        for (const id of [103, 104, 105]) {
          assertEquals((await call(id, { action: 'prepare', consent: true, confirmedCost: 3 })).status, 403);
        }
      } finally { Deno.env.set('SMILE_PILOT_BILLING', '0'); }
    });
    await test.step('paid release requires a quote, reserves once, refunds failures and respects a paused release', async () => {
      Deno.env.set('SMILE_PUBLIC_RELEASE', '1');
      assertEquals((await call(106, { action: 'prepare', consent: true, confirmedCost: 3 })).status, 403);
      assertEquals((await call(103, { action: 'prepare', consent: false, confirmedCost: 3 })).status, 400);
      providerReady = false;
      providerSubmissionMode = 'pending';
      const callsBefore = providerCalls;
      const settings = { teeth:[11], shades:{'11':'A1'}, shape:'original', zenithMode:'preserve', translucency:'natural' };
      const prepare = async (user = 103, price = 3) => {
        const response = await call(user, { action:'prepare', consent:true, confirmedCost:price });
        assertEquals(response.status, 200);
        const job = await response.json();
        assertEquals(job.generationCost, price);
        const photo = new Image(64,64).fill(0xaabbccff), mask = new Image(64,64).fill(0x000000ff);
        for (let y=40; y<46; y++) for (let x=20; x<32; x++) mask.setPixelAt(x+1,y+1,0xffffffff);
        for (const [kind, image, path] of [['photo',photo,job.photo.path],['mask',mask,job.mask.path]] as const) {
          const cipher = await encryptSmileImage(new Blob([copiedBuffer(await image.encode())]),job.encryption,job.jobId,kind);
          objects.set(path,new Uint8Array(await cipher.arrayBuffer()));
        }
        return job.jobId as string;
      };

      assertEquals((await call(103,{action:'prepare',consent:true})).status,409);
      const jobId=await prepare();
      const generation = { action:'generate', jobId, confirmedCost:3, settings };
      assertEquals((await call(103,{ ...generation, confirmedCost:0 })).status,409);
      balances.set(103,2);
      const denied=await call(103,generation);
      assertEquals(denied.status,402);
      assertEquals(await denied.json(),{error:'insufficient_generations',balance:2});
      assertEquals(ledger.size,0);
      assertEquals(providerCalls,callsBefore);
      balances.set(103,6);
      const starts=await Promise.all([call(103,generation),call(103,generation)]);
      for (const start of starts) {
        assertEquals(start.status,200);
        assertEquals((await start.json()).billing,'reserved');
      }
      await Promise.all(work);
      assertEquals(balances.get(103),3);
      assertEquals(providerCalls,callsBefore+1);
      assertEquals((await call(102,{ action:'status',jobId })).status,404);
      assertEquals((await call(103,{ action:'delete',jobId })).status,409);

      // A public user can still finish and download an already paid job after a pause.
      Deno.env.set('SMILE_PUBLIC_RELEASE','0');
      assertEquals((await call(103,{ action:'prepare',consent:true,confirmedCost:3 })).status,403);
      providerReady = true;
      for (let i=0; i<2; i++) {
        const ready = await (await call(103,{action:'status',jobId})).json();
        assertEquals([ready.status,ready.billing],['done','charged']);
      }
      assertEquals((await call(103,{action:'delete',jobId})).status,200);
      assertEquals(balances.get(103),3);
      assertEquals(ledger.get(jobId)?.state,'charged');

      Deno.env.set('SMILE_PUBLIC_RELEASE','1');
      const failedId=await prepare();
      providerSubmissionMode='rejected';
      assertEquals((await call(103,{...generation,jobId:failedId})).status,200);
      await Promise.all(work);
      for (let i=0; i<2; i++) {
        const failure=await (await call(103,{action:'status',jobId:failedId})).json();
        assertEquals([failure.status,failure.billing],['failed','refunded']);
      }
      assertEquals(balances.get(103),3);
      assertEquals(providerCalls,callsBefore+2);

      // Two tabs with the same zero-price quote must never produce a paid fallback.
      balances.set(107, 0);
      assertEquals((await call(107,{action:'prepare',consent:true,confirmedCost:3})).status,409);
      const first = await prepare(107,0);
      const second = await prepare(107,0);
      const free = { ...generation, jobId:first, confirmedCost:0 };
      assertEquals((await call(107,free)).status,200);
      await Promise.all(work);
      const returned = await (await call(107,{action:'status',jobId:first})).json();
      assertEquals([returned.billing, returned.generationCost,balances.get(107)],['refunded',0,0]);
      providerReady = false;
      providerSubmissionMode = 'pending';
      const third = await prepare(107,0);
      const compete = await Promise.all([second,third].map(jobId => call(107,{...free,jobId})));
      assertEquals(compete.map(r => r.status).sort(),[200,409]);
      const winner = compete[0].status === 200 ? second : third;
      const reservation = await compete.find(r => r.status === 200)!.json();
      assertEquals([reservation.generationCost, reservation.balance],[0,0]);
      await Promise.all(work);
      providerReady = true;
      const done = await (await call(107,{action:'status',jobId:winner})).json();
      assertEquals([done.status,done.billing,done.generationCost],['done','charged',0]);
      assertEquals(await (await call(107,{action:'latest'})).json(),{jobId:winner,status:'done'});
      assertEquals(await (await call(101,{action:'latest',user_id:107})).json(),{jobId:null});
      assertEquals((await call(107,{action:'latest'},false)).status,401);
      assertEquals((await call(107,{action:'delete',jobId:winner})).status,200);
      assertEquals(await (await call(107,{action:'latest'})).json(),{jobId:null});
      assertEquals((await call(107,{action:'prepare',consent:true,confirmedCost:0})).status,409);
      const next = await prepare(107,3);
      assertEquals((await call(107,{...generation,jobId:next})).status,402);
      assertEquals(balances.get(107),0);
      assertEquals(providerCalls,callsBefore+4);
      Deno.env.set('SMILE_BACKGROUND','1');
      balances.set(103,30);
      const tick=(jobId:string,secret='fixture-internal')=>handler!(new Request(origin+'/functions/v1/smile-preview',{
        method:'POST',headers:{'content-type':'application/json','x-internal-secret':secret},
        body:JSON.stringify({action:'worker',jobId,user_id:12345})}));
      for(const delivery of ['none','photo-v1','link-v1','unapproved','deleted','unknown'] as const){
        providerReady=false;providerSubmissionMode=delivery==='unknown'?'unknown':'pending';
        const before=providerCalls, messages=outgoing.length;
        const jobId=await prepare(103,3);
        const request={action:'generate',confirmedCost:3,jobId,delivery:delivery==='deleted'?'photo-v1':delivery,settings:{
          rehabilitationMode:'total',shade:'A1',shape:'natural',zenithMode:'preserve',translucency:'natural'}};
        assertEquals((await call(103,request)).status,200);
        assertEquals((await call(103,request)).status,200);
        assertEquals(queue.get(jobId)?.payload?.includes('natural'),false);
        assertEquals((await tick(jobId,'wrong')).status,403);
        assertEquals(providerCalls,before);
        // No more app polling. Only the private worker can make progress.
        assertEquals((await tick(jobId)).status,200);
        assertEquals(queue.get(jobId)?.payload,null);
        assertEquals(providerCalls,before+1);
        if (delivery === 'none') {
          // Lose the Storage acknowledgement after the provider accepted it.
          const path='103/smile-pilot/'+jobId+'/manifest.json';
          const raw=JSON.parse(new TextDecoder().decode(objects.get(path)!));
          assertEquals(raw.providerId,'aig_fixture');
          delete raw.providerId;
          objects.set(path,new TextEncoder().encode(JSON.stringify(raw)));
          assert(queue.get(jobId)?.task_cipher);
          assert(!queue.get(jobId)?.task_cipher.includes('aig_fixture'));
          providerReadFail=true;
          await tick(jobId);
          providerReadFail=false;
          assertEquals(queue.get(jobId)?.issue_stage,'poll');
          assertEquals(queue.get(jobId)?.issue_code,'provider_unavailable');
          assertEquals(Number(queue.get(jobId)?.issue_http),503);
          assertEquals(ledger.get(jobId)?.state,'reserved');
        } else if (delivery === 'unknown') {
          assertEquals(queue.get(jobId)?.issue_stage,'submit');
          assertEquals(queue.get(jobId)?.issue_code,'provider_unavailable');
          assertEquals(queue.get(jobId)?.task_cipher,undefined);
        }
        await tick(jobId);
        providerReady=true;
        if(delivery==='deleted'){
          await call(103,{action:'status',jobId});
          await call(103,{action:'delete',jobId});
        }
        await Promise.all([tick(jobId),tick(jobId)]);
        await tick(jobId);
        assertEquals(ledger.get(jobId)?.state,delivery==='unknown'?'reserved':'charged',delivery);
        assertEquals(providerCalls,before+1);
        const sent=delivery==='photo-v1'||delivery==='link-v1';
        assertEquals(outgoing.length,messages+(sent?1:0),delivery);
        if(sent){
          const msg=outgoing.at(-1)!;
          assertEquals([msg.to,msg.photo,msg.spoiler],[103,delivery==='photo-v1',delivery==='photo-v1']);
          assert(msg.markup.includes('try_result_'+jobId));
          assertEquals(queue.get(jobId)?.receipt,'sent');
        }
      }
      Deno.env.set('SMILE_TELEGRAM_PORTRAIT','1');
      providerSubmissionMode='pending';providerReady=true;
      for(const after of [false,true]){
        const id=await prepare(103,3);
        const count=providerCalls,outbox=outgoing.length,balance=balances.get(103)!;
        const send={action:'generate',jobId:id,confirmedCost:3,delivery:after?'link-v1':'portrait-v2',
          settings:{rehabilitationMode:'total',shape:'natural',shade:'A1',zenithMode:'preserve',translucency:'natural'}};
        const opt={jobId:id,portraitConsent:'portrait-v2'};
        if(after){
          await call(103,send);await tick(id);await tick(id);
          assertEquals(outgoing.at(-1)?.photo,false);
        }else{
          assertEquals((await call(103,send)).status,403);
          assertEquals(providerCalls,count);
        }
        assertEquals((await call(103,{action:'portrait-upload',jobId:id})).status,403);
        assertEquals((await call(102,{action:'portrait-upload',...opt})).status,404);
        const upload=await (await call(103,{action:'portrait-upload',...opt})).json();
        assertEquals(upload.jobId,id);
        const header=new DataView(new ArrayBuffer(20));header.setUint32(0,0x4c465032);
        [33,58,64,64,0,0,64,64].forEach((v,i)=>header.setUint16(4+i*2,v));
        const bg=new Image(144,192).fill(0x435465ff);
        for(let x=33;x<97;x++)for(let y=58;y<122;y++)bg.setPixelAt(x+1,y+1,0x000000ff);
        const encrypted=await encryptSmileImage(new Blob([header.buffer,copiedBuffer(await bg.encode())]),upload.encryption,id,'frame');
        const path='103/smile-pilot/'+id+'/frame.enc';
        objects.set(path,new Uint8Array(await encrypted.arrayBuffer()));
        if(after){
          assertEquals((await call(103,{action:'portrait-send',...opt})).status,200);
        }else{
          assertEquals((await call(103,{...send,...opt})).status,200);
          await tick(id);
        }
        await Promise.all([tick(id),tick(id)]);
        await tick(id);
        assertEquals(queue.get(id)?.receipt,'sent');
        assertEquals(objects.has(path),false);
        assertEquals(outgoing.length,outbox+(after?2:1));
        assertEquals(outgoing.at(-1)?.to,103);
        assertEquals(outgoing.at(-1)?.photo,true);
        const full=await Image.decode(sentImages.at(-1)!);
        assertEquals([full.width,full.height],[144,192]);
        assertEquals(full.getPixelAt(1,1),0x435465ff);
        assertEquals(full.getPixelAt(34,59),0xaabbccff);
        assertEquals(full.getPixelAt(60,102),0x112233ff);
        const duplicate=await (await call(103,{action:'portrait-send',...opt})).json();
        assertEquals(duplicate.receipt,'sent');
        assertEquals(providerCalls,count+1);
        assertEquals(balances.get(103),balance-3);
      }
    });
  } finally {
    globalThis.fetch = originalFetch;
    Deno.serve = originalServe;
    runtime.EdgeRuntime = previousRuntime;
    for (const [name, value] of previous) value === undefined ? Deno.env.delete(name) : Deno.env.set(name, value);
  }
});
