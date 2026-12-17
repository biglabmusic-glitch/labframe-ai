import { useEffect, useRef } from 'react';
import { FONTS_BY_ID } from '../lib/fonts';
import type { BrandData } from '../state/types';

interface Props {
  /** URL готовой картинки из Storage. Логотип, если выбран, уже добавлен сервером. */
  src: string;
  /** Параметры бренда из useApp(). */
  brand: BrandData;
  /** Что юзер выбрал в текущей сессии (logo / name / none). */
  branding: 'logo' | 'name' | 'none';
  /** Стиль работы — для подбора цвета подписи (тёмный → белая, светлый → тёмная). */
  styleId?: 'clean' | 'dark' | 'soft';
  /** Вызывается, когда canvas готов и в нём финальная картинка. Родитель использует
   *  ref для скачивания/шеринга через canvas.toBlob. */
  onReady?: (canvas: HTMLCanvasElement | null) => void;
  onError: () => void;
}

const PLACEMENT_TO_POS: Record<BrandData['logoPlacement'], { x: 'left' | 'right'; y: 'top' | 'bottom' }> = {
  'bottom-right': { x: 'right', y: 'bottom' },
  'bottom-left':  { x: 'left',  y: 'bottom' },
  'top-right':    { x: 'right', y: 'top' },
  'top-left':     { x: 'left',  y: 'top' },
};

/**
 * Render at original resolution. The deadline also covers a stalled response
 * body, image decoding and font preparation inside a Telegram WebView.
 */
export function BrandedResult({ src, brand, branding, styleId, onReady, onError }: Props) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(() => {
      controller.abort();
      onError();
    }, 30_000);
    onReady?.(null);
    (async () => {
      const canvas = canvasRef.current;
      const ctx = canvas?.getContext('2d');
      if (!canvas || !ctx) throw new Error('canvas unavailable');

      // 1. Загрузить картинку (с CORS чтобы canvas не tainted при toBlob).
      const img = await fetchAsBlobImage(src, signal);
      if (signal.aborted) return;

      // Размеры canvas = размеры исходной картинки (рендерим в нативном разрешении).
      canvas.width  = img.naturalWidth;
      canvas.height = img.naturalHeight;
      ctx.drawImage(img, 0, 0);

      // 2. Подпись/лого только если юзер выбрал.
      const fontDef = FONTS_BY_ID[brand.fontId ?? 'inter'] ?? FONTS_BY_ID.inter;
      const placement = PLACEMENT_TO_POS[brand.logoPlacement];

      if (branding === 'name') {
        const name = (brand.masterName || brand.labName || '').trim();
        if (name) {
          // Перед drawText гарантируем что Google Font реально загружен в браузер.
          // Без этого canvas нарисует system fallback (Arial), и обещанный Playfair / Cormorant
          // никак не отрисуется.
          await ensureFontLoaded(fontDef.cssFamily, 64);
          if (signal.aborted) return;
          drawSignature(ctx, name, fontDef.cssFamily, placement, styleId);
        }
      }
      // Логотип на канвасе больше не рисуем: его накладывает сервер в
      // process-job, до сохранения. Раньше брендирование жило только здесь, и
      // фотография из чата — которую как раз и сохраняют — уходила без него.
      // Рисовать поверх второй раз означало бы два логотипа в кадре.

      onReady?.(canvas);
    })().catch(() => {
      if (!signal.aborted) onError();
    }).finally(() => clearTimeout(timer));
    return () => { clearTimeout(timer); controller.abort(); };
    // src и параметры — все важные для перерисовки.
  }, [src, brand.fontId, brand.masterName, brand.labName, brand.logoPlacement, branding, styleId, onReady, onError]);

  return (
    <canvas
      ref={canvasRef}
      style={{ width: '100%', height: 'auto', display: 'block', borderRadius: 24 }}
    />
  );
}

