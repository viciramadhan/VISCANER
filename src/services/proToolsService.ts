import { loadImageElement } from './cameraService';
import jsQR from 'jsqr';

/**
 * Pure offline client-side processing engines for VISCANER Pro Tools:
 * - ID Card A4 Composer (KTP / SIM / Passport 2-sided layout on A4)
 * - Book Dual-Page Splitter (Left/Right split with adjustable spine & shadow trim)
 * - Watermark & Timestamp Stamper (Tiled diagonal, centered, or corner date/time stamp)
 * - Passport Photo Studio (2x3, 3x4, 4x6, 3.5x4.5 + background tint + printable 4R sheet)
 * - Smart Eraser Local Paper-Tone Healing Brush
 * - QR Code Decoder (Native BarcodeDetector + jsQR universal fallback)
 */

export type IdCardLayoutMode = 'stacked-a4' | 'side-by-side-a4';

export interface IdCardComposeOptions {
  layout?: IdCardLayoutMode;
  includeCutGuides?: boolean;
  includeHeaderLabel?: boolean;
  titleLabel?: string;
}

export interface BookSplitOptions {
  /** Normalized split line X position (0.35..0.65, default 0.5). */
  splitRatio?: number;
  /** Center spine trim ratio on each side to remove binding shadow (0..0.06, default 0.015). */
  spineTrimRatio?: number;
}

export type WatermarkPattern = 'diagonal-tile' | 'center-single' | 'timestamp-corner';

export interface WatermarkOptions {
  text: string;
  pattern: WatermarkPattern;
  opacity: number; // 0.08..0.85
  fontSizeScale: number; // 0.6..2.0
  angleDeg: number; // -60..60
  colorHex: string;
}

export type PassportSizePreset = '2x3' | '3x4' | '4x6' | 'passport-35x45';
export type PassportBgPreset = 'original' | 'red' | 'blue' | 'white';

export interface PassportPhotoOptions {
  size: PassportSizePreset;
  background: PassportBgPreset;
  /** Optional zoom factor (1.0..1.8) for framing head & shoulders. */
  zoom?: number;
  /** Optional vertical crop bias (-0.25..0.25). */
  offsetY?: number;
}

export const PASSPORT_SIZE_SPECS: Record<
  PassportSizePreset,
  { label: string; widthMm: number; heightMm: number; widthPx: number; heightPx: number }
> = {
  '2x3': { label: '2 × 3 cm', widthMm: 20, heightMm: 30, widthPx: 472, heightPx: 709 },
  '3x4': { label: '3 × 4 cm', widthMm: 30, heightMm: 40, widthPx: 709, heightPx: 945 },
  '4x6': { label: '4 × 6 cm', widthMm: 40, heightMm: 60, widthPx: 945, heightPx: 1417 },
  'passport-35x45': {
    label: 'Paspor 3.5 × 4.5 cm',
    widthMm: 35,
    heightMm: 45,
    widthPx: 827,
    heightPx: 1063,
  },
};

export const PASSPORT_BG_COLORS: Record<PassportBgPreset, { label: string; rgb: [number, number, number] | null; hex: string }> = {
  original: { label: 'Latar Asli', rgb: null, hex: 'transparent' },
  red: { label: 'Merah Resmi', rgb: [204, 31, 47], hex: '#CC1F2F' },
  blue: { label: 'Biru Resmi', rgb: [24, 98, 198], hex: '#1862C6' },
  white: { label: 'Putih Bersih', rgb: [255, 255, 255], hex: '#FFFFFF' },
};

/**
 * Pure geometry helper for Book Dual-Page Split (unit-testable without DOM).
 */
export function computeBookSplitBoxes(
  srcWidth: number,
  srcHeight: number,
  options: BookSplitOptions = {}
): {
  left: { sx: number; sy: number; sw: number; sh: number };
  right: { sx: number; sy: number; sw: number; sh: number };
} {
  const splitRatio = Math.max(0.35, Math.min(0.65, options.splitRatio ?? 0.5));
  const trimRatio = Math.max(0, Math.min(0.06, options.spineTrimRatio ?? 0.015));

  const splitX = Math.round(srcWidth * splitRatio);
  const trimPx = Math.round(srcWidth * trimRatio);

  const leftW = Math.max(16, splitX - trimPx);
  const rightStart = Math.min(srcWidth - 16, splitX + trimPx);
  const rightW = Math.max(16, srcWidth - rightStart);

  return {
    left: { sx: 0, sy: 0, sw: leftW, sh: srcHeight },
    right: { sx: rightStart, sy: 0, sw: rightW, sh: srcHeight },
  };
}

