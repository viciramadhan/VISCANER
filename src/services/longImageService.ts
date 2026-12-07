import type { DocumentPage } from '../types/document';
import { loadImageElement } from './cameraService';
import {
  saveBlobToDevice,
  saveMultipleBlobsToDevice,
  shareBlobViaNativeSheet,
  shareMultipleBlobsViaNativeSheet,
} from './nativeBridge';
import { sanitizeFileName } from './pdfService';

export type JpgQualityPreset = 'high' | 'standard' | 'compact';
export type ExportResolutionPreset = 'original' | 'hd' | 'standard';

export const JPG_QUALITY_PRESETS: Record<
  JpgQualityPreset,
  { label: string; quality: number; description: string }
> = {
  high: { label: 'Tinggi', quality: 0.94, description: 'Ketajaman maksimal untuk cetak & OCR' },
  standard: { label: 'Standar', quality: 0.86, description: 'Seimbang tajam & hemat ukuran' },
  compact: { label: 'Ringkas', quality: 0.74, description: 'Ukuran kecil untuk chat cepat' },
};

export const EXPORT_RESOLUTION_PRESETS: Record<
  ExportResolutionPreset,
  { label: string; maxWidth: number }
> = {
  original: { label: 'Asli', maxWidth: 2200 },
  hd: { label: 'HD (1600px)', maxWidth: 1600 },
  standard: { label: 'Standar (1200px)', maxWidth: 1200 },
};

/**
 * Android WebView & browser memory safety ceilings for Long Image vertical stitching.
 * Prevents GPU texture & OOM crashes on mid-range mobile devices while preserving sharp text.
 */
export const LONG_IMAGE_SAFE_LIMITS = {
  maxCanvasHeight: 12_000,
  maxTotalPixels: 22_000_000,
  maxWidth: 1600,
  previewWidth: 520,
  previewMaxHeight: 3600,
} as const;

export interface PageDimensionInput {
  id: string;
  width: number;
  height: number;
}

export interface LongImageLayoutItem {
  pageIndex: number;
  pageId: string;
  drawWidth: number;
  drawHeight: number;
  offsetY: number;
}

export interface LongImageChunkPlan {
  partIndex: number;
  width: number;
  height: number;
  totalPixels: number;
  items: LongImageLayoutItem[];
}

export interface LongImageStitchPlan {
  targetWidth: number;
  gapPx: number;
  paddingPx: number;
  unsplitHeight: number;
  unsplitPixels: number;
  exceedsSafeLimit: boolean;
  warningMessage?: string;
  chunks: LongImageChunkPlan[];
}

export interface LongImageOptions {
  targetWidth?: number;
  gapPx?: number;
  paddingPx?: number;
  quality?: number;
  backgroundColor?: string;
  maxCanvasHeight?: number;
  maxTotalPixels?: number;
  autoSplitOnLimit?: boolean;
}

export interface GeneratedJpgArtifact {
  blob: Blob;
  fileName: string;
  width: number;
  height: number;
  pageNumbers: number[];
  partIndex: number;
  totalParts: number;
}

/**
 * Checks whether raw bytes begin with valid JPEG SOI magic bytes (0xFF 0xD8).
 */
