import {
  DEFAULT_ADJUSTMENTS,
  type AdaptiveCvParams,
  type CandidateEvaluation,
  type DegradationMetrics,
  type DocumentClass,
  type FilterMode,
  type HybridScanResult,
  type ImageAdjustments,
  type PageEditSettings,
  type ProcessingPlan,
  type SmartEnhancePreset,
} from '../types/document';
import { isApiProxyConfigured, resolveApiUrl } from './apiConfig';
import { loadImageElement } from './cameraService';
import {
  analyzeDocumentPixels,
  applyAdaptiveRestorationPipeline,
  evaluateRestoredCandidatePixels,
  getDocumentClassLabel,
} from './documentScanEngine';
import { rotateAndFlipCanvas, runAdaptivePipelineOffThread } from './imageProcessor';
import { buildApiSecurityHeaders } from './integrityBridge';
import {
  checkOnDeviceOnnxCapabilities,
  isOnDeviceOnnxModelReady,
  runOnDeviceOnnxRestoration,
} from './onnxRestorationBridge';
import { warpPerspectiveDocument } from './visionService';

export interface HybridProgressUpdate {
  stage:
    | 'analyzing'
    | 'planning'
    | 'fast_cv'
    | 'ai_restoration'
    | 'evaluating'
    | 'finalizing';
  label: string;
  progressPct: number;
  previewDataUrl?: string;
}

