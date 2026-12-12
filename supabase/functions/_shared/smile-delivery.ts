// Outgoing messages are limited to a single owner's private chat. No source URL or decryption key.
export type SmileDelivery = "none" | "link-v1" | "photo-v1" | "portrait-v2";
export function deliveryChoice(value: unknown): SmileDelivery {
  if (value === "photo-v1" || value === "link-v1" || value === "portrait-v2") return value;
  return "none";
}
type Receipt = { status: "sent"; messageId: number } | {
  status: "unknown" | "blocked" | "rejected";
};

export async function deliverSmile(
  job: {
    owner: number;
    id: string;
    mode: SmileDelivery;
    cost: number;
    failed: boolean;
  },
  token: string,
  png?: Uint8Array,
  transport: typeof fetch = fetch,
): Promise<Receipt> {
  if (
    !token || !Number.isSafeInteger(job.owner) || job.owner <= 0 ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
      .test(job.id) ||
    deliveryChoice(job.mode) === "none" || ![0, 3].includes(job.cost)
  ) return { status: "rejected" };
  const photo = !job.failed && (job.mode === "photo-v1" || job.mode === "portrait-v2");
  if (
    photo && (!png || png.byteLength > 10_000_000 || png.byteLength < 8 ||
      ![137, 80, 78, 71, 13, 10, 26, 10].every((b, i) => png[i] === b))
  ) return { status: "rejected" };
  const text = job.failed
    ? "Не удалось завершить примерку. " +
      (job.cost === 0
        ? "Бесплатная попытка сохранена."
        : "3 генерации вернулись на баланс.")
    : (job.mode === "portrait-v2" ? "Примерка улыбки готова. На фото — полный кадр." : photo
      ? "Примерка улыбки готова. На фото — обработанный фрагмент."
      : "Примерка улыбки готова.") +
      " Откройте результат на том же устройстве для сравнения с исходным снимком. Результат доступен до 24 часов.";
  const body = new FormData();
  body.set("chat_id", String(job.owner));
  body.set("allow_paid_broadcast", "false");
  if (photo) {
    body.set(
      "photo",
      new Blob([new Uint8Array(png!)], { type: "image/png" }),
      "LabFrame.png",
    );
    body.set("has_spoiler", "true");
    body.set("caption", text);
  } else body.set("text", text);
  body.set(
    "reply_markup",
    JSON.stringify({
      inline_keyboard: [[{
        text: job.failed ? "Открыть примерку" : "Открыть результат",
        url: "https://t.me/labframe_ai_bot/app?startapp=" +
          (job.failed ? "try_smile" : "try_result_" + job.id),
      }]],
    }),
  );
  // Telegram has no idempotency key. An ambiguous response must never cause another photo.
  try {
    const response = await transport(
      "https://api.telegram.org/bot" + token +
        (photo ? "/sendPhoto" : "/sendMessage"),
      {
        method: "POST",
        body,
        signal: AbortSignal.timeout(18000),
        redirect: "error",
      },
    );
    const data = await response.json();
    if (
      response.ok && data?.ok === true && data.result?.chat?.id === job.owner &&
      data.result?.chat?.type === "private" &&
      Number.isSafeInteger(data.result.message_id) &&
      data.result.message_id > 0 && (!photo || data.result.photo?.length > 0)
    ) {
      return { status: "sent", messageId: data.result.message_id };
    }
    if (response.status === 403) return { status: "blocked" };
    if (!response.ok && response.status >= 400 && response.status < 500) {
      return { status: "rejected" };
    }
  } catch { /* Never log the bot credential or the message body. */ }
  return { status: "unknown" };
}
