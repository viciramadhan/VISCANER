import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  checkMlKitOcrAvailability,
  MlKitOcrCancelledError,
  recognizeTextWithMlKit,
  structureRawOcrBlocksToPageResult,
  type MlKitOcrBridgeDependencies,
  type MlKitTextRecognitionPluginInterface,
} from '../services/mlKitOcrBridge';
import {
  isOcrCancelledError,
  OcrCancelledError,
  ocrService,
  resolveHybridOcrStrategy,
} from '../services/ocrService';
import { normalizeDocumentRecord } from '../services/dbService';
import {
  DEFAULT_ADJUSTMENTS,
  DEFAULT_CORNERS,
  SCAN_MODE_OPTIONS,
  type DocumentPage,
  type OcrTextBlock,
  type PageOcrResult,
  type ScannedDocument,
} from '../types/document';
import { TOOL_WORKSPACE_META } from '../components/ToolWorkspaceView';

const SAMPLE_JPEG_DATA_URL = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA==';

function createAndroidDeps(
  pluginOverrides: Partial<MlKitTextRecognitionPluginInterface> = {},
  options?: {
    writeTempImageFn?: MlKitOcrBridgeDependencies['writeTempImageFn'];
    isNativeAndroid?: boolean;
    isPluginAvailable?: boolean;
  }
): MlKitOcrBridgeDependencies {
  const plugin: MlKitTextRecognitionPluginInterface = {
    isAvailable: vi.fn(async () => ({
      available: true,
      bundledOffline: true,
      script: 'latin' as const,
      engine: 'mlkit-text-recognition' as const,
      reason: 'ready',
    })),
    recognizeText: vi.fn(async () => ({
      status: 'ok' as const,
      engine: 'mlkit-text-recognition',
      bundledOffline: true,
      rawText: 'Halo VISCANER',
      structuredText: 'Halo VISCANER',
      extractedText: 'Halo VISCANER',
      structuredContent: {
        headings: [],
        keyFields: [],
        tables: [],
        smartFields: {},
      },
      documentType: 'Other',
      ocrStatus: 'Completed' as const,
      confidence: 'High' as const,
      confidenceScore: 0.94,
      confidenceNote: 'ML Kit Lokal (Offline): pembacaan tajam.',
      detectedLanguage: 'Indonesia / Inggris',
      blocks: [
        {
          text: 'Halo VISCANER',
          boundingBox: { left: 40, top: 40, right: 360, bottom: 72 },
          lines: [
            {
              text: 'Halo VISCANER',
              boundingBox: { left: 40, top: 40, right: 360, bottom: 72 },
              confidence: 0.94,
              language: 'id',
            },
          ],
        },
      ],
    })),
    cancelRecognition: vi.fn(async () => ({ cancelled: true })),
    ...pluginOverrides,
  };

  return {
    isNativeAndroidFn: () => options?.isNativeAndroid ?? true,
    isPluginAvailableFn: () => options?.isPluginAvailable ?? true,
    plugin,
    writeTempImageFn: options?.writeTempImageFn,
  };
}

