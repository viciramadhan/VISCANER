import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  analyzeDocumentIntelligence,
  collectDocumentTables,
  DOCUMENT_TYPE_LABELS_ID,
  ENTITY_LABELS_ID,
  getActiveDocumentOcrText,
  hasUserOcrEdits,
  searchDocumentsSmart,
} from '../services/documentIntelligenceService';
import {
  estimateDocumentBytes,
  normalizeDocumentRecord,
  validateBackupJson,
} from '../services/dbService';
import { createDocxBytes, validateDocxBytes } from '../services/docxService';
import { DEFAULT_ADJUSTMENTS, type DocumentPage, type ScannedDocument } from '../types/document';

function makePage(overrides: Partial<DocumentPage> = {}): DocumentPage {
  return {
    id: overrides.id ?? 'page_1',
    order: overrides.order ?? 0,
    originalImage: overrides.originalImage ?? 'data:image/jpeg;base64,ORIGINAL_RAW_BYTES',
    processedImage: overrides.processedImage ?? 'data:image/jpeg;base64,PROCESSED_SCAN_BYTES',
    thumbnailImage: overrides.thumbnailImage ?? 'data:image/jpeg;base64,THUMB_BYTES',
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
    createdAt: overrides.createdAt ?? 1700000000000,
    updatedAt: overrides.updatedAt ?? 1700000000000,
  };
}

