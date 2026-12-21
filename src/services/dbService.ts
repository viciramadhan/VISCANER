import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import {
  DEFAULT_ADJUSTMENTS,
  DEFAULT_DISPLAY_NAME,
  getDisplayNameOrDefault,
  type BackupMetadataRecord,
  type DocumentFolder,
  type LocalUserProfile,
  type ScannedDocument,
} from '../types/document';

interface ViscanerDB extends DBSchema {
  documents: {
    key: string;
    value: ScannedDocument;
    indexes: {
      'by-updatedAt': number;
      'by-createdAt': number;
      'by-name': string;
      'by-fingerprint': string;
      'by-category': string;
      'by-folderId': string;
    };
  };
  folders: {
    key: string;
    value: DocumentFolder;
    indexes: {
      'by-name': string;
    };
  };
  backupMetadata: {
    key: string;
    value: BackupMetadataRecord;
  };
  profile: {
    key: string;
    value: LocalUserProfile;
  };
}

const DB_NAME = 'viscaner-local-db';
const DB_VERSION = 2;

let dbPromise: Promise<IDBPDatabase<ViscanerDB>> | null = null;

function getDB(): Promise<IDBPDatabase<ViscanerDB>> {
  if (!dbPromise) {
    dbPromise = openDB<ViscanerDB>(DB_NAME, DB_VERSION, {
      upgrade(db, _oldVersion, _newVersion, transaction) {
        if (!db.objectStoreNames.contains('documents')) {
          const docStore = db.createObjectStore('documents', { keyPath: 'id' });
          docStore.createIndex('by-updatedAt', 'updatedAt');
          docStore.createIndex('by-createdAt', 'createdAt');
          docStore.createIndex('by-name', 'name');
          docStore.createIndex('by-fingerprint', 'fingerprint');
          docStore.createIndex('by-category', 'category');
          docStore.createIndex('by-folderId', 'folderId');
        } else {
          const docStore = transaction.objectStore('documents');
          if (!docStore.indexNames.contains('by-category')) {
            docStore.createIndex('by-category', 'category');
          }
          if (!docStore.indexNames.contains('by-folderId')) {
            docStore.createIndex('by-folderId', 'folderId');
          }
        }

        if (!db.objectStoreNames.contains('folders')) {
          const folderStore = db.createObjectStore('folders', { keyPath: 'id' });
          folderStore.createIndex('by-name', 'name');
        }

        if (!db.objectStoreNames.contains('backupMetadata')) {
          db.createObjectStore('backupMetadata', { keyPath: 'id' });
        }

        if (!db.objectStoreNames.contains('profile')) {
          db.createObjectStore('profile', { keyPath: 'id' });
        }
      },
      blocked() {
        console.warn('[VISCANER DB] Database upgrade blocked by another open tab.');
      },
    });
  }
  return dbPromise;
}

