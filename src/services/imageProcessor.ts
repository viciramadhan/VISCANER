import {
  DEFAULT_ADJUSTMENTS,
  type FilterMode,
  type ImageAdjustments,
  type PageEditSettings,
} from '../types/document';
import { loadImageElement } from './cameraService';
import { getLoadedOpenCV } from './opencvLoader';
import { warpPerspectiveDocument } from './visionService';

function clampByte(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : v | 0;
}

function rotateAndFlipCanvas(
  src: HTMLCanvasElement,
  rotationDeg: number,
  fineRotationDeg: number,
  flipHorizontal = false
): HTMLCanvasElement {
  const normRot = ((rotationDeg % 360) + 360) % 360;
  const totalDeg = normRot + fineRotationDeg;
  if (Math.abs(totalDeg) < 0.01 && !flipHorizontal) {
    return src;
  }

  const rad = (totalDeg * Math.PI) / 180;
  const swap90 = normRot === 90 || normRot === 270;
  const baseW = swap90 ? src.height : src.width;
  const baseH = swap90 ? src.width : src.height;

  const out = document.createElement('canvas');
  out.width = baseW;
  out.height = baseH;
  const ctx = out.getContext('2d');
  if (!ctx) return src;

  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.translate(out.width / 2, out.height / 2);
  if (flipHorizontal) {
    ctx.scale(-1, 1);
  }
  ctx.rotate(rad);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, -src.width / 2, -src.height / 2);
  return out;
}

function computeLocalMeanLuminance(
  lum: Uint8Array,
  w: number,
  h: number,
  radius: number
): Float32Array {
  const integral = new Float64Array((w + 1) * (h + 1));
  const stride = w + 1;
  for (let y = 0; y < h; y++) {
    let rowSum = 0;
    const rowOffset = (y + 1) * stride;
    const prevOffset = y * stride;
    for (let x = 0; x < w; x++) {
      rowSum += lum[y * w + x];
      integral[rowOffset + x + 1] = integral[prevOffset + x + 1] + rowSum;
    }
  }

  const localMean = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(h - 1, y + radius);
    const r0 = y0 * stride;
    const r1 = (y1 + 1) * stride;
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(w - 1, x + radius);
      const area = (x1 - x0 + 1) * (y1 - y0 + 1);
      const sum =
        integral[r1 + x1 + 1] -
        integral[r0 + x1 + 1] -
        integral[r1 + x0] +
        integral[r0 + x0];
      localMean[y * w + x] = sum / area;
    }
  }
  return localMean;
}

function applyUnsharpMask(data: Uint8ClampedArray, w: number, h: number, amount: number): void {
  if (amount <= 0) return;
  const strength = (amount / 100) * 1.35;
  const copy = new Uint8ClampedArray(data);

  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const idx = (y * w + x) * 4;
      const top = idx - w * 4;
      const bot = idx + w * 4;
      const left = idx - 4;
      const right = idx + 4;

      for (let c = 0; c < 3; c++) {
        const center = copy[idx + c];
        const blur =
          (copy[top + c] + copy[bot + c] + copy[left + c] + copy[right + c] + center * 4) * 0.125;
        data[idx + c] = clampByte(center + (center - blur) * strength);
      }
    }
  }
}

function applyManualColorAdjustments(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  adj: ImageAdjustments
): void {
  const exposureMult = adj.exposure !== 0 ? Math.pow(2, adj.exposure / 55) : 1;
  const bOffset = adj.brightness * 1.35;
  const cVal = adj.contrast * 2.1;
  const cFactor = (259 * (cVal + 255)) / (255 * (259 - cVal));
  const satMult = 1 + adj.saturation / 100;

  // Optional shadow reduction lifts darker illumination regions using local background luminance
  let localBg: Float32Array | null = null;
  if (adj.shadowReduction > 0) {
    const pixelCount = w * h;
    const lum = new Uint8Array(pixelCount);
    for (let i = 0; i < pixelCount; i++) {
      const idx = i * 4;
      lum[i] = (0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2]) | 0;
    }
    const radius = Math.max(14, Math.min(54, Math.round(Math.min(w, h) / 16)));
    localBg = computeLocalMeanLuminance(lum, w, h, radius);
  }

  const shadowWeight = adj.shadowReduction / 100;

  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    let r = data[i];
    let g = data[i + 1];
    let b = data[i + 2];

    if (localBg && shadowWeight > 0) {
      const bg = Math.max(48, localBg[p]);
      const lift = 1 + ((242 / bg) - 1) * shadowWeight * 0.72;
      r *= lift;
      g *= lift;
      b *= lift;
    }

    if (exposureMult !== 1) {
      r *= exposureMult;
      g *= exposureMult;
      b *= exposureMult;
    }

    if (adj.contrast !== 0 || adj.brightness !== 0) {
      r = cFactor * (r - 128) + 128 + bOffset;
      g = cFactor * (g - 128) + 128 + bOffset;
      b = cFactor * (b - 128) + 128 + bOffset;
    }

    if (adj.saturation !== 0) {
      const gray = 0.299 * r + 0.587 * g + 0.114 * b;
      r = gray + (r - gray) * satMult;
      g = gray + (g - gray) * satMult;
      b = gray + (b - gray) * satMult;
    }

    data[i] = clampByte(r);
    data[i + 1] = clampByte(g);
    data[i + 2] = clampByte(b);
  }
}

