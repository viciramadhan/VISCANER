import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  formatStorageError,
  normalizeDocumentRecord,
} from '../services/dbService';
import { ocrService } from '../services/ocrService';
import {
  getOpenCVSource,
  getOpenCVStatus,
  loadOpenCV,
} from '../services/opencvLoader';
import { DEFAULT_ADJUSTMENTS, DEFAULT_CORNERS, type ScannedDocument } from '../types/document';

const VALID_PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const originalFetch = globalThis.fetch;
const originalNavigator = globalThis.navigator;
const originalWindow = globalThis.window;

function mockNavigatorOnline(online: boolean) {
  Object.defineProperty(globalThis, 'navigator', {
    value: { onLine: online },
    configurable: true,
    writable: true,
  });
}

function mockMinimalWindow() {
  const storage = new Map<string, string>();
  Object.defineProperty(globalThis, 'window', {
    value: {
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => storage.set(k, v),
        removeItem: (k: string) => storage.delete(k),
      },
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    },
    configurable: true,
    writable: true,
  });
}

beforeEach(() => {
  mockMinimalWindow();
  mockNavigatorOnline(true);
});

afterEach(() => {
  vi.restoreAllMocks();
  globalThis.fetch = originalFetch;
  Object.defineProperty(globalThis, 'navigator', {
    value: originalNavigator,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'window', {
    value: originalWindow,
    configurable: true,
    writable: true,
  });
});

describe('QA Resilience — Offline, OCR Error Handling & Storage', () => {
  it('fails fast with clear offline message when navigator.onLine is false', async () => {
    mockNavigatorOnline(false);
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    await expect(ocrService.extractTextFromPage(VALID_PNG_DATA_URL, 1)).rejects.toThrow(
      /offline/i
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('does not retry non-retryable HTTP 400 or 503 OCR responses', async () => {
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: false,
      status: 503,
      json: async () => ({ error: 'Layanan AI OCR belum dikonfigurasi di server.' }),
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    await expect(ocrService.extractTextFromPage(VALID_PNG_DATA_URL, 1)).rejects.toThrow(
      /belum dikonfigurasi/i
    );
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    fetchSpy.mockClear();
    fetchSpy.mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({ error: 'Format gambar tidak didukung.' }),
    });

    await expect(ocrService.extractTextFromPage(VALID_PNG_DATA_URL, 1)).rejects.toThrow(
      /tidak didukung/i
    );
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('rejects malformed image data URLs before calling the network', async () => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    await expect(ocrService.extractTextFromPage('not-a-valid-image', 1)).rejects.toThrow(
      /tidak valid/i
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('translates IndexedDB QuotaExceededError into actionable guidance', () => {
    const quotaErr = new Error('The quota has been exceeded.');
    quotaErr.name = 'QuotaExceededError';

    const message = formatStorageError(quotaErr);
    expect(message).toMatch(/hampir penuh/i);
    expect(message).toMatch(/Sampah|Backup JSON/i);
  });

  it('switches OpenCV loader immediately to offline Canvas-CV fallback when offline', async () => {
    mockNavigatorOnline(false);
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      headers: new Headers(),
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const cv = await loadOpenCV();
    expect(cv).toBeNull();
    expect(getOpenCVStatus()).toBe('fallback');
    expect(getOpenCVSource()).toBe('canvas-fallback');
  });

  it('preserves rawOcrText and originalImage non-destructively when OCR text is edited', () => {
    const now = Date.now();
    const doc: ScannedDocument = {
      id: 'doc_test_1',
      name: 'Nota Belanja',
      category: 'Receipt',
      folderId: null,
      tags: [],
      isFavorite: false,
      isTrashed: false,
      createdAt: now,
      updatedAt: now,
      pageCount: 1,
      fileSizeBytes: 0,
      ocrStatus: 'Completed',
      ocrText: 'Total: Rp 150.000 (Sudah dikoreksi pengguna)',
      rawOcrText: 'TotaI: Rp 150.000',
      pages: [
        {
          id: 'page_1',
          order: 0,
          originalImage: VALID_PNG_DATA_URL,
          processedImage: VALID_PNG_DATA_URL,
          thumbnailImage: VALID_PNG_DATA_URL,
          width: 800,
          height: 1200,
          settings: {
            corners: DEFAULT_CORNERS,
            applyPerspective: true,
            rotation: 0,
            fineRotation: 0,
            flipHorizontal: false,
            filter: 'magic',
            adjustments: DEFAULT_ADJUSTMENTS,
          },
          createdAt: now,
          updatedAt: now,
        },
      ],
      pdfMetadata: {
        pageSize: 'a4',
        orientation: 'auto',
        quality: 0.88,
      },
    };

    const normalized = normalizeDocumentRecord(doc);
    expect(normalized.ocrText).toBe('Total: Rp 150.000 (Sudah dikoreksi pengguna)');
    expect(normalized.rawOcrText).toBe('TotaI: Rp 150.000');
    expect(normalized.pages[0].originalImage).toBe(VALID_PNG_DATA_URL);
  });
});
