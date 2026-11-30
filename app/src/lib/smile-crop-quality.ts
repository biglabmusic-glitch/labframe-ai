/** Local hints for the actual editable mouth pixels. These checks do not
 * identify teeth, diagnose blur or decide whether a photograph is usable. */
export function smileCropQualityHints(
  rgba: Uint8Array | Uint8ClampedArray, width: number, height: number, mask: Uint8Array,
): string[] {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
    width * height > 4_000_000 || rgba.length !== width * height * 4 || mask.length !== width * height) {
    throw new Error('invalid_crop_quality_input');
  }
  // A bounded grid excludes black framing and protected lips. No model or API
  // runs here; all source pixels stay on the device.
  const step = Math.max(1, Math.ceil(Math.max(width, height) / 256));
  const luma = (pixel: number) => rgba[pixel * 4 + 3] ?
    rgba[pixel * 4] * 0.2126 + rgba[pixel * 4 + 1] * 0.7152 + rgba[pixel * 4 + 2] * 0.0722 : 0;
  let count = 0, sum = 0, dark = 0, bright = 0, detail = 0, pairs = 0;
  for (let y = 0; y < height; y += step) for (let x = 0; x < width; x += step) {
    const pixel = y * width + x;
    if (!mask[pixel]) continue;
    const value = luma(pixel);
    count++; sum += value;
    if (value <= 28) dark++;
    if (value >= 249) bright++;
    for (const neighbor of [x >= step ? pixel - step : -1, y >= step ? pixel - step * width : -1]) {
      if (neighbor < 0 || !mask[neighbor]) continue;
      detail += Math.abs(value - luma(neighbor)); pairs++;
    }
  }
  if (count < 32) return [];
  if (sum / count < 48 && dark / count > 0.45) {
    return ['Область рта выглядит тёмной. Проверьте, что зубы хорошо видны; при необходимости выберите снимок с более ровным освещением.'];
  }
  if (bright / count > 0.55) {
    return ['В области рта много очень светлых пикселей. Проверьте блики и пересвет: они могут скрывать границы зубов.'];
  }
  if (pairs >= 64 && detail / pairs < 1.4) {
    return ['В области рта мало различимых деталей. Проверьте фокус и сглаживающие фильтры перед запуском.'];
  }
  return [];
}
