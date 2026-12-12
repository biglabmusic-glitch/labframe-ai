import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { deliverSmile, deliveryChoice } from "./smile-delivery.ts";
const job = {
  id: "e7c2499a-babb-4ce0-8403-35360d62869f",
  owner: 36,
  mode: "photo-v1" as const,
  cost: 0,
  failed: false,
};
const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2]);

Deno.test("delivery requires a private recipient and a photo choice for this job", async () => {
  for (const value of [null, true, "photo", {}, 1, [], undefined]) {
    assertEquals(deliveryChoice(value), "none");
  }
  let calls = 0;
  const transport = (async () => {
    calls++;
    throw Error("no network expected");
  }) as typeof fetch;
  for (
    const input of [{ ...job, owner: -1 }, { ...job, id: "bad" }, {
      ...job,
      mode: "none" as const,
    }]
  ) {
    assertEquals(await deliverSmile(input, "test", png, transport), {
      status: "rejected",
    });
  }
  assertEquals(await deliverSmile(job, "test", undefined, transport), {
    status: "rejected",
  });
  assertEquals(calls, 0);
});
Deno.test("an ambiguous Telegram receipt never retries, and another chat cannot count as success", async () => {
  for (const origin of ["timeout", "wrong-chat", "not-private", "no-image"]) {
    let count = 0;
    const receipt = await deliverSmile(
      job,
      "test",
      png,
      (async () => {
        count++;
        if (origin === "timeout") throw Error("no response");
        return Response.json({
          ok: true,
          result: {
            message_id: 7,
            chat: {
              id: origin === "wrong-chat" ? 37 : 36,
              type: origin === "not-private" ? "group" : "private",
            },
            photo: origin === "no-image" ? [] : [{}],
          },
        });
      }) as typeof fetch,
    );
    assertEquals(count, 1);
    assertEquals(receipt.status, "unknown");
  }
});
Deno.test("failed job will only send a text about the restored gift or returned balance", async () => {
  for (const cost of [0, 3]) {
    let body: FormData | undefined;
    const receipt = await deliverSmile(
      { ...job, cost, failed: true },
      "test",
      png,
      (async (_url: unknown, req: RequestInit) => {
        body = req.body as FormData;
        return Response.json({
          ok: true,
          result: { chat: { id: 36, type: "private" }, message_id: 7 },
        });
      }) as typeof fetch,
    );
    assertEquals(receipt.status, "sent");
    assertEquals(body?.has("photo"), false);
    assertEquals(
      String(body?.get("text")).includes(
        cost === 0 ? "попытка сохранена" : "3 генерации вернулись",
      ),
      true,
    );
  }
});
