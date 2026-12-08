import {
  DEFAULT_ADJUSTMENTS,
  type AdaptiveCvParams,
  type FilterMode,
  type GeometryReconstructionReport,
  type ImageAdjustments,
  type PageEditSettings,
} from '../types/document';
import { loadImageElement } from './cameraService';
import { applySmartCropCanvas, dewarpDocumentCanvas } from './documentGeometryService';
import {
  applyAdaptiveRestorationPipeline,
  processDocumentPixels,
} from './documentScanEngine';
import { renderSignaturesOntoCanvas } from './signatureService';
import { warpPerspectiveDocument } from './visionService';
import type { ScanWorkerResponse } from '../workers/documentScanWorker';

interface PendingWorkerJob {
  resolve: (data: Uint8ClampedArray) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof globalThis.setTimeout>;
}

let sharedScanWorker: Worker | null = null;
let workerUnavailable = false;
let nextWorkerJobId = 1;
const pendingJobs = new Map<number, PendingWorkerJob>();

function getScanWorker(): Worker | null {
  if (workerUnavailable || typeof Worker === 'undefined') {
    return null;
  }
  if (sharedScanWorker) {
    return sharedScanWorker;
  }
  try {
    const worker = new Worker(new URL('../workers/documentScanWorker.ts', import.meta.url), {
      type: 'module',
    });
    worker.onmessage = (ev: MessageEvent<ScanWorkerResponse>) => {
      const { id, ok, buffer, error } = ev.data;
      const pending = pendingJobs.get(id);
      if (!pending) return;
      pendingJobs.delete(id);
      globalThis.clearTimeout(pending.timer);
      if (ok && buffer) {
        pending.resolve(new Uint8ClampedArray(buffer));
      } else {
        pending.reject(new Error(error || 'Worker pemrosesan gambar gagal.'));
      }
    };
    worker.onerror = () => {
      workerUnavailable = true;
      sharedScanWorker = null;
      for (const [id, job] of pendingJobs.entries()) {
        globalThis.clearTimeout(job.timer);
        job.reject(new Error('Web Worker terhenti — beralih ke pemrosesan langsung.'));
        pendingJobs.delete(id);
      }
    };
    sharedScanWorker = worker;
    return worker;
  } catch {
    workerUnavailable = true;
    return null;
  }
}

export async function runAdaptivePipelineOffThread(
  pixels: Uint8ClampedArray,
  w: number,
  h: number,
  adaptiveParams: AdaptiveCvParams,
  adjustments: ImageAdjustments = DEFAULT_ADJUSTMENTS
): Promise<Uint8ClampedArray> {
  const worker = getScanWorker();
  const workingCopy = new Uint8ClampedArray(pixels);

  if (!worker || w * h < 25_000) {
    return applyAdaptiveRestorationPipeline(workingCopy, w, h, adaptiveParams, adjustments);
  }

  const transferCopy = new Uint8ClampedArray(workingCopy);
  const jobId = nextWorkerJobId++;

  try {
    return await new Promise<Uint8ClampedArray>((resolve, reject) => {
      const timer = globalThis.setTimeout(() => {
        pendingJobs.delete(jobId);
        reject(new Error('Batas waktu worker restorasi adaptif terlampaui.'));
      }, 15_000);

      pendingJobs.set(jobId, { resolve, reject, timer });
      worker.postMessage(
        {
          id: jobId,
          action: 'adaptive_restore',
          width: w,
          height: h,
          filter: adaptiveParams.targetMode,
          adjustments,
          adaptiveParams,
          buffer: transferCopy.buffer,
        },
        [transferCopy.buffer]
      );
    });
  } catch {
    return applyAdaptiveRestorationPipeline(workingCopy, w, h, adaptiveParams, adjustments);
  }
}

async function runPixelPipelineOffThread(
  imgData: ImageData,
  filter: FilterMode,
  adjustments: ImageAdjustments,
  adaptiveParams?: AdaptiveCvParams
): Promise<Uint8ClampedArray> {
  const w = imgData.width;
  const h = imgData.height;

  if (adaptiveParams) {
    return runAdaptivePipelineOffThread(imgData.data, w, h, adaptiveParams, adjustments);
  }

  const worker = getScanWorker();

  // For tiny images (< 160x160) or environments without Worker, run synchronously directly
  if (!worker || w * h < 25_000) {
    return processDocumentPixels(imgData.data, w, h, filter, adjustments);
  }

  // Clone into a transferable ArrayBuffer so fallback remains safe if worker errors
  const copy = new Uint8ClampedArray(imgData.data);
  const jobId = nextWorkerJobId++;

  try {
    return await new Promise<Uint8ClampedArray>((resolve, reject) => {
      const timer = globalThis.setTimeout(() => {
        pendingJobs.delete(jobId);
        reject(new Error('Batas waktu worker terlampaui.'));
      }, 15_000);

      pendingJobs.set(jobId, { resolve, reject, timer });
      worker.postMessage(
        {
          id: jobId,
          action: 'process',
          width: w,
          height: h,
          filter,
          adjustments,
          buffer: copy.buffer,
        },
        [copy.buffer]
      );
    });
  } catch {
    // Graceful main-thread fallback guarantees processing never fails on OEM WebViews
    return processDocumentPixels(imgData.data, w, h, filter, adjustments);
  }
}

