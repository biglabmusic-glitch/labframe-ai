import {
  assertEquals,
  assertRejects,
  assertThrows,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  FAL_FILL_MODEL,
  imageRoutes,
  ImageTaskError,
  pollImageTask,
  providerImageUrl,
  submitImageTask,
} from "./image-tasks.ts";
for (const key of ["POLZA_API_KEY", "REPLICATE_API_TOKEN", "FAL_KEY"]) {
  Deno.env.set(key, "test");
}
Deno.env.set("IMAGE_PROVIDER", "polza");
Deno.env.delete("IMAGE_BACKUP_PROVIDER");
const polza = { provider: "polza", model: "test" } as const;
const rep = {
  provider: "replicate-flux",
  model: "black-forest-labs/flux-kontext-pro",
} as const;
const input = {
  photoUrl: "https://example.com/input.png",
  prompt: "test",
  style: "clean",
  format: "4x5",
} as const;
function response(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), { status });
}

Deno.test("Polza submission is async and both documented URL shapes work", async () => {
  const fetcher: typeof fetch = async (_url, init) => {
    assertEquals(JSON.parse(String(init?.body)).async, true);
    assertEquals(JSON.parse(String(init?.body)).input.output_format, "jpeg");
    return response({ id: "task1", status: "pending" });
  };
  assertEquals(await submitImageTask(polza, input, fetcher), {
    status: "pending",
    id: "task1",
  });
  for (
    const data of [{ url: "https://storage.polza.ai/result.png" }, [{
      url: "https://storage.polza.ai/result.png",
    }]]
  ) {
    const out = await pollImageTask(polza, "task1", async (_url, init) => {
      assertEquals(init?.method, "GET");
      return response({ id: "task1", status: "completed", data });
    });
    assertEquals(out.status, "done");
  }
});
Deno.test("studio passes a bounded private JPEG inline in the sole Polza POST", async () => {
  const before = Deno.env.get("SUPABASE_URL");
  Deno.env.set("SUPABASE_URL", "https://lab.example");
  const url = "https://lab.example/storage/v1/object/sign/photos/7/test.jpg?token=private";
  try {
    for (const mode of ["ok", "oversize", "redirect", "foreign"]) {
      const source = mode === "foreign" ? input.photoUrl : url;
      let posts = 0, reads = 0;
      await submitImageTask(polza, { ...input, photoUrl: source }, async (target, init) => {
        if (init?.method === "GET") {
          ++reads;
          assertEquals(String(target), url);
          assertEquals(init.redirect, "error");
          assertEquals(init.headers, undefined);
          if (mode === "oversize") return new Response(null, { headers: { "content-length": "8000000" } });
          if (mode === "redirect") return new Response(null, { status: 302 });
          return new Response(new Uint8Array([255,216,255,217]));
        }
        ++posts;
        const image = JSON.parse(String(init?.body)).input.images[0];
        assertEquals(image, mode === "ok"
          ? {type:"base64",data:"data:image/jpeg;base64,/9j/2Q=="}
          : {type:"url",data:source});
        return response({id:"one",status:"pending"});
      });
      assertEquals([reads,posts], [mode === "foreign" ? 0 : 1,1]);
    }
  } finally {
    if (before === undefined) Deno.env.delete("SUPABASE_URL");
    else Deno.env.set("SUPABASE_URL",before);
  }
});

Deno.test("rate limiting while reading a paid task never switches providers", async () => {
  const error = await assertRejects(() => pollImageTask(polza, "paid",
    async () => response({}, 429)), ImageTaskError);
  assertEquals([error.definitive, error.canFallback], [false,false]);
});

