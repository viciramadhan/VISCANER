import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  analyzeDocumentIntelligence,
  collectDocumentTables,
  getActiveDocumentOcrText,
  hasUserOcrEdits,
  searchDocumentsSmart,
} from '../services/documentIntelligenceService';
import { normalizeDocumentRecord } from '../services/dbService';
import { createDocxBytes, validateDocxBytes } from '../services/docxService';
import { ocrService } from '../services/ocrService';
import { createCsvString, createXlsxBytes, validateXlsxBytes } from '../services/xlsxService';
import {
  DEFAULT_ADJUSTMENTS,
  type DocumentPage,
  type PageOcrResult,
  type ScannedDocument,
} from '../types/document';

function makePageOcr(overrides: Partial<PageOcrResult> = {}): PageOcrResult {
  const text = overrides.structuredText ?? overrides.rawText ?? '';
  return {
    ...overrides,
    rawText: overrides.rawText ?? text,
    structuredText: overrides.structuredText ?? text,
    extractedText: overrides.extractedText ?? text,
    structuredContent: overrides.structuredContent ?? {
      headings: [],
      keyFields: [],
      tables: [],
      smartFields: {},
    },
    documentType: overrides.documentType ?? 'Other',
    confidence: overrides.confidence ?? 'High',
    confidenceNote: overrides.confidenceNote ?? 'Teks terbaca jelas.',
    detectedLanguage: overrides.detectedLanguage ?? 'Indonesia',
    ocrStatus: overrides.ocrStatus ?? 'Completed',
    engineUsed: overrides.engineUsed ?? 'mlkit-local',
    isOfflineResult: overrides.isOfflineResult ?? true,
    processedAt: overrides.processedAt ?? 1735689600000,
  };
}

function makePage(overrides: Partial<DocumentPage> = {}): DocumentPage {
  return {
    id: overrides.id ?? 'page-1',
    order: overrides.order ?? 0,
    originalImage: overrides.originalImage ?? 'data:image/jpeg;base64,/9j/ORIG',
    processedImage: overrides.processedImage ?? 'data:image/jpeg;base64,/9j/PROC',
    thumbnailImage: overrides.thumbnailImage ?? 'data:image/jpeg;base64,/9j/THUMB',
    width: overrides.width ?? 1200,
    height: overrides.height ?? 1600,
    settings: overrides.settings ?? {
      corners: {
        topLeft: { x: 0, y: 0 },
        topRight: { x: 1, y: 0 },
        bottomRight: { x: 1, y: 1 },
        bottomLeft: { x: 0, y: 1 },
      },
      applyPerspective: true,
      rotation: 0,
      fineRotation: 0,
      flipHorizontal: false,
      filter: 'magic',
      adjustments: { ...DEFAULT_ADJUSTMENTS },
    },
    ocr: overrides.ocr,
    createdAt: overrides.createdAt ?? 1735689600000,
    updatedAt: overrides.updatedAt ?? 1735689600000,
  };
}

function makeDoc(overrides: Partial<ScannedDocument> = {}): ScannedDocument {
  const ocrText = overrides.ocrText ?? '';
  const rawOcrText = overrides.rawOcrText ?? ocrText;
  const pages = overrides.pages ?? [
    makePage({
      ocr: makePageOcr({ rawText: rawOcrText, structuredText: ocrText }),
    }),
  ];

  return {
    id: overrides.id ?? 'doc-wp041-1',
    name: overrides.name ?? 'Dokumen Uji WP-04.1',
    category: overrides.category ?? 'Personal',
    folderId: overrides.folderId ?? 'folder-keuangan',
    tags: overrides.tags ?? ['arsip'],
    isFavorite: overrides.isFavorite ?? false,
    isTrashed: overrides.isTrashed ?? false,
    createdAt: overrides.createdAt ?? 1735689600000,
    updatedAt: overrides.updatedAt ?? 1735689600000,
    pageCount: overrides.pageCount ?? pages.length,
    fileSizeBytes: overrides.fileSizeBytes ?? 4096,
    pages,
    ocrStatus: overrides.ocrStatus ?? 'Completed',
    ocrText,
    rawOcrText,
    editedOcrText: overrides.editedOcrText,
    ocrEditedAt: overrides.ocrEditedAt,
    ocrReviewedAt: overrides.ocrReviewedAt,
    documentType: overrides.documentType,
    intelligence: overrides.intelligence,
    aiSummary: overrides.aiSummary,
    pdfMetadata: overrides.pdfMetadata ?? {
      pageSize: 'a4',
      orientation: 'auto',
      quality: 0.88,
    },
  };
}

