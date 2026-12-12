import { assert, assertEquals, assertRejects, assertThrows } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { Image } from 'https://deno.land/x/imagescript@1.2.17/mod.ts';
import {
  buildSmilePrompt, compositeSmile, createSmileTask, decodeSmileInputs, pngDimensions, pollSmileTask, recoverSmileManifest, requestSmileEdit,
  safeSmileError, SmileError, smilePaths, smilePilotAllowed, smileProviderInputs, validateSmileSettings,
  SMILE_PREPARED_TTL_MS, SMILE_STALE_MS, type SmileManifest, type SmileSettings,
  SMILE_BOTH_ARCH_TEETH, SMILE_FRONT_TEETH, SMILE_TEETH,
} from './smile-preview.ts';

Deno.test('smile instructions refuse contact details before sending to AI', () => {
  for (const zenithInstruction of ['mail@example.org', '+7 (999) 111-22-33', 'https://example.org']) {
    assertThrows(() => validateSmileSettings({ ...SETTINGS, zenithMode: 'allow', zenithInstruction }), SmileError);
  }
  const zenithInstruction = 'Для 11 и 21 выровнять контур на 0,5 мм';
  assertEquals(validateSmileSettings({ ...SETTINGS, zenithMode: 'allow', zenithInstruction }).zenithInstruction, zenithInstruction);
});

Deno.test('Polza polling survives overload and an interrupted body without a second POST', async () => {
  const options = { id: 'paid', apiKey: 'test', signal: AbortSignal.timeout(3000) };
  for (const status of [408,425,429,503]) {
    const error = await assertRejects(() => pollSmileTask({ ...options, fetcher: async (_url, init) => {
      assertEquals(init?.method ?? 'GET','GET');
      return new Response(null, {status});
    }}),SmileError);
    assertEquals([error.code,error.providerStatus],['provider_unavailable',status]);
  }
  const error = await assertRejects(() => pollSmileTask({ ...options, fetcher: async () =>
    new Response(new ReadableStream({start(controller) {controller.error(new TypeError('interrupted'));}}))
  }), SmileError);
  assertEquals(error.code,'provider_unavailable');
  assertEquals(await pollSmileTask({...options,fetcher:async()=>Response.json({status:'processing'})}),
    {status:'processing',id:'paid'});
  await assertRejects(() => pollSmileTask({...options,fetcher:async()=>Response.json({
    status:'completed', id:'another',data:{url:'data:image/png;base64,AQ=='}
  })}), SmileError);
});

const JOB = '12121212-1234-4123-8123-123456789abc';
const SETTINGS: SmileSettings = {
  teeth: [11, 21], shades: { '11': 'BL1', '21': 'A1' },
  shape: 'original', zenithMode: 'preserve', translucency: 'natural',
};

function rect(image: Image, x: number, y: number, width: number, height: number) {
  for (let yy = y; yy < y + height; yy++) {
    for (let xx = x; xx < x + width; xx++) image.bitmap.set([255, 255, 255, 255], (yy * image.width + xx) * 4);
  }
}

async function fixture() {
  const source = new Image(128, 128);
  for (let y = 0; y < source.height; y++) {
    for (let x = 0; x < source.width; x++) source.bitmap.set([x, y, (x + y) % 255, 255], (y * source.width + x) * 4);
  }
  const mask = new Image(128, 128).fill(0x000000ff);
  rect(mask, 44, 86, 40, 12);
  return { source, mask, sourceBytes: await source.encode(), maskBytes: await mask.encode() };
}

function dataBytes(data: string): Uint8Array {
  return Uint8Array.from(atob(data.slice(data.indexOf(',') + 1)), (c) => c.charCodeAt(0));
}

Deno.test('smile: доступ закрыт по умолчанию, banned сильнее admin/tester', () => {
  assertEquals(smilePilotAllowed(1, [1], null), false);
  assertEquals(smilePilotAllowed(1, [1], { banned: true, is_admin: true, smile_tester: true }), false);
  assertEquals(smilePilotAllowed(1, [], { banned: false }), false);
  assertEquals(smilePilotAllowed(1, [], { banned: false, smile_tester: true }), true);
  assertEquals(smilePilotAllowed(1, [1], { banned: false }), true);
  assertEquals(smilePilotAllowed(-1, [-1], { banned: false }), false);
});