describe('WP-03 — Native ML Kit Text Recognition & Hybrid OCR Engine', () => {
  const originalNavigatorOnLine = Object.getOwnPropertyDescriptor(navigator, 'onLine');
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      get: () => true,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    globalThis.fetch = originalFetch;
    if (originalNavigatorOnLine) {
      Object.defineProperty(navigator, 'onLine', originalNavigatorOnLine);
    }
  });

  // Scenario 1: Single-page OCR with temp fileUri transfer & deterministic cleanup
  it('1. Single-page OCR transfers image via temp fileUri (not giant Base64) and cleans up temp file', async () => {
    const cleanupSpy = vi.fn(async () => undefined);
    const writeTempSpy = vi.fn(async () => ({
      fileUri: 'file:///data/user/0/com.viciramadhan.viscaner/cache/viscaner_ocr_tmp/page1.jpg',
      cleanup: cleanupSpy,
    }));
    const recognizeSpy = vi.fn<MlKitTextRecognitionPluginInterface['recognizeText']>(async () => ({
      status: 'ok' as const,
      rawText: 'SURAT KETERANGAN KERJA\nNama: Budi Santoso',
      structuredText: 'SURAT KETERANGAN KERJA\n\nNama: Budi Santoso',
      structuredContent: {
        headings: ['SURAT KETERANGAN KERJA'],
        keyFields: [{ label: 'Nama', value: 'Budi Santoso' }],
        tables: [],
        smartFields: { name: 'Budi Santoso' },
      },
      documentType: 'Letter',
      ocrStatus: 'Completed' as const,
      confidence: 'High' as const,
      confidenceScore: 0.96,
      blocks: [],
    }));

    const deps = createAndroidDeps(
      { recognizeText: recognizeSpy },
      { writeTempImageFn: writeTempSpy }
    );

    const res = await ocrService.extractTextFromPage(SAMPLE_JPEG_DATA_URL, 1, {
      engine: 'local-mlkit',
      mlKitDeps: deps,
    });

    expect(writeTempSpy).toHaveBeenCalledTimes(1);
    expect(recognizeSpy).toHaveBeenCalledTimes(1);
    const passedArgs = recognizeSpy.mock.calls[0]?.[0];
    expect(passedArgs?.fileUri).toContain('viscaner_ocr_tmp/page1.jpg');
    expect(passedArgs?.base64Image).toBeUndefined();
    expect(cleanupSpy).toHaveBeenCalledTimes(1);

    expect(res.engineUsed).toBe('mlkit-local');
    expect(res.isOfflineResult).toBe(true);
    expect(res.ocrStatus).toBe('Completed');
    expect(res.confidence).toBe('High');
    expect(res.rawText).toContain('Budi Santoso');
    expect(res.structuredContent.smartFields?.name).toBe('Budi Santoso');
  });

  // Scenario 2: Multi-page OCR sequential processing + mid-flight cancellation
  it('2. Multi-page OCR processes pages sequentially with progress and supports mid-flight cancellation', async () => {
    const progressEvents: Array<{ idx: number; total: number; stage: string }> = [];
    const recognizeSpy = vi.fn(async (opts: { pageNumber?: number }) => ({
      status: 'ok' as const,
      rawText: `Halaman ${opts.pageNumber} berhasil dipindai.`,
      structuredText: `Halaman ${opts.pageNumber} berhasil dipindai.`,
      structuredContent: { headings: [], keyFields: [], tables: [], smartFields: {} },
      documentType: 'Other',
      ocrStatus: 'Completed' as const,
      confidence: 'High' as const,
      confidenceScore: 0.91,
      blocks: [],
    }));

    const deps = createAndroidDeps({ recognizeText: recognizeSpy });
    const pages = [SAMPLE_JPEG_DATA_URL, SAMPLE_JPEG_DATA_URL, SAMPLE_JPEG_DATA_URL];

    const results = await ocrService.extractTextFromPages(pages, {
      engine: 'local-mlkit',
      mlKitDeps: deps,
      onPageProgress: (idx, total, stage) => progressEvents.push({ idx, total, stage }),
    });

    expect(results).toHaveLength(3);
    expect(results[0].rawText).toContain('Halaman 1');
    expect(results[1].rawText).toContain('Halaman 2');
    expect(results[2].rawText).toContain('Halaman 3');
    expect(progressEvents.map((e) => e.idx)).toEqual([0, 1, 2]);
    expect(progressEvents.every((e) => e.total === 3)).toBe(true);

    // Mid-flight cancellation on page 2 triggers OcrCancelledError and native cancelRecognition
    const controller = new AbortController();
    const cancelSpy = vi.fn(async () => ({ cancelled: true }));
    const slowDeps = createAndroidDeps({
      cancelRecognition: cancelSpy,
      recognizeText: vi.fn(async (opts: { pageNumber?: number }) => {
        if (opts.pageNumber === 2) {
          controller.abort();
          return { status: 'cancelled' as const, message: 'Dibatalkan' };
        }
        return {
          status: 'ok' as const,
          rawText: 'Halaman 1 OK',
          structuredText: 'Halaman 1 OK',
          structuredContent: { headings: [], keyFields: [], tables: [], smartFields: {} },
          documentType: 'Other',
          ocrStatus: 'Completed' as const,
          confidence: 'High' as const,
          blocks: [],
        };
      }),
    });

    let caught: unknown;
    try {
      await ocrService.extractTextFromPages(pages, {
        engine: 'local-mlkit',
        mlKitDeps: slowDeps,
        signal: controller.signal,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(OcrCancelledError);
    expect(isOcrCancelledError(caught)).toBe(true);
    expect(isOcrCancelledError(new MlKitOcrCancelledError())).toBe(true);
    expect(cancelSpy).toHaveBeenCalled();
  });

  // Scenario 3: Empty OCR result does NOT hallucinate text
  it('3. Empty document returns blank text with Partially Readable / Low confidence and zero hallucination', async () => {
    const structured = structureRawOcrBlocksToPageResult([]);
    expect(structured.rawText).toBe('');
    expect(structured.structuredText).toBe('');
    expect(structured.extractedText).toBe('');
    expect(structured.ocrStatus).toBe('Partially Readable');
    expect(structured.confidence).toBe('Low');
    expect(structured.confidenceScore).toBe(0);
    expect(structured.engineUsed).toBe('mlkit-local');
    expect(structured.isOfflineResult).toBe(true);

    const deps = createAndroidDeps({
      recognizeText: vi.fn(async () => ({
        status: 'ok' as const,
        rawText: '',
        structuredText: '',
        structuredContent: { headings: [], keyFields: [], tables: [], smartFields: {} },
        documentType: 'Other',
        ocrStatus: 'Partially Readable' as const,
        confidence: 'Low' as const,
        confidenceScore: 0,
        blocks: [],
      })),
    });

    const nativeEmpty = await recognizeTextWithMlKit(SAMPLE_JPEG_DATA_URL, { pageNumber: 1 }, deps);
    expect(nativeEmpty.rawText).toBe('');
    expect(nativeEmpty.ocrStatus).toBe('Partially Readable');
    expect(nativeEmpty.confidence).toBe('Low');
  });

  // Scenario 4: Corrupted / invalid image fails gracefully without crashing
  it('4. Corrupted image or invalid data URL throws a clean descriptive error without crashing', async () => {
    const deps = createAndroidDeps();

    await expect(
      recognizeTextWithMlKit('not-a-valid-image-data-url', { pageNumber: 1 }, deps)
    ).rejects.toThrow(/rusak|tidak valid/i);

    const cleanupSpy = vi.fn(async () => undefined);
    const decodeErrDeps = createAndroidDeps(
      {
        recognizeText: vi.fn(async () => ({
          status: 'error' as const,
          message: 'Gambar tidak dapat didekode (korup atau kosong).',
        })),
      },
      {
        writeTempImageFn: vi.fn(async () => ({
          fileUri: 'file:///cache/corrupt.jpg',
          cleanup: cleanupSpy,
        })),
      }
    );

    await expect(
      ocrService.extractTextFromPage(SAMPLE_JPEG_DATA_URL, 1, {
        engine: 'local-mlkit',
        mlKitDeps: decodeErrDeps,
      })
    ).rejects.toThrow(/didekode|korup/i);

    // Even when native decode fails, temp file cleanup must execute in finally
    expect(cleanupSpy).toHaveBeenCalledTimes(1);
  });

  // Scenario 5: Small text & reading order preservation + paragraph breaks
  it('5. Small-height text blocks out of order are sorted top-to-bottom, left-to-right with paragraph breaks', () => {
    const blocks: OcrTextBlock[] = [
      {
        text: 'Paragraf kedua berisi ketentuan tambahan.',
        boundingBox: { left: 50, top: 240, right: 620, bottom: 252 },
        lines: [
          {
            text: 'Paragraf kedua berisi ketentuan tambahan.',
            boundingBox: { left: 50, top: 240, right: 620, bottom: 252 },
            confidence: 0.89,
          },
        ],
      },
      {
        text: 'bagian kanan baris pertama.',
        boundingBox: { left: 310, top: 100, right: 560, bottom: 112 },
        lines: [
          {
            text: 'bagian kanan baris pertama.',
            boundingBox: { left: 310, top: 100, right: 560, bottom: 112 },
            confidence: 0.92,
          },
        ],
      },
      {
        text: 'Baris teks kecil kiri',
        boundingBox: { left: 50, top: 101, right: 295, bottom: 113 },
        lines: [
          {
            text: 'Baris teks kecil kiri',
            boundingBox: { left: 50, top: 101, right: 295, bottom: 113 },
            confidence: 0.93,
          },
        ],
      },
      {
        text: 'Lanjutan baris kedua paragraf pertama.',
        boundingBox: { left: 50, top: 118, right: 480, bottom: 130 },
        lines: [
          {
            text: 'Lanjutan baris kedua paragraf pertama.',
            boundingBox: { left: 50, top: 118, right: 480, bottom: 130 },
            confidence: 0.91,
          },
        ],
      },
    ];

    const res = structureRawOcrBlocksToPageResult(blocks, 1000, 1400);
    const firstIdx = res.structuredText.indexOf('Baris teks kecil kiri');
    const rightIdx = res.structuredText.indexOf('bagian kanan baris pertama.');
    const secondLineIdx = res.structuredText.indexOf('Lanjutan baris kedua paragraf pertama.');
    const para2Idx = res.structuredText.indexOf('Paragraf kedua berisi ketentuan tambahan.');

    expect(firstIdx).toBeGreaterThanOrEqual(0);
    expect(rightIdx).toBeGreaterThan(firstIdx);
    expect(secondLineIdx).toBeGreaterThan(rightIdx);
    expect(para2Idx).toBeGreaterThan(secondLineIdx);
    // Paragraph break preserved between y=130 and y=240
    expect(res.structuredText).toContain('\n\nParagraf kedua berisi ketentuan tambahan.');
  });

  // Scenario 6: Numbers, dates, IDs, and nominals preserved verbatim
  it('6. Numbers, dates, invoice IDs, and Rupiah nominals are preserved verbatim without mutation', () => {
    const blocks: OcrTextBlock[] = [
      {
        text: 'INVOICE PENJUALAN',
        boundingBox: { left: 320, top: 40, right: 680, bottom: 78 },
        lines: [{ text: 'INVOICE PENJUALAN', boundingBox: { left: 320, top: 40, right: 680, bottom: 78 }, confidence: 0.97 }],
      },
      {
        text: 'No. Invoice: INV-2026-0891',
        boundingBox: { left: 50, top: 110, right: 440, bottom: 134 },
        lines: [{ text: 'No. Invoice: INV-2026-0891', boundingBox: { left: 50, top: 110, right: 440, bottom: 134 }, confidence: 0.96 }],
      },
      {
        text: 'Tanggal: 07 Desember 2026',
        boundingBox: { left: 50, top: 145, right: 420, bottom: 169 },
        lines: [{ text: 'Tanggal: 07 Desember 2026', boundingBox: { left: 50, top: 145, right: 420, bottom: 169 }, confidence: 0.95 }],
      },
      {
        text: 'Total Bayar: Rp 1.250.000',
        boundingBox: { left: 50, top: 210, right: 460, bottom: 236 },
        lines: [{ text: 'Total Bayar: Rp 1.250.000', boundingBox: { left: 50, top: 210, right: 460, bottom: 236 }, confidence: 0.98 }],
      },
    ];

    const res = structureRawOcrBlocksToPageResult(blocks, 1000, 1400);
    expect(res.documentType).toBe('Invoice');
    expect(res.rawText).toContain('INV-2026-0891');
    expect(res.rawText).toContain('07 Desember 2026');
    expect(res.rawText).toContain('Rp 1.250.000');
    expect(res.structuredContent.smartFields?.documentNumber).toBe('INV-2026-0891');
    expect(res.structuredContent.smartFields?.date).toBe('07 Desember 2026');
    expect(res.structuredContent.smartFields?.total).toBe('Rp 1.250.000');
    expect(res.structuredContent.smartFields?.amount).toBe('Rp 1.250.000');
  });

  // Scenario 7: Multi-column tables reconstructed accurately
  it('7. Multi-column invoice/report table reconstructs aligned rows and columns', () => {
    const blocks: OcrTextBlock[] = [
      {
        text: 'Header Tabel',
        boundingBox: { left: 50, top: 120, right: 920, bottom: 144 },
        lines: [
          { text: 'Item', boundingBox: { left: 50, top: 120, right: 180, bottom: 144 }, confidence: 0.95 },
          { text: 'Qty', boundingBox: { left: 460, top: 120, right: 520, bottom: 144 }, confidence: 0.95 },
          { text: 'Harga', boundingBox: { left: 740, top: 120, right: 920, bottom: 144 }, confidence: 0.96 },
        ],
      },
      {
        text: 'Row 1',
        boundingBox: { left: 50, top: 165, right: 920, bottom: 189 },
        lines: [
          { text: 'Kertas A4 80gr', boundingBox: { left: 50, top: 165, right: 270, bottom: 189 }, confidence: 0.94 },
          { text: '5 Rim', boundingBox: { left: 460, top: 165, right: 540, bottom: 189 }, confidence: 0.94 },
          { text: 'Rp 275.000', boundingBox: { left: 740, top: 165, right: 920, bottom: 189 }, confidence: 0.97 },
        ],
      },
      {
        text: 'Row 2',
        boundingBox: { left: 50, top: 210, right: 920, bottom: 234 },
        lines: [
          { text: 'Tinta Printer Hitam', boundingBox: { left: 50, top: 210, right: 310, bottom: 234 }, confidence: 0.93 },
          { text: '2 Botol', boundingBox: { left: 460, top: 210, right: 560, bottom: 234 }, confidence: 0.93 },
          { text: 'Rp 180.000', boundingBox: { left: 740, top: 210, right: 920, bottom: 234 }, confidence: 0.96 },
        ],
      },
    ];

    const res = structureRawOcrBlocksToPageResult(blocks, 1000, 1400);
    expect(res.structuredContent.tables.length).toBeGreaterThanOrEqual(1);
    const table = res.structuredContent.tables[0];
    expect(table.rows).toHaveLength(3);
    expect(table.rows[0]).toEqual(['Item', 'Qty', 'Harga']);
    expect(table.rows[1]).toEqual(['Kertas A4 80gr', '5 Rim', 'Rp 275.000']);
    expect(table.rows[2]).toEqual(['Tinta Printer Hitam', '2 Botol', 'Rp 180.000']);
  });

  // Scenario 8: Official document with signature & stamp preserves body, company, and signature block
  it('8. Official letter with signature and stamp keeps letter body, company name, and signature intact', () => {
    const blocks: OcrTextBlock[] = [
      {
        text: 'PT NUSANTARA LOGISTIK MANDIRI',
        boundingBox: { left: 200, top: 40, right: 800, bottom: 74 },
        lines: [{ text: 'PT NUSANTARA LOGISTIK MANDIRI', boundingBox: { left: 200, top: 40, right: 800, bottom: 74 }, confidence: 0.95 }],
      },
      {
        text: 'SURAT TUGAS RESMI',
        boundingBox: { left: 320, top: 100, right: 680, bottom: 128 },
        lines: [{ text: 'SURAT TUGAS RESMI', boundingBox: { left: 320, top: 100, right: 680, bottom: 128 }, confidence: 0.96 }],
      },
      {
        text: 'Dengan hormat, menugaskan pengiriman dokumen operasional.',
        boundingBox: { left: 60, top: 180, right: 860, bottom: 204 },
        lines: [{ text: 'Dengan hormat, menugaskan pengiriman dokumen operasional.', boundingBox: { left: 60, top: 180, right: 860, bottom: 204 }, confidence: 0.92 }],
      },
      {
        text: 'Mengetahui,',
        boundingBox: { left: 640, top: 340, right: 820, bottom: 364 },
        lines: [{ text: 'Mengetahui,', boundingBox: { left: 640, top: 340, right: 820, bottom: 364 }, confidence: 0.9 }],
      },
      {
        text: '[STEMPEL LUNAS]',
        boundingBox: { left: 590, top: 380, right: 850, bottom: 406 },
        lines: [{ text: '[STEMPEL LUNAS]', boundingBox: { left: 590, top: 380, right: 850, bottom: 406 }, confidence: 0.72 }],
      },
      {
        text: 'Ir. Hendra Wijaya',
        boundingBox: { left: 630, top: 430, right: 860, bottom: 454 },
        lines: [{ text: 'Ir. Hendra Wijaya', boundingBox: { left: 630, top: 430, right: 860, bottom: 454 }, confidence: 0.91 }],
      },
    ];

    const res = structureRawOcrBlocksToPageResult(blocks, 1000, 1400);
    expect(res.documentType).toBe('Letter');
    expect(res.structuredContent.smartFields?.companyName).toContain('PT NUSANTARA LOGISTIK MANDIRI');
    expect(res.rawText).toContain('Dengan hormat');
    expect(res.rawText).toContain('Mengetahui,');
    expect(res.rawText).toContain('Ir. Hendra Wijaya');
  });

  // Scenario 9: Offline mode uses ML Kit local with ZERO network calls
  it('9. Offline mode executes ML Kit local directly with zero fetch calls to backend', async () => {
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      get: () => false,
    });
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const strategy = resolveHybridOcrStrategy({
      preference: 'auto',
      mlKitAvailable: true,
      isOnline: false,
    });
    expect(strategy.primary).toBe('mlkit-local');
    expect(strategy.fallback).toBeNull();

    const deps = createAndroidDeps();
    const res = await ocrService.extractTextFromPage(SAMPLE_JPEG_DATA_URL, 1, {
      engine: 'auto',
      mlKitDeps: deps,
    });

    expect(res.engineUsed).toBe('mlkit-local');
    expect(res.isOfflineResult).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Availability helper safely returns false on web without throwing
    const webAvail = await checkMlKitOcrAvailability({
      isNativeAndroidFn: () => false,
      isPluginAvailableFn: () => false,
    });
    expect(webAvail.available).toBe(false);
  });

  // Scenario 10: Gemini fallback when ML Kit fails online + local OCR preserved if Gemini enhancement fails
  it('10. Online auto mode falls back to Gemini when ML Kit fails, and Gemini enhancement preserves local OCR on failure', async () => {
    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/ocr')) {
        return new Response(
          JSON.stringify({
            rawText: 'Hasil Fallback Gemini OCR',
            structuredText: 'Hasil Fallback Gemini OCR',
            extractedText: 'Hasil Fallback Gemini OCR',
            structuredContent: { headings: [], keyFields: [], tables: [], smartFields: {} },
            documentType: 'Other',
            ocrStatus: 'Completed',
            confidence: 'High',
            confidenceNote: 'Gemini AI OCR selesai.',
            detectedLanguage: 'Indonesia',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({ error: 'Gemini AI sedang sibuk (503).' }),
        { status: 503, headers: { 'Content-Type': 'application/json' } }
      );
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    // 10a. ML Kit fails online -> automatic Gemini fallback in 'auto' mode
    const failingMlDeps = createAndroidDeps({
      recognizeText: vi.fn(async () => ({
        status: 'error' as const,
        message: 'Simulated ML Kit failure',
      })),
    });

    const fallbackRes = await ocrService.extractTextFromPage(SAMPLE_JPEG_DATA_URL, 1, {
      engine: 'auto',
      allowGeminiFallback: true,
      mlKitDeps: failingMlDeps,
    });

    expect(fallbackRes.engineUsed).toBe('gemini-ai');
    expect(fallbackRes.isOfflineResult).toBe(false);
    expect(fallbackRes.rawText).toBe('Hasil Fallback Gemini OCR');
    expect(fallbackRes.confidenceNote).toContain('Fallback Gemini AI');

    // 10b. enhanceLocalOcrWithGemini fails (503) -> original local ML Kit OCR result preserved 100% intact
    const localResult: PageOcrResult = {
      rawText: 'Kuitansi Resmi Rp 500.000',
      structuredText: 'Kuitansi Resmi Rp 500.000',
      extractedText: 'Kuitansi Resmi Rp 500.000',
      structuredContent: { headings: ['Kuitansi Resmi'], keyFields: [], tables: [], smartFields: { amount: 'Rp 500.000' } },
      documentType: 'Receipt',
      ocrStatus: 'Completed',
      confidence: 'High',
      confidenceScore: 0.93,
      confidenceNote: 'ML Kit Lokal (Offline)',
      detectedLanguage: 'Indonesia',
      engineUsed: 'mlkit-local',
      isOfflineResult: true,
      processedAt: Date.now(),
    };

    const enhanceFailed = await ocrService.enhanceLocalOcrWithGemini(localResult);
    expect(enhanceFailed.enhanced).toBe(false);
    expect(enhanceFailed.result).toEqual(localResult);
    expect(enhanceFailed.result.rawText).toBe('Kuitansi Resmi Rp 500.000');
    expect(enhanceFailed.result.engineUsed).toBe('mlkit-local');
    expect(enhanceFailed.fallbackReason).toBeTruthy();

    // 10c. enhanceLocalOcrWithGemini succeeds -> merges structuredText while preserving original rawText
    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({ cleanedText: 'KUITANSI RESMI\nTotal: Rp 500.000' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    ) as unknown as typeof fetch;

    const enhanceOk = await ocrService.enhanceLocalOcrWithGemini(localResult);
    expect(enhanceOk.enhanced).toBe(true);
    expect(enhanceOk.result.engineUsed).toBe('mlkit+gemini');
    expect(enhanceOk.result.rawText).toBe('Kuitansi Resmi Rp 500.000');
    expect(enhanceOk.result.structuredText).toContain('KUITANSI RESMI');
  });

  // Scenario 11: IndexedDB DocumentPage backward compatibility without mutating images
  it('11. Attaching WP-03 PageOcrResult preserves originalImage/processedImage and backward compatibility with IndexedDB records', () => {
    const originalImg = 'data:image/jpeg;base64,ORIGINAL_BYTES_UNCHANGED';
    const processedImg = 'data:image/jpeg;base64,PROCESSED_BYTES_UNCHANGED';

    const legacyPage: DocumentPage = {
      id: 'page_legacy_1',
      order: 0,
      originalImage: originalImg,
      processedImage: processedImg,
      thumbnailImage: processedImg,
      width: 1200,
      height: 1600,
      settings: {
        corners: DEFAULT_CORNERS,
        applyPerspective: true,
        rotation: 0,
        fineRotation: 0,
        filter: 'magic',
        flipHorizontal: false,
        adjustments: DEFAULT_ADJUSTMENTS,
      },
      ocr: {
        rawText: 'Legacy Gemini OCR',
        structuredText: 'Legacy Gemini OCR',
        extractedText: 'Legacy Gemini OCR',
        structuredContent: { headings: [], keyFields: [], tables: [], smartFields: {} },
        documentType: 'Other',
        ocrStatus: 'Completed',
        confidence: 'High',
        confidenceNote: 'Legacy',
        detectedLanguage: 'Indonesia',
        processedAt: 1700000000000,
      },
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
    };

    const wp03Page: DocumentPage = {
      ...legacyPage,
      id: 'page_wp03_2',
      order: 1,
      ocr: {
        rawText: 'WP-03 ML Kit Lokal OCR',
        structuredText: 'WP-03 ML Kit Lokal OCR',
        extractedText: 'WP-03 ML Kit Lokal OCR',
        structuredContent: { headings: [], keyFields: [], tables: [], smartFields: {} },
        documentType: 'Invoice',
        ocrStatus: 'Completed',
        confidence: 'High',
        confidenceScore: 0.95,
        confidenceNote: 'ML Kit Lokal (Offline)',
        detectedLanguage: 'Indonesia / Inggris',
        engineUsed: 'mlkit-local',
        isOfflineResult: true,
        blocks: [
          {
            text: 'WP-03 ML Kit Lokal OCR',
            boundingBox: { left: 10, top: 10, right: 300, bottom: 40 },
            lines: [
              {
                text: 'WP-03 ML Kit Lokal OCR',
                boundingBox: { left: 10, top: 10, right: 300, bottom: 40 },
                confidence: 0.95,
              },
            ],
          },
        ],
        processedAt: Date.now(),
      },
    };

    const doc: ScannedDocument = {
      id: 'doc_wp03_test',
      name: 'Dokumen Uji WP03',
      category: 'Invoice',
      folderId: null,
      tags: ['wp03'],
      isFavorite: false,
      isTrashed: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      pageCount: 2,
      pages: [legacyPage, wp03Page],
      ocrText: 'Legacy Gemini OCR\n\nWP-03 ML Kit Lokal OCR',
      ocrStatus: 'Completed',
      fileSizeBytes: 0,
      pdfMetadata: {
        pageSize: 'a4',
        orientation: 'auto',
        quality: 0.88,
        qualityPreset: 'standard',
        marginMode: 'compact',
        includePageNumbers: false,
        includeDateMetadata: true,
      },
    };

    const normalized = normalizeDocumentRecord(JSON.parse(JSON.stringify(doc)) as ScannedDocument);
    expect(normalized.pages).toHaveLength(2);
    expect(normalized.pages[0].originalImage).toBe(originalImg);
    expect(normalized.pages[0].processedImage).toBe(processedImg);
    expect(normalized.pages[0].ocr?.rawText).toBe('Legacy Gemini OCR');
    expect(normalized.pages[1].originalImage).toBe(originalImg);
    expect(normalized.pages[1].processedImage).toBe(processedImg);
    expect(normalized.pages[1].ocr?.engineUsed).toBe('mlkit-local');
    expect(normalized.pages[1].ocr?.isOfflineResult).toBe(true);
    expect(normalized.pages[1].ocr?.confidenceScore).toBe(0.95);
    expect(normalized.pages[1].ocr?.blocks).toHaveLength(1);
  });

  // Scenario 12: Regression check for native Android config, plugins, 6 scan modes, and 20 Pro Tools
  it('12. Preserves WP-01/WP-02 native config, registers MlKitTextRecognitionPlugin, and keeps all 6 scan modes & 20 tools intact', () => {
    const root = process.cwd();
    const varsGradle = fs.readFileSync(path.join(root, 'android/variables.gradle'), 'utf8');
    const appGradle = fs.readFileSync(path.join(root, 'android/app/build.gradle'), 'utf8');
    const mainActivity = fs.readFileSync(
      path.join(root, 'android/app/src/main/java/com/viciramadhan/viscaner/MainActivity.java'),
      'utf8'
    );

    expect(varsGradle).toContain("mlKitTextRecognitionVersion = '16.0.1'");
    expect(appGradle).toContain('com.google.mlkit:text-recognition:$mlKitTextRecognitionVersion');
    // Ensure WP-02 & CameraX dependencies remain intact
    expect(appGradle).toContain('com.google.android.gms:play-services-mlkit-document-scanner');
    expect(appGradle).toContain('androidx.camera:camera-core');
    // Ensure no unnecessary non-Latin ML Kit models were added
    expect(appGradle).not.toContain('text-recognition-chinese');
    expect(appGradle).not.toContain('text-recognition-japanese');
    expect(appGradle).not.toContain('text-recognition-korean');
    expect(appGradle).not.toContain('text-recognition-devanagari');

    // MainActivity registers all 6 native Capacitor plugins
    expect(mainActivity).toContain('registerPlugin(CameraXScannerPlugin.class)');
    expect(mainActivity).toContain('registerPlugin(MlKitDocumentScannerPlugin.class)');
    expect(mainActivity).toContain('registerPlugin(MlKitTextRecognitionPlugin.class)');
    expect(mainActivity).toContain('registerPlugin(OnnxDocumentRestorationPlugin.class)');
    expect(mainActivity).toContain('registerPlugin(PhotoPickerPlugin.class)');
    expect(mainActivity).toContain('registerPlugin(PlayIntegrityPlugin.class)');

    // Kotlin source & JVM JUnit test exist
    expect(
      fs.existsSync(
        path.join(root, 'android/app/src/main/java/com/viciramadhan/viscaner/ocr/MlKitTextRecognitionPlugin.kt')
      )
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(root, 'android/app/src/main/java/com/viciramadhan/viscaner/ocr/OcrLayoutEngine.kt')
      )
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(root, 'android/app/src/test/java/com/viciramadhan/viscaner/ocr/OcrLayoutEngineTest.kt')
      )
    ).toBe(true);

    // Existing scan modes and Pro Tools unchanged
    expect(SCAN_MODE_OPTIONS).toHaveLength(6);
    expect(Object.keys(TOOL_WORKSPACE_META).length).toBeGreaterThanOrEqual(20);
  });

  // Scenario 13 (WP-03.8 Gate): Online Auto mode uses ML Kit primary with ZERO Gemini calls when ML Kit succeeds
  it('13. Online Auto mode runs ML Kit as primary engine and never calls Gemini unless fallback is triggered', async () => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const strategy = resolveHybridOcrStrategy({
      preference: 'auto',
      mlKitAvailable: true,
      isOnline: true,
    });
    expect(strategy.primary).toBe('mlkit-local');
    expect(strategy.fallback).toBe('gemini-ai');

    const deps = createAndroidDeps();
    const res = await ocrService.extractTextFromPage(SAMPLE_JPEG_DATA_URL, 1, {
      engine: 'auto',
      mlKitDeps: deps,
    });

    expect(res.engineUsed).toBe('mlkit-local');
    expect(res.isOfflineResult).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  // Scenario 14 (WP-03.8 Gate): Multi-page preserves strict page order & cancellation returns no partial final result
  it('14. Multi-page OCR preserves exact page order and cancellation prevents committing partial results', async () => {
    const recognizeSpy = vi.fn<MlKitTextRecognitionPluginInterface['recognizeText']>(async (opts) => {
      const pageNum = opts.pageNumber ?? 1;
      await new Promise((r) => setTimeout(r, pageNum === 1 ? 15 : 5));
      return {
        status: 'ok' as const,
        rawText: `ISI_HALAMAN_${pageNum}`,
        structuredText: `ISI_HALAMAN_${pageNum}`,
        structuredContent: { headings: [], keyFields: [], tables: [], smartFields: {} },
        documentType: 'Other',
        ocrStatus: 'Completed' as const,
        confidence: 'High' as const,
        blocks: [],
      };
    });

    const ordered = await ocrService.extractTextFromPages(
      [SAMPLE_JPEG_DATA_URL, SAMPLE_JPEG_DATA_URL, SAMPLE_JPEG_DATA_URL],
      { engine: 'local-mlkit', mlKitDeps: createAndroidDeps({ recognizeText: recognizeSpy }) }
    );
    expect(ordered.map((r) => r.rawText)).toEqual([
      'ISI_HALAMAN_1',
      'ISI_HALAMAN_2',
      'ISI_HALAMAN_3',
    ]);

    // Cancel after page 1 completes before page 2 finishes -> promise MUST reject with OcrCancelledError (no partial array returned)
    const controller = new AbortController();
    let returnedValue: PageOcrResult[] | undefined;
    let thrownErr: unknown;
    const cancelMidDeps = createAndroidDeps({
      recognizeText: vi.fn(async (opts) => {
        if (opts.pageNumber === 2) {
          controller.abort();
        }
        return {
          status: 'ok' as const,
          rawText: `HAL_${opts.pageNumber}`,
          structuredText: `HAL_${opts.pageNumber}`,
          structuredContent: { headings: [], keyFields: [], tables: [], smartFields: {} },
          documentType: 'Other',
          ocrStatus: 'Completed' as const,
          confidence: 'High' as const,
          blocks: [],
        };
      }),
    });

    try {
      returnedValue = await ocrService.extractTextFromPages(
        [SAMPLE_JPEG_DATA_URL, SAMPLE_JPEG_DATA_URL, SAMPLE_JPEG_DATA_URL],
        { engine: 'local-mlkit', mlKitDeps: cancelMidDeps, signal: controller.signal }
      );
    } catch (err) {
      thrownErr = err;
    }

    expect(returnedValue).toBeUndefined();
    expect(isOcrCancelledError(thrownErr)).toBe(true);
  });

  // Scenario 15 (WP-03.8 Gate): Native Kotlin & UI security, lifecycle, bitmap safety, and Gemini consent audit
  it('15. Enforces native URI confinement, post-ML-Kit bitmap recycling, safe destroy, and explicit Gemini user consent', () => {
    const root = process.cwd();
    const kotlinPlugin = fs.readFileSync(
      path.join(root, 'android/app/src/main/java/com/viciramadhan/viscaner/ocr/MlKitTextRecognitionPlugin.kt'),
      'utf8'
    );
    const previewTsx = fs.readFileSync(
      path.join(root, 'src/components/DocumentPreviewView.tsx'),
      'utf8'
    );
    const editorTsx = fs.readFileSync(
      path.join(root, 'src/components/DocumentEditorView.tsx'),
      'utf8'
    );
    const workspaceTsx = fs.readFileSync(
      path.join(root, 'src/components/ToolWorkspaceView.tsx'),
      'utf8'
    );

    // 1. URI confinement: both content:// authority check and canonical file-root check present
    expect(kotlinPlugin).toContain('isAppOwnedContentUri');
    expect(kotlinPlugin).toContain('validateAppPrivateFile');
    expect(kotlinPlugin).toContain('canonicalFile');

    // 2. Bitmap recycled ONLY in finally AFTER Tasks.await(client.process(inputImage), ...)
    const awaitIdx = kotlinPlugin.indexOf('Tasks.await(');
    const finallyIdx = kotlinPlugin.indexOf('finally {', awaitIdx);
    const recycleIdx = kotlinPlugin.indexOf('bmp.recycle()', finallyIdx);
    expect(awaitIdx).toBeGreaterThan(0);
    expect(finallyIdx).toBeGreaterThan(awaitIdx);
    expect(recycleIdx).toBeGreaterThan(finallyIdx);

    // 3. Background thread + safe shutdown before recognizer.close() in handleOnDestroy
    expect(kotlinPlugin).toContain('Executors.newSingleThreadExecutor');
    const destroyIdx = kotlinPlugin.indexOf('override fun handleOnDestroy()');
    const shutdownIdx = kotlinPlugin.indexOf('ocrExecutor.shutdownNow()', destroyIdx);
    const closeIdx = kotlinPlugin.indexOf('recognizer?.close()', destroyIdx);
    expect(shutdownIdx).toBeGreaterThan(destroyIdx);
    expect(closeIdx).toBeGreaterThan(shutdownIdx);

    // 4. Explicit user consent confirmation before sending local ML Kit document to Gemini AI
    expect(previewTsx).toContain('geminiConsentOpen');
    expect(previewTsx).toContain('Setuju &amp; Analisis Gemini');

    // 5. Unmount & abort guards across all OCR UI surfaces
    expect(previewTsx).toContain('ocrAbortRef.current.abort()');
    expect(editorTsx).toContain('editorOcrAbortRef.current.abort()');
    expect(workspaceTsx).toContain('ocrWorkspaceAbortRef.current.abort()');
  });

  // Scenario 16 (WP-03.9 Regression): Exact reproduction of OcrLayoutEngineTest.kt:53 + stacked small-text & false-'no' guards
  it('16. Extracts exact Nomor/Nomor Surat without matching "Nomor"->"mor" or "November"/"Nominal"/"Teknologi", and separates stacked small text', () => {
    // Exact block geometry from OcrLayoutEngineTest.ordersBlocksAndPreservesParagraphBreaksAndSmallText
    const exactKotlinTestBlocks: OcrTextBlock[] = [
      {
        text: 'Paragraf kedua berisi keterangan rinci.',
        boundingBox: { left: 80, top: 320, right: 900, bottom: 352 },
        lines: [
          {
            text: 'Paragraf kedua berisi keterangan rinci.',
            boundingBox: { left: 80, top: 320, right: 900, bottom: 352 },
            confidence: 0.91,
            language: 'id',
          },
        ],
      },
      {
        text: 'SURAT KETERANGAN RESMI',
        boundingBox: { left: 240, top: 60, right: 760, bottom: 110 },
        lines: [
          {
            text: 'SURAT KETERANGAN RESMI',
            boundingBox: { left: 240, top: 60, right: 760, bottom: 110 },
            confidence: 0.96,
            language: 'id',
          },
        ],
      },
      {
        text: 'Nomor: 421/SK-HRD/XII/2026',
        boundingBox: { left: 80, top: 170, right: 540, bottom: 198 },
        lines: [
          {
            text: 'Nomor: 421/SK-HRD/XII/2026',
            boundingBox: { left: 80, top: 170, right: 540, bottom: 198 },
            confidence: 0.92,
            language: 'id',
          },
          {
            text: 'Tanggal: 07 Desember 2026',
            boundingBox: { left: 80, top: 206, right: 520, bottom: 234 },
            confidence: 0.9,
            language: 'id',
          },
        ],
      },
    ];

    const res = structureRawOcrBlocksToPageResult(exactKotlinTestBlocks, 1000, 1400);
    expect(res.ocrStatus).toBe('Completed');
    expect(res.confidence).toBe('High');
    expect(res.documentType).toBe('Letter');
    expect(res.structuredContent.headings).toContain('SURAT KETERANGAN RESMI');
    expect(res.structuredContent.smartFields?.documentNumber).toBe('421/SK-HRD/XII/2026');
    expect(res.structuredContent.smartFields?.date).toBe('07 Desember 2026');
    expect(res.structuredText).toContain('\n\nParagraf kedua');
    expect(res.rawText.startsWith('SURAT KETERANGAN RESMI')).toBe(true);

    // Additional regression: words containing/starting with "no" + closely stacked small text (h=12, gap=3px)
    const trickyBlocks: OcrTextBlock[] = [
      {
        text: 'mixed',
        boundingBox: { left: 60, top: 40, right: 860, bottom: 340 },
        lines: [
          { text: 'PT TEKNOLOGI NUSANTARA', boundingBox: { left: 180, top: 40, right: 820, bottom: 88 }, confidence: 0.95 },
          { text: 'Tanggal: 07 November 2026', boundingBox: { left: 80, top: 120, right: 520, bottom: 148 }, confidence: 0.94 },
          { text: 'Nominal: Rp 2.500.000', boundingBox: { left: 80, top: 156, right: 500, bottom: 184 }, confidence: 0.95 },
          { text: 'Nomor Surat: 019/DIR-TN/XI/2026', boundingBox: { left: 80, top: 192, right: 620, bottom: 220 }, confidence: 0.96 },
          { text: 'Catatan kecil baris pertama.', boundingBox: { left: 80, top: 290, right: 420, bottom: 302 }, confidence: 0.9 },
          { text: 'Catatan kecil baris kedua.', boundingBox: { left: 80, top: 305, right: 410, bottom: 317 }, confidence: 0.91 },
        ],
      },
    ];

    const trickyRes = structureRawOcrBlocksToPageResult(trickyBlocks, 1000, 1400);
    expect(trickyRes.structuredContent.smartFields?.documentNumber).toBe('019/DIR-TN/XI/2026');
    expect(trickyRes.structuredContent.smartFields?.date).toBe('07 November 2026');
    expect(trickyRes.structuredContent.smartFields?.amount).toBe('Rp 2.500.000');
    expect(trickyRes.structuredContent.smartFields?.companyName).toBe('PT TEKNOLOGI NUSANTARA');
    expect(trickyRes.rawText).toContain('Catatan kecil baris pertama.\nCatatan kecil baris kedua.');
  });
});


