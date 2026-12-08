import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckSquare,
  FileInput,
  FileText,
  Folder,
  FolderPlus,
  LayoutGrid,
  List,
  Square,
  Star,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  analyzeDocumentIntelligence,
  getActiveDocumentOcrText,
  searchDocumentsSmart,
} from '../services/documentIntelligenceService';
import { isNativeAndroid, pickNativeAndroidGalleryImages } from '../services/nativeBridge';
import {
  DEFAULT_CATEGORIES,
  type DocumentFolder,
  type LocalUserProfile,
  type ScannedDocument,
} from '../types/document';
import { DocumentCard, DocumentListItem } from './DocumentCard';
import {
  EmptyState,
  PrimaryButton,
  SearchBar,
  SecondaryButton,
} from './ui/DesignPrimitives';

interface DocumentsViewProps {
  documents: ScannedDocument[];
  folders: DocumentFolder[];
  profile: LocalUserProfile;
  favoritesOnly?: boolean;
  searchInputRef?: React.RefObject<HTMLInputElement | null>;
  onOpenDocument: (doc: ScannedDocument) => void;
  onRenameDocument: (id: string, newName: string) => Promise<void>;
  onDuplicateDocument: (doc: ScannedDocument) => Promise<void>;
  onToggleFavorite: (doc: ScannedDocument) => Promise<void>;
  onDeleteDocument: (doc: ScannedDocument) => void;
  onRestoreDocument: (doc: ScannedDocument) => Promise<void>;
  onDeleteMultiple: (ids: string[], permanent: boolean) => Promise<void>;
  onEmptyTrash: () => Promise<void>;
  onCreateFolder: (name: string) => Promise<void>;
  onDeleteFolder: (folderId: string) => Promise<void>;
  onShareDocument: (doc: ScannedDocument) => Promise<void>;
  onUploadFiles: (files: FileList) => void;
  onImportDataUrls?: (dataUrls: string[]) => void;
  onImportPdf: (file: File) => void;
}

type DocScope = 'all' | 'recent' | 'favorites' | 'with-ocr' | 'needs-review' | 'trash';
type SortBy = 'newest' | 'opened' | 'name' | 'pages' | 'size';