export function hasValidJpegMagicBytes(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

/**
 * Validates that a Blob is a real non-empty `image/jpeg` binary payload.
 */
export async function validateJpegBlob(blob: Blob): Promise<boolean> {
  if (!blob || blob.size < 16) return false;
  if (blob.type && blob.type !== 'image/jpeg' && blob.type !== 'image/jpg') {
    return false;
  }
  const head = new Uint8Array(await blob.slice(0, 4).arrayBuffer());
  return hasValidJpegMagicBytes(head);
}

/**
 * Deterministic, pure vertical stitching planner (zero DOM dependencies).
 * Computes exact aspect-preserving dimensions and automatically splits tall
 * multi-page sequences into memory-safe chunks so mobile devices never hit OOM.
 */
export function planLongImageChunks(
  pages: PageDimensionInput[],
  options: {
    targetWidth?: number;
    gapPx?: number;
    paddingPx?: number;
    maxCanvasHeight?: number;
    maxTotalPixels?: number;
  } = {}
): LongImageStitchPlan {
  if (!pages.length) {
    return {
      targetWidth: 0,
      gapPx: 0,
      paddingPx: 0,
      unsplitHeight: 0,
      unsplitPixels: 0,
      exceedsSafeLimit: false,
      chunks: [],
    };
  }

  const gapPx = Math.max(0, Math.min(80, Math.round(options.gapPx ?? 20)));
  const paddingPx = Math.max(0, Math.min(60, Math.round(options.paddingPx ?? 16)));
  const maxCanvasHeight = options.maxCanvasHeight ?? LONG_IMAGE_SAFE_LIMITS.maxCanvasHeight;
  const maxTotalPixels = options.maxTotalPixels ?? LONG_IMAGE_SAFE_LIMITS.maxTotalPixels;

  // Never upscale pages artificially beyond largest natural page width, and cap at safe maxWidth
  const naturalMaxWidth = Math.max(
    320,
    ...pages.map((p) => (Number.isFinite(p.width) && p.width > 0 ? Math.round(p.width) : 1200))
  );
  const requestedWidth = options.targetWidth ?? LONG_IMAGE_SAFE_LIMITS.maxWidth;
  const contentWidth = Math.max(
    320,
    Math.min(LONG_IMAGE_SAFE_LIMITS.maxWidth, requestedWidth, naturalMaxWidth)
  );
  const canvasWidth = contentWidth + paddingPx * 2;

  const scaledHeights = pages.map((p) => {
    const safeW = Number.isFinite(p.width) && p.width > 0 ? p.width : contentWidth;
    const safeH = Number.isFinite(p.height) && p.height > 0 ? p.height : Math.round(contentWidth * 1.414);
    return Math.max(1, Math.round(safeH * (contentWidth / safeW)));
  });

  const unsplitHeight =
    paddingPx * 2 +
    scaledHeights.reduce((acc, h) => acc + h, 0) +
    gapPx * Math.max(0, pages.length - 1);
  const unsplitPixels = canvasWidth * unsplitHeight;

  const effectiveMaxHeight = Math.max(
    1200,
    Math.min(maxCanvasHeight, Math.floor(maxTotalPixels / canvasWidth))
  );

  const chunks: LongImageChunkPlan[] = [];
  let currentItems: LongImageLayoutItem[] = [];
  let currentY = paddingPx;

  const flushChunk = () => {
    if (!currentItems.length) return;
    const last = currentItems[currentItems.length - 1];
    const chunkHeight = last.offsetY + last.drawHeight + paddingPx;
    chunks.push({
      partIndex: chunks.length + 1,
      width: canvasWidth,
      height: chunkHeight,
      totalPixels: canvasWidth * chunkHeight,
      items: currentItems,
    });
    currentItems = [];
    currentY = paddingPx;
  };

  for (let i = 0; i < pages.length; i++) {
    const drawH = scaledHeights[i];
    const nextY = currentItems.length > 0 ? currentY + gapPx : paddingPx;
    const projectedHeight = nextY + drawH + paddingPx;

    if (currentItems.length > 0 && projectedHeight > effectiveMaxHeight) {
      flushChunk();
    }

    const offsetY = currentItems.length > 0 ? currentY + gapPx : paddingPx;
    currentItems.push({
      pageIndex: i,
      pageId: pages[i].id,
      drawWidth: contentWidth,
      drawHeight: drawH,
      offsetY,
    });
    currentY = offsetY + drawH;
  }

  flushChunk();

  const exceedsSafeLimit = chunks.length > 1 || unsplitHeight > maxCanvasHeight || unsplitPixels > maxTotalPixels;
  const warningMessage = exceedsSafeLimit
    ? `Total tinggi gabungan (${canvasWidth} × ${unsplitHeight} px) melebihi batas aman memori perangkat. Ekspor akan dipecah otomatis menjadi ${chunks.length} bagian Long Image agar teks tetap tajam dan tidak gagal memori.`
    : undefined;

  return {
    targetWidth: canvasWidth,
    gapPx,
    paddingPx,
    unsplitHeight,
    unsplitPixels,
    exceedsSafeLimit,
    warningMessage,
    chunks,
  };
}

function canvasToJpegBlob(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    if (typeof canvas.toBlob === 'function') {
      canvas.toBlob(
        (blob) => {
          if (blob && blob.size > 0) {
            resolve(blob);
          } else {
            reject(new Error('Gagal mengenkode gambar ke format JPG.'));
          }
        },
        'image/jpeg',
        quality
      );
      return;
    }

    try {
      const dataUrl = canvas.toDataURL('image/jpeg', quality);
      const base64 = dataUrl.split(',')[1] || '';
      const bin = atob(base64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) {
        bytes[i] = bin.charCodeAt(i);
      }
      resolve(new Blob([bytes], { type: 'image/jpeg' }));
    } catch {
      reject(new Error('Gagal mengenkode gambar JPG pada perangkat ini.'));
    }
  });
}

