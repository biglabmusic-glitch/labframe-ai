import { assertEquals, assertRejects } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { BodyError } from './http-body.ts';

for (const name of ['SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY', 'BOT_TOKEN']) {
  Deno.env.set(name, 'test');
}
Deno.env.set('SUPABASE_URL', 'http://localhost');
const { fetchBytes } = await import('./storage.ts');
const resultUrl = 'https://storage.polza.ai/result.png';

async function withFetch<T>(fetcher: typeof fetch, run: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = fetcher;
  try { return await run(); }
  finally { globalThis.fetch = original; }
}

Deno.test('paid result download timeout stays retryable and its URL is not leaked', async () => {
  let requests = 0;
  await withFetch((_url, init) => {
    requests++;
    assertEquals(init?.redirect, 'error');
    assertEquals(init?.signal instanceof AbortSignal, true);
    return Promise.reject(new DOMException(`Timed out downloading ${resultUrl}`, 'TimeoutError'));
  }, async () => {
    const error = await assertRejects(() => fetchBytes(resultUrl), Error);
    assertEquals(error.message, 'fetchBytes timeout');
    // The worker catch recognizes this prefix and defers the persisted image.
    assertEquals(/^(signUrl|uploadBytes|fetchBytes)/.test(error.message), true);
  });
  assertEquals(requests, 1);
  await withFetch(() => Promise.resolve(new Response(new Uint8Array([1, 2, 3]))), async () => {
    assertEquals(await fetchBytes(resultUrl), new Uint8Array([1, 2, 3]));
  });
});

Deno.test('network failures and late CDN responses preserve a safe retry category', async () => {
  for (const failure of [new TypeError('Connection failed with secret query'), new DOMException('aborted', 'AbortError')]) {
    await withFetch(() => Promise.reject(failure), async () => {
      const error = await assertRejects(() => fetchBytes(resultUrl), Error);
      assertEquals(error.message, failure.name === 'AbortError' ? 'fetchBytes timeout' : 'fetchBytes network');
    });
  }
  await withFetch(() => Promise.resolve(new Response('not ready', { status: 503 })), async () => {
    const error = await assertRejects(() => fetchBytes(resultUrl), Error);
    assertEquals(error.message, 'fetchBytes http_503');
  });
});

Deno.test('an interrupted result body and oversized result are classified without leaking source details', async () => {
  await withFetch(() => Promise.resolve(new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.error(new TypeError('private source details')); },
  }))), async () => {
    const error = await assertRejects(() => fetchBytes(resultUrl), Error);
    assertEquals(error.message, 'fetchBytes body_unavailable');
  });
  await withFetch(() => Promise.resolve(new Response(null, {
    headers: { 'Content-Length': String(20 * 1024 * 1024 + 1) },
  })), async () => {
    const error = await assertRejects(() => fetchBytes(resultUrl), Error);
    assertEquals(error.message, 'fetchBytes body_too_large');
  });
});

Deno.test('result retries still reject untrusted locations before calling fetch', async () => {
  let calls = 0;
  await withFetch(() => {
    calls++;
    return Promise.resolve(new Response());
  }, async () => {
    for (const url of ['not a URL', 'http://storage.polza.ai/x', 'https://evil.example/result', 'https://user:pass@storage.polza.ai/x']) {
      const error = await assertRejects(() => fetchBytes(url), Error);
      assertEquals(error.message, 'fetchBytes invalid_location');
    }
  });
  assertEquals(calls, 0);
});