Deno.test("Replicate returns a durable pending task when output is not ready", async () => {
  const out = await submitImageTask(rep, input, async (_url, init) => {
    assertEquals(new Headers(init?.headers).has("Prefer"), false);
    return response(
      { id: "prediction1", status: "starting", output: null },
      201,
    );
  });
  assertEquals(out, { status: "pending", id: "prediction1" });
  assertEquals(
    (await pollImageTask(rep, "prediction1", async (url, init) => {
      assertEquals(String(url).endsWith("/predictions/prediction1"), true);
      assertEquals(init?.method, "GET");
      return response({
        id: "prediction1",
        status: "succeeded",
        output: ["https://replicate.delivery/result.png"],
      });
    })).status,
    "done",
  );
});
Deno.test("network ambiguity cannot trigger a second submission inside an adapter", async () => {
  let calls = 0;
  const error = await assertRejects(() =>
    submitImageTask(polza, input, () => {
      calls++;
      return Promise.reject(new Error("network"));
    }), ImageTaskError);
  assertEquals(error.definitive, false);
  assertEquals(calls, 1);
});
Deno.test("submission tolerates slow acknowledgement while polling keeps a shorter timeout", async () => {
  const original = AbortSignal.timeout;
  const timeouts: number[] = [];
  AbortSignal.timeout = (milliseconds: number) => {
    timeouts.push(milliseconds);
    return original(milliseconds);
  };
  try {
    const fetcher: typeof fetch = () => Promise.resolve(response({ id: "task1", status: "pending" }));
    await submitImageTask(polza, input, fetcher);
    await pollImageTask(polza, "task1", fetcher);
    assertEquals(timeouts, [60_000, 25_000]);
  } finally { AbortSignal.timeout = original; }
});
Deno.test("account rejection is distinguished from an ambiguous server failure", async () => {
  for (const status of [402, 503]) {
    const error = await assertRejects(
      () =>
        submitImageTask(
          polza,
          input,
          () => Promise.resolve(response({ error: "secret detail" }, status)),
        ),
      ImageTaskError,
    );
    assertEquals(error.definitive, status === 402);
    assertEquals(error.canFallback, status === 402);
    assertEquals(error.message.includes("secret detail"), false);
  }
});
Deno.test("fal polling uses owner/app path and opts out of payload history", async () => {
  const fal = { provider: "fal", model: "fal-ai/nano-banana/edit" } as const;
  const pending = await submitImageTask(fal, input, async (_url, init) => {
    const headers = new Headers(init?.headers);
    assertEquals(headers.get("X-Fal-Store-IO"), "0");
    assertEquals(
      JSON.parse(headers.get("X-Fal-Object-Lifecycle-Preference")!)
        .expiration_duration_seconds,
      3600,
    );
    return response({ request_id: "fal-task" });
  });
  assertEquals(pending, { status: "pending", id: "fal-task" });
  const calls: string[] = [];
  const done = await pollImageTask(fal, "fal-task", async (url) => {
    calls.push(String(url));
    return response(
      String(url).endsWith("/status")
        ? { status: "COMPLETED" }
        : { images: [{ url: "https://v3.fal.media/result.png" }] },
    );
  });
  assertEquals(done.status, "done");
  assertEquals(calls, [
    "https://queue.fal.run/fal-ai/nano-banana/requests/fal-task/status",
    "https://queue.fal.run/fal-ai/nano-banana/requests/fal-task",
  ]);
});
Deno.test("fal is not silently added to the default fallback chain", () => {
  assertEquals(imageRoutes().map((r) => r.provider), [
    "polza",
    "replicate-nano",
  ]);
  Deno.env.set("IMAGE_BACKUP_PROVIDER", "fal");
  assertEquals(imageRoutes().map((r) => r.provider), ["polza", "fal"]);
  Deno.env.delete("IMAGE_BACKUP_PROVIDER");
});
Deno.test("Polza has one HTTP/1.1 submission with identical input and no transport override on GET", async () => {
  const original = Deno.createHttpClient;
  let created = 0, closed = 0, posts = 0;
  const client = { close: () => { closed++; } } as Deno.HttpClient;
  Deno.createHttpClient = (options) => {
    assertEquals(options, { http1: true, http2: false });
    created++;
    return client;
  };
  try {
    const source = "data:image/jpeg;base64,/9j/2Q==";
    const fetcher: typeof fetch = async (_url, init) => {
      if (init?.method === "GET") {
        assertEquals("client" in init, false);
        return response({ id: "ack", status: "pending" });
      }
      posts++;
      assertEquals(init && "client" in init && init.client, client);
      assertEquals(JSON.parse(String(init?.body)), {
        model: polza.model, async: true,
        input: { prompt: input.prompt, aspect_ratio: "4:5", max_images: 1,
          images: [{ type: "base64", data: source }], output_format: "jpeg" },
      });
      return new Response(new ReadableStream({
        async start(controller) {
          await new Promise((resolve) => setTimeout(resolve, 5));
          assertEquals(closed, 0);
          controller.enqueue(new TextEncoder().encode('{"id":"ack","status":"pending"}'));
          controller.close();
        },
      }));
    };
    await submitImageTask(polza, { ...input, photoUrl: source }, fetcher);
    await pollImageTask(polza, "ack", fetcher);
    assertEquals([posts, created, closed], [1, 1, 1]);
    await assertRejects(() => submitImageTask(polza, input, async () => {
      posts++;
      throw new TypeError("lost headers");
    }), ImageTaskError);
    assertEquals([posts, created, closed], [2, 2, 2]);
  } finally {
    Deno.createHttpClient = original;
  }
});