/**
 * Applies one of the 6 V2.0 professional document filters:
 * 1. original — keeps raw source photo
 * 2. magic — Magic Color (vibrant ink/stamps, clean white paper, balanced contrast)
 * 3. enhance — Document Enhance (strong illumination/shadow removal while keeping signatures & fine text)
 * 4. grayscale — Optimal contrast monochrome document
 * 5. bw — OpenCV/Bradley-Roth adaptive threshold black & white
 * 6. photo — Natural color preservation with gentle clarity & white-balance
 */
function applyDocumentFilter(
  canvas: HTMLCanvasElement,
  filter: FilterMode,
  rawAdjustments: ImageAdjustments
): void {
  const adjustments: ImageAdjustments = { ...DEFAULT_ADJUSTMENTS, ...rawAdjustments };
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return;

  const w = canvas.width;
  const h = canvas.height;
  const cv = getLoadedOpenCV();

  if (filter === 'bw' && cv) {
    const preImg = ctx.getImageData(0, 0, w, h);
    applyManualColorAdjustments(preImg.data, w, h, adjustments);
    ctx.putImageData(preImg, 0, 0);

    const src = cv.imread(canvas);
    const gray = new cv.Mat();
    const denoised = new cv.Mat();
    const thresh = new cv.Mat();
    const rgba = new cv.Mat();
    try {
      cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
      cv.GaussianBlur(gray, denoised, new cv.Size(3, 3), 0);
      const blockSize = Math.max(15, Math.min(51, Math.round(Math.min(w, h) / 28) | 1));
      const cOffset = Math.max(4, Math.min(18, Math.round(10 - adjustments.contrast * 0.05)));
      cv.adaptiveThreshold(
        denoised,
        thresh,
        255,
        cv.ADAPTIVE_THRESH_GAUSSIAN_C,
        cv.THRESH_BINARY,
        blockSize,
        cOffset
      );
      cv.cvtColor(thresh, rgba, cv.COLOR_GRAY2RGBA);
      cv.imshow(canvas, rgba);
    } finally {
      src.delete();
      gray.delete();
      denoised.delete();
      thresh.delete();
      rgba.delete();
    }
    return;
  }

  const imgData = ctx.getImageData(0, 0, w, h);
  const data = imgData.data;
  const pixelCount = w * h;

  if (filter === 'magic' || filter === 'enhance') {
    const lum = new Uint8Array(pixelCount);
    for (let i = 0; i < pixelCount; i++) {
      const idx = i * 4;
      lum[i] = (0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2]) | 0;
    }

    const bgRadius =
      filter === 'enhance'
        ? Math.max(12, Math.min(48, Math.round(Math.min(w, h) / 18)))
        : Math.max(16, Math.min(64, Math.round(Math.min(w, h) / 14)));
    const localBg = computeLocalMeanLuminance(lum, w, h, bgRadius);

    const whiteFloor = filter === 'enhance' ? 206 : 218;
    const inkBoost = filter === 'enhance' ? 1.28 : 1.18;
    const targetPaper = filter === 'enhance' ? 252 : 248;

    for (let i = 0; i < pixelCount; i++) {
      const idx = i * 4;
      const bg = Math.max(46, localBg[i]);
      const scale = targetPaper / bg;
      let r = data[idx] * scale;
      let g = data[idx + 1] * scale;
      let b = data[idx + 2] * scale;

      const luma = 0.299 * r + 0.587 * g + 0.114 * b;
      if (luma > whiteFloor) {
        const blend = Math.min(1, (luma - whiteFloor) / 28);
        r = r + (255 - r) * blend;
        g = g + (255 - g) * blend;
        b = b + (255 - b) * blend;
      } else if (luma < 178) {
        r = 128 + (r - 128) * inkBoost - (filter === 'enhance' ? 14 : 9);
        g = 128 + (g - 128) * inkBoost - (filter === 'enhance' ? 14 : 9);
        b = 128 + (b - 128) * inkBoost - (filter === 'enhance' ? 14 : 9);
      }

      data[i * 4] = clampByte(r);
      data[i * 4 + 1] = clampByte(g);
      data[i * 4 + 2] = clampByte(b);
    }
  } else if (filter === 'photo') {
    // Preserve natural colors, subtle gray-world white balance + gentle contrast
    let avgR = 0,
      avgG = 0,
      avgB = 0;
    for (let i = 0; i < data.length; i += 4) {
      avgR += data[i];
      avgG += data[i + 1];
      avgB += data[i + 2];
    }
    avgR /= pixelCount;
    avgG /= pixelCount;
    avgB /= pixelCount;
    const avgAll = (avgR + avgG + avgB) / 3;
    const wbR = 1 + (avgAll / Math.max(1, avgR) - 1) * 0.32;
    const wbG = 1 + (avgAll / Math.max(1, avgG) - 1) * 0.32;
    const wbB = 1 + (avgAll / Math.max(1, avgB) - 1) * 0.32;

    for (let i = 0; i < data.length; i += 4) {
      data[i] = clampByte((data[i] * wbR - 128) * 1.06 + 130);
      data[i + 1] = clampByte((data[i + 1] * wbG - 128) * 1.06 + 130);
      data[i + 2] = clampByte((data[i + 2] * wbB - 128) * 1.06 + 130);
    }
  } else if (filter === 'grayscale') {
    const lum = new Uint8Array(pixelCount);
    let minL = 255;
    let maxL = 0;
    const hist = new Uint32Array(256);

    for (let i = 0; i < pixelCount; i++) {
      const idx = i * 4;
      const l = (0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2]) | 0;
      lum[i] = l;
      hist[l]++;
    }

    let acc = 0;
    const lowCut = pixelCount * 0.02;
    const highCut = pixelCount * 0.96;
    for (let v = 0; v < 256; v++) {
      acc += hist[v];
      if (acc >= lowCut && minL === 255) minL = v;
      if (acc >= highCut) {
        maxL = v;
        break;
      }
    }
    const range = Math.max(30, maxL - minL);
    const bgRadius = Math.max(14, Math.min(48, Math.round(Math.min(w, h) / 18)));
    const localBg = computeLocalMeanLuminance(lum, w, h, bgRadius);

    for (let i = 0; i < pixelCount; i++) {
      const idx = i * 4;
      const normalized = (lum[i] / Math.max(55, localBg[i])) * 238;
      const stretched = ((normalized - minL * 0.6) / range) * 255;
      const val = clampByte(stretched);
      data[idx] = val;
      data[idx + 1] = val;
      data[idx + 2] = val;
    }
  } else if (filter === 'bw') {
    applyManualColorAdjustments(data, w, h, adjustments);
    const lum = new Uint8Array(pixelCount);
    for (let i = 0; i < pixelCount; i++) {
      const idx = i * 4;
      lum[i] = (0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2]) | 0;
    }
    const radius = Math.max(10, Math.min(32, Math.round(Math.min(w, h) / 28)));
    const localMean = computeLocalMeanLuminance(lum, w, h, radius);
    const sensitivity = Math.max(0.06, Math.min(0.18, 0.11 - adjustments.contrast * 0.0005));

    for (let i = 0; i < pixelCount; i++) {
      const idx = i * 4;
      const threshold = localMean[i] * (1 - sensitivity);
      const val = lum[i] < threshold ? 16 : 255;
      data[idx] = val;
      data[idx + 1] = val;
      data[idx + 2] = val;
    }
    ctx.putImageData(imgData, 0, 0);
    return;
  }

  applyManualColorAdjustments(data, w, h, adjustments);
  if (adjustments.sharpness > 0) {
    applyUnsharpMask(data, w, h, adjustments.sharpness);
  }

  ctx.putImageData(imgData, 0, 0);
}