/**
 * Pure geometry helper for ID Card A4 layout (ID-1 ISO 7810 standard 85.6mm x 53.98mm on A4 210mm x 297mm).
 */
export function computeIdCardA4Placement(
  pageWidth = 1654,
  pageHeight = 2339,
  layout: IdCardLayoutMode = 'stacked-a4'
): {
  pageWidth: number;
  pageHeight: number;
  frontBox: { x: number; y: number; w: number; h: number };
  backBox: { x: number; y: number; w: number; h: number };
} {
  // Exact physical ID-1 scale relative to A4 width (85.6 / 210 = 0.4076)
  // Slight 1.15x readability bump for stacked mode while keeping authentic 1.5857 aspect ratio
  const cardAspect = 85.6 / 53.98;

  if (layout === 'side-by-side-a4') {
    const gap = Math.round(pageWidth * 0.04);
    const marginX = Math.round(pageWidth * 0.06);
    const cardW = Math.round((pageWidth - marginX * 2 - gap) / 2);
    const cardH = Math.round(cardW / cardAspect);
    const y = Math.round((pageHeight - cardH) * 0.28);
    return {
      pageWidth,
      pageHeight,
      frontBox: { x: marginX, y, w: cardW, h: cardH },
      backBox: { x: marginX + cardW + gap, y, w: cardW, h: cardH },
    };
  }

  const cardW = Math.round(pageWidth * 0.56);
  const cardH = Math.round(cardW / cardAspect);
  const x = Math.round((pageWidth - cardW) / 2);
  const gapY = Math.round(pageHeight * 0.065);
  const totalH = cardH * 2 + gapY;
  const startY = Math.round((pageHeight - totalH) / 2);

  return {
    pageWidth,
    pageHeight,
    frontBox: { x, y: startY, w: cardW, h: cardH },
    backBox: { x, y: startY + cardH + gapY, w: cardW, h: cardH },
  };
}

function drawRoundedCoverImage(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  box: { x: number; y: number; w: number; h: number },
  radius: number
): void {
  const srcW = img.naturalWidth || img.width;
  const srcH = img.naturalHeight || img.height;
  const srcAspect = srcW / Math.max(1, srcH);
  const dstAspect = box.w / Math.max(1, box.h);

  let sx = 0;
  let sy = 0;
  let sw = srcW;
  let sh = srcH;
  if (srcAspect > dstAspect) {
    sw = srcH * dstAspect;
    sx = (srcW - sw) / 2;
  } else {
    sh = srcW / dstAspect;
    sy = (srcH - sh) / 2;
  }

  ctx.save();
  ctx.beginPath();
  ctx.roundRect(box.x, box.y, box.w, box.h, radius);
  ctx.clip();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, sx, sy, sw, sh, box.x, box.y, box.w, box.h);
  ctx.restore();
}