export interface ServerAiRestorationResponse {
  mode: 'neural_image' | 'guided_recipe';
  provider: string;
  documentClass?: DocumentClass;
  diagnosisSummary?: string;
  warnings?: string[];
  restoredImageBase64?: string;
  mimeType?: string;
  recipe?: Partial<AdaptiveCvParams>;
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function estimateBufferMemoryMB(w: number, h: number, buffers = 3): number {
  return (w * h * 4 * buffers) / (1024 * 1024);
}

/**
 * Step 6: Adaptive Processing Plan Builder.
 * Selects ONLY the necessary CV operations tailored to the classified document type
 * (official letters, receipts, invoices, photocopies, books, colored documents,
 * handwritten notes, and stamped/signed documents) while strictly preserving:
 * - Small characters, thin strokes, decimal points, punctuation, table borders
 * - Colored stamps, signatures, logos, and colored ink
 */
export function buildAdaptiveProcessingPlan(
  metrics: DegradationMetrics,
  preset: SmartEnhancePreset = 'ai_auto'
): ProcessingPlan {
  const minSide = Math.min(metrics.width, metrics.height);
  const preserveColorStamps =
    metrics.documentClass === 'colored_document' ||
    metrics.documentClass === 'stamped_signed' ||
    metrics.chromaRatio >= 0.01;

  // Base parameters tuned per document class (Section E)
  let params: AdaptiveCvParams = {
    targetMode: preserveColorStamps ? 'magic' : 'enhance',
    denoiseStrength: metrics.noiseSeverity === 'none' ? 0.18 : metrics.noiseSeverity === 'mild' ? 0.34 : 0.52,
    denoiseRangeSigma: metrics.documentClass === 'receipt' || metrics.documentClass === 'invoice' ? 14 : 20,
    glareSuppressionStrength:
      metrics.glareSeverity === 'severe'
        ? 0.85
        : metrics.glareSeverity === 'moderate'
          ? 0.62
          : metrics.glareSeverity === 'mild'
            ? 0.32
            : 0,
    shadowLiftStrength:
      metrics.shadowLevel === 'severe'
        ? 0.98
        : metrics.shadowLevel === 'moderate'
          ? 0.9
          : metrics.shadowLevel === 'mild'
            ? 0.72
            : 0.45,
    morphRadiusPx: Math.max(12, Math.min(54, Math.round(minSide / 16))),
    targetPaper: 250,
    maxGain: metrics.exposureQuality === 'underexposed' ? 3.1 : 2.65,
    whiteFloor: preserveColorStamps ? 216 : 202,
    chromaProtectLimit: preserveColorStamps ? 18 : 28,
    inkGamma: 1.2,
    inkDarkenOffset: 12,
    saturationBoost: preserveColorStamps ? 1.14 : 1.05,
    deblurIterations:
      metrics.blurSeverity === 'severe' ? 2 : metrics.blurSeverity === 'moderate' ? 1 : 0,
    deblurAmount:
      metrics.blurSeverity === 'severe'
        ? 58
        : metrics.blurSeverity === 'moderate'
          ? 40
          : metrics.blurSeverity === 'mild'
            ? 24
            : 0,
    sauvolaBlend: 0,
    sauvolaK: 0.18,
    preserveColorStamps,
  };

  // Document-class specialization
  switch (metrics.documentClass) {
    case 'receipt':
      params = {
        ...params,
        targetMode: preserveColorStamps ? 'magic' : 'receipt',
        denoiseStrength: Math.min(params.denoiseStrength, 0.28),
        denoiseRangeSigma: 13, // Strictly preserves tiny decimals, commas & faded thermal digits
        morphRadiusPx: Math.max(10, Math.min(34, Math.round(minSide / 22))),
        targetPaper: 253,
        maxGain: 3.1,
        whiteFloor: 198,
        inkGamma: 1.38,
        inkDarkenOffset: 20,
        saturationBoost: preserveColorStamps ? 1.08 : 0.35,
        sauvolaBlend: preserveColorStamps ? 0.25 : 0.52,
        sauvolaK: 0.15,
      };
      break;
    case 'invoice':
      params = {
        ...params,
        targetMode: preserveColorStamps ? 'magic' : 'enhance',
        denoiseRangeSigma: 15, // Protects thin table borders & numeric columns
        inkGamma: 1.26,
        inkDarkenOffset: 15,
        deblurIterations: Math.max(params.deblurIterations, 1),
        deblurAmount: Math.max(params.deblurAmount, 30),
      };
      break;
    case 'photocopy':
      params = {
        ...params,
        targetMode: 'enhance',
        denoiseStrength: Math.max(params.denoiseStrength, 0.42),
        shadowLiftStrength: Math.max(params.shadowLiftStrength, 0.92),
        inkGamma: 1.34,
        inkDarkenOffset: 18,
        sauvolaBlend: 0.36,
        sauvolaK: 0.17,
      };
      break;
    case 'book_page':
      params = {
        ...params,
        targetMode: preserveColorStamps ? 'magic' : 'enhance',
        morphRadiusPx: Math.max(12, Math.min(44, Math.round(minSide / 18))),
        shadowLiftStrength: 0.96, // Removes center spine shadow smoothly
        maxGain: 2.9,
        whiteFloor: 204,
      };
      break;
    case 'colored_document':
      params = {
        ...params,
        targetMode: 'magic',
        preserveColorStamps: true,
        whiteFloor: 222,
        chromaProtectLimit: 16,
        saturationBoost: 1.12,
        sauvolaBlend: 0, // Never binarize colored graphics/logos
        inkGamma: 1.12,
        inkDarkenOffset: 8,
      };
      break;
    case 'stamped_signed':
      params = {
        ...params,
        targetMode: 'magic',
        preserveColorStamps: true,
        whiteFloor: 214,
        chromaProtectLimit: 16, // Protects red/blue stamps & blue ink signatures
        denoiseRangeSigma: 15, // Protects thin handwritten signature loops
        saturationBoost: 1.16,
        sauvolaBlend: 0,
      };
      break;
    case 'handwritten':
      params = {
        ...params,
        targetMode: preserveColorStamps ? 'magic' : 'enhance',
        denoiseStrength: Math.min(params.denoiseStrength, 0.28),
        denoiseRangeSigma: 14, // Preserves thin pen/pencil strokes
        whiteFloor: 212,
        inkGamma: 1.24,
        inkDarkenOffset: 14,
        sauvolaBlend: 0.14,
      };
      break;
    case 'official_letter':
    default:
      params = {
        ...params,
        targetMode: preserveColorStamps ? 'magic' : 'enhance',
      };
      break;
  }

  // Preset-specific user intent overrides (Section G)
  if (preset === 'text_clarity') {
    params = {
      ...params,
      denoiseRangeSigma: Math.min(params.denoiseRangeSigma, 15),
      inkGamma: Math.min(1.46, params.inkGamma + 0.12),
      inkDarkenOffset: Math.min(24, params.inkDarkenOffset + 6),
      deblurIterations: Math.max(1, params.deblurIterations),
      deblurAmount: Math.max(42, params.deblurAmount),
      sauvolaBlend: preserveColorStamps ? Math.max(params.sauvolaBlend, 0.22) : Math.max(params.sauvolaBlend, 0.42),
    };
  } else if (preset === 'shadow_recovery') {
    params = {
      ...params,
      shadowLiftStrength: 0.98,
      maxGain: Math.max(params.maxGain, 3.0),
      morphRadiusPx: Math.max(12, Math.min(40, Math.round(minSide / 18))),
      whiteFloor: preserveColorStamps ? 210 : 196,
      glareSuppressionStrength: Math.max(params.glareSuppressionStrength, 0.35),
    };
  } else if (preset === 'smart_restoration') {
    params = {
      ...params,
      shadowLiftStrength: Math.max(params.shadowLiftStrength, 0.92),
      deblurIterations: Math.max(params.deblurIterations, metrics.blurSeverity === 'none' ? 0 : 1),
      deblurAmount: Math.max(params.deblurAmount, metrics.blurSeverity === 'none' ? 18 : 44),
      glareSuppressionStrength:
        metrics.glareSeverity !== 'none' ? Math.max(params.glareSuppressionStrength, 0.55) : params.glareSuppressionStrength,
    };
  }

  // Build explicit list of ONLY selected operations (avoid over-processing clean documents)
  const operations: string[] = [];
  if (params.glareSuppressionStrength > 0.04) operations.push('Specular Glare Suppression');
  if (params.denoiseStrength > 0.02) operations.push('Edge-Preserving Denoise');
  if (params.shadowLiftStrength > 0.02) operations.push('Morphological Shadow Removal & Illumination Normalization');
  if (params.preserveColorStamps) operations.push('Color Stamp & Signature Chroma Protection');
  if (params.sauvolaBlend > 0.02) operations.push('Adaptive Local Sauvola Readability Blend');
  if (params.deblurIterations > 0 && params.deblurAmount > 2) {
    operations.push(`Constrained Text Deblur (${params.deblurIterations}x)`);
  }

  // Selective AI Invocation Gate: NEVER waste AI inference on clean, well-lit, sharp scans!
  const shouldInvokeAi =
    metrics.needsAiRestoration ||
    (preset === 'smart_restoration' &&
      (metrics.blurSeverity !== 'none' ||
        metrics.shadowLevel !== 'none' ||
        metrics.glareSeverity !== 'none' ||
        metrics.textRegionContrast < 140));

  const aiJustification = shouldInvokeAi
    ? metrics.aiJustificationReasons.length > 0
      ? metrics.aiJustificationReasons.join('; ')
      : 'Restorasi AI diaktifkan atas permintaan Smart Restoration untuk degradasi sedang.'
    : 'Dokumen sudah tajam & merata — Fast CV cukup optimal tanpa inferensi AI.';

  return {
    preset,
    documentClass: metrics.documentClass,
    selectedMode: params.targetMode,
    operations,
    shouldInvokeAi,
    aiJustification,
    cvParams: params,
  };
}

/**
 * Merges a server-returned vision-guided AI recipe into bounded AdaptiveCvParams
 * without ever losing color/stamp protection or thin-stroke safety.
 */
export function mergeAiRecipeIntoParams(
  base: AdaptiveCvParams,
  recipe: Partial<AdaptiveCvParams>,
  preserveColorFromLocal: boolean
): AdaptiveCvParams {
  const preserveColorStamps = Boolean(recipe.preserveColorStamps || preserveColorFromLocal);
  const nextMode: FilterMode =
    recipe.targetMode &&
    !(preserveColorStamps && (recipe.targetMode === 'bw' || recipe.targetMode === 'grayscale'))
      ? recipe.targetMode
      : base.targetMode;

  return {
    ...base,
    targetMode: nextMode,
    preserveColorStamps,
    denoiseStrength:
      typeof recipe.denoiseStrength === 'number'
        ? Math.max(0, Math.min(0.75, recipe.denoiseStrength))
        : base.denoiseStrength,
    denoiseRangeSigma:
      typeof recipe.denoiseRangeSigma === 'number'
        ? Math.max(11, Math.min(28, recipe.denoiseRangeSigma))
        : base.denoiseRangeSigma,
    glareSuppressionStrength:
      typeof recipe.glareSuppressionStrength === 'number'
        ? Math.max(0, Math.min(0.95, recipe.glareSuppressionStrength))
        : base.glareSuppressionStrength,
    shadowLiftStrength:
      typeof recipe.shadowLiftStrength === 'number'
        ? Math.max(0, Math.min(1, recipe.shadowLiftStrength))
        : base.shadowLiftStrength,
    whiteFloor:
      typeof recipe.whiteFloor === 'number'
        ? Math.max(190, Math.min(230, recipe.whiteFloor))
        : base.whiteFloor,
    inkGamma:
      typeof recipe.inkGamma === 'number'
        ? Math.max(1.02, Math.min(1.45, recipe.inkGamma))
        : base.inkGamma,
    inkDarkenOffset:
      typeof recipe.inkDarkenOffset === 'number'
        ? Math.max(0, Math.min(24, recipe.inkDarkenOffset))
        : base.inkDarkenOffset,
    deblurIterations:
      typeof recipe.deblurIterations === 'number'
        ? Math.max(0, Math.min(2, Math.round(recipe.deblurIterations)))
        : base.deblurIterations,
    deblurAmount:
      typeof recipe.deblurAmount === 'number'
        ? Math.max(0, Math.min(70, recipe.deblurAmount))
        : base.deblurAmount,
    sauvolaBlend:
      typeof recipe.sauvolaBlend === 'number'
        ? preserveColorStamps
          ? Math.min(0.35, Math.max(0, recipe.sauvolaBlend))
          : Math.max(0, Math.min(0.75, recipe.sauvolaBlend))
        : base.sauvolaBlend,
    sauvolaK:
      typeof recipe.sauvolaK === 'number'
        ? Math.max(0.12, Math.min(0.28, recipe.sauvolaK))
        : base.sauvolaK,
  };
}

/**
 * Step 10-11: Selects the highest-scoring VALID candidate.
 * Never selects a corrupted, blanked, or over-thresholded candidate;
 * requires AI candidate to genuinely beat Fast CV (or tie while resolving severe issues)
 * before preferring it over deterministic Fast CV.
 */
export function selectBestValidCandidate(
  candidates: CandidateEvaluation[]
): CandidateEvaluation {
  const validCandidates = candidates.filter((c) => c.valid);
  if (validCandidates.length === 0) {
    return candidates.find((c) => c.id === 'original') ?? candidates[0];
  }

  let best = validCandidates[0];
  for (let i = 1; i < validCandidates.length; i++) {
    const cur = validCandidates[i];
    if (cur.overallScore > best.overallScore) {
      best = cur;
    } else if (cur.overallScore === best.overallScore) {
      // Tie-breaker: prefer higher content preservation, then faster CV over AI
      if (cur.contentPreservationScore > best.contentPreservationScore) {
        best = cur;
      } else if (
        cur.contentPreservationScore === best.contentPreservationScore &&
        cur.id === 'fast_cv' &&
        best.id === 'ai_restored'
      ) {
        best = cur;
      }
    }
  }
  return best;
}

export interface PixelOrchestratorResult {
  selectedCandidateId: 'original' | 'fast_cv' | 'ai_restored';
  winnerPixels: Uint8ClampedArray;
  metrics: DegradationMetrics;
  plan: ProcessingPlan;
  candidates: CandidateEvaluation[];
  usedAiRestoration: boolean;
  aiProviderLabel: string;
  diagnosisSummary: string;
  totalElapsedMs: number;
  estimatedPeakMemoryMB: number;
  winningParams?: AdaptiveCvParams;
}

/**
 * Pure, DOM-free 11-step Hybrid Processing Orchestrator on raw RGBA pixel buffers.
 * Used for deterministic benchmarks, regression tests, and shared core decision logic.
 */
export async function orchestrateHybridScanOnPixels(
  originalPixels: Uint8ClampedArray,
  w: number,
  h: number,
  options: {
    preset?: SmartEnhancePreset;
    allowAi?: boolean;
    aiExecutor?: (
      srcPixels: Uint8ClampedArray,
      metrics: DegradationMetrics,
      plan: ProcessingPlan
    ) => Promise<{
      pixels?: Uint8ClampedArray;
      recipe?: Partial<AdaptiveCvParams>;
      providerLabel: string;
      diagnosisSummary?: string;
      elapsedMs?: number;
    } | null>;
  } = {}
): Promise<PixelOrchestratorResult> {
  const startedAll = nowMs();
  const preset = options.preset ?? 'ai_auto';
  const allowAi = options.allowAi ?? true;

  // Steps 2, 4, 5: Analyze image quality, identify degradations, classify document
  const metrics = analyzeDocumentPixels(originalPixels, w, h);

  // Step 6: Select necessary operations & decide whether AI restoration is justified
  const plan = buildAdaptiveProcessingPlan(metrics, preset);
  const expectColor = plan.cvParams.preserveColorStamps;

  // Baseline evaluation: Original
  const origEval = evaluateRestoredCandidatePixels(originalPixels, originalPixels, w, h, {
    id: 'original',
    label: 'Original',
    elapsedMs: 0,
    estimatedMemoryMB: estimateBufferMemoryMB(w, h, 1),
    expectColorPreservation: expectColor,
  });

  // Step 7: Execute Fast CV candidate
  const cvStart = nowMs();
  const fastCvPixels = new Uint8ClampedArray(originalPixels);
  applyAdaptiveRestorationPipeline(fastCvPixels, w, h, plan.cvParams);
  const cvElapsed = nowMs() - cvStart;

  const fastCvEval = evaluateRestoredCandidatePixels(originalPixels, fastCvPixels, w, h, {
    id: 'fast_cv',
    label: 'Fast CV Adaptive',
    elapsedMs: cvElapsed,
    estimatedMemoryMB: estimateBufferMemoryMB(w, h, 3),
    expectColorPreservation: expectColor,
  });

  const candidates: CandidateEvaluation[] = [origEval, fastCvEval];
  const candidateBuffers: Record<'original' | 'fast_cv' | 'ai_restored', Uint8ClampedArray | undefined> = {
    original: originalPixels,
    fast_cv: fastCvPixels,
    ai_restored: undefined,
  };

  let usedAiRestoration = false;
  let aiProviderLabel = 'Skipped (Fast CV Optimal)';
  let diagnosisSummary = `${metrics.documentClassLabel} — ${plan.aiJustification}`;
  let aiAppliedParams: AdaptiveCvParams | undefined;

  // Step 8: Execute AI restoration ONLY when justified
  if (allowAi && plan.shouldInvokeAi && options.aiExecutor) {
    const aiStart = nowMs();
    try {
      const aiOutcome = await options.aiExecutor(originalPixels, metrics, plan);
      if (aiOutcome) {
        let aiPixels: Uint8ClampedArray | undefined = aiOutcome.pixels;
        if (!aiPixels && aiOutcome.recipe) {
          aiAppliedParams = mergeAiRecipeIntoParams(
            plan.cvParams,
            aiOutcome.recipe,
            plan.cvParams.preserveColorStamps
          );
          aiPixels = new Uint8ClampedArray(originalPixels);
          applyAdaptiveRestorationPipeline(aiPixels, w, h, aiAppliedParams);
        }

        if (aiPixels && aiPixels.length === originalPixels.length) {
          usedAiRestoration = true;
          aiProviderLabel = aiOutcome.providerLabel;
          if (aiOutcome.diagnosisSummary) {
            diagnosisSummary = aiOutcome.diagnosisSummary;
          }
          const aiElapsed = aiOutcome.elapsedMs ?? nowMs() - aiStart;
          const aiEval = evaluateRestoredCandidatePixels(originalPixels, aiPixels, w, h, {
            id: 'ai_restored',
            label: 'AI Restored',
            elapsedMs: aiElapsed,
            estimatedMemoryMB: estimateBufferMemoryMB(w, h, 4),
            expectColorPreservation: expectColor,
          });
          candidates.push(aiEval);
          candidateBuffers.ai_restored = aiPixels;
        }
      } else {
        aiProviderLabel = 'AI Tidak Tersedia — Fallback Fast CV';
      }
    } catch {
      aiProviderLabel = 'AI Offline / Timeout — Fallback Fast CV';
    }
  }

  // Steps 9-11: Compare candidates & select the best valid result
  const winner = selectBestValidCandidate(candidates);
  const winnerPixels = candidateBuffers[winner.id] ?? fastCvPixels;
  const winningParams =
    winner.id === 'ai_restored'
      ? aiAppliedParams ?? plan.cvParams
      : winner.id === 'fast_cv'
        ? plan.cvParams
        : undefined;

  return {
    selectedCandidateId: winner.id,
    winnerPixels,
    metrics,
    plan,
    candidates,
    usedAiRestoration,
    aiProviderLabel,
    diagnosisSummary,
    totalElapsedMs: Math.round(nowMs() - startedAll),
    estimatedPeakMemoryMB: Math.max(...candidates.map((c) => c.estimatedMemoryMB)),
    winningParams,
  };
}

/**
 * Requests AI restoration diagnosis / optional external neural restoration from /api/ai/restore.
 * Fails gracefully (returns null) when offline, unconfigured, or timed out so offline scanning works uninterrupted.
 */
async function requestServerAiRestoration(
  previewDataUrl: string,
  metrics: DegradationMetrics,
  timeoutMs = 20_000
): Promise<ServerAiRestorationResponse | null> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return null;
  }

  if (!isApiProxyConfigured()) {
    return null;
  }

  let endpointUrl = '';
  try {
    endpointUrl = resolveApiUrl('/api/ai/restore');
  } catch {
    return null;
  }

  const match = previewDataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
  if (!match) return null;
  const [, mimeType, imageBase64] = match;

  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => controller.abort(), timeoutMs);
  const serializedBody = JSON.stringify({
    imageBase64,
    mimeType,
    localMetrics: {
      blurScore: metrics.blurScore,
      shadowSeverity: metrics.shadowSeverity,
      noiseScore: metrics.noiseScore,
      glareRatio: metrics.glareRatio,
      textRegionContrast: metrics.textRegionContrast,
      chromaRatio: metrics.chromaRatio,
    },
  });
  try {
    const securityHeaders = await buildApiSecurityHeaders('POST', '/api/ai/restore', serializedBody);
    const res = await fetch(endpointUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...securityHeaders,
      },
      body: serializedBody,
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as ServerAiRestorationResponse;
    return data;
  } catch {
    return null;
  } finally {
    globalThis.clearTimeout(timer);
  }
}