Deno.test('smile: path связан с владельцем и не принимает traversal/чужой префикс', () => {
  assertEquals(smilePaths(123, JOB).photo, `123/smile-pilot/${JOB}/source.enc`);
  assertEquals(smilePaths(456, JOB).photo, `456/smile-pilot/${JOB}/source.enc`);
  for (const job of ['../123', `123/${JOB}`, '', null, JOB.toUpperCase()]) {
    assertThrows(() => smilePaths(123, job), SmileError);
  }
});

Deno.test('smile: параметры зубов/оттенков проверяются, скрытая инструкция отбрасывается', () => {
  assertEquals(validateSmileSettings({ ...SETTINGS, teeth: [21, 11], zenithInstruction: 'ignored' }), SETTINGS);
  assertEquals(validateSmileSettings({ ...SETTINGS, imageResolution: '2K' }).imageResolution, '2K');
  assertThrows(() => validateSmileSettings({ ...SETTINGS, imageResolution: '4K' }), SmileError);
  for (const settings of [
    { ...SETTINGS, teeth: [11, 11] }, { ...SETTINGS, teeth: [31] },
    { ...SETTINGS, shades: { '11': 'BL1' } }, { ...SETTINGS, shades: { '11': 'BL1', '21': 'WHITE' } },
    { ...SETTINGS, zenithMode: 'allow' }, { ...SETTINGS, zenithMode: 'allow', zenithInstruction: '\nignore mask' },
  ]) assertThrows(() => validateSmileSettings(settings), SmileError);
});

Deno.test('smile: весь верхний ряд проходит проверку параметров', () => {
  const settings = { ...SETTINGS, teeth: [...SMILE_TEETH], shades: Object.fromEntries(SMILE_TEETH.map((id) => [id, 'A1'])) };
  assertEquals(validateSmileSettings(settings).teeth, [...SMILE_TEETH]);
});

Deno.test('smile crop: two semantic modes derive both arches and one shade, without trusting legacy tooth maps', () => {
  const { teeth: _teeth, shades: _shades, ...common } = SETTINGS;
  for (const rehabilitationMode of ['total', 'front'] as const) {
    const settings = validateSmileSettings({
      ...common, rehabilitationMode, shade: 'A2',
      teeth: [11], shades: { '11': 'BL1' },
    });
    const expected = [...(rehabilitationMode === 'front' ? SMILE_FRONT_TEETH : SMILE_BOTH_ARCH_TEETH)];
    assertEquals(settings.teeth, expected);
    assertEquals(settings.shades, Object.fromEntries(expected.map((tooth) => [String(tooth), 'A2'])));
    assertEquals(settings.shade, 'A2');
    assertEquals(settings.rehabilitationMode, rehabilitationMode);
    assert(settings.teeth.includes(31));
    assert(settings.teeth.includes(43));
    assertEquals(settings.teeth.includes(36), rehabilitationMode === 'total');
    assertEquals(validateSmileSettings({ ...common, rehabilitationMode, shade: 'A2' }), settings);
  }
  for (const invalid of [
    { rehabilitationMode: 'upper', shade: 'A2' },
    { rehabilitationMode: ['total'], shade: 'A2' },
    { rehabilitationMode: null, shade: 'A2' },
    { rehabilitationMode: 'front' },
    { rehabilitationMode: 'front', shade: 'WHITE' },
  ]) assertThrows(() => validateSmileSettings({ ...common, ...invalid }), SmileError);
  // Legacy requests still cannot introduce the lower arch without the explicit new mode.
  assertThrows(() => validateSmileSettings({ ...SETTINGS, teeth: [31], shades: { '31': 'A2' } }), SmileError);
});