export async function composeIdCardA4Sheet(
  frontDataUrl: string,
  backDataUrl: string | null,
  options: IdCardComposeOptions = {}
): Promise<{ dataUrl: string; width: number; height: number }> {
  const layout = options.layout ?? 'stacked-a4';
  const includeCutGuides = options.includeCutGuides ?? true;
  const placement = computeIdCardA4Placement(1654, 2339, layout);

  const canvas = document.createElement('canvas');
  canvas.width = placement.pageWidth;
  canvas.height = placement.pageHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D tidak tersedia.');

  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  if (options.includeHeaderLabel && options.titleLabel?.trim()) {
    ctx.fillStyle = '#475569';
    ctx.font = '600 28px "Plus Jakarta Sans", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(options.titleLabel.trim(), canvas.width / 2, 110);
  }

  const frontImg = await loadImageElement(frontDataUrl);
  drawRoundedCoverImage(ctx, frontImg, placement.frontBox, 24);

  if (includeCutGuides) {
    ctx.save();
    ctx.strokeStyle = '#CBD5E1';
    ctx.lineWidth = 2;
    ctx.setLineDash([12, 10]);
    ctx.beginPath();
    ctx.roundRect(
      placement.frontBox.x - 4,
      placement.frontBox.y - 4,
      placement.frontBox.w + 8,
      placement.frontBox.h + 8,
      26
    );
    ctx.stroke();
    ctx.restore();
  }

  if (backDataUrl) {
    const backImg = await loadImageElement(backDataUrl);
    drawRoundedCoverImage(ctx, backImg, placement.backBox, 24);

    if (includeCutGuides) {
      ctx.save();
      ctx.strokeStyle = '#CBD5E1';
      ctx.lineWidth = 2;
      ctx.setLineDash([12, 10]);
      ctx.beginPath();
      ctx.roundRect(
        placement.backBox.x - 4,
        placement.backBox.y - 4,
        placement.backBox.w + 8,
        placement.backBox.h + 8,
        26
      );
      ctx.stroke();
      ctx.restore();
    }
  }

  const dataUrl = canvas.toDataURL('image/jpeg', 0.94);
  const result = { dataUrl, width: canvas.width, height: canvas.height };
  canvas.width = 0;
  canvas.height = 0;
  return result;
}

export async function splitBookSpreadDataUrl(
  spreadDataUrl: string,
  options: BookSplitOptions = {}
): Promise<{
  left: { dataUrl: string; width: number; height: number };
  right: { dataUrl: string; width: number; height: number };
}> {
  const img = await loadImageElement(spreadDataUrl);
  const srcW = img.naturalWidth || img.width;
  const srcH = img.naturalHeight || img.height;
  const boxes = computeBookSplitBoxes(srcW, srcH, options);

  const renderHalf = (box: { sx: number; sy: number; sw: number; sh: number }) => {
    const canvas = document.createElement('canvas');
    canvas.width = box.sw;
    canvas.height = box.sh;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D tidak tersedia.');
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, box.sx, box.sy, box.sw, box.sh, 0, 0, box.sw, box.sh);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.93);
    canvas.width = 0;
    canvas.height = 0;
    return { dataUrl, width: box.sw, height: box.sh };
  };

  return {
    left: renderHalf(boxes.left),
    right: renderHalf(boxes.right),
  };
}