/**
 * Re-encodes a single scanned page cleanly into a guaranteed valid `image/jpeg` Blob
 * with configurable quality and resolution ceiling, releasing canvas buffers immediately.
 */
export async function exportSinglePageAsJpegBlob(
  page: DocumentPage,
  baseName: string,
  pageNumber: number,
  options: { quality?: number; maxWidth?: number } = {}
): Promise<GeneratedJpgArtifact> {
  const quality = Math.max(0.55, Math.min(0.98, options.quality ?? 0.9));
  const maxWidth = options.maxWidth ?? 2200;

  const img = await loadImageElement(page.processedImage || page.originalImage);
  const srcW = img.naturalWidth || page.width || 1200;
  const srcH = img.naturalHeight || page.height || 1600;
  const scale = Math.min(1, maxWidth / Math.max(srcW, 1));
  const outW = Math.max(1, Math.round(srcW * scale));
  const outH = Math.max(1, Math.round(srcH * scale));

  const canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;

  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Canvas tidak tersedia untuk ekspor JPG.');
    }
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, outW, outH);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, outW, outH);

    const blob = await canvasToJpegBlob(canvas, quality);
    const valid = await validateJpegBlob(blob);
    if (!valid) {
      throw new Error('Validasi file JPG gagal (header JPEG tidak valid).');
    }

    const fileName = sanitizeFileName(`${baseName}_hal${pageNumber}`, 'jpg');
    return {
      blob,
      fileName,
      width: outW,
      height: outH,
      pageNumbers: [pageNumber],
      partIndex: 1,
      totalParts: 1,
    };
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

/**
 * Progressively encodes multiple pages into valid `image/jpeg` Blobs one-by-one
 * to minimize peak memory footprint on mobile devices.
 */
export async function exportMultiplePagesAsJpegBlobs(
  pages: DocumentPage[],
  baseName: string,
  options: { quality?: number; maxWidth?: number } = {},
  onProgress?: (current: number, total: number) => void
): Promise<GeneratedJpgArtifact[]> {
  if (!pages.length) {
    throw new Error('Tidak ada halaman untuk diekspor sebagai JPG.');
  }

  const artifacts: GeneratedJpgArtifact[] = [];
  for (let i = 0; i < pages.length; i++) {
    onProgress?.(i + 1, pages.length);
    const item = await exportSinglePageAsJpegBlob(pages[i], baseName, i + 1, options);
    artifacts.push(item);
  }
  return artifacts;
}

/**
 * Renders a fast, memory-safe downsampled vertical Long Image preview Data URL
 * for the Long Image Studio modal.
 */