export const DocumentsView: React.FC<DocumentsViewProps> = ({
  documents,
  folders,
  profile,
  favoritesOnly = false,
  searchInputRef,
  onOpenDocument,
  onRenameDocument,
  onDuplicateDocument,
  onToggleFavorite,
  onDeleteDocument,
  onRestoreDocument,
  onDeleteMultiple,
  onEmptyTrash,
  onCreateFolder,
  onDeleteFolder,
  onShareDocument,
  onUploadFiles,
  onImportDataUrls,
  onImportPdf,
}) => {
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState<DocScope>(favoritesOnly ? 'favorites' : 'all');
  const [categoryFilter, setCategoryFilter] = useState<string>('ALL');
  const [folderFilter, setFolderFilter] = useState<string>('ALL');
  const [sortBy, setSortBy] = useState<SortBy>('newest');
  const [viewMode, setViewMode] = useState<'list' | 'grid'>('list');
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  const [addingFolder, setAddingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [confirmDeleteFolderId, setConfirmDeleteFolderId] = useState<string | null>(null);
  const [confirmEmptyTrash, setConfirmEmptyTrash] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const pdfInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setScope(favoritesOnly ? 'favorites' : 'all');
    setSelectMode(false);
    setSelectedIds(new Set());
  }, [favoritesOnly]);

  const folderMap = useMemo(() => {
    const map = new Map<string, string>();
    folders.forEach((f) => map.set(f.id, f.name));
    return map;
  }, [folders]);

  const allCategories = useMemo(() => {
    const set = new Set<string>([...DEFAULT_CATEGORIES, ...(profile.customCategories ?? [])]);
    documents.forEach((d) => {
      if (d.category) set.add(d.category);
    });
    return Array.from(set);
  }, [documents, profile.customCategories]);

  const counts = useMemo(() => {
    let active = 0;
    let favorites = 0;
    let withOcr = 0;
    let needsReview = 0;
    let trash = 0;
    for (const d of documents) {
      if (d.isTrashed) {
        trash++;
      } else {
        active++;
        if (d.isFavorite) favorites++;
        const hasOcr = Boolean(getActiveDocumentOcrText(d).trim());
        if (hasOcr) {
          withOcr++;
          const intel = d.intelligence ?? analyzeDocumentIntelligence(d);
          if (intel.needsReview && !d.ocrReviewedAt) {
            needsReview++;
          }
        }
      }
    }
    return { active, favorites, withOcr, needsReview, trash };
  }, [documents]);

  const { visibleDocs, matchHintMap } = useMemo(() => {
    const scopedList = documents.filter((doc) => {
      if (favoritesOnly) {
        if (doc.isTrashed || !doc.isFavorite) return false;
      } else if (scope === 'trash') {
        if (!doc.isTrashed) return false;
      } else {
        if (doc.isTrashed) return false;
        if (scope === 'favorites' && !doc.isFavorite) return false;
        if (scope === 'with-ocr' && !getActiveDocumentOcrText(doc).trim()) return false;
        if (scope === 'needs-review') {
          const hasOcr = Boolean(getActiveDocumentOcrText(doc).trim());
          if (!hasOcr || doc.ocrReviewedAt) return false;
          const intel = doc.intelligence ?? analyzeDocumentIntelligence(doc);
          if (!intel.needsReview) return false;
        }
      }

      if (!favoritesOnly && scope !== 'trash') {
        if (categoryFilter !== 'ALL' && doc.category !== categoryFilter) return false;
        if (folderFilter !== 'ALL') {
          if (folderFilter === 'UNFILED' && doc.folderId) return false;
          if (folderFilter !== 'UNFILED' && doc.folderId !== folderFilter) return false;
        }
      }

      return true;
    });

    const trimmedQuery = query.trim();
    if (trimmedQuery) {
      const results = searchDocumentsSmart(scopedList, trimmedQuery, { folderMap });
      const hints = new Map<string, string>();
      for (const res of results) {
        const firstMatch = res.matchedFields[0];
        if (firstMatch) {
          hints.set(res.doc.id, `Cocok (${firstMatch.label}): ${firstMatch.snippet}`);
        }
      }
      return {
        visibleDocs: results.map((r) => r.doc),
        matchHintMap: hints,
      };
    }

    const sorted = [...scopedList].sort((a, b) => {
      if (scope === 'recent' || sortBy === 'opened') {
        return (b.lastOpenedAt || b.updatedAt) - (a.lastOpenedAt || a.updatedAt);
      }
      if (sortBy === 'name') return a.name.localeCompare(b.name, 'id');
      if (sortBy === 'pages') return b.pageCount - a.pageCount;
      if (sortBy === 'size') return (b.fileSizeBytes || 0) - (a.fileSizeBytes || 0);
      return b.updatedAt - a.updatedAt;
    });

    return {
      visibleDocs: sorted,
      matchHintMap: new Map<string, string>(),
    };
  }, [categoryFilter, documents, favoritesOnly, folderFilter, folderMap, query, scope, sortBy]);

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleBatchDelete = async () => {
    if (selectedIds.size === 0) return;
    await onDeleteMultiple(Array.from(selectedIds), scope === 'trash');
    setSelectedIds(new Set());
    setSelectMode(false);
  };

  const handleCreateFolderSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newFolderName.trim();
    if (!trimmed) return;
    await onCreateFolder(trimmed);
    setNewFolderName('');
    setAddingFolder(false);
  };

  const handleDeleteFolderConfirmed = async (folderId: string) => {
    await onDeleteFolder(folderId);
    if (folderFilter === folderId) setFolderFilter('ALL');
    setConfirmDeleteFolderId(null);
  };

  const handlePickPhotos = async () => {
    if (isNativeAndroid()) {
      const res = await pickNativeAndroidGalleryImages(true);
      if (res.status === 'ok' && res.dataUrls.length > 0 && onImportDataUrls) {
        onImportDataUrls(res.dataUrls);
        return;
      }
      if (res.status === 'cancelled') return;
    }
    fileInputRef.current?.click();
  };

  return (
    <div className="space-y-5">
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        multiple
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) {
            onUploadFiles(e.target.files);
            e.target.value = '';
          }
        }}
        className="sr-only"
      />
      <input
        ref={pdfInputRef}
        type="file"
        accept="application/pdf,.pdf"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) onImportPdf(f);
          e.target.value = '';
        }}
        className="sr-only"
      />

      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3.5">
        <div>
          <h1 className="font-display text-2xl font-bold text-[#172033]">
            {favoritesOnly
              ? 'Dokumen Favorit'
              : scope === 'trash'
                ? 'Sampah Dokumen'
                : 'Perpustakaan Dokumen'}
          </h1>
          <p className="text-sm text-[#7A8495] mt-0.5">
            {favoritesOnly
              ? 'Akses cepat dokumen penting yang Anda tandai bintang.'
              : 'Kelola folder, kategori, pencarian teks OCR, dan arsip lokal Anda.'}
          </p>
        </div>

        {!favoritesOnly && (
          <div className="flex flex-wrap items-center gap-2">
            {visibleDocs.length > 0 && (
              <SecondaryButton
                size="sm"
                onClick={() => {
                  setSelectMode((v) => !v);
                  setSelectedIds(new Set());
                }}
              >
                {selectMode ? (
                  <CheckSquare className="w-4 h-4 text-[#287FF5]" />
                ) : (
                  <Square className="w-4 h-4 text-[#7A8495]" />
                )}
                {selectMode ? 'Selesai' : 'Pilih'}
              </SecondaryButton>
            )}
            <SecondaryButton size="sm" onClick={() => pdfInputRef.current?.click()}>
              <FileInput className="w-4 h-4 text-[#287FF5]" />
              Impor PDF
            </SecondaryButton>
            <PrimaryButton size="sm" onClick={() => void handlePickPhotos()}>
              <Upload className="w-4 h-4" />
              Impor Foto
            </PrimaryButton>
          </div>
        )}
      </div>

      {/* Scope Tabs (Documents mode only) */}
      {!favoritesOnly && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="inline-flex flex-wrap items-center gap-1 p-1 bg-white rounded-2xl border border-[#E8EDF4] shadow-soft">
            {(
              [
                ['all', `Semua (${counts.active})`],
                ['recent', 'Terbaru'],
                ['favorites', `Favorit (${counts.favorites})`],
                ['with-ocr', `OCR (${counts.withOcr})`],
                ['needs-review', `Perlu Cek (${counts.needsReview})`],
                ['trash', `Sampah (${counts.trash})`],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                onClick={() => {
                  setScope(val);
                  setSelectMode(false);
                  setSelectedIds(new Set());
                }}
                className={`btn-press px-3 py-1.5 text-xs font-semibold rounded-xl transition-colors whitespace-nowrap min-h-[36px] inline-flex items-center gap-1.5 ${
                  scope === val
                    ? val === 'trash'
                      ? 'bg-[#EB6464] text-white'
                      : 'bg-[#287FF5] text-white'
                    : 'text-[#7A8495] hover:text-[#172033]'
                }`}
              >
                {val === 'favorites' && <Star className="w-3.5 h-3.5" />}
                {val === 'trash' && <Trash2 className="w-3.5 h-3.5" />}
                {label}
              </button>
            ))}
          </div>

          <div className="inline-flex items-center gap-0.5 p-1 bg-white rounded-xl border border-[#E8EDF4]">
            <button
              type="button"
              onClick={() => setViewMode('list')}
              aria-label="Tampilan Daftar"
              className={`p-1.5 rounded-lg min-w-[34px] min-h-[34px] flex items-center justify-center ${
                viewMode === 'list' ? 'bg-[#EAF3FF] text-[#287FF5]' : 'text-[#7A8495]'
              }`}
            >
              <List className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => setViewMode('grid')}
              aria-label="Tampilan Grid"
              className={`p-1.5 rounded-lg min-w-[34px] min-h-[34px] flex items-center justify-center ${
                viewMode === 'grid' ? 'bg-[#EAF3FF] text-[#287FF5]' : 'text-[#7A8495]'
              }`}
            >
              <LayoutGrid className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {/* Folders Bar (Documents mode, non-trash) */}
      {!favoritesOnly && scope !== 'trash' && (
        <div className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-bold text-[#172033]">
              <Folder className="w-4 h-4 text-[#287FF5]" />
              <span>Folder</span>
            </div>
            {!addingFolder ? (
              <button
                type="button"
                onClick={() => setAddingFolder(true)}
                className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#287FF5] hover:text-[#1C6FE0] min-h-[34px] px-2"
              >
                <FolderPlus className="w-3.5 h-3.5" />
                Folder Baru
              </button>
            ) : (
              <form
                onSubmit={(e) => void handleCreateFolderSubmit(e)}
                className="flex items-center gap-2"
              >
                <input
                  type="text"
                  value={newFolderName}
                  onChange={(e) => setNewFolderName(e.target.value)}
                  placeholder="Nama folder..."
                  maxLength={50}
                  autoFocus
                  className="rounded-xl border border-[#287FF5] bg-white px-3 py-1.5 text-xs text-[#172033] min-h-[36px]"
                />
                <PrimaryButton type="submit" size="sm">
                  Simpan
                </PrimaryButton>
                <button
                  type="button"
                  onClick={() => {
                    setAddingFolder(false);
                    setNewFolderName('');
                  }}
                  aria-label="Batal"
                  className="p-1.5 text-[#7A8495] hover:text-[#172033]"
                >
                  <X className="w-4 h-4" />
                </button>
              </form>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {(
              [
                ['ALL', 'Semua Folder'],
                ['UNFILED', 'Tanpa Folder'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setFolderFilter(id)}
                className={`btn-press rounded-xl px-3 py-1.5 text-xs font-semibold transition-colors min-h-[36px] ${
                  folderFilter === id
                    ? 'bg-[#EAF3FF] text-[#287FF5]'
                    : 'bg-[#F7F9FC] text-[#7A8495] hover:text-[#172033]'
                }`}
              >
                {label}
              </button>
            ))}
            {folders.map((fld) => (
              <div key={fld.id} className="inline-flex items-center">
                <button
                  type="button"
                  onClick={() => setFolderFilter(fld.id)}
                  className={`rounded-l-xl px-3 py-1.5 text-xs font-semibold transition-colors min-h-[36px] ${
                    folderFilter === fld.id
                      ? 'bg-[#EAF3FF] text-[#287FF5]'
                      : 'bg-[#F7F9FC] text-[#7A8495] hover:text-[#172033]'
                  }`}
                >
                  {fld.name}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDeleteFolderId(fld.id)}
                  aria-label={`Hapus folder ${fld.name}`}
                  className={`rounded-r-xl px-2 py-1.5 min-h-[36px] ${
                    folderFilter === fld.id
                      ? 'bg-[#EAF3FF] text-[#287FF5]/70 hover:text-[#EB6464]'
                      : 'bg-[#F7F9FC] text-[#7A8495]/70 hover:text-[#EB6464]'
                  }`}
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>

          {confirmDeleteFolderId && (
            <div className="pt-2 border-t border-[#E8EDF4] flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="text-[#7A8495]">
                Hapus folder <strong className="text-[#172033]">{folderMap.get(confirmDeleteFolderId)}</strong>? Dokumen di dalamnya tetap aman.
              </span>
              <div className="flex items-center gap-2">
                <SecondaryButton size="sm" onClick={() => setConfirmDeleteFolderId(null)}>
                  Batal
                </SecondaryButton>
                <button
                  type="button"
                  onClick={() => void handleDeleteFolderConfirmed(confirmDeleteFolderId)}
                  className="rounded-xl bg-[#EB6464] hover:bg-[#D95151] px-3 py-1.5 text-xs font-semibold text-white min-h-[34px]"
                >
                  Hapus
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Trash Banner */}
      {!favoritesOnly && scope === 'trash' && counts.trash > 0 && (
        <div className="rounded-2xl bg-[#FDEFEF] border border-[#EB6464]/25 px-4 py-3.5 flex flex-wrap items-center justify-between gap-3">
          <p className="text-xs sm:text-sm text-[#172033]">
            Ada <strong className="font-mono tabular-nums">{counts.trash}</strong> dokumen di Sampah.
          </p>
          {!confirmEmptyTrash ? (
            <button
              type="button"
              onClick={() => setConfirmEmptyTrash(true)}
              className="btn-press inline-flex items-center gap-1.5 rounded-xl bg-[#EB6464] hover:bg-[#D95151] px-3.5 py-2 text-xs font-semibold text-white min-h-[38px]"
            >
              <Trash2 className="w-3.5 h-3.5" />
              Kosongkan Sampah
            </button>
          ) : (
            <div className="flex items-center gap-2">
              <SecondaryButton size="sm" onClick={() => setConfirmEmptyTrash(false)}>
                Batal
              </SecondaryButton>
              <button
                type="button"
                onClick={async () => {
                  await onEmptyTrash();
                  setConfirmEmptyTrash(false);
                }}
                className="rounded-xl bg-[#EB6464] hover:bg-[#D95151] px-3.5 py-2 text-xs font-semibold text-white min-h-[38px]"
              >
                Ya, Hapus Permanen
              </button>
            </div>
          )}
        </div>
      )}

      {/* Search, Category & Sort Controls */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
        <SearchBar
          value={query}
          onChange={setQuery}
          inputRef={searchInputRef}
          placeholder="Cari nama, no. dokumen, perusahaan, tanggal, nominal, tag, atau isi OCR..."
          className="flex-1 md:max-w-md"
        />

        <div className="flex flex-wrap items-center gap-2">
          {!favoritesOnly && scope !== 'trash' && (
            <select
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value)}
              aria-label="Filter kategori"
              className="rounded-xl border border-[#E8EDF4] bg-white px-3 py-2 text-xs font-medium text-[#172033] min-h-[42px]"
            >
              <option value="ALL">Semua Kategori</option>
              {allCategories.map((cat) => (
                <option key={cat} value={cat}>
                  {cat}
                </option>
              ))}
            </select>
          )}

          <select
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as SortBy)}
            aria-label="Urutkan dokumen"
            className="rounded-xl border border-[#E8EDF4] bg-white px-3 py-2 text-xs font-medium text-[#172033] min-h-[42px]"
          >
            <option value="newest">Terbaru Diperbarui</option>
            <option value="opened">Terakhir Dibuka</option>
            <option value="name">Nama (A–Z)</option>
            <option value="pages">Halaman Terbanyak</option>
            <option value="size">Ukuran Terbesar</option>
          </select>

          {favoritesOnly && (
            <div className="inline-flex items-center gap-0.5 p-1 bg-white rounded-xl border border-[#E8EDF4]">
              <button
                type="button"
                onClick={() => setViewMode('list')}
                aria-label="Daftar"
                className={`p-1.5 rounded-lg min-w-[34px] min-h-[34px] flex items-center justify-center ${
                  viewMode === 'list' ? 'bg-[#EAF3FF] text-[#287FF5]' : 'text-[#7A8495]'
                }`}
              >
                <List className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => setViewMode('grid')}
                aria-label="Grid"
                className={`p-1.5 rounded-lg min-w-[34px] min-h-[34px] flex items-center justify-center ${
                  viewMode === 'grid' ? 'bg-[#EAF3FF] text-[#287FF5]' : 'text-[#7A8495]'
                }`}
              >
                <LayoutGrid className="w-4 h-4" />
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Batch Multi-Select Bar */}
      {selectMode && selectedIds.size > 0 && (
        <div className="rounded-2xl bg-[#172033] text-white px-4 py-3 flex items-center justify-between gap-4">
          <span className="text-xs sm:text-sm font-medium">
            <span className="font-mono tabular-nums">{selectedIds.size}</span> dokumen dipilih
          </span>
          <button
            type="button"
            onClick={() => void handleBatchDelete()}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[#EB6464] hover:bg-[#D95151] px-3.5 py-2 text-xs font-semibold text-white min-h-[38px]"
          >
            <Trash2 className="w-3.5 h-3.5" />
            {scope === 'trash' ? 'Hapus Permanen' : 'Pindahkan ke Sampah'}
          </button>
        </div>
      )}

      {/* Results List / Grid */}
      {visibleDocs.length === 0 ? (
        <EmptyState
          icon={favoritesOnly ? <Star className="w-6 h-6" /> : <FileText className="w-6 h-6" />}
          title={
            favoritesOnly
              ? 'Belum ada dokumen favorit'
              : scope === 'trash'
                ? 'Sampah kosong'
                : 'Tidak ada dokumen ditemukan'
          }
          description={
            favoritesOnly
              ? 'Ketuk ikon bintang pada dokumen penting Anda agar langsung muncul di sini.'
              : scope === 'trash'
                ? 'Dokumen yang Anda hapus sementara akan tampil di sini.'
                : 'Coba ubah filter pencarian atau unggah dokumen baru.'
          }
        />
      ) : viewMode === 'list' ? (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {visibleDocs.map((doc) => (
            <DocumentListItem
              key={doc.id}
              doc={doc}
              folderName={doc.folderId ? folderMap.get(doc.folderId) : undefined}
              searchMatchHint={matchHintMap.get(doc.id)}
              onOpen={onOpenDocument}
              onRename={onRenameDocument}
              onDuplicate={onDuplicateDocument}
              onToggleFavorite={onToggleFavorite}
              onDelete={onDeleteDocument}
              onRestore={doc.isTrashed ? onRestoreDocument : undefined}
              onShare={onShareDocument}
              selectable={selectMode}
              selected={selectedIds.has(doc.id)}
              onToggleSelect={toggleSelect}
            />
          ))}
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4">
          {visibleDocs.map((doc) => (
            <DocumentCard
              key={doc.id}
              doc={doc}
              viewMode="grid"
              folderName={doc.folderId ? folderMap.get(doc.folderId) : undefined}
              searchMatchHint={matchHintMap.get(doc.id)}
              onOpen={onOpenDocument}
              onRename={onRenameDocument}
              onDuplicate={onDuplicateDocument}
              onToggleFavorite={onToggleFavorite}
              onDelete={onDeleteDocument}
              onRestore={doc.isTrashed ? onRestoreDocument : undefined}
              onShare={onShareDocument}
              selectable={selectMode}
              selected={selectedIds.has(doc.id)}
              onToggleSelect={toggleSelect}
            />
          ))}
        </div>
      )}
    </div>
  );
};