Deno.test('only the Polza S3 file host uses HTTP/1 and its client closes after the body or a timeout', async () => {
  const originalCreateClient = Deno.createHttpClient;
  let created = 0;
  let closed = 0;
  const client = { close: () => { closed++; } } as unknown as Deno.HttpClient;
  Deno.createHttpClient = ((options: Deno.CreateHttpClientOptions) => {
    assertEquals(options.http1, true);
    assertEquals(options.http2, false);
    created++;
    return client;
  }) as typeof Deno.createHttpClient;
  try {
    await withFetch((_url, init) => {
      assertEquals((init as RequestInit & { client?: unknown }).client, client);
      return Promise.resolve(new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          assertEquals(closed, 0);
          controller.enqueue(new Uint8Array([7]));
          controller.close();
        },
      })));
    }, async () => {
      assertEquals(await fetchBytes('https://s3.polza.ai/result.png'), new Uint8Array([7]));
      assertEquals(closed, 1);
    });
    await withFetch(() => Promise.reject(new DOMException('timeout', 'TimeoutError')), async () => {
      await assertRejects(() => fetchBytes('https://s3.polza.ai/result.png'), Error, 'fetchBytes timeout');
      assertEquals(closed, 3);
    });
    await withFetch((_url, init) => {
      assertEquals((init as RequestInit & { client?: unknown }).client, undefined);
      return Promise.resolve(new Response(new Uint8Array([8])));
    }, async () => {
      await fetchBytes('https://storage.polza.ai/result.png');
      await fetchBytes('https://replicate.delivery/result.png');
    });
    assertEquals(created, 3);
  } finally {
    Deno.createHttpClient = originalCreateClient;
  }
});

Deno.test('a stalled Polza CDN connection retries only the same image URL with a fresh client', async () => {
  const originalCreateClient = Deno.createHttpClient;
  let created = 0;
  let closed = 0;
  let calls = 0;
  Deno.createHttpClient = (() => {
    created++;
    return { close: () => { closed++; } } as unknown as Deno.HttpClient;
  }) as typeof Deno.createHttpClient;
  try {
    await withFetch((url, init) => {
      assertEquals(String(url), 'https://s3.polza.ai/paid-result.jpg');
      assertEquals(init?.method ?? 'GET', 'GET');
      calls++;
      if (calls === 1) return Promise.reject(new DOMException('fixture timeout', 'TimeoutError'));
      assertEquals(closed, 1);
      return Promise.resolve(new Response(new Uint8Array([9])));
    }, async () => {
      assertEquals(await fetchBytes('https://s3.polza.ai/paid-result.jpg'), new Uint8Array([9]));
    });
    assertEquals({ calls, created, closed }, { calls: 2, created: 2, closed: 2 });
  } finally { Deno.createHttpClient = originalCreateClient; }
});

Deno.test('an interrupted Polza CDN body also retries, while oversized data does not', async () => {
  let calls = 0;
  await withFetch(() => {
    calls++;
    if (calls === 1) return Promise.resolve(new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.error(new TypeError('fixture interrupted body')); },
    })));
    return Promise.resolve(new Response(new Uint8Array([10])));
  }, async () => {
    assertEquals(await fetchBytes('https://s3.polza.ai/paid-result.jpg'), new Uint8Array([10]));
    assertEquals(calls, 2);
  });
  calls = 0;
  await withFetch(() => {
    calls++;
    return Promise.resolve(new Response(null, { headers: { 'Content-Length': String(21 * 1024 * 1024) } }));
  }, async () => {
    await assertRejects(() => fetchBytes('https://s3.polza.ai/oversized.jpg'), Error, 'body_too_large');
    assertEquals(calls, 1);
  });
});

const cdnUrl = 'https://s3.polza.ai/example.jpg?token=fixture';
function rangeResponse(source: Uint8Array<ArrayBuffer>, start: number, end: number, etag = '"fixed"', cut = false) {
  return new Response(source.subarray(start, cut ? end : end + 1), {
    status: 206,
    headers: { etag, 'content-range': `bytes ${start}-${end}/${source.length}` },
  });
}