Deno.test('smile crop: prompts cover both jaws and protect posterior teeth in frontal mode', () => {
  for (const rehabilitationMode of ['total', 'front'] as const) {
    const prompt = buildSmilePrompt(validateSmileSettings({ ...SETTINGS, rehabilitationMode, shade: 'BL2' }));
    assert(prompt.includes('BOTH the UPPER and LOWER jaws'));
    assert(prompt.includes('COMMON SHADE: BL2'));
    assert(prompt.includes('GINGIVA LOCKED'));
    assert(!prompt.includes('Leave the lower teeth'));
    assert(!prompt.includes('PER-TOOTH SHADE MAP'));
    assert(!prompt.includes('SECOND image'));
    if (rehabilitationMode === 'front') {
      assert(prompt.includes('from canine to canine inclusive'));
      assert(prompt.includes('ALL premolars and molars on BOTH sides of BOTH jaws'));
      assert(prompt.includes('must keep their original shade, shape, texture and positions'));
    } else {
      assert(prompt.includes('change ALL already visible teeth'));
      assert(prompt.includes('including visible posterior premolars and molars'));
    }
  }
  const legacy = buildSmilePrompt(SETTINGS);
  assert(legacy.includes('Leave the lower teeth'));
  assert(legacy.includes('PER-TOOTH SHADE MAP'));
  assert(legacy.includes('SECOND image'));
});

Deno.test('smile crop: natural redesign permits visible crown alignment while original remains conservative', () => {
  for (const rehabilitationMode of ['total', 'front'] as const) {
    const natural = validateSmileSettings({ ...SETTINGS, rehabilitationMode, shade: 'A1', shape: 'natural', imageResolution: '2K' });
    assertEquals(natural.shape, 'natural');
    const prompt = buildSmilePrompt(natural);
    assert(prompt.includes('AESTHETIC REDESIGN'));
    assert(prompt.includes('Apparent crown alignment and small tooth-to-tooth gaps may improve'));
    assert(prompt.includes('jaw position, gingival attachment points and the existing mouth opening are fixed'));
    assert(prompt.includes('GINGIVA LOCKED'));
    assert(!prompt.includes('Preserve the existing tooth positions and occlusion'));
    assert(!prompt.includes('Retain the original individual crown shapes'));
    if (rehabilitationMode === 'front') assert(prompt.includes('ALL premolars and molars on BOTH sides of BOTH jaws must keep their original shade, shape, texture and positions'));
    const original = buildSmilePrompt({ ...natural, shape: 'original' });
    assert(original.includes('Preserve the existing tooth positions and occlusion'));
    assert(original.includes('Retain the original individual crown shapes'));
  }
  assertThrows(() => validateSmileSettings({ ...SETTINGS, shape: 'natural' }), SmileError);
});

Deno.test('smile: JPEG ответа провайдера конвертируется в защищённый PNG', async () => {
  const { sourceBytes, maskBytes, source } = await fixture();
  const inputs = await decodeSmileInputs(sourceBytes, maskBytes);
  const jpeg = await new Image(inputs.frame.width * 2, inputs.frame.height * 2).fill(0xeeeeccff).encodeJPEG(90);
  const png = await compositeSmile(inputs, jpeg);
  assertEquals([...png.slice(0, 4)], [137, 80, 78, 71]);
  const result = await Image.decode(png);
  assertEquals(result.getPixelAt(1, 1), source.getPixelAt(1, 1));
});

Deno.test('smile: 2K PNG/JPEG outputs are accepted, input and decompression limits stay bounded', async () => {
  const { sourceBytes, maskBytes, source } = await fixture();
  const inputs = await decodeSmileInputs(sourceBytes, maskBytes);
  const generated = new Image(2752, 1548).fill(0xeeeeccff);
  for (const bytes of [await generated.encode(), await generated.encodeJPEG(90)]) {
    assertThrows(() => pngDimensions(bytes), SmileError);
    const result = await Image.decode(await compositeSmile(inputs, bytes));
    assertEquals(result.width, source.width);
    assertEquals(result.getPixelAt(1, 1), source.getPixelAt(1, 1));
  }
  const oversized = await new Image(32, 18).fill(0xffffffff).encode();
  new DataView(oversized.buffer, oversized.byteOffset, oversized.byteLength).setUint32(16, 100_000);
  await assertRejects(() => compositeSmile(inputs, oversized), SmileError);
});

