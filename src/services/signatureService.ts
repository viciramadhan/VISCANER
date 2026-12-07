import type { PlacedSignature, SavedSignature } from '../types/document';
import { loadImageElement } from './cameraService';

const SAVED_SIGNATURES_KEY = 'viscaner_saved_signatures_v1';
const MAX_SAVED_SIGNATURES = 10;

export function listSavedSignatures(): SavedSignature[] {
  try {
    const raw = window.localStorage.getItem(SAVED_SIGNATURES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as SavedSignature[];
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (s) =>
        s &&
        typeof s.id === 'string' &&
        typeof s.dataUrl === 'string' &&
        s.dataUrl.startsWith('data:image/')
    );
  } catch {
    return [];
  }
}

export function saveSignaturePreset(dataUrl: string, label?: string): SavedSignature[] {
  const existing = listSavedSignatures();
  const nextItem: SavedSignature = {
    id: `sig_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    label: label?.trim() || `TTD ${existing.length + 1}`,
    dataUrl,
    createdAt: Date.now(),
  };
  const updated = [nextItem, ...existing].slice(0, MAX_SAVED_SIGNATURES);
  try {
    window.localStorage.setItem(SAVED_SIGNATURES_KEY, JSON.stringify(updated));
  } catch {
    // Ignore localStorage quota overflow
  }
  return updated;
}

export function deleteSignaturePreset(id: string): SavedSignature[] {
  const updated = listSavedSignatures().filter((s) => s.id !== id);
  try {
    window.localStorage.setItem(SAVED_SIGNATURES_KEY, JSON.stringify(updated));
  } catch {
    // Ignore storage error
  }
  return updated;
}

/**
 * Crops excess transparent padding around drawn signature strokes so placement box fits tightly.
 */
export function trimTransparentCanvas(src: HTMLCanvasElement, padding = 10): string {
  const ctx = src.getContext('2d', { willReadFrequently: true });
  if (!ctx) return src.toDataURL('image/png');
  const { width, height } = src;
  const imgData = ctx.getImageData(0, 0, width, height);
  const d = imgData.data;

  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      if (d[(row + x) * 4 + 3] > 12) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (maxX < minX || maxY < minY) {
    return '';
  }

  const cropX = Math.max(0, minX - padding);
  const cropY = Math.max(0, minY - padding);
  const cropW = Math.min(width - cropX, maxX - minX + 1 + padding * 2);
  const cropH = Math.min(height - cropY, maxY - minY + 1 + padding * 2);

  const out = document.createElement('canvas');
  out.width = cropW;
  out.height = cropH;
  const outCtx = out.getContext('2d');
  if (!outCtx) return src.toDataURL('image/png');
  outCtx.drawImage(src, cropX, cropY, cropW, cropH, 0, 0, cropW, cropH);
  const dataUrl = out.toDataURL('image/png');
  out.width = 0;
  out.height = 0;
  return dataUrl;
}

/**
 * Extracts a clean transparent ink signature PNG from a photo/scan of a handwritten signature on paper.
 * Pure pixel helper also exported for unit testing.
 */
export function extractSignatureAlphaPixels(data: Uint8ClampedArray, w: number, h: number): void {
  const pixelCount = Math.max(1, w * h);
  let sumLum = 0;
  const lum = new Uint8Array(pixelCount);

  for (let i = 0; i < pixelCount; i++) {
    const idx = i * 4;
    const l = Math.round(0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2]);
    lum[i] = l;
    sumLum += l;
  }

  const meanLum = sumLum / pixelCount;
  // Adaptive threshold separates paper from pen strokes even under dim lighting
  const paperFloor = Math.max(135, Math.min(225, meanLum - 16));
  const inkCeiling = Math.max(70, paperFloor - 52);

  for (let i = 0; i < pixelCount; i++) {
    const idx = i * 4;
    const r = data[idx];
    const g = data[idx + 1];
    const b = data[idx + 2];
    const chroma = Math.max(r, g, b) - Math.min(r, g, b);
    const l = lum[i];

    // Preserve colored blue/red ink even if slightly lighter than black ink
    const effectiveL = chroma > 28 ? l - chroma * 0.45 : l;

    if (effectiveL >= paperFloor) {
      data[idx + 3] = 0;
    } else if (effectiveL <= inkCeiling) {
      data[idx + 3] = 255;
      // Gently deepen stroke contrast
      data[idx] = Math.max(0, Math.round(r * 0.82));
      data[idx + 1] = Math.max(0, Math.round(g * 0.82));
      data[idx + 2] = Math.max(0, Math.round(b * 0.82));
    } else {
      const alphaNorm = (paperFloor - effectiveL) / Math.max(1, paperFloor - inkCeiling);
      data[idx + 3] = Math.max(0, Math.min(255, Math.round(alphaNorm * 255)));
    }
  }
}

export async function extractTransparentSignatureFromImage(
  imageDataUrl: string,
  maxSide = 900
): Promise<string> {
  const img = await loadImageElement(imageDataUrl);
  const scale = Math.min(1, maxSide / Math.max(1, img.naturalWidth, img.naturalHeight));
  const w = Math.max(1, Math.round(img.naturalWidth * scale));
  const h = Math.max(1, Math.round(img.naturalHeight * scale));

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  try {
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('Canvas 2D tidak tersedia.');
    ctx.drawImage(img, 0, 0, w, h);
    const imgData = ctx.getImageData(0, 0, w, h);
    extractSignatureAlphaPixels(imgData.data, w, h);
    ctx.putImageData(imgData, 0, 0);
    const trimmed = trimTransparentCanvas(canvas, 8);
    if (!trimmed) {
      throw new Error('Tidak ditemukan goresan tanda tangan yang jelas pada gambar.');
    }
    return trimmed;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

/**
 * Renders placed signatures non-destructively onto an already-processed document canvas.
 */
export async function renderSignaturesOntoCanvas(
  canvas: HTMLCanvasElement,
  signatures?: PlacedSignature[]
): Promise<void> {
  if (!signatures || signatures.length === 0) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  for (const sig of signatures) {
    try {
      const sigImg = await loadImageElement(sig.signatureDataUrl);
      const drawW = Math.max(12, sig.width * canvas.width);
      const aspect = sigImg.naturalWidth / Math.max(1, sigImg.naturalHeight);
      const drawH = Math.max(8, drawW / Math.max(0.2, aspect));
      const cx = sig.x * canvas.width;
      const cy = sig.y * canvas.height;

      ctx.save();
      ctx.globalAlpha = Math.max(0.2, Math.min(1, sig.opacity ?? 1));
      ctx.translate(cx, cy);
      if (sig.rotation) {
        ctx.rotate((sig.rotation * Math.PI) / 180);
      }
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(sigImg, -drawW / 2, -drawH / 2, drawW, drawH);
      ctx.restore();
    } catch {
      // Skip unreadable signature without crashing document render
    }
  }
}