export async function renderLongImagePreviewDataUrl(
  pages: DocumentPage[],
  options: { gapPx?: number; paddingPx?: number; backgroundColor?: string } = {}
): Promise<{ dataUrl: string; width: number; height: number; truncated: boolean }> {
  if (!pages.length) {
    throw new Error('Pilih minimal 1 halaman untuk pratinjau Long Image.');
  }

  const previewW = LONG_IMAGE_SAFE_LIMITS.previewWidth;
  const paddingPx = Math.max(4, Math.round((options.paddingPx ?? 16) * 0.45));
  const gapPx = Math.max(0, Math.round((options.gapPx ?? 20) * 0.45));
  const contentW = previewW - paddingPx * 2;
  const bgColor = options.backgroundColor || '#FFFFFF';

  const scaledHeights = pages.map((p) => {
    const w = p.width > 0 ? p.width : 1000;
    const h = p.height > 0 ? p.height : 1400;
    return Math.max(24, Math.round(h * (contentW / w)));
  });

  let totalH = paddingPx * 2;
  let drawCount = 0;
  for (let i = 0; i < scaledHeights.length; i++) {
    const nextH = totalH + scaledHeights[i] + (i > 0 ? gapPx : 0);
    if (i > 0 && nextH > LONG_IMAGE_SAFE_LIMITS.previewMaxHeight) {
      break;
    }
    totalH = nextH;
    drawCount++;
  }

  const canvas = document.createElement('canvas');
  canvas.width = previewW;
  canvas.height = Math.max(120, totalH);

  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Gagal membuat pratinjau Long Image.');
    ctx.fillStyle = bgColor;
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    let y = paddingPx;
    for (let i = 0; i < drawCount; i++) {
      const pg = pages[i];
      const img = await loadImageElement(pg.thumbnailImage || pg.processedImage);
      const h = scaledHeights[i];
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, paddingPx, y, contentW, h);
      y += h + gapPx;
    }

    return {
      dataUrl: canvas.toDataURL('image/jpeg', 0.8),
      width: canvas.width,
      height: canvas.height,
      truncated: drawCount < pages.length,
    };
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

/**
 * Progressive, memory-safe Long Image generator.
 * Loads ONE page image at a time, renders it onto the current chunk canvas on a clean white
 * background, validates genuine JPEG magic bytes, and immediately frees canvas memory.
 * Automatically splits into sequential Parts when pages exceed safe mobile canvas limits.
 */
export async function renderLongImageChunksToJpegBlobs(
  pages: DocumentPage[],
  baseName: string,
  options: LongImageOptions = {},
  onProgress?: (label: string) => void
): Promise<{ plan: LongImageStitchPlan; artifacts: GeneratedJpgArtifact[] }> {
  if (!pages.length) {
    throw new Error('Pilih minimal 1 halaman untuk membuat Long Image.');
  }

  const quality = Math.max(0.6, Math.min(0.96, options.quality ?? 0.88));
  const bgColor = options.backgroundColor || '#FFFFFF';

  const dims: PageDimensionInput[] = pages.map((p) => ({
    id: p.id,
    width: p.width > 0 ? p.width : 1200,
    height: p.height > 0 ? p.height : 1697,
  }));

  const plan = planLongImageChunks(dims, {
    targetWidth: options.targetWidth ?? LONG_IMAGE_SAFE_LIMITS.maxWidth,
    gapPx: options.gapPx ?? 20,
    paddingPx: options.paddingPx ?? 16,
    maxCanvasHeight: options.maxCanvasHeight,
    maxTotalPixels: options.maxTotalPixels,
  });

  const artifacts: GeneratedJpgArtifact[] = [];
  const totalParts = plan.chunks.length;

  for (let cIdx = 0; cIdx < plan.chunks.length; cIdx++) {
    const chunk = plan.chunks[cIdx];
    const canvas = document.createElement('canvas');
    canvas.width = chunk.width;
    canvas.height = chunk.height;

    try {
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        throw new Error('Perangkat tidak memiliki memori Canvas cukup untuk menggabungkan gambar.');
      }

      ctx.fillStyle = bgColor;
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      for (const item of chunk.items) {
        const pg = pages[item.pageIndex];
        onProgress?.(
          totalParts > 1
            ? `Menggabungkan halaman ${item.pageIndex + 1}/${pages.length} (Bagian ${cIdx + 1}/${totalParts})...`
            : `Menggabungkan halaman ${item.pageIndex + 1}/${pages.length}...`
        );
        const img = await loadImageElement(pg.processedImage || pg.originalImage);
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, plan.paddingPx, item.offsetY, item.drawWidth, item.drawHeight);
      }

      const blob = await canvasToJpegBlob(canvas, quality);
      const valid = await validateJpegBlob(blob);
      if (!valid) {
        throw new Error('Hasil Long Image tidak valid (bukan format JPEG).');
      }

      const suffix = totalParts > 1 ? `_long_part${cIdx + 1}of${totalParts}` : '_long';
      const fileName = sanitizeFileName(`${baseName}${suffix}`, 'jpg');

      artifacts.push({
        blob,
        fileName,
        width: chunk.width,
        height: chunk.height,
        pageNumbers: chunk.items.map((it) => it.pageIndex + 1),
        partIndex: cIdx + 1,
        totalParts,
      });
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  }

  return { plan, artifacts };
}