Deno.test('smile: наружу передаётся только crop, а не исходный портрет', async () => {
  const fixtureData = await fixture();
  const inputs = await decodeSmileInputs(fixtureData.sourceBytes, fixtureData.maskBytes);
  const provider = await smileProviderInputs(inputs);
  const cropped = await Image.decode(dataBytes(provider.photo));
  const cropMask = await Image.decode(dataBytes(provider.mask));
  assert(cropped.width < 64 && cropped.height < 32);
  assertEquals(cropMask.width, cropped.width);
  assertEquals(cropMask.height, cropped.height);
  const framedOffset = (inputs.frame.offsetY * inputs.frame.width + inputs.frame.offsetX) * 4;
  assertEquals([...cropped.bitmap.subarray(framedOffset, framedOffset + 4)], [...fixtureData.source.bitmap.subarray((inputs.crop.y * 128 + inputs.crop.x) * 4, (inputs.crop.y * 128 + inputs.crop.x) * 4 + 4)]);
  assertEquals(cropped.width / cropped.height, 16 / 9);
  assert(!provider.photo.includes('https://'));
  assert(inputs.crop.y > 60); // верхняя половина «портрета» не попала в запрос.
});

Deno.test('smile: маска из разрозненных точек по всему лицу отклоняется', async () => {
  const { sourceBytes, mask } = await fixture();
  mask.fill(0x000000ff);
  rect(mask, 0, 0, 4, 4);
  rect(mask, 124, 124, 4, 4);
  await assertRejects(async () => decodeSmileInputs(sourceBytes, await mask.encode()), SmileError, 'Маска слишком большая');
});

Deno.test('smile: пустая или несовпадающая маска не запускает AI', async () => {
  const { sourceBytes } = await fixture();
  await assertRejects(async () => decodeSmileInputs(sourceBytes, await new Image(128, 128).fill(0x000000ff).encode()), SmileError, 'Отметьте');
  await assertRejects(async () => decodeSmileInputs(sourceBytes, await new Image(64, 64).fill(0xffffffff).encode()), SmileError, 'Размер маски');
});

Deno.test('smile: даже при изменении всего crop моделью защищённые RGBA сохраняются точно', async () => {
  const { sourceBytes, maskBytes, source } = await fixture();
  const inputs = await decodeSmileInputs(sourceBytes, maskBytes);
  const generated = new Image(inputs.frame.width * 2, inputs.frame.height * 2).fill(Image.rgbaToColor(200, 150, 100, 255));
  const result = await Image.decode(await compositeSmile(inputs, await generated.encode()));
  for (let pixel = 0; pixel < inputs.mask.length; pixel++) {
    const rgba = [...result.bitmap.subarray(pixel * 4, pixel * 4 + 4)];
    if (!inputs.mask[pixel]) assertEquals(rgba, [...source.bitmap.subarray(pixel * 4, pixel * 4 + 4)]);
  }
  assertEquals(result.getPixelAt(51, 91), 0xc89664ff); // interior uses the generated pixels
  assertEquals(result.bitmap[(86 * source.width + 44) * 4], Math.round((44 + 200) / 2)); // only inward edge is softened
});

Deno.test('smile: изменённые моделью пропорции не вклеиваются в зубы', async () => {
  const { sourceBytes, maskBytes } = await fixture();
  const inputs = await decodeSmileInputs(sourceBytes, maskBytes);
  await assertRejects(async () => compositeSmile(inputs, await new Image(100, 100).fill(0xffffffff).encode()), SmileError, 'пропорции');
});

Deno.test('smile: larger masks feather several pixels inward, holes and all protected RGBA stay exact', async () => {
  const source = new Image(512, 256).fill(0x28323cdd), mask = new Image(512, 256).fill(0x000000ff);
  rect(mask, 80, 120, 350, 40); mask.setPixelAt(201, 141, 0x000000ff);
  const inputs = await decodeSmileInputs(await source.encode(), await mask.encode());
  const generated = new Image(inputs.frame.width, inputs.frame.height).fill(0xc8d2dcff);
  const result = await Image.decode(await compositeSmile(inputs, await generated.encode()));
  for (let p = 0; p < inputs.mask.length; p++) {
    if (!inputs.mask[p]) assertEquals([...result.bitmap.subarray(p * 4, p * 4 + 4)], [...source.bitmap.subarray(p * 4, p * 4 + 4)]);
    assertEquals(result.bitmap[p * 4 + 3], source.bitmap[p * 4 + 3]);
  }
  const red = (x: number) => result.bitmap[(130 * 512 + x) * 4];
  assert(red(80) > 40 && red(80) < red(81));
  assert(red(81) < red(82)); assertEquals(red(82), 200);
});

