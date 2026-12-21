import type {
  DocumentAiSummary,
  OcrEnginePreference,
  PageOcrResult,
} from '../types/document';
import type { EntitlementSnapshot, MonetizedFeatureKey } from '../types/monetization';
import { resolveApiUrl } from './apiConfig';
import { buildApiSecurityHeaders } from './integrityBridge';
import {
  cancelMlKitOcr,
  checkMlKitOcrAvailability,
  isMlKitOcrPluginPresent,
  MlKitOcrCancelledError,
  recognizeTextWithMlKit,
  type MlKitOcrBridgeDependencies,
} from './mlKitOcrBridge';

const REQUEST_TIMEOUT_MS = 35_000;
const OCR_MAX_SIDE_PX = 2200;
const OCR_TARGET_QUALITY = 0.9;
const OCR_REENCODE_THRESHOLD_CHARS = 4_500_000; // ~3.3 MB binary
const SUPPORTED_OCR_MIMES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);

export interface HybridOcrOptions {
  engine?: OcrEnginePreference;
  allowGeminiFallback?: boolean;
  signal?: AbortSignal;
  onProgress?: (stage: string) => void;
  mlKitDeps?: MlKitOcrBridgeDependencies;
}

export class OcrCancelledError extends Error {
  constructor(message = 'Proses OCR dibatalkan oleh pengguna.') {
    super(message);
    this.name = 'OcrCancelledError';
  }
}

export function isOcrCancelledError(err: unknown): boolean {
  return (
    err instanceof OcrCancelledError ||
    err instanceof MlKitOcrCancelledError ||
    (err instanceof Error && (err.name === 'OcrCancelledError' || err.name === 'MlKitOcrCancelledError'))
  );
}

class NonRetryableApiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NonRetryableApiError';
  }
}

export class FeatureQuotaExceededError extends NonRetryableApiError {
  readonly feature?: MonetizedFeatureKey;
  readonly entitlement?: EntitlementSnapshot;

  constructor(
    message: string,
    options?: { feature?: MonetizedFeatureKey; entitlement?: EntitlementSnapshot }
  ) {
    super(message);
    this.name = 'FeatureQuotaExceededError';
    this.feature = options?.feature;
    this.entitlement = options?.entitlement;
  }
}

export function isFeatureQuotaExceededError(err: unknown): err is FeatureQuotaExceededError {
  return (
    err instanceof FeatureQuotaExceededError ||
    (err instanceof Error && err.name === 'FeatureQuotaExceededError')
  );
}

export function extractBase64Payload(dataUrl: string): { base64: string; mimeType: string } {
  const match = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
  if (!match || !match[2].trim()) {
    throw new Error('Format data gambar tidak valid untuk proses OCR.');
  }
  const rawMime = match[1].toLowerCase();
  return {
    mimeType: rawMime === 'image/jpg' ? 'image/jpeg' : rawMime,
    base64: match[2],
  };
}

/**
 * Ensures OCR requests send a clean JPEG/PNG/WebP image within safe network & server payload
 * bounds while keeping small text, tables, and receipt digits razor-sharp.
 */
export async function prepareImageForOcr(
  imageDataUrl: string
): Promise<{ base64: string; mimeType: string }> {
  const initial = extractBase64Payload(imageDataUrl);
  const needsReencode =
    !SUPPORTED_OCR_MIMES.has(initial.mimeType) ||
    initial.base64.length > OCR_REENCODE_THRESHOLD_CHARS;

  if (
    !needsReencode ||
    typeof document === 'undefined' ||
    typeof Image === 'undefined'
  ) {
    return initial;
  }

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Gagal memuat gambar untuk optimasi OCR.'));
      el.src = imageDataUrl;
    });

    const srcW = img.naturalWidth || img.width;
    const srcH = img.naturalHeight || img.height;
    if (!srcW || !srcH) return initial;

    const scale = Math.min(1, OCR_MAX_SIDE_PX / Math.max(srcW, srcH));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(srcW * scale));
    canvas.height = Math.max(1, Math.round(srcH * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return initial;

    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

    const normalizedDataUrl = canvas.toDataURL('image/jpeg', OCR_TARGET_QUALITY);
    canvas.width = 0;
    canvas.height = 0;

    return extractBase64Payload(normalizedDataUrl);
  } catch {
    return initial;
  }
}

