import { Image } from "https://deno.land/x/imagescript@1.2.17/mod.ts";
import { pngDimensions, SmileError } from "./smile-preview.ts";

// This packet never enters the inference path. The original mouth has been blanked
// on-device. The authenticated result PNG already preserves every unedited pixel.
export const FRAME_LIMIT = 12 * 1024 * 1024;
export function inspectPortrait(packet: Uint8Array) {
  if (packet.length < 76 || packet.length > FRAME_LIMIT) {
    throw new SmileError("invalid_png");
  }
  const view = new DataView(packet.buffer, packet.byteOffset, 20);
  if (view.getUint32(0) !== 0x4c465032) throw new SmileError("invalid_png");
  const [x, y, w, h, dx, dy, cw, ch] = Array.from(
    { length: 8 },
    (_, i) => view.getUint16(4 + 2 * i),
  );
  const frame = packet.subarray(20);
  const { width, height } = pngDimensions(frame, 64, 1600, 2560000);
  if (
    !w || !h || x + w > width || y + h > height || dx + w > cw || dy + h > ch ||
    cw < 64 || ch < 64 || cw > 2000 || ch > 2000 ||
    Math.max(width, height) > 20 * Math.min(width, height)
  ) {
    throw new SmileError("image_dimensions");
  }
  return { x, y, w, h, dx, dy, cw, ch, frame, width, height };
}

export async function composePortrait(packet: Uint8Array, result: Uint8Array) {
  const p = inspectPortrait(packet);
  const size = pngDimensions(result, 64);
  if (size.width !== p.cw || size.height !== p.ch) {
    throw new SmileError("output_dimensions");
  }
  const [full, crop] = await Promise.all([
    Image.decode(p.frame),
    Image.decode(result),
  ]);
  if (
    full.width !== p.width || full.height !== p.height || crop.width !== p.cw ||
    crop.height !== p.ch
  ) {
    throw new SmileError("image_dimensions");
  }
  for (let i = 0; i < p.h; i++) {
    const from = ((p.dy + i) * p.cw + p.dx) * 4,
      to = ((p.y + i) * p.width + p.x) * 4;
    full.bitmap.set(crop.bitmap.subarray(from, from + p.w * 4), to);
  }
  const output = await full.encode(1);
  if (output.length > 10_000_000) throw new SmileError("image_too_large");
  return output;
}