Deno.test("existing production backup preserves Nano 2 framing and output settings", async () => {
  const backup = imageRoutes()[1];
  assertEquals(backup, { provider: "replicate-nano", model: "google/nano-banana-2" });
  await submitImageTask(backup, input, async (url, init) => {
    assertEquals(String(url), "https://api.replicate.com/v1/models/google/nano-banana-2/predictions");
    assertEquals(init && "client" in init, false);
    assertEquals(JSON.parse(String(init?.body)).input, {
      prompt: input.prompt, image_input: [input.photoUrl], output_format: "jpg",
      aspect_ratio: "4:5", resolution: "1K", google_search: false, image_search: false,
    });
    return response({ id: "prediction", status: "starting" });
  });
});

Deno.test("a 400 logs a schema field only, never rejected data or unrecognized field names", async () => {
  const info = console.info;
  const logs: string[] = [];
  console.info = (...args) => logs.push(args.join(" "));
  try {
    for (const param of ["input.images[0].data", "input.secret", "input.prompt"]) {
      const error = await assertRejects(() =>
        submitImageTask(polza, { ...input, prompt: "secret" },
          async () => response({ error: { param, message: "secret" } }, 400),
          "12345678-1234-1234-1234-123456789012"), ImageTaskError);
      assertEquals(error.code, "provider_http_400");
      assertEquals(error.canFallback, false);
    }
    assertEquals(logs.map(line => JSON.parse(line.slice(line.indexOf("{"))).rejectedField),
      ["images", "unknown", "prompt"]);
    assertEquals(logs.some(line => /secret|https:|input\./.test(line)), false);
  } finally {
    console.info = info;
  }
});
Deno.test("fal Fill sends a native mask and keeps the input framing without unsupported aspect fields", async () => {
  const route = { provider: "fal", model: FAL_FILL_MODEL } as const;
  let calls = 0;
  const task = await submitImageTask(route, {
    ...input,
    maskUrl: "data:image/png;base64,AQ==",
  }, async (url, init) => {
    calls++;
    assertEquals(String(url), "https://queue.fal.run/fal-ai/flux-pro/v1/fill");
    assertEquals(JSON.parse(String(init?.body)), {
      prompt: input.prompt,
      num_images: 1,
      output_format: "png",
      image_url: input.photoUrl,
      mask_url: "data:image/png;base64,AQ==",
      enhance_prompt: false,
    });
    return response({ request_id: "fill-fixture" });
  });
  assertEquals(task, { status: "pending", id: "fill-fixture" });
  assertEquals(calls, 1);
});
Deno.test("fal Fill refuses an absent mask and an unknown model before sending any request", async () => {
  let calls = 0;
  const fetcher: typeof fetch = () => {
    calls++;
    return Promise.resolve(response({ request_id: "wrong" }));
  };
  for (const model of [FAL_FILL_MODEL, "fal-ai/unknown-model"]) {
    const error = await assertRejects(
      () => submitImageTask({ provider: "fal", model }, input, fetcher),
      ImageTaskError,
    );
    assertEquals(error.code, "provider_config");
    assertEquals(error.definitive, true);
  }
  assertEquals(calls, 0);
});
Deno.test("result URL guard rejects SSRF locations and credentials", () => {
  for (
    const url of [
      "http://storage.polza.ai/x",
      "https://127.0.0.1/x",
      "https://169.254.169.254/x",
      "https://evil.polza.ai.example/x",
      "https://user:pass@storage.polza.ai/x",
    ]
  ) assertThrows(() => providerImageUrl(url), ImageTaskError);
});