const FOLDER_MAP = new Map<string, string>([
  ['folder-keuangan', 'Keuangan 2026'],
  ['folder-legal', 'Legal & Kontrak'],
]);

afterEach(() => {
  vi.restoreAllMocks();
});

describe('WP-04.1 Regression Hardening — Smart OCR Review (3 Layers)', () => {
  it('falls back to original ocrText when editedOcrText is blank whitespace (Bug #2)', () => {
    const doc = makeDoc({
      ocrText: 'FAKTUR PENJUALAN\nNo: INV-2026-009\nTotal: Rp 1.250.000',
      rawOcrText: 'FAKTUR PENJUALAN No INV-2026-009 Total Rp 1.250.000',
      editedOcrText: '   \n\t  ',
    });

    expect(getActiveDocumentOcrText(doc)).toBe(doc.ocrText);
    expect(hasUserOcrEdits(doc)).toBe(false);
  });

  it('extracts updated entities and clears resolved review flags from editedOcrText without mutating ocrText or rawOcrText (Bug #3)', () => {
    const originalOcr =
      'INVOICE\nPT Nusantara Teknologi\nNo: INV-2026-010\nTotal: Rp 2.5OO.000\n[tidak terbaca]';
    const rawOcr = 'INVOICE PT Nusantara Teknologi No INV-2026-010 Total Rp 2.5OO.000 [tidak terbaca]';
    const docBefore = makeDoc({
      ocrText: originalOcr,
      rawOcrText: rawOcr,
    });

    const intelBefore = analyzeDocumentIntelligence(docBefore);
    expect(intelBefore.reviewFlags.some((f) => f.category === 'unreadable')).toBe(true);
    expect(intelBefore.reviewFlags.some((f) => f.category === 'ambiguous-number')).toBe(true);

    const correctedText =
      'INVOICE\nPT Nusantara Teknologi\nNo: INV-2026-010\nTanggal: 15 Maret 2026\nTotal: Rp 2.750.000';
    const docAfter = makeDoc({
      ocrText: originalOcr,
      rawOcrText: rawOcr,
      editedOcrText: correctedText,
      ocrEditedAt: Date.now(),
      ocrReviewedAt: Date.now(),
    });

    const intelAfter = analyzeDocumentIntelligence(docAfter);
    expect(intelAfter.entities.documentNumber).toBe('INV-2026-010');
    expect(intelAfter.entities.total || intelAfter.entities.amount).toBe('Rp 2.750.000');
    expect(intelAfter.reviewFlags.some((f) => f.category === 'unreadable')).toBe(false);
    expect(intelAfter.reviewFlags.some((f) => f.category === 'ambiguous-number')).toBe(false);
    // Original & RAW layers remain completely untouched
    expect(docAfter.ocrText).toBe(originalOcr);
    expect(docAfter.rawOcrText).toBe(rawOcr);
  });
});