export function rotateAndFlipCanvas(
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

async function applyDocumentFilterAsync(
  canvas: HTMLCanvasElement,
  filter: FilterMode,
  rawAdjustments: ImageAdjustments,
  adaptiveParams?: AdaptiveCvParams
): Promise<void> {
  const adjustments: ImageAdjustments = { ...DEFAULT_ADJUSTMENTS, ...rawAdjustments };
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return;

  const w = canvas.width;
  const h = canvas.height;
  const imgData = ctx.getImageData(0, 0, w, h);
  const processed = await runPixelPipelineOffThread(imgData, filter, adjustments, adaptiveParams);

  if (processed !== imgData.data) {
    imgData.data.set(processed);
  }
  ctx.putImageData(imgData, 0, 0);
}

export interface RenderPageResult {
  dataUrl: string;
  width: number;
  height: number;
  geometryReport?: GeometryReconstructionReport;
}

/**
 * Full professional non-destructive document rendering pipeline (WP-02..WP-07):
 * 1. Controlled downscale to safe maxSide (never artificially upscales)
 * 2. WP-06: 4-corner homography perspective warp (Zhang-He ratio recovery + sharp sampling)
 * 3. WP-06: Rotation, fine deskew & horizontal flip
 * 4. WP-05: Real non-linear curved/folded page dewarping with honest fallback verification
 * 5. WP-07: Content-safe smart auto-crop with hard margin protection for text/stamps/signatures
 * 6. Off-main-thread Web Worker pixel scan engine (6 scan modes OR adaptive Hybrid restoration)
 * 7. Digital signature baking + high-quality JPEG export + immediate canvas memory release
 */
export async function renderProcessedDocument(
  originalImageSrc: string,
  settings: PageEditSettings,
  options: { maxSide?: number; quality?: number } = {}
): Promise<RenderPageResult> {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const { maxSide = 2100, quality = 0.91 } = options;
  const img = await loadImageElement(originalImageSrc);

  const srcScale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
  const srcCanvas = document.createElement('canvas');
  srcCanvas.width = Math.max(1, Math.round(img.naturalWidth * srcScale));
  srcCanvas.height = Math.max(1, Math.round(img.naturalHeight * srcScale));
  const sourceWidth = srcCanvas.width;
  const sourceHeight = srcCanvas.height;
  const srcCtx = srcCanvas.getContext('2d');
  if (!srcCtx) {
    throw new Error('Gagal menginisialisasi Canvas pemrosesan gambar.');
  }
  srcCtx.imageSmoothingEnabled = true;
  srcCtx.imageSmoothingQuality = 'high';
  srcCtx.drawImage(img, 0, 0, srcCanvas.width, srcCanvas.height);

  let working: HTMLCanvasElement = srcCanvas;
  let perspectiveApplied = false;
  try {
    if (settings.applyPerspective) {
      const warped = warpPerspectiveDocument(srcCanvas, settings.corners, maxSide);
      srcCanvas.width = 0;
      srcCanvas.height = 0;
      working = warped;
      perspectiveApplied = true;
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

    // WP-05: Real non-linear curved/folded page dewarping
    const dewarpOut = dewarpDocumentCanvas(working, settings.dewarp);
    if (dewarpOut.canvas !== working) {
      working.width = 0;
      working.height = 0;
      working = dewarpOut.canvas;
    }

    // WP-07: Content-safe smart auto-crop & margin protection
    const cropOut = applySmartCropCanvas(working, settings.smartCrop);
    if (cropOut.canvas !== working) {
      working.width = 0;
      working.height = 0;
      working = cropOut.canvas;
    }

    await applyDocumentFilterAsync(
      working,
      settings.filter,
      settings.adjustments,
      settings.adaptiveParams
    );

    if (settings.signatures && settings.signatures.length > 0) {
      await renderSignaturesOntoCanvas(working, settings.signatures);
    }

    const width = working.width;
    const height = working.height;
    const dataUrl = working.toDataURL('image/jpeg', quality);
    const elapsedMs = Math.round(
      (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0
    );

    const geometryReport: GeometryReconstructionReport = {
      perspectiveApplied,
      dewarpApplied: dewarpOut.result.applied,
      dewarpStatus: dewarpOut.result.status,
      dewarpReason: dewarpOut.result.reason,
      dewarpCurvatureScore: dewarpOut.result.beforeCurvature.curvatureScore,
      smartCropApplied: cropOut.analysis.applied,
      smartCropInsets: cropOut.analysis.insets,
      smartCropReason: cropOut.analysis.reason,
      contentProtected: cropOut.analysis.contentProtected,
      sourceWidth,
      sourceHeight,
      outputWidth: width,
      outputHeight: height,
      elapsedMs,
    };

    return { dataUrl, width, height, geometryReport };
  } finally {
    working.width = 0;
    working.height = 0;
  }
}