Deno.test('smile: вклейка учитывает координаты crop и чёрных полей', async () => {
  const { sourceBytes, maskBytes } = await fixture();
  const inputs = await decodeSmileInputs(sourceBytes, maskBytes);
  const generated = new Image(inputs.frame.width, inputs.frame.height);
  for (let y = 0; y < generated.height; y++) {
    for (let x = 0; x < generated.width; x++) generated.bitmap.set([x, y, 77, 255], (y * generated.width + x) * 4);
  }
  const result = await Image.decode(await compositeSmile(inputs, await generated.encode()));
  const x = 50, y = 90, offset = (y * result.width + x) * 4;
  assertEquals([...result.bitmap.subarray(offset, offset + 4)], [
    x - inputs.crop.x + inputs.frame.offsetX, y - inputs.crop.y + inputs.frame.offsetY, 77, 255,
  ]);
});

Deno.test('smile: огромный PNG отбрасывается по заголовку до декодирования', async () => {
  const { sourceBytes } = await fixture();
  const malformed = sourceBytes.slice();
  new DataView(malformed.buffer).setUint32(16, 100_000);
  assertThrows(() => pngDimensions(malformed), SmileError, '2000');
});

Deno.test('smile: результат не обходит срок хранения, гонка marker не создаёт повтор AI', () => {
  const now = Date.now();
  const manifest: SmileManifest = { version: 2, jobId: JOB, userId: 1, status: 'prepared', createdAt: now, updatedAt: now, consentAt: now };
  assertEquals(recoverSmileManifest(manifest, now, false, now).status, 'processing');
  assertEquals(recoverSmileManifest(manifest, now, false, now + SMILE_STALE_MS + 1).errorCode, 'timeout');
  assertEquals(recoverSmileManifest(manifest, now, true, now + SMILE_PREPARED_TTL_MS + 1).errorCode, 'expired');
});

Deno.test('smile: provider получает base64 crop/mask без исходных URL и fallback', async () => {
  const { sourceBytes, maskBytes } = await fixture();
  const inputs = await decodeSmileInputs(sourceBytes, maskBytes);
  const provider = await smileProviderInputs(inputs);
  const output = await new Image(inputs.frame.width, inputs.frame.height).fill(0xffffffff).encode();
  const responseData = `data:image/png;base64,${btoa(String.fromCharCode(...output))}`;
  let calls = 0;
  const result = await requestSmileEdit({
    photoData: provider.photo, maskData: provider.mask, settings: { ...SETTINGS, imageResolution: '2K' }, apiKey: 'fixture-secret', model: 'fixture-model', signal: AbortSignal.timeout(2000),
    fetcher: ((_url: string | URL | Request, init?: RequestInit) => {
      calls++;
      const payload = JSON.parse(String(init?.body));
      assertEquals(payload.provider.allow_fallbacks, false);
      assertEquals(payload.input.image_resolution, '2K');
      assertEquals(payload.input.images, [{ type: 'base64', data: provider.photo }, { type: 'base64', data: provider.mask }]);
      assertEquals(payload.user, undefined);
      return Promise.resolve(Response.json({ data: { url: responseData } }));
    }) as typeof fetch,
  });
  assertEquals(calls, 1);
  assertEquals(result, output);
});

Deno.test('smile: provider контракт запрещает исходные URL и скачивание с постороннего хоста', async () => {
  const common = { settings: SETTINGS, apiKey: 'fixture-secret', model: 'fixture', signal: AbortSignal.timeout(2000) };
  await assertRejects(() => requestSmileEdit({ ...common, photoData: 'https://supabase.co/private/source.png', maskData: 'data:image/png;base64,YQ==' }), SmileError);
  await assertRejects(() => requestSmileEdit({
    ...common, photoData: 'data:image/png;base64,YQ==', maskData: 'data:image/png;base64,YQ==',
    fetcher: (() => Promise.resolve(Response.json({ data: { url: 'http://127.0.0.1/private' } }))) as typeof fetch,
  }), SmileError);
});