Deno.test('studio recovers a cut 206 using only small GETs for the saved URL, byte for byte', async () => {
  const original = new Uint8Array(2_492_272);
  for (let i = 0; i < original.length; i++) original[i] = i % 251;
  const starts: number[] = [];
  const seen: string[] = [];
  let active = 0, peak = 0;
  await withFetch(async (url, init) => {
    assertEquals(String(url), cdnUrl);
    assertEquals(init?.method, 'GET');
    assertEquals(init?.redirect, 'error');
    const headers = new Headers(init?.headers);
    assertEquals(headers.has('authorization'), false);
    const range = headers.get('range')!;
    seen.push(range);
    if (seen.length === 1) {
      assertEquals(range, 'bytes=0-131071');
      assertEquals(headers.has('connection'), false);
      return rangeResponse(original, 0, 131071, '"fixed"', true);
    }
    const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(range)!;
    const start = Number(a), end = Number(b);
    assertEquals(end - start < 16_384, true);
    assertEquals(headers.get('connection'), 'close');
    assertEquals(headers.get('if-match'), start === 0 ? null : '"fixed"');
    starts.push(start);
    // A second interruption affects one recovered part, not the entire file.
    if (start === 16_384 && starts.filter(s => s === start).length === 1) throw new TypeError('lost');
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    return rangeResponse(original, start, end);
  }, async () => {
    const result = await fetchBytes(cdnUrl);
    assertEquals(result.length, original.length);
    assertEquals(result.every((byte, i) => byte === original[i]), true);
    assertEquals(starts.length, Math.ceil(original.length / 16_384) + 1);
    assertEquals(starts.filter(s => s === 0).length, 1);
    assertEquals(peak <= 8, true);
  });
});

Deno.test('studio uses a second short-read client only for broken transfers, not busy responses', async () => {
  for (const failure of ['network', 'body_timeout', 'timeout', 'short_200', 'busy']) {
    const ranges: string[] = [];
    await withFetch((_url, init) => {
      ranges.push(new Headers(init?.headers).get('range')!);
      if (ranges.length === 1) {
        if (failure === 'network') return Promise.reject(new TypeError('private URL'));
        if (failure === 'body_timeout') return Promise.reject(new BodyError('body_timeout', 408));
        if (failure === 'timeout') return Promise.reject(new DOMException('slow', 'TimeoutError'));
        if (failure === 'busy') return Promise.resolve(new Response(null, { status: 503 }));
        return Promise.resolve(new Response('partial', { headers: { 'content-length': '12345' } }));
      }
      return Promise.resolve(new Response(new Uint8Array([9, 8, 7])));
    }, async () => {
      assertEquals(await fetchBytes(cdnUrl), new Uint8Array([9, 8, 7]));
      assertEquals(ranges, ['bytes=0-131071', failure === 'busy' ? 'bytes=0-131071' : 'bytes=0-16383']);
    });
  }
});

Deno.test('studio never saves a mixed, oversized or partial file, even after range fallback', async () => {
  const source = new Uint8Array(135000);
  for (const failure of ['changed', 'oversized', 'stray', 'bad_fallback']) {
    let calls = 0;
    await withFetch((_url, init) => {
      calls++;
      if (failure === 'oversized') {
        return Promise.resolve(new Response(null, { status: 206, headers: {
          etag: '"fixed"', 'content-range': 'bytes 0-131071/20971521',
        } }));
      }
      if (failure === 'stray') {
        if (calls === 1) return Promise.resolve(new Response(null, { status: 416 }));
        assertEquals(new Headers(init?.headers).has('range'), false);
        return Promise.resolve(rangeResponse(source, 0, 999));
      }
      if (failure === 'bad_fallback') {
        if (calls === 1) return Promise.reject(new TypeError('closed'));
        return Promise.resolve(new Response('bad', { headers: { 'content-length': '12000' } }));
      }
      return Promise.resolve(calls === 1 ? rangeResponse(source, 0, 131071)
        : rangeResponse(source, 131072, source.length - 1, '"unexpected"'));
    }, async () => {
      const err = await assertRejects(() => fetchBytes(cdnUrl), Error);
      assertEquals(err.message, failure === 'bad_fallback' ? 'fetchBytes short_range' : 'fetchBytes invalid_range');
      assertEquals(calls, failure === 'oversized' ? 1 : 2);
    });
  }
});