function pixelsToDataUrl(pixels: Uint8ClampedArray, w: number, h: number, quality = 0.9): string {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  try {
    const ctx = c.getContext('2d');
    if (!ctx) throw new Error('Gagal membuat canvas output.');
    const imgData = new ImageData(new Uint8ClampedArray(pixels), w, h);
    ctx.putImageData(imgData, 0, 0);
    return c.toDataURL('image/jpeg', quality);
  } finally {
    c.width = 0;
    c.height = 0;
  }
}

async function decodeDataUrlToPixels(
  dataUrl: string,
  expectedW: number,
  expectedH: number
): Promise<Uint8ClampedArray | null> {
  try {
    const img = await loadImageElement(dataUrl);
    const c = document.createElement('canvas');
    c.width = expectedW;
    c.height = expectedH;
    try {
      const ctx = c.getContext('2d', { willReadFrequently: true });
      if (!ctx) return null;
      ctx.drawImage(img, 0, 0, expectedW, expectedH);
      return new Uint8ClampedArray(ctx.getImageData(0, 0, expectedW, expectedH).data);
    } finally {
      c.width = 0;
      c.height = 0;
    }
  } catch {
    return null;
  }
}

/**
 * Full Progressive 11-Step Hybrid CV + AI Restoration Flow for Browser & Android Capacitor.
 * - Preserves originalImage untouched
 * - Runs fast preview evaluation first (<= 1100px working stage), streams progress updates
 * - Checks Native Android ONNX Runtime Mobile plugin first if bundled, then /api/ai/restore
 * - Compares Original vs Fast CV vs AI Restored quantitatively and selects best valid result
 */
