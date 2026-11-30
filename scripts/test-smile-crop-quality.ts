import { assertEquals, assertThrows } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { smileCropQualityHints } from '../app/src/lib/smile-crop-quality.ts';

function fixture(width: number, height: number, value: (x: number, y: number) => number,
  selected: (x: number, y: number) => boolean = () => true) {
  const rgba = new Uint8ClampedArray(width * height * 4), mask = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const pixel = y * width + x, shade = value(x, y);
    rgba.set([shade, shade, shade, 255], pixel * 4);
    if (selected(x, y)) mask[pixel] = 255;
  }
  return { rgba, mask, width, height };
}
const hints = (f: ReturnType<typeof fixture>) => smileCropQualityHints(f.rgba, f.width, f.height, f.mask);

Deno.test('crop quality ignores black padding and protected pixels around a detailed mouth', () => {
  const full = fixture(128, 96, (x, y) => (x + y) % 2 ? 100 : 210);
  const padded = fixture(128, 96, (x, y) => x >= 40 && x < 88 && y >= 32 && y < 64 ? (x + y) % 2 ? 100 : 210 : 0,
    (x, y) => x >= 40 && x < 88 && y >= 32 && y < 64);
  assertEquals(hints(full), []);
  assertEquals(hints(padded), []);
});

Deno.test('crop quality reports dark mouth pixels and does not infer a diagnosis', () => {
  const result = hints(fixture(64, 64, () => 20));
  assertEquals(result.length, 1);
  assertEquals(result[0].includes('тёмной'), true);
});

Deno.test('crop quality warns about predominantly clipped highlights', () => {
  const result = hints(fixture(64, 64, () => 255));
  assertEquals(result.length, 1);
  assertEquals(result[0].includes('пересвет'), true);
});

Deno.test('crop quality suggests checking focus for a flat midtone rather than claiming blur', () => {
  const result = hints(fixture(64, 64, () => 130));
  assertEquals(result.length, 1);
  assertEquals(result[0].includes('Проверьте фокус'), true);
});

Deno.test('crop quality abstains with too few selected samples', () => {
  assertEquals(hints(fixture(64, 64, () => 0, (x, y) => x < 4 && y < 4)), []);
});

Deno.test('crop quality rejects malformed pixel buffers and unbounded dimensions', () => {
  assertThrows(() => smileCropQualityHints(new Uint8Array(4), 2, 2, new Uint8Array(4)), Error, 'invalid_crop_quality_input');
  assertThrows(() => smileCropQualityHints(new Uint8Array(), 3000, 3000, new Uint8Array()), Error, 'invalid_crop_quality_input');
});