function isNetworkFailureError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.name === 'TypeError' ||
    /failed to fetch|networkerror|load failed|network request failed|err_connection|econnrefused|fetch failed/i.test(
      err.message
    )
  );
}

function isDeviceOnline(): boolean {
  return typeof navigator === 'undefined' || navigator.onLine !== false;
}

async function fetchJsonWithRetry<T>(
  path: string,
  body: Record<string, unknown>,
  retries = 1,
  externalSignal?: AbortSignal
): Promise<T> {
  if (externalSignal?.aborted) {
    throw new OcrCancelledError();
  }
  if (!isDeviceOnline()) {
    throw new Error(
      'Perangkat sedang offline. Fitur pemindaian, filter, dan PDF tetap aktif; sambungkan internet untuk menggunakan AI OCR.'
    );
  }

  const url = resolveApiUrl(path);
  const serializedBody = JSON.stringify(body);
  let lastError: Error | null = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (externalSignal?.aborted) {
      throw new OcrCancelledError();
    }
    const controller = new AbortController();
    const timer = globalThis.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    const onExternalAbort = () => controller.abort();
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      const securityHeaders = await buildApiSecurityHeaders('POST', path, serializedBody);
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...securityHeaders,
        },
        body: serializedBody,
        signal: controller.signal,
      });

      const contentType = response.headers?.get?.('content-type') || '';
      const payload = (await response.json().catch(() => ({}))) as {
        error?: string;
        code?: string;
        feature?: MonetizedFeatureKey;
        entitlement?: EntitlementSnapshot;
      } & T;

      if (!response.ok) {
        if (response.status === 404 && !contentType.includes('application/json')) {
          throw new NonRetryableApiError(
            'Endpoint layanan AI OCR tidak ditemukan pada server backend. Pastikan alamat backend produksi benar.'
          );
        }
        const msg =
          payload.error ||
          (response.status === 503
            ? 'Layanan AI OCR sedang tidak tersedia pada server saat ini.'
            : response.status === 429
              ? 'Batas permintaan AI OCR tercapai. Tunggu sebentar lalu coba lagi.'
              : `Permintaan AI gagal dengan kode status ${response.status}.`);
        if (response.status === 429 && payload.code === 'FEATURE_DAILY_QUOTA_EXCEEDED') {
          throw new FeatureQuotaExceededError(msg, {
            feature: payload.feature,
            entitlement: payload.entitlement,
          });
        }
        const isQuotaOrRateBlocked =
          response.status === 429 &&
          typeof payload.code === 'string' &&
          /(QUOTA|RATE_LIMITED|DUPLICATE_REQUEST)/i.test(payload.code);
        if (
          isQuotaOrRateBlocked ||
          (response.status >= 400 && response.status < 500 && response.status !== 429) ||
          response.status === 503
        ) {
          throw new NonRetryableApiError(msg);
        }
        throw new Error(msg);
      }

      return payload as T;
    } catch (err) {
      if (externalSignal?.aborted) {
        throw new OcrCancelledError();
      }
      if (err instanceof NonRetryableApiError) {
        throw err;
      }
      if (!isDeviceOnline()) {
        throw new Error(
          'Koneksi internet terputus saat memproses AI OCR. Dokumen dan hasil pindaian Anda tetap aman tersimpan di perangkat.'
        );
      }
      if (
        (err instanceof DOMException && err.name === 'AbortError') ||
        (err instanceof Error && err.name === 'AbortError')
      ) {
        lastError = new Error(
          'Waktu tunggu layanan AI OCR habis (timeout). Periksa koneksi internet lalu coba lagi — hasil scan Anda tetap tersimpan.'
        );
      } else if (isNetworkFailureError(err)) {
        lastError = new Error(
          'Layanan AI OCR sedang tidak dapat dihubungi. Periksa koneksi internet atau ketersediaan server backend — dokumen Anda tetap tersimpan lokal.'
        );
      } else {
        lastError = err instanceof Error ? err : new Error('Gagal terhubung ke layanan AI OCR.');
      }
      if (attempt < retries) {
        await new Promise((r) => globalThis.setTimeout(r, 800 * Math.pow(2, attempt)));
      }
    } finally {
      globalThis.clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }
  }
  throw lastError ?? new Error('Layanan AI OCR sedang tidak dapat dihubungi.');
}