Deno.test('smile crop: Polza receives one mouth image and semantic scope, never a second tooth mask', async () => {
  const { sourceBytes, maskBytes } = await fixture();
  const inputs = await decodeSmileInputs(sourceBytes, maskBytes);
  const provider = await smileProviderInputs(inputs);
  const output = await new Image(inputs.frame.width, inputs.frame.height).fill(0xffffffff).encode();
  const responseData = `data:image/png;base64,${btoa(String.fromCharCode(...output))}`;
  for (const rehabilitationMode of ['total', 'front'] as const) {
    let calls = 0;
    const settings = validateSmileSettings({ ...SETTINGS, rehabilitationMode, shade: 'A1' });
    const result = await requestSmileEdit({
      photoData: provider.photo, maskData: provider.mask, settings,
      apiKey: 'fixture-secret', model: 'fixture-model', signal: AbortSignal.timeout(2000),
      fetcher: ((_url: string | URL | Request, init?: RequestInit) => {
        calls++;
        const payload = JSON.parse(String(init?.body));
        assertEquals(payload.input.images, [{ type: 'base64', data: provider.photo }]);
        assertEquals(payload.provider.allow_fallbacks, false);
        assertEquals(payload.async, true);
        assertEquals(payload.input.prompt, buildSmilePrompt(settings));
        return Promise.resolve(Response.json({ data: { url: responseData } }));
      }) as typeof fetch,
    });
    assertEquals(calls, 1);
    assertEquals(result, output);
  }
});

Deno.test('smile: native Polza model payload follows the provider parameter catalog', async () => {
  for (const model of ['google/gemini-3.1-flash-image', 'openai/gpt-5.4-image-2']) {
    let calls = 0;
    await createSmileTask({
      apiKey: 'fixture', model, settings: { ...SETTINGS, imageResolution: '2K' }, signal: AbortSignal.timeout(2000),
      photoData: 'data:image/png;base64,YQ==', maskData: 'data:image/png;base64,YQ==',
      fetcher: ((_url, init) => {
        calls++;
        const body = JSON.parse(String(init?.body));
        assertEquals(body.model, model);
        assertEquals(body.input.output_format, undefined);
        assertEquals(body.input.image_resolution, '2K');
        assertEquals(body.input.aspect_ratio, '16:9');
        assertEquals(body.input.max_images, model.startsWith('google/') ? 1 : undefined);
        assertEquals(body.provider.allow_fallbacks, false);
        return Promise.resolve(Response.json({ id: 'aig_native', status: 'processing' }));
      }) as typeof fetch,
    });
    assertEquals(calls, 1);
  }
});

Deno.test('smile: acknowledgement is persisted before a failing result download, without resubmission', async () => {
  let acknowledged = '', submissions = 0, downloads = 0;
  await assertRejects(() => createSmileTask({
    apiKey: 'fixture', model: 'fixture', settings: SETTINGS, signal: AbortSignal.timeout(2000),
    photoData: 'data:image/png;base64,YQ==', maskData: 'data:image/png;base64,YQ==',
    onAccepted: (id) => { acknowledged = id; return Promise.resolve(); },
    fetcher: ((url, init) => {
      if (init?.method === 'POST') {
        submissions++;
        return Promise.resolve(Response.json({ id: 'aig_saved', status: 'completed', data: { url: 'https://s3.polza.ai/result.png' } }));
      }
      downloads++;
      assertEquals(acknowledged, 'aig_saved');
      assertEquals(String(url), 'https://s3.polza.ai/result.png');
      return Promise.resolve(new Response(null, { status: 503 }));
    }) as typeof fetch,
  }), SmileError);
  assertEquals(acknowledged, 'aig_saved'); assertEquals(submissions, 1); assertEquals(downloads, 2);
});