export async function shareSinglePageJpg(
  page: DocumentPage,
  docName: string,
  pageNumber: number,
  options: { quality?: number; maxWidth?: number } = {}
): Promise<{ mode: 'shared' | 'downloaded'; artifact: GeneratedJpgArtifact }> {
  const artifact = await exportSinglePageAsJpegBlob(page, docName, pageNumber, options);
  const mode = await shareBlobViaNativeSheet(
    artifact.blob,
    artifact.fileName,
    `${docName} — Halaman ${pageNumber}`,
    `Gambar JPG halaman ${pageNumber} dari VISCANER.`
  );
  return { mode, artifact };
}

export async function saveSinglePageJpg(
  page: DocumentPage,
  docName: string,
  pageNumber: number,
  options: { quality?: number; maxWidth?: number } = {}
): Promise<{ mode: 'native-documents' | 'native-share' | 'web-download'; artifact: GeneratedJpgArtifact }> {
  const artifact = await exportSinglePageAsJpegBlob(page, docName, pageNumber, options);
  const res = await saveBlobToDevice(artifact.blob, artifact.fileName);
  return { mode: res.mode, artifact };
}

export async function shareMultiPageJpgs(
  pages: DocumentPage[],
  docName: string,
  options: { quality?: number; maxWidth?: number } = {},
  onProgress?: (current: number, total: number) => void
): Promise<{ mode: 'shared' | 'downloaded'; artifacts: GeneratedJpgArtifact[] }> {
  const artifacts = await exportMultiplePagesAsJpegBlobs(pages, docName, options, onProgress);
  const mode = await shareMultipleBlobsViaNativeSheet(
    artifacts.map((a) => ({ blob: a.blob, fileName: a.fileName })),
    docName,
    `${artifacts.length} halaman gambar JPG dari VISCANER.`
  );
  return { mode, artifacts };
}

export async function saveMultiPageJpgs(
  pages: DocumentPage[],
  docName: string,
  options: { quality?: number; maxWidth?: number } = {},
  onProgress?: (current: number, total: number) => void
): Promise<{ savedCount: number; artifacts: GeneratedJpgArtifact[] }> {
  const artifacts = await exportMultiplePagesAsJpegBlobs(pages, docName, options, onProgress);
  const res = await saveMultipleBlobsToDevice(
    artifacts.map((a) => ({ blob: a.blob, fileName: a.fileName }))
  );
  return { savedCount: res.savedCount, artifacts };
}

export async function shareLongImageArtifacts(
  artifacts: GeneratedJpgArtifact[],
  docName: string
): Promise<'shared' | 'downloaded'> {
  return shareMultipleBlobsViaNativeSheet(
    artifacts.map((a) => ({ blob: a.blob, fileName: a.fileName })),
    `${docName} (Long Image)`,
    artifacts.length > 1
      ? `Long Image VISCANER (${artifacts.length} bagian).`
      : 'Long Image VISCANER.'
  );
}

export async function saveLongImageArtifacts(
  artifacts: GeneratedJpgArtifact[]
): Promise<{ savedCount: number; mode: 'native-documents' | 'native-share' | 'web-download' }> {
  return saveMultipleBlobsToDevice(
    artifacts.map((a) => ({ blob: a.blob, fileName: a.fileName }))
  );
}