describe('WP-04.1 Regression Hardening — Offline Document Intelligence (All 10 Categories)', () => {
  const categoryCases: Array<{
    expected: string;
    name: string;
    text: string;
  }> = [
    {
      expected: 'Invoice',
      name: 'Faktur Q1',
      text: 'INVOICE\nPT Maju Sejahtera\nNo. Faktur: INV-2026-101\nTanggal: 10 Februari 2026\nTotal Tagihan: Rp 4.500.000',
    },
    {
      expected: 'Receipt',
      name: 'Kuitansi Pembayaran',
      text: 'KUITANSI\nSudah terima dari: CV Karya Mandiri\nTanggal: 12 Februari 2026\nJumlah: Rp 850.000',
    },
    {
      expected: 'Identity',
      name: 'SIM A',
      text: 'SURAT IZIN MENGEMUDI\nPOLRI DAERAH METRO JAYA\nNama: BUDI SANTOSO\nBerlaku: 14-05-2029',
    },
    {
      expected: 'Identity',
      name: 'Paspor RI',
      text: 'PASPOR REPUBLIK INDONESIA\nPASSPORT\nNo: C1234567\nTanggal Lahir: 01 Jan 1995',
    },
    {
      expected: 'Contract',
      name: 'Kontrak Sewa',
      text: 'SURAT PERJANJIAN KONTRAK\nPihak Pertama dan Pihak Kedua menyepakati Pasal 1 tentang sewa kantor.',
    },
    {
      expected: 'Letter',
      name: 'Surat Undangan',
      text: 'SURAT RESMI\nNomor: 045/UND/III/2026\nPerihal: Undangan Rapat Koordinasi\nYth. Bapak/Ibu Kepala Divisi\nHormat kami,',
    },
    {
      expected: 'Tax',
      name: 'Bukti Potong Pajak',
      text: 'FAKTUR PAJAK\nDirektorat Jenderal Pajak\nNPWP: 0123456789012345\nPPN 11%: Rp 550.000',
    },
    {
      expected: 'Bank',
      name: 'Bukti Transfer',
      text: 'BUKTI TRANSFER\nBank Central Asia\nNo. Rekening: 1234567890\nNominal: Rp 1.200.000\nTransaksi Berhasil',
    },
    {
      expected: 'Academic',
      name: 'Ijazah Sarjana',
      text: 'IJAZAH SARJANA\nUniversitas Indonesia\nFakultas Ilmu Komputer\nNIM: 2006123456\nIPK: 3.85',
    },
    {
      expected: 'Business',
      name: 'Laporan Operasional',
      text: 'LAPORAN PROYEK KUARTAL 1\nPT Sinar Digital Nusantara\nNotulen Rapat & Evaluasi Target',
    },
    {
      expected: 'Other',
      name: 'Catatan Harian',
      text: 'Daftar belanja bahan dapur minggu ini:\n- Beras 5 kg\n- Minyak goreng 2 liter',
    },
  ];

  it('classifies all 10 categories accurately 100% offline with zero network calls and non-mutating suggestions (Bug #4)', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    for (const tc of categoryCases) {
      const doc = makeDoc({
        name: tc.name,
        category: 'Personal',
        tags: [],
        ocrText: tc.text,
        rawOcrText: tc.text,
      });

      const intel = analyzeDocumentIntelligence(doc);
      expect(intel.classifiedType).toBe(tc.expected);
      expect(intel.localSummary.length).toBeGreaterThan(0);
      // Must NOT mutate doc.category or doc.tags automatically
      expect(doc.category).toBe('Personal');
      expect(doc.tags).toEqual([]);
    }

    // Verify 15/16-digit unformatted NPWP extraction
    const taxDoc = makeDoc({
      ocrText: 'FAKTUR PAJAK\nNPWP: 0123456789012345\nPPN: Rp 550.000',
    });
    expect(analyzeDocumentIntelligence(taxDoc).entities.taxId).toBe('0123456789012345');

    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('WP-04.1 Regression Hardening — Smart Document Search (Bug #1)', () => {
  it('finds matches across editedOcrText, original ocrText, rawOcrText, NPWP, folder, tags, and multi-word queries without mutating or duplicating docs', () => {
    const doc = makeDoc({
      id: 'doc-search-1',
      name: 'Tagihan Cloud Maret',
      category: 'Invoice',
      folderId: 'folder-keuangan',
      tags: ['prioritas', 'q1'],
      ocrText: 'INVOICE PT Langit Biru No: INV-8812 Total: Rp 3.400.000 NPWP 01.234.567.8-901.000',
      rawOcrText: 'RAW_TOKEN_ASLI INV-8812 Rp 3.400.000',
      editedOcrText: 'INVOICE PT Langit Biru No: INV-8812-REV Total: Rp 3.500.000',
    });
    const docs = [doc];

    // Match in editedOcrText
    expect(searchDocumentsSmart(docs, 'INV-8812-REV', { folderMap: FOLDER_MAP })).toHaveLength(1);
    // Match in original ocrText (previously skipped when editedOcrText existed!)
    expect(searchDocumentsSmart(docs, '3.400.000', { folderMap: FOLDER_MAP })).toHaveLength(1);
    // Match in rawOcrText
    expect(searchDocumentsSmart(docs, 'RAW_TOKEN_ASLI', { folderMap: FOLDER_MAP })).toHaveLength(1);
    // Match across folder + NPWP + company multi-word query
    const multiMatch = searchDocumentsSmart(docs, 'Keuangan Langit 01.234.567.8-901.000', {
      folderMap: FOLDER_MAP,
    });
    expect(multiMatch).toHaveLength(1);
    expect(multiMatch[0].doc.id).toBe('doc-search-1');
    // Strictly read-only, no duplication
    expect(docs).toHaveLength(1);
    expect(docs[0].id).toBe('doc-search-1');
  });

  it('distinguishes documents needing review cleanly via analyzeDocumentIntelligence().needsReview', () => {
    const flagged = makeDoc({
      id: 'doc-flag',
      ocrText: 'Total: Rp 100.000 [tidak terbaca]',
    });
    const verified = makeDoc({
      id: 'doc-ok',
      ocrText: 'INVOICE\nPT Aman Jaya\nNo: INV-2026-01\nTanggal: 01 Maret 2026\nTotal: Rp 500.000',
      ocrReviewedAt: Date.now(),
    });

    const needsReviewIds = [flagged, verified]
      .filter((d) => !d.ocrReviewedAt && analyzeDocumentIntelligence(d).needsReview)
      .map((d) => d.id);
    expect(needsReviewIds).toEqual(['doc-flag']);
  });
});

describe('WP-04.1 Regression Hardening — Gemini AI Privacy & Explicit Consent (Bug #5)', () => {
  it('never calls fetch when allowGeminiFallback is false and local ML Kit fails', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    await expect(
      ocrService.extractTextFromPage('data:image/jpeg;base64,/9j/4AAQ', 1, {
        engine: 'auto',
        allowGeminiFallback: false,
        mlKitDeps: {
          isNativeAndroidFn: () => true,
          isPluginAvailableFn: () => true,
          writeTempImageFn: async () => ({
            fileUri: 'file:///cache/mock_ocr.jpg',
            cleanup: async () => {},
          }),
          plugin: {
            isAvailable: async () => ({
              available: true,
              bundledOffline: true,
              script: 'latin',
              engine: 'mlkit-text-recognition',
              reason: 'ready',
            }),
            recognizeText: async () => {
              throw new Error('Simulated ML Kit failure');
            },
            cancelRecognition: async () => ({ cancelled: true }),
          },
        },
      })
    ).rejects.toThrow('Simulated ML Kit failure');

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('enforces explicit consent banners and disables silent Gemini fallback across all Gemini UI entrypoints', () => {
    const previewSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/DocumentPreviewView.tsx'),
      'utf8'
    );
    const editorSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/DocumentEditorView.tsx'),
      'utf8'
    );
    const toolsSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/ToolWorkspaceView.tsx'),
      'utf8'
    );
    const proToolsSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/ProToolWorkspaces.tsx'),
      'utf8'
    );
    const serverSrc = fs.readFileSync(path.resolve(process.cwd(), 'server.ts'), 'utf8');

    // PreviewView: requestRunOcr gate + allowGeminiFallback guard + 3 consent states
    expect(previewSrc).toContain('requestRunOcr');
    expect(previewSrc).toContain("allowGeminiFallback: chosenEngine === 'gemini-ai'");
    expect(previewSrc).toContain('geminiConsentOpen');
    expect(previewSrc).toContain('cleanupConsentOpen');
    expect(previewSrc).toContain('summaryConsentOpen');

    // EditorView: explicit consent state + allowGeminiFallback guard
    expect(editorSrc).toContain('editorGeminiConsentOpen');
    expect(editorSrc).toContain("allowGeminiFallback: targetEngine === 'gemini-ai'");

    // ToolWorkspaceView: explicit consent state + allowGeminiFallback guard
    expect(toolsSrc).toContain('ocrGeminiConsentOpen');
    expect(toolsSrc).toContain('requestRunOcrExtraction');
    expect(toolsSrc).toContain("allowGeminiFallback: effectiveEngine === 'gemini-ai'");

    // ProToolWorkspaces: explicit consent for Scan-to-Excel AI & AI Translate + offline table & editedOcrText integration (Bug #6)
    expect(proToolsSrc).toContain('excelAiConsentOpen');
    expect(proToolsSrc).toContain('translateAiConsentOpen');
    expect(proToolsSrc).toContain('collectDocumentTables');
    expect(proToolsSrc).toContain('getActiveDocumentOcrText');

    // Server logs must never print raw document text, imageBase64, or GEMINI_API_KEY
    expect(serverSrc).not.toMatch(
      /console\.(log|info|warn|error)\([^)]*(imageBase64|GEMINI_API_KEY|extractedText|rawText)/
    );
  });
});