export function generateId(prefix = 'doc'): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export function computeImageFingerprint(dataUrl: string): string {
  const len = dataUrl.length;
  const head = dataUrl.slice(0, 64);
  const mid = dataUrl.slice(Math.floor(len / 2), Math.floor(len / 2) + 64);
  const tail = dataUrl.slice(Math.max(0, len - 64));
  let hash = 2166136261;
  const sample = `${len}:${head}:${mid}:${tail}`;
  for (let i = 0; i < sample.length; i++) {
    hash ^= sample.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `fp_${(hash >>> 0).toString(16)}_${len}`;
}

export function generateDefaultDocName(prefix?: string): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const cleanPrefix = (prefix || 'VISCANER')
    .trim()
    .replace(/[\\/:*?"<>|]+/g, '')
    .replace(/\s+/g, '_')
    .slice(0, 32) || 'VISCANER';
  return `${cleanPrefix}_${y}${m}${d}_${hh}${mm}`;
}

const GENERIC_CAMERA_NAME_PATTERNS: RegExp[] = [
  /^\d+$/, // Raw Android MediaStore IDs (e.g., 1002624536)
  /^(img|pxl|dsc|dcim|mvimg|vid|cam|photo|image|pic|capture|scan)[-_ ]?\d+/i,
  /^screenshot[-_ ]?/i,
  /^whatsapp[-_ ]?(image|img)/i,
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, // UUID
  /^[0-9a-f]{16,}$/i, // Long hex hash
];

/**
 * Resolves a human-friendly document title from an uploaded image filename.
 * Rejects raw Android media IDs (like "1002624536") or generic camera dump names
 * so imported documents receive a clean, meaningful VISCANER title.
 */
export function resolveSuggestedDocumentName(
  originalFileName?: string,
  prefix?: string
): string {
  const cleaned = (originalFileName || '')
    .replace(/\.[^.]+$/, '')
    .replace(/[<>:"/\\|?*\x00-\x1F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (cleaned.length < 3) {
    return generateDefaultDocName(prefix);
  }

  for (const pattern of GENERIC_CAMERA_NAME_PATTERNS) {
    if (pattern.test(cleaned)) {
      return generateDefaultDocName(prefix);
    }
  }

  return cleaned.slice(0, 80);
}

export function estimateDocumentBytes(
  doc: Pick<ScannedDocument, 'pages' | 'ocrText' | 'name'> & {
    editedOcrText?: string;
    rawOcrText?: string;
    pdfMetadata?: { importedPdfDataUrl?: string };
  }
): number {
  let bytes =
    (doc.name?.length ?? 0) * 2 +
    (doc.ocrText?.length ?? 0) * 2 +
    (doc.editedOcrText?.length ?? 0) * 2 +
    (doc.rawOcrText?.length ?? 0) * 2;
  for (const p of doc.pages) {
    // Base64 strings represent ~0.75 bytes per char
    bytes += Math.round((p.originalImage?.length ?? 0) * 0.75);
    bytes += Math.round((p.processedImage?.length ?? 0) * 0.75);
    bytes += Math.round((p.thumbnailImage?.length ?? 0) * 0.75);
  }
  if (doc.pdfMetadata?.importedPdfDataUrl) {
    bytes += Math.round(doc.pdfMetadata.importedPdfDataUrl.length * 0.75);
  }
  return bytes;
}

/**
 * Ensures documents saved under V1.0 schema are seamlessly hydrated with V2.0 defaults.
 * Preserves WP-04 non-destructive fields (editedOcrText, rawOcrText, ocrReviewedAt, intelligence).
 */
export function normalizeDocumentRecord(raw: ScannedDocument): ScannedDocument {
  const pages = Array.isArray(raw.pages)
    ? raw.pages.map((p, idx) => ({
        ...p,
        order: idx,
        settings: {
          ...p.settings,
          flipHorizontal: p.settings?.flipHorizontal ?? false,
          adjustments: {
            ...DEFAULT_ADJUSTMENTS,
            ...(p.settings?.adjustments ?? {}),
          },
        },
      }))
    : [];

  const activeOcrSample = (raw.editedOcrText || raw.ocrText || raw.rawOcrText || '').trim();
  const derivedOcrStatus =
    raw.ocrStatus ??
    (activeOcrSample
      ? activeOcrSample.includes('[TIDAK TERBACA]') || activeOcrSample.includes('[tidak terbaca]')
        ? 'Partially Readable'
        : 'Completed'
      : 'Not Run');

  const resolvedPageCount =
    pages.length > 0
      ? pages.length
      : raw.pdfMetadata?.importedPdfDataUrl
        ? Math.max(1, raw.pageCount || 1)
        : 0;

  return {
    ...raw,
    name: raw.name?.trim() || generateDefaultDocName(),
    category: raw.category || mapDocTypeToCategory(raw.documentType),
    folderId: raw.folderId ?? null,
    tags: Array.isArray(raw.tags) ? raw.tags : [],
    isFavorite: Boolean(raw.isFavorite),
    isTrashed: Boolean(raw.isTrashed),
    pageCount: resolvedPageCount,
    pages,
    ocrText: typeof raw.ocrText === 'string' ? raw.ocrText : '',
    ocrStatus: derivedOcrStatus,
    fileSizeBytes: raw.fileSizeBytes || estimateDocumentBytes({ ...raw, pages }),
    pdfMetadata: {
      pageSize: raw.pdfMetadata?.pageSize ?? 'a4',
      orientation: raw.pdfMetadata?.orientation ?? 'auto',
      quality: raw.pdfMetadata?.quality ?? 0.88,
      qualityPreset: raw.pdfMetadata?.qualityPreset ?? 'standard',
      marginMode: raw.pdfMetadata?.marginMode ?? 'compact',
      includePageNumbers: raw.pdfMetadata?.includePageNumbers ?? false,
      includeDateMetadata: raw.pdfMetadata?.includeDateMetadata ?? true,
      lastExportedAt: raw.pdfMetadata?.lastExportedAt,
      lastFileName: raw.pdfMetadata?.lastFileName,
      importedPdfDataUrl: raw.pdfMetadata?.importedPdfDataUrl,
    },
  };
}

export function mapDocTypeToCategory(docType?: string): string {
  if (!docType) return 'Personal';
  const t = docType.toLowerCase();
  if (t.includes('invoice') || t.includes('faktur')) return 'Invoice';
  if (t.includes('receipt') || t.includes('struk') || t.includes('kuitansi') || t.includes('nota'))
    return 'Receipt';
  if (t.includes('identity') || t.includes('identitas') || t.includes('ktp') || t.includes('paspor'))
    return 'Identity';
  if (t.includes('contract') || t.includes('kontrak') || t.includes('perjanjian')) return 'Contract';
  if (t.includes('letter') || t.includes('surat')) return 'Letter';
  if (t.includes('business') || t.includes('laporan') || t.includes('report')) return 'Business';
  return 'Other';
}

export const DEFAULT_USER_PROFILE: LocalUserProfile = {
  id: 'local-user',
  displayName: DEFAULT_DISPLAY_NAME,
  workspaceLabel: 'Ruang Dokumen Pribadi',
  language: 'id',
  theme: 'light',
  defaultExportFormat: 'pdf',
  defaultPdfCompression: 'standard',
  fileNamePrefix: 'VISCANER',
  defaultFilter: 'magic',
  defaultPdfSize: 'a4',
  defaultPdfQuality: 0.88,
  autoCaptureDefault: false,
  defaultResolution: 'hd',
  customCategories: [],
  updatedAt: Date.now(),
};

export interface BackupValidationResult {
  valid: boolean;
  schemaVersion: number;
  documentCount: number;
  folderCount: number;
  error?: string;
}

export function validateBackupJson(rawJson: string): BackupValidationResult {
  try {
    const parsed = JSON.parse(rawJson) as {
      app?: string;
      schemaVersion?: number;
      documents?: unknown[];
      folders?: unknown[];
    };
    if (parsed.app !== 'VISCANER' || !Array.isArray(parsed.documents)) {
      return {
        valid: false,
        schemaVersion: 0,
        documentCount: 0,
        folderCount: 0,
        error: 'Format file backup VISCANER tidak valid atau rusak.',
      };
    }
    return {
      valid: true,
      schemaVersion: parsed.schemaVersion ?? 1,
      documentCount: parsed.documents.length,
      folderCount: Array.isArray(parsed.folders) ? parsed.folders.length : 0,
    };
  } catch {
    return {
      valid: false,
      schemaVersion: 0,
      documentCount: 0,
      folderCount: 0,
      error: 'File JSON backup tidak dapat dibaca.',
    };
  }
}

export function formatStorageError(err: unknown): string {
  const name = err instanceof Error ? err.name : '';
  const msg = err instanceof Error ? err.message : String(err ?? '');
  if (
    name === 'QuotaExceededError' ||
    /quota|storage.*full|disk.*full|exceeded/i.test(msg)
  ) {
    return 'Penyimpanan lokal perangkat hampir penuh. Kosongkan Sampah, ekspor Backup JSON, atau turunkan resolusi kamera di Pengaturan.';
  }
  return msg || 'Gagal menyimpan data ke penyimpanan lokal perangkat.';
}

export const dbService = {
  async listDocuments(includeTrashed = true): Promise<ScannedDocument[]> {
    const db = await getDB();
    const rawDocs = await db.getAllFromIndex('documents', 'by-updatedAt');
    const normalized = rawDocs.reverse().map(normalizeDocumentRecord);
    return includeTrashed ? normalized : normalized.filter((d) => !d.isTrashed);
  },

  async getDocument(id: string): Promise<ScannedDocument | undefined> {
    const db = await getDB();
    const doc = await db.get('documents', id);
    return doc ? normalizeDocumentRecord(doc) : undefined;
  },

  async findDuplicateByFingerprint(fingerprint: string): Promise<ScannedDocument | undefined> {
    if (!fingerprint) return undefined;
    const db = await getDB();
    const doc = await db.getFromIndex('documents', 'by-fingerprint', fingerprint);
    if (!doc || doc.isTrashed) return undefined;
    return normalizeDocumentRecord(doc);
  },

  async saveDocument(doc: ScannedDocument): Promise<ScannedDocument> {
    try {
      const db = await getDB();
      const normalized = normalizeDocumentRecord({
        ...doc,
        fileSizeBytes: estimateDocumentBytes(doc),
        updatedAt: Date.now(),
      });
      const tx = db.transaction('documents', 'readwrite');
      await tx.store.put(normalized);
      await tx.done;
      return normalized;
    } catch (err) {
      throw new Error(formatStorageError(err));
    }
  },

  async markDocumentOpened(id: string): Promise<ScannedDocument | null> {
    const db = await getDB();
    const tx = db.transaction('documents', 'readwrite');
    const existing = await tx.store.get(id);
    if (!existing) {
      await tx.done;
      return null;
    }
    const updated = normalizeDocumentRecord({
      ...existing,
      lastOpenedAt: Date.now(),
    });
    await tx.store.put(updated);
    await tx.done;
    return updated;
  },

  async duplicateDocument(id: string): Promise<ScannedDocument | null> {
    const existing = await this.getDocument(id);
    if (!existing) return null;
    const now = Date.now();
    const copy: ScannedDocument = {
      ...existing,
      id: generateId('doc'),
      name: `${existing.name} (Salinan)`,
      createdAt: now,
      updatedAt: now,
      lastOpenedAt: undefined,
      isTrashed: false,
      trashedAt: undefined,
      fingerprint: undefined,
      pages: existing.pages.map((p, idx) => ({
        ...p,
        id: generateId('page'),
        order: idx,
        createdAt: now,
        updatedAt: now,
      })),
    };
    return this.saveDocument(copy);
  },

  async renameDocument(id: string, newName: string): Promise<ScannedDocument | null> {
    const trimmed = newName.trim();
    if (!trimmed) return null;
    const db = await getDB();
    const tx = db.transaction('documents', 'readwrite');
    const existing = await tx.store.get(id);
    if (!existing) {
      await tx.done;
      return null;
    }
    const updated = normalizeDocumentRecord({
      ...existing,
      name: trimmed,
      updatedAt: Date.now(),
    });
    await tx.store.put(updated);
    await tx.done;
    return updated;
  },

  async toggleFavorite(id: string): Promise<ScannedDocument | null> {
    const db = await getDB();
    const tx = db.transaction('documents', 'readwrite');
    const existing = await tx.store.get(id);
    if (!existing) {
      await tx.done;
      return null;
    }
    const updated = normalizeDocumentRecord({
      ...existing,
      isFavorite: !existing.isFavorite,
      updatedAt: Date.now(),
    });
    await tx.store.put(updated);
    await tx.done;
    return updated;
  },

  async moveToTrash(id: string): Promise<ScannedDocument | null> {
    const db = await getDB();
    const tx = db.transaction('documents', 'readwrite');
    const existing = await tx.store.get(id);
    if (!existing) {
      await tx.done;
      return null;
    }
    const updated = normalizeDocumentRecord({
      ...existing,
      isTrashed: true,
      trashedAt: Date.now(),
      updatedAt: Date.now(),
    });
    await tx.store.put(updated);
    await tx.done;
    return updated;
  },

  async restoreFromTrash(id: string): Promise<ScannedDocument | null> {
    const db = await getDB();
    const tx = db.transaction('documents', 'readwrite');
    const existing = await tx.store.get(id);
    if (!existing) {
      await tx.done;
      return null;
    }
    const updated = normalizeDocumentRecord({
      ...existing,
      isTrashed: false,
      trashedAt: undefined,
      updatedAt: Date.now(),
    });
    await tx.store.put(updated);
    await tx.done;
    return updated;
  },

  async deleteDocumentPermanently(id: string): Promise<void> {
    const db = await getDB();
    const tx = db.transaction('documents', 'readwrite');
    await tx.store.delete(id);
    await tx.done;
  },

  async deleteDocument(id: string): Promise<void> {
    return this.deleteDocumentPermanently(id);
  },

  async deleteMultipleDocuments(ids: string[]): Promise<void> {
    const db = await getDB();
    const tx = db.transaction('documents', 'readwrite');
    for (const id of ids) {
      await tx.store.delete(id);
    }
    await tx.done;
  },

  async emptyTrash(): Promise<number> {
    const all = await this.listDocuments(true);
    const trashedIds = all.filter((d) => d.isTrashed).map((d) => d.id);
    if (trashedIds.length > 0) {
      await this.deleteMultipleDocuments(trashedIds);
    }
    return trashedIds.length;
  },

  async clearAllDocuments(): Promise<void> {
    const db = await getDB();
    const tx = db.transaction(['documents', 'folders'], 'readwrite');
    await tx.objectStore('documents').clear();
    await tx.objectStore('folders').clear();
    await tx.done;
  },

  // Folders CRUD
  async listFolders(): Promise<DocumentFolder[]> {
    const db = await getDB();
    const folders = await db.getAllFromIndex('folders', 'by-name');
    return folders;
  },

  async createFolder(name: string): Promise<DocumentFolder> {
    const trimmed = name.trim();
    if (!trimmed) {
      throw new Error('Nama folder tidak boleh kosong.');
    }
    const db = await getDB();
    const now = Date.now();
    const folder: DocumentFolder = {
      id: generateId('fld'),
      name: trimmed,
      createdAt: now,
      updatedAt: now,
    };
    const tx = db.transaction('folders', 'readwrite');
    await tx.store.put(folder);
    await tx.done;
    return folder;
  },

  async deleteFolder(folderId: string): Promise<void> {
    const db = await getDB();
    const docs = await this.listDocuments(true);
    const tx = db.transaction(['folders', 'documents'], 'readwrite');
    await tx.objectStore('folders').delete(folderId);
    for (const doc of docs) {
      if (doc.folderId === folderId) {
        await tx.objectStore('documents').put({ ...doc, folderId: null, updatedAt: Date.now() });
      }
    }
    await tx.done;
  },

  async getUserProfile(): Promise<LocalUserProfile> {
    const db = await getDB();
    const existing = await db.get('profile', 'local-user');
    if (existing) {
      const normalizedName = getDisplayNameOrDefault(existing.displayName);
      const merged: LocalUserProfile = {
        ...DEFAULT_USER_PROFILE,
        ...existing,
        displayName: normalizedName,
        customCategories: Array.isArray(existing.customCategories) ? existing.customCategories : [],
      };
      if (existing.displayName !== normalizedName) {
        await db.put('profile', merged);
      }
      return merged;
    }
    await db.put('profile', DEFAULT_USER_PROFILE);
    return DEFAULT_USER_PROFILE;
  },

  async saveUserProfile(profile: Partial<LocalUserProfile>): Promise<LocalUserProfile> {
    const db = await getDB();
    const current = await this.getUserProfile();
    const nextDisplayName =
      profile.displayName !== undefined
        ? getDisplayNameOrDefault(profile.displayName)
        : getDisplayNameOrDefault(current.displayName);
    const next: LocalUserProfile = {
      ...current,
      ...profile,
      id: 'local-user',
      displayName: nextDisplayName,
      updatedAt: Date.now(),
    };
    await db.put('profile', next);
    return next;
  },

  async getBackupMetadata(): Promise<BackupMetadataRecord | undefined> {
    const db = await getDB();
    return db.get('backupMetadata', 'latest-backup');
  },

  async getStorageStats(): Promise<{
    documentCount: number;
    trashedCount: number;
    pageCount: number;
    folderCount: number;
    estimatedBytes: number;
    quotaBytes: number | null;
    usageBytes: number | null;
    percentUsed: number | null;
    nearQuotaLimit: boolean;
  }> {
    const [docs, folders] = await Promise.all([this.listDocuments(true), this.listFolders()]);
    let pageCount = 0;
    let estimatedBytes = 0;
    let trashedCount = 0;
    for (const doc of docs) {
      if (doc.isTrashed) trashedCount++;
      pageCount += doc.pages.length;
      estimatedBytes += doc.fileSizeBytes || estimateDocumentBytes(doc);
    }
    let quotaBytes: number | null = null;
    let usageBytes: number | null = null;
    let percentUsed: number | null = null;
    let nearQuotaLimit = false;
    if (typeof navigator !== 'undefined' && navigator.storage?.estimate) {
      try {
        const estimate = await navigator.storage.estimate();
        quotaBytes = estimate.quota ?? null;
        usageBytes = estimate.usage ?? null;
        if (quotaBytes && usageBytes !== null) {
          percentUsed = Math.min(100, Math.round((usageBytes / quotaBytes) * 1000) / 10);
          nearQuotaLimit = percentUsed >= 80;
        }
      } catch {
        // Ignore on browsers that block storage estimate
      }
    }
    return {
      documentCount: docs.length - trashedCount,
      trashedCount,
      pageCount,
      folderCount: folders.length,
      estimatedBytes,
      quotaBytes,
      usageBytes,
      percentUsed,
      nearQuotaLimit,
    };
  },

  async exportBackupJson(): Promise<string> {
    const [documents, folders, profile] = await Promise.all([
      this.listDocuments(true),
      this.listFolders(),
      this.getUserProfile(),
    ]);
    const db = await getDB();
    await db.put('backupMetadata', {
      id: 'latest-backup',
      lastExportedAt: Date.now(),
      documentCount: documents.length,
      schemaVersion: 2,
    });
    return JSON.stringify(
      {
        app: 'VISCANER',
        schemaVersion: 2,
        exportedAt: new Date().toISOString(),
        profile,
        folders,
        documents,
      },
      null,
      2
    );
  },

  async importBackupJson(
    rawJson: string,
    duplicateStrategy: 'overwrite' | 'keep-both' = 'keep-both'
  ): Promise<{ imported: number; skipped: number; foldersImported: number }> {
    const check = validateBackupJson(rawJson);
    if (!check.valid) {
      throw new Error(check.error || 'Format file backup VISCANER tidak valid.');
    }

    const parsed = JSON.parse(rawJson) as {
      documents: ScannedDocument[];
      folders?: DocumentFolder[];
      profile?: LocalUserProfile;
    };

    const db = await getDB();
    let imported = 0;
    let skipped = 0;
    let foldersImported = 0;

    if (Array.isArray(parsed.folders)) {
      const ftx = db.transaction('folders', 'readwrite');
      for (const fld of parsed.folders) {
        if (fld && typeof fld.id === 'string' && typeof fld.name === 'string') {
          await ftx.store.put(fld);
          foldersImported++;
        }
      }
      await ftx.done;
    }

    const tx = db.transaction('documents', 'readwrite');
    for (const rawDoc of parsed.documents) {
      if (!rawDoc || typeof rawDoc.id !== 'string' || !Array.isArray(rawDoc.pages)) {
        skipped++;
        continue;
      }
      const existing = await tx.store.get(rawDoc.id);
      let toSave = normalizeDocumentRecord(rawDoc);
      if (existing && duplicateStrategy === 'keep-both') {
        toSave = {
          ...toSave,
          id: generateId('doc'),
          name: `${toSave.name} (Pulihan)`,
          updatedAt: Date.now(),
        };
      }
      await tx.store.put(toSave);
      imported++;
    }
    await tx.done;

    if (parsed.profile) {
      await this.saveUserProfile(parsed.profile);
    }

    const prevMeta = await db.get('backupMetadata', 'latest-backup');
    await db.put('backupMetadata', {
      id: 'latest-backup',
      lastExportedAt: prevMeta?.lastExportedAt,
      lastImportedAt: Date.now(),
      documentCount: imported,
      schemaVersion: 2,
    });

    return { imported, skipped, foldersImported };
  },

  async runStorageSelfTest(): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
    const start = performance.now();
    try {
      const db = await getDB();
      const testKey = '__qa_selftest_folder__';
      const now = Date.now();
      await db.put('folders', { id: testKey, name: 'QA Self Test', createdAt: now, updatedAt: now });
      const readBack = await db.get('folders', testKey);
      await db.delete('folders', testKey);
      if (!readBack || readBack.id !== testKey) {
        return { ok: false, latencyMs: Math.round(performance.now() - start), error: 'Read-back mismatch' };
      }
      return { ok: true, latencyMs: Math.round(performance.now() - start) };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Math.round(performance.now() - start),
        error: err instanceof Error ? err.message : 'IndexedDB self-test gagal',
      };
    }
  },
};
