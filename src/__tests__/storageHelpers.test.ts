import { describe, expect, it } from 'vitest';
import {
  computeImageFingerprint,
  estimateDocumentBytes,
  mapDocTypeToCategory,
  normalizeDocumentRecord,
  validateBackupJson,
} from '../services/dbService';
import {
  DEFAULT_DISPLAY_NAME,
  getDisplayNameOrDefault,
  getUserAvatarInitials,
  isCustomUserDisplayName,
  type ScannedDocument,
} from '../types/document';
import { formatBytes, groupDocumentsByDate } from '../utils/formatters';

describe('Storage Engine Helpers & Formatters', () => {
  it('defaults display name to Sobat VISCANER, migrates Pengguna Lokal, and only shows initials for custom names', () => {
    expect(DEFAULT_DISPLAY_NAME).toBe('Sobat VISCANER');
    expect(getDisplayNameOrDefault('')).toBe('Sobat VISCANER');
    expect(getDisplayNameOrDefault('Pengguna Lokal')).toBe('Sobat VISCANER');
    expect(getDisplayNameOrDefault('Sobat VISCANER')).toBe('Sobat VISCANER');
    expect(getDisplayNameOrDefault('  Budi  ')).toBe('Budi');

    expect(isCustomUserDisplayName('Pengguna Lokal')).toBe(false);
    expect(isCustomUserDisplayName('Sobat VISCANER')).toBe(false);
    expect(isCustomUserDisplayName('Budi')).toBe(true);

    // No "SV" or "PL" initials for default name — UI renders person icon instead
    expect(getUserAvatarInitials('')).toBeNull();
    expect(getUserAvatarInitials('Pengguna Lokal')).toBeNull();
    expect(getUserAvatarInitials('Sobat VISCANER')).toBeNull();
    expect(getUserAvatarInitials('Budi')).toBe('B');
    expect(getUserAvatarInitials('Budi Santoso')).toBe('BS');
  });

  it('computes deterministic fingerprints for identical images and differs for distinct inputs', () => {
    const a = 'data:image/jpeg;base64,' + 'A'.repeat(250);
    const b = 'data:image/jpeg;base64,' + 'A'.repeat(250);
    const c = 'data:image/jpeg;base64,' + 'B'.repeat(250);
    expect(computeImageFingerprint(a)).toBe(computeImageFingerprint(b));
    expect(computeImageFingerprint(a)).not.toBe(computeImageFingerprint(c));
  });

  it('maps Indonesian and English OCR document types to standard categories', () => {
    expect(mapDocTypeToCategory('Faktur Pembelian')).toBe('Invoice');
    expect(mapDocTypeToCategory('Struk Belanja Minimarket')).toBe('Receipt');
    expect(mapDocTypeToCategory('KTP / Identitas')).toBe('Identity');
    expect(mapDocTypeToCategory('Surat Perjanjian Kerja')).toBe('Contract');
    expect(mapDocTypeToCategory('Surat Edaran')).toBe('Letter');
    expect(mapDocTypeToCategory('Laporan Keuangan')).toBe('Business');
    expect(mapDocTypeToCategory(undefined)).toBe('Personal');
  });

  it('validates VISCANER backup JSON payloads and rejects malformed backups', () => {
    const valid = validateBackupJson(
      JSON.stringify({
        app: 'VISCANER',
        schemaVersion: 2,
        folders: [{ id: 'fld_1', name: 'Pajak' }],
        documents: [{ id: 'doc_1', pages: [] }],
      })
    );
    expect(valid.valid).toBe(true);
    expect(valid.schemaVersion).toBe(2);
    expect(valid.documentCount).toBe(1);
    expect(valid.folderCount).toBe(1);

    expect(validateBackupJson('not json').valid).toBe(false);
    expect(validateBackupJson(JSON.stringify({ app: 'OTHER', documents: [] })).valid).toBe(false);
  });

  it('hydrates V1 documents cleanly with V2 defaults and preserves imported PDF pageCount', () => {
    const legacy = {
      id: 'doc_v1',
      name: 'Faktur Lama',
      createdAt: 1000,
      updatedAt: 2000,
      pageCount: 4,
      pages: [],
      ocrText: 'Halo dunia',
      documentType: 'Invoice',
      pdfMetadata: {
        pageSize: 'a4',
        orientation: 'auto',
        quality: 0.85,
        importedPdfDataUrl: 'data:application/pdf;base64,JVBERi0xLjQ=',
      },
    } as unknown as ScannedDocument;

    const normalized = normalizeDocumentRecord(legacy);
    expect(normalized.category).toBe('Invoice');
    expect(normalized.isFavorite).toBe(false);
    expect(normalized.isTrashed).toBe(false);
    expect(normalized.tags).toEqual([]);
    expect(normalized.ocrStatus).toBe('Completed');
    expect(normalized.pageCount).toBe(4);
    expect(estimateDocumentBytes(normalized)).toBeGreaterThan(0);
  });

  it('formats byte sizes and groups documents into Today / Yesterday / Older buckets', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2.0 KB');
    expect(formatBytes(1024 * 1024 * 2.5)).toBe('2.50 MB');

    const now = Date.now();
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const yesterdayTs = todayStart.getTime() - 2 * 60 * 60 * 1000;
    const mkDoc = (id: string, createdAt: number) =>
      ({
        id,
        name: id,
        createdAt,
        updatedAt: createdAt,
      }) as ScannedDocument;

    const groups = groupDocumentsByDate([
      mkDoc('today', now),
      mkDoc('yesterday', yesterdayTs),
      mkDoc('older', now - 20 * 24 * 60 * 60 * 1000),
    ]);
    expect(groups.map((g) => g.label)).toEqual(['Hari Ini', 'Kemarin', 'Lebih Lama']);
  });
});