export function formatIndonesianTimestamp(date = new Date()): string {
  return date.toLocaleString('id-ID', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export async function renderWatermarkOnImage(
  imageDataUrl: string,
  options: WatermarkOptions
): Promise<{ dataUrl: string; width: number; height: number }> {
  const img = await loadImageElement(imageDataUrl);
  const w = img.naturalWidth || img.width;
  const h = img.naturalHeight || img.height;

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D tidak tersedia.');

  ctx.drawImage(img, 0, 0, w, h);

  const label = options.text.trim();
  if (label) {
    const baseFontPx = Math.max(18, Math.round(Math.min(w, h) * 0.048 * options.fontSizeScale));
    ctx.save();
    ctx.globalAlpha = Math.max(0.08, Math.min(0.9, options.opacity));
    ctx.fillStyle = options.colorHex || '#172033';

    if (options.pattern === 'timestamp-corner') {
      const tsFontPx = Math.max(16, Math.round(Math.min(w, h) * 0.028 * options.fontSizeScale));
      ctx.font = `700 ${tsFontPx}px "JetBrains Mono", monospace`;
      const metrics = ctx.measureText(label);
      const padX = Math.round(tsFontPx * 0.75);
      const padY = Math.round(tsFontPx * 0.45);
      const boxW = Math.ceil(metrics.width) + padX * 2;
      const boxH = Math.ceil(tsFontPx * 1.25) + padY * 2;
      const margin = Math.max(18, Math.round(Math.min(w, h) * 0.03));
      const bx = w - boxW - margin;
      const by = h - boxH - margin;

      ctx.fillStyle = 'rgba(15, 23, 42, 0.72)';
      ctx.beginPath();
      ctx.roundRect(bx, by, boxW, boxH, 10);
      ctx.fill();

      ctx.globalAlpha = 0.96;
      ctx.fillStyle = '#FFFFFF';
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';
      ctx.fillText(label, bx + padX, by + boxH / 2);
    } else if (options.pattern === 'center-single') {
      ctx.font = `800 ${Math.round(baseFontPx * 1.45)}px "Plus Jakarta Sans", sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.translate(w / 2, h / 2);
      ctx.rotate((options.angleDeg * Math.PI) / 180);
      ctx.fillText(label, 0, 0);
    } else {
      // Diagonal tiled anti-forgery watermark pattern
      ctx.font = `700 ${baseFontPx}px "Plus Jakarta Sans", sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const textW = Math.max(baseFontPx * 3, ctx.measureText(label).width);
      const stepX = Math.round(textW + baseFontPx * 2.4);
      const stepY = Math.round(baseFontPx * 3.8);
      const diag = Math.ceil(Math.hypot(w, h));

      ctx.translate(w / 2, h / 2);
      ctx.rotate((options.angleDeg * Math.PI) / 180);
      for (let y = -diag; y <= diag; y += stepY) {
        const rowShift = Math.abs(Math.round(y / stepY)) % 2 === 1 ? stepX / 2 : 0;
        for (let x = -diag; x <= diag; x += stepX) {
          ctx.fillText(label, x + rowShift, y);
        }
      }
    }
    ctx.restore();
  }

  const dataUrl = canvas.toDataURL('image/jpeg', 0.93);
  canvas.width = 0;
  canvas.height = 0;
  return { dataUrl, width: w, height: h };
}

/**
 * Replaces uniform border background pixels (flood-filled from top/left/right portrait edges)
 * with official Red/Blue/White ID photo color while protecting subject face & clothing.
 */
function replacePortraitBackgroundPixels(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  targetRgb: [number, number, number]
): void {
  // Sample top-left & top-right corner background reference
  let refR = 0;
  let refG = 0;
  let refB = 0;
  let cnt = 0;
  const pad = Math.max(4, Math.floor(Math.min(w, h) * 0.05));
  for (let y = 0; y < pad; y++) {
    for (let x = 0; x < w; x++) {
      if (x < pad || x >= w - pad) {
        const p = (y * w + x) * 4;
        refR += data[p];
        refG += data[p + 1];
        refB += data[p + 2];
        cnt++;
      }
    }
  }
  if (cnt === 0) return;
  refR /= cnt;
  refG /= cnt;
  refB /= cnt;

  const total = w * h;
  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;
  const colorTol = 58;

  const isBgLike = (idx: number) => {
    const p = idx * 4;
    const dist = Math.hypot(data[p] - refR, data[p + 1] - refG, data[p + 2] - refB);
    return dist <= colorTol;
  };

  // Seed BFS from top edge + upper 75% of left & right edges (avoids leaking into shoulders at bottom)
  for (let x = 0; x < w; x++) {
    if (isBgLike(x) && !visited[x]) {
      visited[x] = 1;
      queue[tail++] = x;
    }
  }
  const maxSideY = Math.floor(h * 0.78);
  for (let y = 1; y < maxSideY; y++) {
    const leftIdx = y * w;
    const rightIdx = leftIdx + w - 1;
    if (isBgLike(leftIdx) && !visited[leftIdx]) {
      visited[leftIdx] = 1;
      queue[tail++] = leftIdx;
    }
    if (isBgLike(rightIdx) && !visited[rightIdx]) {
      visited[rightIdx] = 1;
      queue[tail++] = rightIdx;
    }
  }

  while (head < tail) {
    const idx = queue[head++];
    const x = idx % w;
    const y = (idx - x) / w;
    if (x > 0 && !visited[idx - 1] && isBgLike(idx - 1)) {
      visited[idx - 1] = 1;
      queue[tail++] = idx - 1;
    }
    if (x < w - 1 && !visited[idx + 1] && isBgLike(idx + 1)) {
      visited[idx + 1] = 1;
      queue[tail++] = idx + 1;
    }
    if (y > 0 && !visited[idx - w] && isBgLike(idx - w)) {
      visited[idx - w] = 1;
      queue[tail++] = idx - w;
    }
    if (y < h - 1 && !visited[idx + w] && isBgLike(idx + w)) {
      visited[idx + w] = 1;
      queue[tail++] = idx + w;
    }
  }

  for (let i = 0; i < total; i++) {
    if (visited[i]) {
      const p = i * 4;
      const dist = Math.hypot(data[p] - refR, data[p + 1] - refG, data[p + 2] - refB);
      // Soft feather near edge of tolerance to keep hair edges smooth
      const alpha = dist < colorTol * 0.65 ? 1 : Math.max(0.25, 1 - (dist - colorTol * 0.65) / (colorTol * 0.45));
      data[p] = Math.round(data[p] * (1 - alpha) + targetRgb[0] * alpha);
      data[p + 1] = Math.round(data[p + 1] * (1 - alpha) + targetRgb[1] * alpha);
      data[p + 2] = Math.round(data[p + 2] * (1 - alpha) + targetRgb[2] * alpha);
    }
  }
}

export async function renderPassportPhoto(
  imageDataUrl: string,
  options: PassportPhotoOptions
): Promise<{
  singleDataUrl: string;
  sheetDataUrl: string;
  width: number;
  height: number;
  copiesOnSheet: number;
}> {
  const spec = PASSPORT_SIZE_SPECS[options.size];
  const img = await loadImageElement(imageDataUrl);
  const srcW = img.naturalWidth || img.width;
  const srcH = img.naturalHeight || img.height;

  const zoom = Math.max(1, Math.min(1.8, options.zoom ?? 1));
  const offsetY = Math.max(-0.25, Math.min(0.25, options.offsetY ?? 0));

  const targetAspect = spec.widthPx / spec.heightPx;
  const srcAspect = srcW / Math.max(1, srcH);

  let cropW = srcW;
  let cropH = srcH;
  if (srcAspect > targetAspect) {
    cropW = srcH * targetAspect;
  } else {
    cropH = srcW / targetAspect;
  }
  cropW /= zoom;
  cropH /= zoom;

  const sx = Math.max(0, Math.min(srcW - cropW, (srcW - cropW) / 2));
  const sy = Math.max(0, Math.min(srcH - cropH, (srcH - cropH) / 2 + offsetY * srcH));

  const singleCanvas = document.createElement('canvas');
  singleCanvas.width = spec.widthPx;
  singleCanvas.height = spec.heightPx;
  const sCtx = singleCanvas.getContext('2d', { willReadFrequently: true });
  if (!sCtx) throw new Error('Canvas 2D tidak tersedia.');

  sCtx.imageSmoothingEnabled = true;
  sCtx.imageSmoothingQuality = 'high';
  sCtx.drawImage(img, sx, sy, cropW, cropH, 0, 0, spec.widthPx, spec.heightPx);

  const bgSpec = PASSPORT_BG_COLORS[options.background];
  if (bgSpec.rgb) {
    const imgData = sCtx.getImageData(0, 0, spec.widthPx, spec.heightPx);
    replacePortraitBackgroundPixels(imgData.data, spec.widthPx, spec.heightPx, bgSpec.rgb);
    sCtx.putImageData(imgData, 0, 0);
  }

  const singleDataUrl = singleCanvas.toDataURL('image/jpeg', 0.95);

  // Compose printable 4R sheet (152mm x 102mm at ~200 DPI = 1200 x 800 px)
  const sheetW = 1200;
  const sheetH = 800;
  const sheetCanvas = document.createElement('canvas');
  sheetCanvas.width = sheetW;
  sheetCanvas.height = sheetH;
  const pCtx = sheetCanvas.getContext('2d');
  if (!pCtx) throw new Error('Canvas 2D tidak tersedia.');

  pCtx.fillStyle = '#FFFFFF';
  pCtx.fillRect(0, 0, sheetW, sheetH);

  // 1mm = ~7.87px on 4R sheet
  const pxPerMm = sheetW / 152;
  const photoW = Math.round(spec.widthMm * pxPerMm);
  const photoH = Math.round(spec.heightMm * pxPerMm);
  const gap = 18;
  const cols = Math.max(1, Math.floor((sheetW - 40 + gap) / (photoW + gap)));
  const rows = Math.max(1, Math.floor((sheetH - 40 + gap) / (photoH + gap)));
  const totalGridW = cols * photoW + (cols - 1) * gap;
  const totalGridH = rows * photoH + (rows - 1) * gap;
  const startX = Math.round((sheetW - totalGridW) / 2);
  const startY = Math.round((sheetH - totalGridH) / 2);

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const dx = startX + c * (photoW + gap);
      const dy = startY + r * (photoH + gap);
      pCtx.drawImage(singleCanvas, dx, dy, photoW, photoH);
      pCtx.strokeStyle = '#CBD5E1';
      pCtx.lineWidth = 1;
      pCtx.strokeRect(dx, dy, photoW, photoH);
    }
  }

  const sheetDataUrl = sheetCanvas.toDataURL('image/jpeg', 0.94);
  singleCanvas.width = 0;
  singleCanvas.height = 0;
  sheetCanvas.width = 0;
  sheetCanvas.height = 0;

  return {
    singleDataUrl,
    sheetDataUrl,
    width: spec.widthPx,
    height: spec.heightPx,
    copiesOnSheet: cols * rows,
  };
}