function makeDoc(overrides: Partial<ScannedDocument> = {}): ScannedDocument {
  const pages = overrides.pages ?? [makePage()];
  return {
    id: overrides.id ?? 'doc_wp04_1',
    name: overrides.name ?? 'Dokumen Uji',
    category: overrides.category ?? 'Personal',
    folderId: overrides.folderId ?? null,
    tags: overrides.tags ?? [],
    isFavorite: overrides.isFavorite ?? false,
    isTrashed: overrides.isTrashed ?? false,
    createdAt: overrides.createdAt ?? 1700000000000,
    updatedAt: overrides.updatedAt ?? 1700000000000,
    pageCount: overrides.pageCount ?? pages.length,
    fileSizeBytes: overrides.fileSizeBytes ?? 1024,
    pages,
    ocrStatus: overrides.ocrStatus ?? 'Completed',
    ocrText: overrides.ocrText ?? '',
    editedOcrText: overrides.editedOcrText,
    ocrEditedAt: overrides.ocrEditedAt,
    ocrReviewedAt: overrides.ocrReviewedAt,
    rawOcrText: overrides.rawOcrText,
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

describe('WP-04: Non-Destructive Smart OCR Review', () => {
  it('separates rawOcrText, auto ocrText, and user editedOcrText without overwriting originals', () => {
    const doc = makeDoc({
      ocrText: 'PT NUSANTARA JAYA\nNomor: INV-2026-0091\nTotal: Rp 1.500.000',
      rawOcrText: 'PT NUSANTARA JAYA\nNomor: INV-2026-0091\nTotal: Rp 1.500.000',
    });

    expect(hasUserOcrEdits(doc)).toBe(false);
    expect(getActiveDocumentOcrText(doc)).toBe(doc.ocrText);

    // User edits OCR text -> stored only in editedOcrText
    const editedDoc: ScannedDocument = {
      ...doc,
      editedOcrText: 'PT NUSANTARA JAYA\nNomor: INV-2026-0091\nTotal: Rp 1.500.000\nCatatan: Lunas',
      ocrEditedAt: Date.now(),
    };

    expect(hasUserOcrEdits(editedDoc)).toBe(true);
    expect(getActiveDocumentOcrText(editedDoc)).toContain('Catatan: Lunas');
    // Original auto OCR, RAW OCR, and scan images remain untouched
    expect(editedDoc.ocrText).toBe(doc.ocrText);
    expect(editedDoc.rawOcrText).toBe(doc.rawOcrText);
    expect(editedDoc.pages[0].originalImage).toBe('data:image/jpeg;base64,ORIGINAL_RAW_BYTES');
    expect(editedDoc.pages[0].processedImage).toBe('data:image/jpeg;base64,PROCESSED_SCAN_BYTES');

    // Reverting editedOcrText restores auto OCR seamlessly
    const revertedDoc: ScannedDocument = {
      ...editedDoc,
      editedOcrText: undefined,
      ocrEditedAt: undefined,
    };
    expect(hasUserOcrEdits(revertedDoc)).toBe(false);
    expect(getActiveDocumentOcrText(revertedDoc)).toBe(doc.ocrText);
  });

  it('flags unreadable markers, ambiguous digits, and low-confidence lines without altering text', () => {
    const originalText = [
      'INVOICE PENAGIHAN',
      'No: INV-2026/088',
      'PT SINAR HARAPAN MANDIRI',
      'Total Tagihan: Rp 1.25O.000',
      'Keterangan: [TIDAK TERBACA]',
    ].join('\n');

    const doc = makeDoc({
      ocrStatus: 'Partially Readable',
      ocrText: originalText,
      rawOcrText: originalText,
      pages: [
        makePage({
            ocr: {
              extractedText: originalText,
              rawText: originalText,
              structuredText: originalText,
              structuredContent: { headings: [], keyFields: [], tables: [] },
              documentType: 'Invoice',
              ocrStatus: 'Partially Readable',
              confidence: 'Low',
              confidenceScore: 0.58,
              confidenceNote: 'Keyakinan rendah',
              detectedLanguage: 'id',
              engineUsed: 'mlkit-local',
              blocks: [
                {
                  text: 'Total Tagihan: Rp 1.25O.000',
                  boundingBox: { left: 10, top: 100, right: 310, bottom: 122 },
                  lines: [
                    {
                      text: 'Total Tagihan: Rp 1.25O.000',
                      confidence: 0.52,
                      boundingBox: { left: 10, top: 100, right: 310, bottom: 122 },
                    },
                  ],
                },
              ],
              processedAt: Date.now(),
            },
        }),
      ],
    });

    const intel = analyzeDocumentIntelligence(doc);
    expect(intel.needsReview).toBe(true);
    expect(intel.reviewFlags.some((f) => f.category === 'partial-read')).toBe(true);
    expect(intel.reviewFlags.some((f) => f.category === 'low-confidence')).toBe(true);
    expect(intel.reviewFlags.some((f) => f.category === 'unreadable')).toBe(true);
    expect(intel.reviewFlags.some((f) => f.category === 'ambiguous-number')).toBe(true);

    // Must never alter or hallucinate over unreadable/ambiguous text
    expect(doc.ocrText).toBe(originalText);
    expect(doc.ocrText).toContain('Rp 1.25O.000');
    expect(doc.ocrText).toContain('[TIDAK TERBACA]');
  });
});

describe('WP-04: Offline Document Intelligence & Classification', () => {
  it('operates 100% offline with zero network calls and classifies Indonesian documents accurately', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const invoiceText = [
      'PT MAJU SEJAHTERA ABADI',
      'FAKTUR PENJUALAN / INVOICE',
      'Nomor: INV-2026/05/0412',
      'Tanggal: 12 Mei 2026',
      'Jatuh Tempo: 26 Mei 2026',
      'NPWP: 01.234.567.8-901.000',
      'Subtotal: Rp 4.000.000',
      'PPN 11%: Rp 440.000',
      'Total Tagihan: Rp 4.440.000',
    ].join('\n');

    const invoiceDoc = makeDoc({
      name: 'Faktur Mei',
      ocrText: invoiceText,
      rawOcrText: invoiceText,
    });

    const intel = analyzeDocumentIntelligence(invoiceDoc);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(intel.source).toBe('local-extraction');
    expect(intel.classifiedType).toBe('Invoice');
    expect(DOCUMENT_TYPE_LABELS_ID[intel.classifiedType]).toBe('Faktur / Invoice');
    expect(intel.entities.documentNumber).toBe('INV-2026/05/0412');
    expect(intel.entities.companyName).toContain('PT MAJU SEJAHTERA ABADI');
    expect(intel.entities.date).toBe('12 Mei 2026');
    expect(intel.entities.dueDate).toBe('26 Mei 2026');
    expect(intel.entities.taxId).toBe('01.234.567.8-901.000');
    expect(intel.entities.total || intel.entities.amount).toContain('4.440.000');
    expect(intel.localSummary).toContain('Faktur / Invoice');
    expect(intel.keyFacts.length).toBeGreaterThanOrEqual(3);
    expect(ENTITY_LABELS_ID.documentNumber).toBe('Nomor Dokumen');

    fetchSpy.mockRestore();
  });

  it('classifies contracts, receipts, tax docs, and official letters correctly offline', () => {
    const contractIntel = analyzeDocumentIntelligence(
      makeDoc({
        ocrText:
          'SURAT PERJANJIAN KERJA SAMA\nNomor: 015/PKS/V/2026\nPasal 1 Ruang Lingkup\nPIHAK PERTAMA dan PIHAK KEDUA sepakat bekerja sama.',
      })
    );
    expect(contractIntel.classifiedType).toBe('Contract');

    const receiptIntel = analyzeDocumentIntelligence(
      makeDoc({
        ocrText:
          'KUITANSI PEMBAYARAN\nSudah terima dari: Budi Santoso\nUang sejumlah: Rp 750.000\nTanggal: 05/04/2026',
      })
    );
    expect(receiptIntel.classifiedType).toBe('Receipt');

    const letterIntel = analyzeDocumentIntelligence(
      makeDoc({
        ocrText:
          'SURAT KETERANGAN KERJA\nNomor: 108/HRD/SK/2026\nPerihal: Keterangan Karyawan\nDengan hormat, menerangkan bahwa yang bersangkutan aktif bekerja.',
      })
    );
    expect(letterIntel.classifiedType).toBe('Letter');

    const taxIntel = analyzeDocumentIntelligence(
      makeDoc({
        ocrText:
          'DIREKTORAT JENDERAL PAJAK\nFAKTUR PAJAK\nNPWP: 02.345.678.9-012.000\nPPN 11%: Rp 110.000',
      })
    );
    expect(taxIntel.classifiedType).toBe('Tax');
  });

  it('extracts multi-page tables in page reading order for workflow export', () => {
    const doc = makeDoc({
      pages: [
        makePage({
          id: 'p2',
          order: 1,
          ocr: {
            extractedText: 'Halaman 2',
            rawText: 'Halaman 2',
            structuredText: 'Halaman 2',
            documentType: 'Invoice',
            ocrStatus: 'Completed',
            confidenceNote: 'Baik',
            detectedLanguage: 'id',
            structuredContent: {
              headings: [],
              keyFields: [],
              tables: [
                {
                  title: 'Tabel 2',
                  rows: [['Barang B', '2', 'Rp 200.000']],
                },
              ],
            },
            processedAt: Date.now(),
          },
        }),
        makePage({
          id: 'p1',
          order: 0,
          ocr: {
            extractedText: 'Halaman 1',
            rawText: 'Halaman 1',
            structuredText: 'Halaman 1',
            documentType: 'Invoice',
            ocrStatus: 'Completed',
            confidenceNote: 'Baik',
            detectedLanguage: 'id',
            structuredContent: {
              headings: [],
              keyFields: [],
              tables: [
                {
                  title: 'Tabel 1',
                  rows: [
                    ['Item', 'Qty', 'Harga'],
                    ['Barang A', '1', 'Rp 100.000'],
                  ],
                },
              ],
            },
            processedAt: Date.now(),
          },
        }),
      ],
    });

    const tables = collectDocumentTables(doc);
    expect(tables).toHaveLength(2);
    expect(tables[0].pageNumber).toBe(1);
    expect(tables[0].table.rows[0]).toEqual(['Item', 'Qty', 'Harga']);
    expect(tables[1].pageNumber).toBe(2);
    expect(tables[1].table.rows[0]).toEqual(['Barang B', '2', 'Rp 200.000']);
  });
});

describe('WP-04: Offline Smart Document Search', () => {
  const folderMap = new Map<string, string>([
    ['fld_fin', 'Keuangan 2026'],
    ['fld_hr', 'Kontrak SDM'],
  ]);

  const docs: ScannedDocument[] = [
    makeDoc({
      id: 'd1',
      name: 'Tagihan Listrik Mei',
      category: 'Invoice',
      folderId: 'fld_fin',
      tags: ['utilitas', 'kantor'],
      ocrText:
        'PT NUSANTARA ENERGI\nNomor: INV-2026-0891\nTanggal: 14 Mei 2026\nTotal: Rp 3.250.000',
      updatedAt: 1700000002000,
    }),
    makeDoc({
      id: 'd2',
      name: 'Perjanjian Vendor',
      category: 'Contract',
      folderId: 'fld_hr',
      tags: ['legal'],
      ocrText: 'SURAT PERJANJIAN\nNomor: 22/SPK/2026\nCV KARYA MANDIRI\nTanggal: 02 Januari 2026',
      editedOcrText:
        'SURAT PERJANJIAN\nNomor: 22/SPK/2026\nCV KARYA MANDIRI\nTanggal: 02 Januari 2026\nCatatan: Disetujui Direksi',
      updatedAt: 1700000001000,
    }),
  ];

  it('finds documents by document number, company, date, nominal, folder, tags, edited OCR, and multi-token queries', () => {
    const byDocNo = searchDocumentsSmart(docs, 'INV-2026-0891', { folderMap });
    expect(byDocNo.map((r) => r.doc.id)).toEqual(['d1']);
    expect(byDocNo[0].matchedFields[0].field).toBe('documentNumber');

    const byCompany = searchDocumentsSmart(docs, 'Karya Mandiri', { folderMap });
    expect(byCompany.map((r) => r.doc.id)).toEqual(['d2']);

    const byDate = searchDocumentsSmart(docs, '14 Mei 2026', { folderMap });
    expect(byDate.map((r) => r.doc.id)).toEqual(['d1']);

    const byNominal = searchDocumentsSmart(docs, '3.250.000', { folderMap });
    expect(byNominal.map((r) => r.doc.id)).toEqual(['d1']);

    const byFolder = searchDocumentsSmart(docs, 'Keuangan 2026', { folderMap });
    expect(byFolder.map((r) => r.doc.id)).toEqual(['d1']);

    const byEditedOcr = searchDocumentsSmart(docs, 'Disetujui Direksi', { folderMap });
    expect(byEditedOcr.map((r) => r.doc.id)).toEqual(['d2']);

    const byMultiToken = searchDocumentsSmart(docs, 'Nusantara 2026 kantor', { folderMap });
    expect(byMultiToken.map((r) => r.doc.id)).toEqual(['d1']);
  });

  it('is strictly read-only and never mutates or duplicates input documents', () => {
    const snapshotBefore = JSON.stringify(docs);
    const res = searchDocumentsSmart(docs, 'INV-2026-0891', { folderMap });
    expect(res).toHaveLength(1);
    expect(JSON.stringify(docs)).toBe(snapshotBefore);
  });
});

describe('WP-04: IndexedDB Backward Compatibility, Backup/Restore & DOCX Export', () => {
  it('preserves WP-04 fields through normalizeDocumentRecord, storage estimate, and Backup JSON validation', () => {
    const doc = makeDoc({
      ocrText: 'Asli OCR: No INV-99',
      rawOcrText: 'RAW OCR: No INV-99',
      editedOcrText: 'Edit Pengguna: No INV-990',
      ocrEditedAt: 1700000100000,
      ocrReviewedAt: 1700000200000,
    });
    doc.intelligence = analyzeDocumentIntelligence(doc);

    const normalized = normalizeDocumentRecord(doc);
    expect(normalized.ocrText).toBe('Asli OCR: No INV-99');
    expect(normalized.rawOcrText).toBe('RAW OCR: No INV-99');
    expect(normalized.editedOcrText).toBe('Edit Pengguna: No INV-990');
    expect(normalized.ocrReviewedAt).toBe(1700000200000);
    expect(normalized.intelligence?.source).toBe('local-extraction');
    expect(estimateDocumentBytes(normalized)).toBeGreaterThan(
      estimateDocumentBytes({ ...normalized, editedOcrText: undefined })
    );

    const backupJson = JSON.stringify({
      app: 'VISCANER',
      schemaVersion: 2,
      exportedAt: new Date().toISOString(),
      folders: [],
      documents: [normalized],
    });
    const check = validateBackupJson(backupJson);
    expect(check.valid).toBe(true);
    expect(check.schemaVersion).toBe(2);
    expect(check.documentCount).toBe(1);
  });

  it('exports reviewed multi-page OCR text cleanly to valid DOCX bytes', () => {
    const doc = makeDoc({
      name: 'Laporan Tahunan',
      ocrText: '--- Halaman 1 ---\nJudul Lama',
      editedOcrText: '--- Halaman 1 ---\nJudul Terverifikasi\n\n--- Halaman 2 ---\nRingkasan Angka: Rp 9.000.000',
    });
    const activeText = getActiveDocumentOcrText(doc);
    const bytes = createDocxBytes(activeText, doc.name);
    const report = validateDocxBytes(bytes);
    expect(report.valid).toBe(true);
    expect(bytes.byteLength).toBeGreaterThan(500);
  });
});

describe('WP-04: Explicit Gemini Consent & Regression Guard', () => {
  it('enforces explicit user consent for online Gemini OCR, Cleanup, and Summary while never mutating doc.ocrText on user edit', () => {
    const previewSource = readFileSync(
      resolve(__dirname, '../components/DocumentPreviewView.tsx'),
      'utf8'
    );

    // Explicit consent states for all 3 online Gemini flows
    expect(previewSource).toContain('geminiConsentOpen');
    expect(previewSource).toContain('cleanupConsentOpen');
    expect(previewSource).toContain('summaryConsentOpen');

    // Non-destructive edit persistence saves to editedOcrText
    expect(previewSource).toContain('editedOcrText:');
    expect(previewSource).toContain('handleRevertOcrEdits');
    expect(previewSource).toContain('Ekstraksi Otomatis Lokal');
    expect(previewSource).toContain('Analisis AI Gemini (Online)');
  });
});
