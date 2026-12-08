import type { DocumentAiSummary, PageOcrResult } from '../types/document';
import { resolveApiUrl } from './apiConfig';
import { buildApiSecurityHeaders } from './integrityBridge';

const REQUEST_TIMEOUT_MS = 35_000;
const OCR_MAX_SIDE_PX = 2200;
const OCR_TARGET_QUALITY = 0.9;
const OCR_REENCODE_THRESHOLD_CHARS = 4_500_000; // ~3.3 MB binary
const SUPPORTED_OCR_MIMES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);

class NonRetryableApiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NonRetryableApiError';
  }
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

async function fetchJsonWithRetry<T>(
  path: string,
  body: Record<string, unknown>,
  retries = 1
): Promise<T> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new Error(
      'Perangkat sedang offline. Fitur pemindaian, filter, dan PDF tetap aktif; sambungkan internet untuk menggunakan AI OCR.'
    );
  }

  const url = resolveApiUrl(path);
  const serializedBody = JSON.stringify(body);
  let lastError: Error | null = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = globalThis.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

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
      if (err instanceof NonRetryableApiError) {
        throw err;
      }
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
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
    }
  }
  throw lastError ?? new Error('Layanan AI OCR sedang tidak dapat dihubungi.');
}

export const ocrService = {
  async extractTextFromPage(
    imageDataUrl: string,
    pageNumber = 1
  ): Promise<PageOcrResult> {
    const { base64, mimeType } = await prepareImageForOcr(imageDataUrl);
    const result = await fetchJsonWithRetry<Omit<PageOcrResult, 'processedAt'>>('/api/ocr', {
      imageBase64: base64,
      mimeType,
      pageNumber,
    });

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
      processedAt: Date.now(),
    };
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

  async cleanupOcrText(text: string): Promise<string> {
    if (!text.trim()) {
      throw new Error('Tidak ada teks untuk dirapikan.');
    }
    const result = await fetchJsonWithRetry<{ cleanedText: string }>('/api/ai/cleanup', {
      text,
    });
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