/**
 * Samples surrounding paper background color around a circular brush stroke (ring 1.35R..1.85R)
 * so Smart Eraser seamlessly paints over fingers, shadows, staples, or smudges using local paper tone.
 */
export function sampleLocalPaperColor(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  radius: number
): string {
  const w = ctx.canvas.width;
  const h = ctx.canvas.height;
  const outer = Math.max(8, Math.ceil(radius * 1.75));
  const x0 = Math.max(0, Math.floor(cx - outer));
  const y0 = Math.max(0, Math.floor(cy - outer));
  const x1 = Math.min(w - 1, Math.ceil(cx + outer));
  const y1 = Math.min(h - 1, Math.ceil(cy + outer));
  const sw = Math.max(1, x1 - x0 + 1);
  const sh = Math.max(1, y1 - y0 + 1);

  const imgData = ctx.getImageData(x0, y0, sw, sh).data;
  const samples: { r: number; g: number; b: number; lum: number }[] = [];
  const innerSq = (radius * 1.1) ** 2;
  const outerSq = outer ** 2;

  for (let y = 0; y < sh; y += 2) {
    for (let x = 0; x < sw; x += 2) {
      const dx = x0 + x - cx;
      const dy = y0 + y - cy;
      const dSq = dx * dx + dy * dy;
      if (dSq >= innerSq && dSq <= outerSq) {
        const p = (y * sw + x) * 4;
        const r = imgData[p];
        const g = imgData[p + 1];
        const b = imgData[p + 2];
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        samples.push({ r, g, b, lum });
      }
    }
  }

  if (samples.length === 0) return '#FFFFFF';
  // Take the 80th percentile brightest ring pixels (the clean paper tone, ignoring ink strokes nearby)
  samples.sort((a, b) => a.lum - b.lum);
  const startIdx = Math.floor(samples.length * 0.7);
  const endIdx = Math.min(samples.length, Math.floor(samples.length * 0.92) + 1);
  let rSum = 0;
  let gSum = 0;
  let bSum = 0;
  let count = 0;
  for (let i = startIdx; i < endIdx; i++) {
    rSum += samples[i].r;
    gSum += samples[i].g;
    bSum += samples[i].b;
    count++;
  }
  if (count === 0) return '#FFFFFF';
  return `rgb(${Math.round(rSum / count)}, ${Math.round(gSum / count)}, ${Math.round(bSum / count)})`;
}

/**
 * Decodes QR code from an ImageData frame (works 100% offline in browser & Android WebView via jsQR).
 */
export function decodeQrFromImageData(
  data: Uint8ClampedArray,
  width: number,
  height: number
): string | null {
  const result = jsQR(data, width, height, { inversionAttempts: 'attemptBoth' });
  return result?.data?.trim() ? result.data.trim() : null;
}

export async function decodeQrFromImageDataUrl(imageDataUrl: string): Promise<string | null> {
  const img = await loadImageElement(imageDataUrl);
  const srcW = img.naturalWidth || img.width;
  const srcH = img.naturalHeight || img.height;
  const maxSide = 1400;
  const scale = Math.min(1, maxSide / Math.max(srcW, srcH));
  const w = Math.max(1, Math.round(srcW * scale));
  const h = Math.max(1, Math.round(srcH * scale));

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(img, 0, 0, w, h);
  const imageData = ctx.getImageData(0, 0, w, h);
  canvas.width = 0;
  canvas.height = 0;
  return decodeQrFromImageData(imageData.data, w, h);
}

/** Validates whether a QR payload is a safe http/https URL before allowing users to open it. */
export function parseSafeQrUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}