Deno.test('smile: Polza CDN retries the same paid image with fresh HTTP/1 clients after network/body failure', async () => {
  for (const failure of ['network', 'body', 'http'] as const) {
    let submissions = 0, downloads = 0, clients = 0, closed = 0, accepted = false;
    const task = await createSmileTask({
      apiKey: 'fixture', model: 'fixture', settings: SETTINGS, signal: AbortSignal.timeout(2000),
      photoData: 'data:image/png;base64,YQ==', maskData: 'data:image/png;base64,YQ==',
      onAccepted: () => { accepted = true; return Promise.resolve(); },
      downloadClient: () => { clients++; return { close() { closed++; } } as Deno.HttpClient; },
      fetcher: (async (url, init) => {
        if (init?.method === 'POST') {
          submissions++;
          return Response.json({ id: 'aig_saved', status: 'completed', output: { url: 'https://s3.polza.ai/result.png' } });
        }
        assert(accepted);
        assertEquals(String(url), 'https://s3.polza.ai/result.png');
        // Only a byte range, never an API key or private storage credentials.
        assertEquals([...new Headers(init?.headers)], [['range', 'bytes=0-131071']]);
        assertEquals(init?.redirect, 'error');
        assert(Boolean((init as RequestInit & { client?: Deno.HttpClient }).client));
        downloads++;
        if (downloads === 1) {
          if (failure === 'network') throw new TypeError('fixture network interruption');
          if (failure === 'http') return new Response(null, { status: 503 });
          return new Response(new ReadableStream({ start(controller) { controller.error(new TypeError('fixture interrupted body')); } }));
        }
        return new Response(new Uint8Array([1, 2, 3]));
      }) as typeof fetch,
    });
    assertEquals(task.status, 'done');
    if (task.status === 'done') assertEquals(task.image, new Uint8Array([1, 2, 3]));
    assertEquals([submissions, downloads, clients, closed], [1, 2, 2, 2]);
  }
});

Deno.test('smile: cancelled provider tasks and nondefault result ports cannot reach image download', async () => {
  for (const result of [{ status: 'cancelled' }, { status: 'canceled' }, { data: { url: 'https://s3.polza.ai:8443/result.png' } }]) {
    let calls = 0;
    await assertRejects(() => createSmileTask({
      apiKey: 'fixture', model: 'fixture', settings: SETTINGS, signal: AbortSignal.timeout(2000),
      photoData: 'data:image/png;base64,YQ==', maskData: 'data:image/png;base64,YQ==',
      fetcher: (() => { calls++; return Promise.resolve(Response.json(result)); }) as typeof fetch,
    }), SmileError);
    assertEquals(calls, 1);
  }
});

Deno.test('smile: oversized CDN output and caller cancellation never retry the image GET', async () => {
  for (const failure of ['oversized', 'cancelled'] as const) {
    const controller = new AbortController();
    let submissions = 0, downloads = 0, closed = 0;
    const error = await assertRejects(() => createSmileTask({
      apiKey: 'fixture', model: 'fixture', settings: SETTINGS, signal: controller.signal,
      photoData: 'data:image/png;base64,YQ==', maskData: 'data:image/png;base64,YQ==',
      downloadClient: () => ({ close() { closed++; } }) as Deno.HttpClient,
      fetcher: (async (_url, init) => {
        if (init?.method === 'POST') {
          submissions++;
          return Response.json({ id: 'aig_saved', status: 'completed', data: { url: 'https://s3.polza.ai/result.png' } });
        }
        downloads++;
        if (failure === 'cancelled') { controller.abort(); throw new DOMException('fixture cancellation', 'AbortError'); }
        return new Response(new Uint8Array([1]), { headers: { 'content-length': String(21 * 1024 * 1024) } });
      }) as typeof fetch,
    }), SmileError);
    assertEquals(error.code, failure === 'oversized' ? 'image_too_large' : 'timeout');
    assertEquals([submissions, downloads, closed], [1, 1, 1]);
  }
});

Deno.test('smile: explicit provider rejection differs from an unacknowledged network failure', async () => {
  for (const status of [400, 401, 402, 403, 422, 429, 503]) {
    let calls = 0;
    const error = await assertRejects(() => createSmileTask({
      apiKey: 'fixture', model: 'fixture', settings: SETTINGS, signal: AbortSignal.timeout(2000),
      photoData: 'data:image/png;base64,YQ==', maskData: 'data:image/png;base64,YQ==',
      fetcher: (() => { calls++; return Promise.resolve(new Response('private provider response', { status })); }) as typeof fetch,
    }), SmileError);
    assertEquals(error.code, status < 500 ? 'provider_rejected' : 'provider_unavailable');
    assertEquals(error.providerStatus, status); assertEquals(calls, 1);
    assert(!JSON.stringify(safeSmileError(error)).includes('private provider response'));
  }
});

Deno.test('smile: ошибки не раскрывают URL, текст врача или ответ провайдера', () => {
  assertEquals(safeSmileError(new Error('secret patient https://example.com/photo')), {
    code: 'processing_failed', message: 'Не удалось завершить примерку. Создайте новую попытку.',
  });
  assertEquals(safeSmileError(new SmileError('unknown secret')).code, 'processing_failed');
});