describe('WP-04.1 Regression Hardening — Data Integrity, Legacy Records & Exports (Bugs #6 & #7)', () => {
  it('normalizes legacy pre-WP-04 documents missing ocrText/editedOcrText/intelligence cleanly and preserves round-trip backup', () => {
    const legacyRaw = {
      id: 'legacy-1',
      name: 'Scan Lama 2025',
      category: 'Invoice',
      folderId: null,
      tags: ['lama'],
      pages: [makePage({ originalImage: 'data:image/jpeg;base64,/9j/OLD', ocr: undefined })],
      pageCount: 1,
      fileSizeBytes: 2048,
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
      isFavorite: false,
      isTrashed: false,
      ocrStatus: 'Not Started',
      pdfMetadata: { pageSize: 'a4', orientation: 'auto', quality: 0.85 },
    } as unknown as ScannedDocument;

    const normalized = normalizeDocumentRecord(legacyRaw);
    expect(normalized).not.toBeNull();
    expect(normalized.ocrText).toBe('');
    expect(normalized.editedOcrText).toBeUndefined();
    expect(normalized.pages[0].originalImage).toBe('data:image/jpeg;base64,/9j/OLD');

    // WP-04 backup/restore JSON round-trip preserves all 3 OCR layers & intelligence
    const fullDoc = makeDoc({
      ocrText: 'Teks OCR Asli',
      rawOcrText: 'TEKS RAW ASLI',
      editedOcrText: 'Teks Edit Pengguna',
      ocrReviewedAt: 1735689611111,
    });
    fullDoc.intelligence = analyzeDocumentIntelligence(fullDoc);

    const restored = normalizeDocumentRecord(
      JSON.parse(JSON.stringify(fullDoc)) as ScannedDocument
    );
    expect(restored.ocrText).toBe('Teks OCR Asli');
    expect(restored.rawOcrText).toBe('TEKS RAW ASLI');
    expect(restored.editedOcrText).toBe('Teks Edit Pengguna');
    expect(restored.ocrReviewedAt).toBe(1735689611111);
    expect(restored.intelligence?.classifiedType).toBe(fullDoc.intelligence.classifiedType);
  });

  it('builds valid DOCX from active editedOcrText and valid XLSX/CSV from offline detected tables without mutating source OCR', () => {
    const doc = makeDoc({
      ocrText: 'Asli: Item | Qty | Harga\nKertas A4 | 2 | Rp 55.000',
      rawOcrText: 'RAW: Kertas A4 2 Rp 55.000',
      editedOcrText: 'Judul Faktur\nKertas A4 2 Rim Rp 110.000',
      pages: [
        makePage({
          ocr: makePageOcr({
            rawText: 'RAW: Kertas A4 2 Rp 55.000',
            structuredText: 'Asli: Item | Qty | Harga\nKertas A4 | 2 | Rp 55.000',
            structuredContent: {
              headings: ['Faktur ATK'],
              keyFields: [],
              tables: [
                {
                  title: 'Daftar Barang',
                  rows: [
                    ['Item', 'Qty', 'Harga'],
                    ['Kertas A4', '2', 'Rp 110.000'],
                  ],
                },
              ],
              smartFields: {},
            },
          }),
        }),
      ],
    });

    const activeText = getActiveDocumentOcrText(doc);
    expect(activeText).toBe(doc.editedOcrText);

    const docxBytes = createDocxBytes(activeText, doc.name);
    expect(validateDocxBytes(docxBytes).valid).toBe(true);

    const tables = collectDocumentTables(doc);
    expect(tables).toHaveLength(1);
    const headers = tables[0].table.rows[0];
    const rows = tables[0].table.rows.slice(1);
    const xlsxBytes = createXlsxBytes({ sheetName: 'Daftar Barang', headers, rows });
    expect(validateXlsxBytes(xlsxBytes).valid).toBe(true);
    expect(createCsvString({ sheetName: 'Daftar Barang', headers, rows })).toContain('Kertas A4');

    // Original & RAW layers untouched after export
    expect(doc.ocrText).toContain('Rp 55.000');
    expect(doc.rawOcrText).toContain('RAW:');
  });
});