// Грузим картинку так, чтобы canvas НЕ стал tainted. Если рисовать cross-origin <img>
// напрямую, canvas «пачкается» и canvas.toBlob() кидает SecurityError — скачивание
// тогда откатывается на чистый файл без лого/подписи (ровно этот баг).
// Решение: тянем байты через fetch → blob → object URL (same-origin) и уже его рисуем.
// cache:'reload' обходит «отравленный» no-cors кэш-энтри: Telegram мог предзагрузить ту же
// картинку из чата без CORS, и обычный fetch достал бы непрозрачный ответ.
async function fetchAsBlobImage(src: string, signal: AbortSignal): Promise<HTMLImageElement> {
  const res = await fetch(src, { mode: 'cors', cache: 'reload', signal });
  if (!res.ok) throw new Error(`fetch ${res.status}`);
  const blob = await res.blob();
  const objUrl = URL.createObjectURL(blob);
  try {
    return await loadFromUrl(objUrl, signal);
  } finally {
    // img уже декодирован в память — object URL больше не нужен.
    URL.revokeObjectURL(objUrl);
  }
}

function loadFromUrl(src: string, signal: AbortSignal): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const cancel = () => { img.removeAttribute('src'); reject(new DOMException('Aborted', 'AbortError')); };
    if (signal.aborted) return cancel();
    signal.addEventListener('abort', cancel, { once: true });
    img.onload  = () => { signal.removeEventListener('abort', cancel); resolve(img); };
    img.onerror = () => { signal.removeEventListener('abort', cancel); reject(new Error('img load failed')); };
    img.src = src;
  });
}

async function ensureFontLoaded(cssFamily: string, sizeForCheck: number): Promise<void> {
  // document.fonts.load принимает спецификацию вида "64px 'Playfair Display'".
  // Если шрифт уже в кеше — promise резолвится мгновенно.
  if (typeof document === 'undefined' || !document.fonts) return;
  try {
    await document.fonts.load(`${sizeForCheck}px ${cssFamily}`);
  } catch { /* если что-то пошло не так — рисуем тем что есть */ }
}

function drawSignature(
  ctx: CanvasRenderingContext2D,
  text: string,
  cssFamily: string,
  placement: { x: 'left' | 'right'; y: 'top' | 'bottom' },
  styleId?: 'clean' | 'dark' | 'soft',
) {
  const W = ctx.canvas.width;
  const H = ctx.canvas.height;
  // Размер подписи ≈ 3.5% от меньшей стороны — читаемо, не агрессивно.
  const fontSize = Math.round(Math.min(W, H) * 0.035);
  const padding  = Math.round(Math.min(W, H) * 0.035);

  ctx.font = `500 ${fontSize}px ${cssFamily}`;
  ctx.textBaseline = placement.y === 'top' ? 'top' : 'bottom';
  ctx.textAlign    = placement.x === 'left' ? 'left' : 'right';

  // Подбор цвета: на dark стиле — белый, на clean/soft — тёмно-серый.
  const isDarkBg = styleId === 'dark';
  ctx.fillStyle = isDarkBg ? 'rgba(255,255,255,0.92)' : 'rgba(15,18,33,0.85)';

  // Лёгкая тень для читаемости на сложном фоне.
  ctx.shadowColor = isDarkBg ? 'rgba(0,0,0,0.45)' : 'rgba(255,255,255,0.55)';
  ctx.shadowBlur  = Math.max(2, Math.round(fontSize * 0.15));
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 0;

  const x = placement.x === 'left' ? padding : W - padding;
  const y = placement.y === 'top'  ? padding : H - padding;
  ctx.fillText(text.toUpperCase(), x, y);

  ctx.shadowColor = 'transparent';
  ctx.shadowBlur  = 0;
}


/** Превращает canvas в Blob (PNG), готовый для скачивания/шеринга. */
export function canvasToBlob(canvas: HTMLCanvasElement, type = 'image/jpeg', quality = 0.92): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}