export interface RenderPageResult {
  dataUrl: string;
  width: number;
  height: number;
}

export async function renderProcessedDocument(
  originalImageSrc: string,
  settings: PageEditSettings,
  options: { maxSide?: number; quality?: number } = {}
): Promise<RenderPageResult> {
  const { maxSide = 2100, quality = 0.91 } = options;
  const img = await loadImageElement(originalImageSrc);

  const srcScale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
  const srcCanvas = document.createElement('canvas');
  srcCanvas.width = Math.max(1, Math.round(img.naturalWidth * srcScale));
  srcCanvas.height = Math.max(1, Math.round(img.naturalHeight * srcScale));
  const srcCtx = srcCanvas.getContext('2d');
  if (!srcCtx) {
    throw new Error('Gagal menginisialisasi Canvas pemrosesan gambar.');
  }
  srcCtx.imageSmoothingEnabled = true;
  srcCtx.imageSmoothingQuality = 'high';
  srcCtx.drawImage(img, 0, 0, srcCanvas.width, srcCanvas.height);

  let working: HTMLCanvasElement = srcCanvas;
  if (settings.applyPerspective) {
    const warped = warpPerspectiveDocument(srcCanvas, settings.corners, maxSide);
    srcCanvas.width = 0;
    srcCanvas.height = 0;
    working = warped;
  }

  const transformed = rotateAndFlipCanvas(
    working,
    settings.rotation,
    settings.fineRotation,
    Boolean(settings.flipHorizontal)
  );
  if (transformed !== working) {
    working.width = 0;
    working.height = 0;
    working = transformed;
  }

  applyDocumentFilter(working, settings.filter, settings.adjustments);

  const width = working.width;
  const height = working.height;
  const dataUrl = working.toDataURL('image/jpeg', quality);

  working.width = 0;
  working.height = 0;

  return { dataUrl, width, height };
}
