import type { DocumentAiSummary, PageOcrResult } from '../types/document';
import { resolveApiUrl } from './apiConfig';

const REQUEST_TIMEOUT_MS = 28_000;

class NonRetryableApiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NonRetryableApiError';
  }
}

function extractBase64Payload(dataUrl: string): { base64: string; mimeType: string } {
  const match = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
  if (!match) {
    throw new Error('Format data gambar tidak valid untuk proses OCR.');
  }
  return {
    mimeType: match[1],
    base64: match[2],
  };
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
  let lastError: Error | null = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = globalThis.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      const payload = (await response.json().catch(() => ({}))) as {
        error?: string;
      } & T;

      if (!response.ok) {
        const msg =
          payload.error ||
          `Permintaan AI gagal dengan kode status ${response.status}.`;
        if (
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
          'Koneksi internet terputus saat memproses AI OCR. Fitur pemindaian dan PDF tetap dapat digunakan secara offline.'
        );
      }
      if (
        (err instanceof DOMException && err.name === 'AbortError') ||
        (err instanceof Error && err.name === 'AbortError')
      ) {
        lastError = new Error('Waktu tunggu layanan AI OCR habis (timeout). Periksa koneksi lalu coba lagi.');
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
  throw lastError ?? new Error('Layanan AI OCR tidak merespons.');
}

export const ocrService = {
  async extractTextFromPage(
    imageDataUrl: string,
    pageNumber = 1
  ): Promise<PageOcrResult> {
    const { base64, mimeType } = extractBase64Payload(imageDataUrl);
    const result = await fetchJsonWithRetry<Omit<PageOcrResult, 'processedAt'>>('/api/ocr', {
      imageBase64: base64,
      mimeType,
      pageNumber,
    });

    return {
      ...result,
      rawText: result.rawText ?? result.extractedText ?? '',
      structuredText: result.structuredText ?? result.extractedText ?? '',
      extractedText: result.structuredText ?? result.rawText ?? result.extractedText ?? '',
      ocrStatus: result.ocrStatus ?? 'Completed',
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
};