async function runGeminiOcrPage(
  imageDataUrl: string,
  pageNumber = 1,
  signal?: AbortSignal
): Promise<PageOcrResult> {
  const { base64, mimeType } = await prepareImageForOcr(imageDataUrl);
  const result = await fetchJsonWithRetry<Omit<PageOcrResult, 'processedAt'>>(
    '/api/ocr',
    {
      imageBase64: base64,
      mimeType,
      pageNumber,
    },
    1,
    signal
  );

  const rawText = typeof result.rawText === 'string' ? result.rawText : result.extractedText ?? '';
  const structuredText =
    typeof result.structuredText === 'string' && result.structuredText.trim()
      ? result.structuredText
      : rawText;
  const hasReadableText = Boolean(rawText.trim() || structuredText.trim());

  return {
    ...result,
    rawText,
    structuredText,
    extractedText: structuredText || rawText,
    structuredContent: result.structuredContent ?? {
      headings: [],
      keyFields: [],
      tables: [],
      smartFields: {},
    },
    documentType: result.documentType || 'Other',
    ocrStatus: !hasReadableText
      ? 'Partially Readable'
      : result.ocrStatus ?? 'Completed',
    confidenceNote:
      result.confidenceNote ||
      (hasReadableText
        ? 'Ekstraksi OCR selesai berdasarkan gambar pindaian.'
        : 'Tidak ada teks yang terbaca jelas pada halaman ini.'),
    detectedLanguage: result.detectedLanguage || 'Indonesia / Inggris',
    engineUsed: 'gemini-ai',
    isOfflineResult: false,
    processedAt: Date.now(),
  };
}

/**
 * Resolves the effective OCR engine order for a given runtime state & user preference.
 */
export function resolveHybridOcrStrategy(params: {
  preference: OcrEnginePreference;
  mlKitAvailable: boolean;
  isOnline: boolean;
}): {
  primary: 'mlkit-local' | 'gemini-ai' | 'unavailable';
  fallback: 'gemini-ai' | null;
  reason: string;
} {
  const { preference, mlKitAvailable, isOnline } = params;

  if (preference === 'local-mlkit') {
    if (mlKitAvailable) {
      return {
        primary: 'mlkit-local',
        fallback: null,
        reason: 'Mode ML Kit Lokal (Offline) dipilih pengguna.',
      };
    }
    return {
      primary: 'unavailable',
      fallback: null,
      reason: 'ML Kit Lokal hanya tersedia di aplikasi Android VISCANER.',
    };
  }

  if (preference === 'gemini-ai') {
    if (isOnline) {
      return {
        primary: 'gemini-ai',
        fallback: null,
        reason: 'Mode Gemini AI OCR dipilih secara eksplisit oleh pengguna.',
      };
    }
    return {
      primary: 'unavailable',
      fallback: null,
      reason: 'Perangkat sedang offline. Sambungkan internet untuk Gemini AI OCR atau gunakan ML Kit Lokal.',
    };
  }

  // Auto Hybrid Strategy (WP-03 Section D):
  // - Offline -> ML Kit local directly (never calls network)
  // - Online on Android -> ML Kit local primary; Gemini fallback only if ML Kit fails
  // - Online on Web/PWA -> Gemini AI OCR
  if (!isOnline) {
    if (mlKitAvailable) {
      return {
        primary: 'mlkit-local',
        fallback: null,
        reason: 'Perangkat offline — menjalankan ML Kit OCR lokal langsung di perangkat.',
      };
    }
    return {
      primary: 'unavailable',
      fallback: null,
      reason:
        'Perangkat sedang offline. Fitur pemindaian, filter, dan PDF tetap aktif; sambungkan internet untuk menggunakan AI OCR.',
    };
  }

  if (mlKitAvailable) {
    return {
      primary: 'mlkit-local',
      fallback: 'gemini-ai',
      reason: 'ML Kit lokal aktif sebagai OCR utama; Gemini AI siap sebagai fallback bila diperlukan.',
    };
  }

  return {
    primary: 'gemini-ai',
    fallback: null,
    reason: 'Menjalankan Gemini AI OCR (platform web / tanpa plugin ML Kit lokal).',
  };
}