describe('WP-04.1 Regression Hardening — Android Manifest, Plugin Registration & Native OCR Tests', () => {
  it('preserves clean AndroidManifest permissions, 6 native plugin registrations, and Kotlin OCR layout tests', () => {
    const manifest = fs.readFileSync(
      path.resolve(process.cwd(), 'android/app/src/main/AndroidManifest.xml'),
      'utf8'
    );
    const mainActivity = fs.readFileSync(
      path.resolve(
        process.cwd(),
        'android/app/src/main/java/com/viciramadhan/viscaner/MainActivity.java'
      ),
      'utf8'
    );
    const kotlinTestPath = path.resolve(
      process.cwd(),
      'android/app/src/test/java/com/viciramadhan/viscaner/ocr/OcrLayoutEngineTest.kt'
    );

    expect(manifest).toContain('android.permission.CAMERA');
    expect(manifest).toContain('android.permission.INTERNET');
    expect(manifest).toMatch(/READ_EXTERNAL_STORAGE[^>]*tools:node="remove"/);
    expect(manifest).toMatch(/READ_MEDIA_IMAGES[^>]*tools:node="remove"/);
    expect(manifest).toMatch(/WRITE_EXTERNAL_STORAGE[^>]*tools:node="remove"/);

    for (const pluginName of [
      'CameraXScannerPlugin',
      'MlKitDocumentScannerPlugin',
      'MlKitTextRecognitionPlugin',
      'OnnxDocumentRestorationPlugin',
      'PhotoPickerPlugin',
      'PlayIntegrityPlugin',
    ]) {
      expect(mainActivity).toContain(pluginName);
    }

    expect(fs.existsSync(kotlinTestPath)).toBe(true);
  });
});