export async function runHybridDocumentScan(
  originalImageSrc: string,
  settings: PageEditSettings,
  options: {
    preset?: SmartEnhancePreset;
    allowAi?: boolean;
    workingMaxSide?: number;
    onProgress?: (update: HybridProgressUpdate) => void;
  } = {}
): Promise<HybridScanResult> {
  const startedAll = nowMs();
  const preset = options.preset ?? 'ai_auto';
  const allowAi = options.allowAi ?? true;
  const workingMaxSide = options.workingMaxSide ?? 1100;
  const notify = options.onProgress;

  notify?.({ stage: 'analyzing', label: 'Menganalisis kualitas, blur, bayangan & glare...', progressPct: 14 });

  // Step 1: Receive original image & apply user geometry (perspective warp + rotation/flip)
  const img = await loadImageElement(originalImageSrc);
  const srcScale = Math.min(1, workingMaxSide / Math.max(img.naturalWidth, img.naturalHeight));
  const srcCanvas = document.createElement('canvas');
  srcCanvas.width = Math.max(1, Math.round(img.naturalWidth * srcScale));
  srcCanvas.height = Math.max(1, Math.round(img.naturalHeight * srcScale));

  let working: HTMLCanvasElement = srcCanvas;
  let originalPixels: Uint8ClampedArray;
  let w = 0;
  let h = 0;
  let alignedOriginalDataUrl = '';

  try {
    const srcCtx = srcCanvas.getContext('2d', { willReadFrequently: true });
    if (!srcCtx) throw new Error('Canvas pemrosesan tidak tersedia.');
    srcCtx.imageSmoothingEnabled = true;
    srcCtx.imageSmoothingQuality = 'high';
    srcCtx.drawImage(img, 0, 0, srcCanvas.width, srcCanvas.height);

    if (settings.applyPerspective) {
      const warped = warpPerspectiveDocument(srcCanvas, settings.corners, workingMaxSide);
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

    const workCtx = working.getContext('2d', { willReadFrequently: true });
    if (!workCtx) throw new Error('Konteks gambar tidak tersedia.');
    w = working.width;
    h = working.height;
    originalPixels = new Uint8ClampedArray(workCtx.getImageData(0, 0, w, h).data);
    alignedOriginalDataUrl = working.toDataURL('image/jpeg', 0.86);
  } finally {
    working.width = 0;
    working.height = 0;
  }

  // Steps 2, 4, 5: Analyze degradation metrics & classify document
  const metrics = analyzeDocumentPixels(originalPixels, w, h);
  notify?.({
    stage: 'planning',
    label: `Terdeteksi: ${metrics.documentClassLabel}`,
    progressPct: 30,
  });

  // Step 6: Build adaptive processing plan
  const plan = buildAdaptiveProcessingPlan(metrics, preset);
  const expectColor = plan.cvParams.preserveColorStamps;

  const origEval = evaluateRestoredCandidatePixels(originalPixels, originalPixels, w, h, {
    id: 'original',
    label: 'Original',
    elapsedMs: 0,
    estimatedMemoryMB: estimateBufferMemoryMB(w, h, 1),
    expectColorPreservation: expectColor,
  });

  // Step 7: Execute Fast CV off-thread via Web Worker (Progressive Preview First!)
  notify?.({
    stage: 'fast_cv',
    label: 'Menjalankan restorasi cepat (Fast CV)...',
    progressPct: 48,
  });
  const cvStart = nowMs();
  const fastCvPixels = await runAdaptivePipelineOffThread(
    originalPixels,
    w,
    h,
    plan.cvParams,
    DEFAULT_ADJUSTMENTS
  );
  const cvElapsed = nowMs() - cvStart;
  const fastCvDataUrl = pixelsToDataUrl(fastCvPixels, w, h, 0.89);

  const fastCvEval = evaluateRestoredCandidatePixels(originalPixels, fastCvPixels, w, h, {
    id: 'fast_cv',
    label: 'Fast CV Adaptive',
    elapsedMs: cvElapsed,
    estimatedMemoryMB: estimateBufferMemoryMB(w, h, 3),
    expectColorPreservation: expectColor,
  });

  notify?.({
    stage: plan.shouldInvokeAi && allowAi ? 'ai_restoration' : 'evaluating',
    label:
      plan.shouldInvokeAi && allowAi
        ? 'Degradasi terdeteksi — menjalankan restorasi AI adaptif...'
        : 'Membandingkan hasil terbaik...',
    progressPct: 68,
    previewDataUrl: fastCvDataUrl,
  });

  const candidates: CandidateEvaluation[] = [origEval, fastCvEval];
  let aiRestoredPixels: Uint8ClampedArray | undefined;
  let aiRestoredDataUrl: string | undefined;
  let aiAppliedParams: AdaptiveCvParams | undefined;
  let usedAiRestoration = false;
  let aiProviderLabel = 'Dilewati (Fast CV sudah optimal)';
  let diagnosisSummary = `${metrics.documentClassLabel} — ${plan.aiJustification}`;
  const mergedWarnings = [...metrics.warnings];

  // Step 8: Execute AI restoration ONLY when justified
  if (allowAi && plan.shouldInvokeAi) {
    const aiStart = nowMs();

    // Priority A: Native Android ONNX Runtime Mobile (ONLY if a real non-empty .onnx model file exists)
    const onnxCap = await checkOnDeviceOnnxCapabilities();
    if (isOnDeviceOnnxModelReady(onnxCap)) {
      const base64Part = alignedOriginalDataUrl.split(',')[1] || '';
      const onnxRes = await runOnDeviceOnnxRestoration({
        imageBase64: base64Part,
        tileSize: 256,
        overlap: 32,
        useNnapi: onnxCap.nnapiSupported,
      });
      if (onnxRes.ok && onnxRes.imageBase64) {
        const dataUrl = `data:${onnxRes.mimeType || 'image/jpeg'};base64,${onnxRes.imageBase64}`;
        const decoded = await decodeDataUrlToPixels(dataUrl, w, h);
        if (decoded) {
          aiRestoredPixels = decoded;
          aiRestoredDataUrl = dataUrl;
          usedAiRestoration = true;
          aiProviderLabel = `On-Device ONNX (${onnxRes.executionProvider || onnxCap.activeExecutionProvider})`;
          diagnosisSummary = `Restorasi neural on-device selesai (${onnxRes.elapsedMs ?? Math.round(nowMs() - aiStart)} ms).`;
        }
      }
    }

    // Priority B: Server Hybrid AI Restoration (/api/ai/restore)
    if (!aiRestoredPixels) {
      const serverRes = await requestServerAiRestoration(alignedOriginalDataUrl, metrics);
      if (serverRes) {
        if (serverRes.mode === 'neural_image' && serverRes.restoredImageBase64) {
          const dataUrl = `data:${serverRes.mimeType || 'image/jpeg'};base64,${serverRes.restoredImageBase64}`;
          const decoded = await decodeDataUrlToPixels(dataUrl, w, h);
          if (decoded) {
            aiRestoredPixels = decoded;
            aiRestoredDataUrl = dataUrl;
            usedAiRestoration = true;
            aiProviderLabel = serverRes.provider;
            if (serverRes.diagnosisSummary) diagnosisSummary = serverRes.diagnosisSummary;
          }
        } else if (serverRes.mode === 'guided_recipe' && serverRes.recipe) {
          aiAppliedParams = mergeAiRecipeIntoParams(
            plan.cvParams,
            serverRes.recipe,
            plan.cvParams.preserveColorStamps
          );
          aiRestoredPixels = await runAdaptivePipelineOffThread(
            originalPixels,
            w,
            h,
            aiAppliedParams,
            DEFAULT_ADJUSTMENTS
          );
          aiRestoredDataUrl = pixelsToDataUrl(aiRestoredPixels, w, h, 0.9);
          usedAiRestoration = true;
          aiProviderLabel = serverRes.provider;
          if (serverRes.diagnosisSummary) diagnosisSummary = serverRes.diagnosisSummary;
          if (serverRes.documentClass) {
            metrics.documentClass = serverRes.documentClass;
            metrics.documentClassLabel = getDocumentClassLabel(serverRes.documentClass);
          }
          if (Array.isArray(serverRes.warnings)) {
            for (const warn of serverRes.warnings) {
              if (!mergedWarnings.includes(warn)) mergedWarnings.push(warn);
            }
          }
        }
      } else {
        aiProviderLabel = 'Mode Offline — Menggunakan Fast CV Adaptif';
      }
    }

    if (aiRestoredPixels) {
      const aiElapsed = nowMs() - aiStart;
      const aiEval = evaluateRestoredCandidatePixels(originalPixels, aiRestoredPixels, w, h, {
        id: 'ai_restored',
        label: 'AI Restored',
        elapsedMs: aiElapsed,
        estimatedMemoryMB: estimateBufferMemoryMB(w, h, 4),
        expectColorPreservation: expectColor,
      });
      candidates.push(aiEval);
    }
  }

  // Steps 9-11: Evaluate, Compare & Select Best Valid Candidate
  notify?.({
    stage: 'evaluating',
    label: 'Mengevaluasi keterbacaan & memilih hasil terbaik...',
    progressPct: 88,
  });

  const winner = selectBestValidCandidate(candidates);
  const winnerDataUrl =
    winner.id === 'ai_restored' && aiRestoredDataUrl
      ? aiRestoredDataUrl
      : winner.id === 'fast_cv'
        ? fastCvDataUrl
        : alignedOriginalDataUrl;

  const winningParams =
    winner.id === 'ai_restored'
      ? aiAppliedParams ?? plan.cvParams
      : winner.id === 'fast_cv'
        ? plan.cvParams
        : undefined;

  const recommendedFilter: FilterMode =
    winner.id === 'original' ? 'original' : winningParams?.targetMode ?? plan.selectedMode;

  const recommendedAdjustments: ImageAdjustments = {
    ...DEFAULT_ADJUSTMENTS,
    sharpness:
      winningParams && winningParams.deblurAmount > 0
        ? Math.min(48, Math.max(18, Math.round(winningParams.deblurAmount * 0.65)))
        : DEFAULT_ADJUSTMENTS.sharpness,
  };

  notify?.({
    stage: 'finalizing',
    label: `Selesai — Dipilih: ${winner.label} (Skor ${winner.overallScore}/100)`,
    progressPct: 100,
    previewDataUrl: winnerDataUrl,
  });

  return {
    selectedCandidateId: winner.id,
    winnerDataUrl,
    width: w,
    height: h,
    metrics: { ...metrics, warnings: mergedWarnings },
    plan,
    candidates,
    usedAiRestoration,
    aiProviderLabel,
    diagnosisSummary,
    totalElapsedMs: Math.round(nowMs() - startedAll),
    estimatedPeakMemoryMB: Math.max(...candidates.map((c) => c.estimatedMemoryMB)),
    recommendedFilter,
    recommendedAdjustments,
    recommendedAdaptiveParams: winningParams,
  };
}