export const ocrService = {
  isLocalMlKitAvailable(deps?: MlKitOcrBridgeDependencies): boolean {
    return isMlKitOcrPluginPresent(deps);
  },

  async checkLocalMlKitAvailability(deps?: MlKitOcrBridgeDependencies) {
    return checkMlKitOcrAvailability(deps);
  },

  async cancelActiveLocalOcr(requestId?: string, deps?: MlKitOcrBridgeDependencies) {
    return cancelMlKitOcr(requestId, deps);
  },

  async extractTextFromPage(
    imageDataUrl: string,
    pageNumber = 1,
    options?: HybridOcrOptions
  ): Promise<PageOcrResult> {
    if (options?.signal?.aborted) {
      throw new OcrCancelledError();
    }

    const preference: OcrEnginePreference = options?.engine ?? 'auto';
    const mlKitAvailable = isMlKitOcrPluginPresent(options?.mlKitDeps);
    const online = isDeviceOnline();
    const strategy = resolveHybridOcrStrategy({
      preference,
      mlKitAvailable,
      isOnline: online,
    });

    if (strategy.primary === 'unavailable') {
      throw new Error(strategy.reason);
    }

    if (strategy.primary === 'mlkit-local') {
      options?.onProgress?.(`Membaca teks halaman ${pageNumber} dengan ML Kit Lokal (Offline)...`);
      try {
        return await recognizeTextWithMlKit(
          imageDataUrl,
          { pageNumber, signal: options?.signal },
          options?.mlKitDeps
        );
      } catch (mlErr) {
        if (isOcrCancelledError(mlErr)) {
          throw new OcrCancelledError();
        }
        const canFallback =
          strategy.fallback === 'gemini-ai' &&
          options?.allowGeminiFallback !== false &&
          isDeviceOnline();

        if (!canFallback) {
          throw mlErr instanceof Error
            ? mlErr
            : new Error('Gagal memproses OCR lokal dengan ML Kit.');
        }

        options?.onProgress?.(
          `ML Kit lokal gagal pada halaman ${pageNumber}; beralih ke fallback Gemini AI...`
        );
        const fallbackResult = await runGeminiOcrPage(imageDataUrl, pageNumber, options?.signal);
        return {
          ...fallbackResult,
          confidenceNote: `${fallbackResult.confidenceNote} (Fallback Gemini AI setelah ML Kit lokal gagal.)`,
        };
      }
    }

    options?.onProgress?.(`Membaca teks halaman ${pageNumber} dengan Gemini AI OCR...`);
    return runGeminiOcrPage(imageDataUrl, pageNumber, options?.signal);
  },

  /**
   * Runs Hybrid OCR across multiple document pages sequentially with progress reporting
   * and clean mid-flight cancellation without mutating any source images.
   */
  async extractTextFromPages(
    imageDataUrls: string[],
    options?: HybridOcrOptions & {
      onPageProgress?: (pageIndex: number, totalPages: number, stage: string) => void;
    }
  ): Promise<PageOcrResult[]> {
    const results: PageOcrResult[] = [];
    for (let i = 0; i < imageDataUrls.length; i++) {
      if (options?.signal?.aborted) {
        throw new OcrCancelledError();
      }
      const pageNum = i + 1;
      const pageRes = await this.extractTextFromPage(imageDataUrls[i], pageNum, {
        ...options,
        onProgress: (stage) => {
          options?.onProgress?.(stage);
          options?.onPageProgress?.(i, imageDataUrls.length, stage);
        },
      });
      results.push(pageRes);
    }
    return results;
  },

  /**
   * Optional user-triggered Gemini enhancement on top of an already-saved ML Kit local OCR result.
   * Guarantees that if Gemini fails or the device goes offline, the local ML Kit result is preserved intact.
   */
  async enhanceLocalOcrWithGemini(
    localResult: PageOcrResult,
    signal?: AbortSignal
  ): Promise<{ result: PageOcrResult; enhanced: boolean; fallbackReason?: string }> {
    const baseText = (localResult.structuredText || localResult.rawText || '').trim();
    if (!baseText) {
      return {
        result: localResult,
        enhanced: false,
        fallbackReason: 'Tidak ada teks OCR lokal untuk ditingkatkan.',
      };
    }
    try {
      const cleaned = await this.cleanupOcrText(baseText, signal);
      if (!cleaned.trim()) {
        return { result: localResult, enhanced: false };
      }
      return {
        enhanced: true,
        result: {
          ...localResult,
          structuredText: cleaned,
          extractedText: cleaned,
          engineUsed: 'mlkit+gemini',
          isOfflineResult: false,
          confidenceNote: `${localResult.confidenceNote} Ditingkatkan dengan Gemini AI.`,
          processedAt: Date.now(),
        },
      };
    } catch (err) {
      if (isOcrCancelledError(err)) throw err;
      return {
        result: localResult,
        enhanced: false,
        fallbackReason:
          err instanceof Error
            ? err.message
            : 'Gemini AI tidak tersedia; hasil OCR lokal tetap dipertahankan.',
      };
    }
  },

  async summarizeDocument(
    text: string,
    documentName: string,
    documentType?: string
  ): Promise<DocumentAiSummary> {
    if (!text.trim()) {
      throw new Error('Belum ada teks OCR untuk dirangkum. Jalankan OCR terlebih dahulu.');
    }
    const result = await fetchJsonWithRetry<Omit<DocumentAiSummary, 'generatedAt'>>(
      '/api/ai/summarize',
      {
        text,
        documentName,
        documentType,
      }
    );
    return {
      ...result,
      generatedAt: Date.now(),
    };
  },

  async cleanupOcrText(text: string, signal?: AbortSignal): Promise<string> {
    if (!text.trim()) {
      throw new Error('Tidak ada teks untuk dirapikan.');
    }
    const result = await fetchJsonWithRetry<{ cleanedText: string }>(
      '/api/ai/cleanup',
      {
        text,
      },
      1,
      signal
    );
    return result.cleanedText;
  },

  async translateDocument(params: {
    imageDataUrl?: string;
    text?: string;
    targetLanguage: string;
  }): Promise<{
    sourceLanguage: string;
    targetLanguage: string;
    originalText: string;
    translatedText: string;
  }> {
    const payload: Record<string, unknown> = {
      targetLanguage: params.targetLanguage,
    };
    if (params.imageDataUrl) {
      const { base64, mimeType } = await prepareImageForOcr(params.imageDataUrl);
      payload.imageBase64 = base64;
      payload.mimeType = mimeType;
    }
    if (params.text?.trim()) {
      payload.text = params.text.trim();
    }
    if (!payload.imageBase64 && !payload.text) {
      throw new Error('Pilih gambar dokumen atau masukkan teks untuk diterjemahkan.');
    }
    return fetchJsonWithRetry('/api/translate-document', payload);
  },

  async extractTableForExcel(imageDataUrl: string): Promise<{
    sheetName: string;
    headers: string[];
    rows: string[][];
    notes: string;
  }> {
    const { base64, mimeType } = await prepareImageForOcr(imageDataUrl);
    return fetchJsonWithRetry('/api/extract-table', {
      imageBase64: base64,
      mimeType,
    });
  },
};
