import React, { useMemo, useRef, useState } from 'react';
import {
  Camera,
  ChevronRight,
  Crown,
  FileOutput,
  FileText,
  FileType2,
  ImagePlus,
  LayoutGrid,
  List,
  Minimize2,
  PenTool,
  ScanLine,
  ScanText,
  Upload,
  Wrench,
} from 'lucide-react';
import type { EntitlementSnapshot } from '../types/monetization';
import { searchDocumentsSmart } from '../services/documentIntelligenceService';
import { isNativeAndroid, pickNativeAndroidGalleryImages } from '../services/nativeBridge';
import {
  getDisplayNameOrDefault,
  type DocumentFolder,
  type LocalUserProfile,
  type NavTab,
  type ScannedDocument,
  type ToolWorkspaceId,
} from '../types/document';
import { groupDocumentsByDate } from '../utils/formatters';
import { getTranslations } from '../utils/i18n';
import { DocumentCard, DocumentListItem } from './DocumentCard';
import {
  EmptyState,
  LoadingState,
  PrimaryButton,
  SearchBar,
  SecondaryButton,
} from './ui/DesignPrimitives';
import { FeatureGrid, type FeatureGridItem } from './ui/FeatureGrid';

interface HomeViewProps {
  profile: LocalUserProfile;
  documents: ScannedDocument[];
  folders: DocumentFolder[];
  loading: boolean;
  entitlement?: EntitlementSnapshot;
  searchInputRef?: React.RefObject<HTMLInputElement | null>;
  onScanCamera: () => void;
  onUploadFiles: (files: FileList) => void;
  onImportDataUrls: (dataUrls: string[]) => void;
  onImportPdf: (file: File) => void;
  onOpenToolWorkspace: (toolId: ToolWorkspaceId) => void;
  onNavigateTab: (tab: NavTab) => void;
  onOpenDocument: (doc: ScannedDocument) => void;
  onOpenDocumentOcr: (doc: ScannedDocument) => void;
  onRenameDocument: (id: string, newName: string) => Promise<void>;
  onDuplicateDocument: (doc: ScannedDocument) => Promise<void>;
  onToggleFavorite: (doc: ScannedDocument) => Promise<void>;
  onDeleteDocument: (doc: ScannedDocument) => void;
  onShareDocument: (doc: ScannedDocument) => Promise<void>;
  onOpenProPaywall?: () => void;
  onToast: (message: string, tone?: 'info' | 'success' | 'error') => void;
}

export const HomeView: React.FC<HomeViewProps> = ({
  profile,
  documents,
  folders,
  loading,
  entitlement,
  searchInputRef,
  onScanCamera,
  onUploadFiles,
  onImportDataUrls,
  onImportPdf,
  onOpenToolWorkspace,
  onNavigateTab,
  onOpenDocument,
  onRenameDocument,
  onDuplicateDocument,
  onToggleFavorite,
  onDeleteDocument,
  onShareDocument,
  onOpenProPaywall,
  onToast,
}) => {
  const [query, setQuery] = useState('');
  const [viewMode, setViewMode] = useState<'list' | 'grid'>('list');

  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const pdfInputRef = useRef<HTMLInputElement | null>(null);
  const t = getTranslations(profile.language);

  const activeDocuments = useMemo(
    () => documents.filter((d) => !d.isTrashed),
    [documents]
  );

  const folderMap = useMemo(() => {
    const map = new Map<string, string>();
    folders.forEach((f) => map.set(f.id, f.name));
    return map;
  }, [folders]);

  const { filteredDocs, matchHintMap } = useMemo(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      return {
        filteredDocs: [...activeDocuments].sort((a, b) => b.updatedAt - a.updatedAt),
        matchHintMap: new Map<string, string>(),
      };
    }
    const results = searchDocumentsSmart(activeDocuments, trimmed, { folderMap });
    const hints = new Map<string, string>();
    for (const res of results) {
      const firstMatch = res.matchedFields[0];
      if (firstMatch) {
        hints.set(res.doc.id, `Cocok (${firstMatch.label}): ${firstMatch.snippet}`);
      }
    }
    return {
      filteredDocs: results.map((r) => r.doc),
      matchHintMap: hints,
    };
  }, [activeDocuments, folderMap, query]);

  const groupedDocs = useMemo(() => groupDocumentsByDate(filteredDocs), [filteredDocs]);

  const handleOpenImagePicker = async () => {
    if (isNativeAndroid()) {
      const res = await pickNativeAndroidGalleryImages(true);
      if (res.status === 'ok' && res.dataUrls.length > 0) {
        onImportDataUrls(res.dataUrls);
        return;
      }
      if (res.status === 'cancelled') return;
      if (res.status === 'error') {
        onToast('Membuka pemilih file perangkat...', 'info');
      }
    }
    imageInputRef.current?.click();
  };

  const quickFeatures: FeatureGridItem[] = [
    {
      id: 'smart-scan',
      label: 'Smart Scan',
      tone: 'blue',
      icon: <ScanLine className="w-5 h-5" />,
      onClick: onScanCamera,
    },
    {
      id: 'pdf-tools',
      label: 'PDF Tools',
      tone: 'rose',
      icon: <Wrench className="w-5 h-5" />,
      onClick: () => onNavigateTab('tools'),
    },
    {
      id: 'sign-document',
      label: 'TTD Dokumen',
      tone: 'indigo',
      icon: <PenTool className="w-5 h-5" />,
      onClick: () => onOpenToolWorkspace('sign-document'),
    },
    {
      id: 'image-import',
      label: 'Image Import',
      tone: 'green',
      icon: <ImagePlus className="w-5 h-5" />,
      onClick: () => void handleOpenImagePicker(),
    },
    {
      id: 'compress-pdf',
      label: 'Compress PDF',
      tone: 'coral',
      icon: <Minimize2 className="w-5 h-5" />,
      onClick: () => onOpenToolWorkspace('compress-pdf'),
    },
    {
      id: 'image-to-pdf',
      label: 'Image to PDF',
      tone: 'yellow',
      icon: <FileOutput className="w-5 h-5" />,
      onClick: () => onOpenToolWorkspace('image-to-pdf'),
    },
    {
      id: 'ocr-word',
      label: 'OCR to Word',
      tone: 'sky',
      icon: <FileType2 className="w-5 h-5" />,
      onClick: () => onOpenToolWorkspace('ocr-to-word'),
    },
    {
      id: 'ocr-text',
      label: 'OCR to Text',
      tone: 'mint',
      icon: <ScanText className="w-5 h-5" />,
      onClick: () => onOpenToolWorkspace('ocr-to-text'),
    },
  ];

  return (
    <div className="space-y-6">
      <input
        ref={imageInputRef}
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

      {/* Top Search & Friendly Greeting Row */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="font-display text-xl sm:text-2xl font-bold text-[#172033] tracking-tight truncate">
            {t.hello}, {getDisplayNameOrDefault(profile.displayName)} 👋
          </h1>
          <p className="text-xs sm:text-sm text-[#7A8495]">
            <span className="font-mono tabular-nums text-[#172033] font-medium">
              {activeDocuments.length}
            </span>{' '}
            {t.localDocsReady}
          </p>
        </div>

        <SearchBar
          value={query}
          onChange={setQuery}
          inputRef={searchInputRef}
          placeholder="Cari nama, no. dokumen, perusahaan, tanggal, atau teks OCR..."
          className="w-full lg:max-w-sm"
        />
      </div>

      {/* 8-Feature Pastel Quick Access Grid */}
      <section aria-label="Akses Cepat">
        <FeatureGrid items={quickFeatures} variant="compact" />
      </section>

      {/* Subtle VISCANER Pro Subscription Entry Card */}
      {onOpenProPaywall && (
        <section aria-label="VISCANER Pro">
          <button
            type="button"
            onClick={onOpenProPaywall}
            className={`btn-press w-full rounded-2xl border px-4 py-3 flex items-center justify-between gap-3 text-left transition-colors ${
              entitlement?.isProActive
                ? 'bg-[#EEFBF4] border-[#BBEAD1] text-[#175B3A]'
                : 'bg-white border-[#DCE8FA] hover:bg-[#F7FAFF] shadow-soft'
            }`}
          >
            <div className="flex items-center gap-3 min-w-0">
              <div
                className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${
                  entitlement?.isProActive
                    ? 'bg-[#D7F5E5] text-[#1B7A4A]'
                    : 'bg-[#EAF3FF] text-[#287FF5]'
                }`}
              >
                <Crown className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <p className="text-xs sm:text-sm font-bold text-[#172033] truncate">
                  {entitlement?.isProActive
                    ? 'VISCANER Pro Aktif — Bebas Iklan'
                    : 'Upgrade ke VISCANER Pro'}
                </p>
                <p className="text-[11px] sm:text-xs text-[#616C7E] truncate">
                  {entitlement?.isProActive
                    ? 'Akses tanpa batas untuk AI OCR, Terjemahan, dan Scan ke Excel.'
                    : 'Hilangkan iklan dan buka kuota tanpa batas untuk AI OCR & alat dokumen.'}
                </p>
              </div>
            </div>
            <ChevronRight className="w-4 h-4 text-[#7A8495] shrink-0" />
          </button>
        </section>
      )}

      {/* Recent Documents Section */}
      <section className="space-y-4">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <h2 className="font-display text-lg font-bold text-[#172033]">{t.recentDocs}</h2>
            {activeDocuments.length > 0 && (
              <span className="font-mono text-xs tabular-nums text-[#7A8495]">
                ({filteredDocs.length})
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            {activeDocuments.length > 0 && (
              <>
                <div className="inline-flex items-center gap-0.5 p-1 rounded-xl bg-white border border-[#E8EDF4]">
                  <button
                    type="button"
                    onClick={() => setViewMode('list')}
                    aria-label="Tampilan Daftar"
                    className={`p-1.5 rounded-lg min-w-[34px] min-h-[34px] flex items-center justify-center transition-colors ${
                      viewMode === 'list'
                        ? 'bg-[#EAF3FF] text-[#287FF5]'
                        : 'text-[#7A8495] hover:text-[#172033]'
                    }`}
                  >
                    <List className="w-4 h-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setViewMode('grid')}
                    aria-label="Tampilan Grid"
                    className={`p-1.5 rounded-lg min-w-[34px] min-h-[34px] flex items-center justify-center transition-colors ${
                      viewMode === 'grid'
                        ? 'bg-[#EAF3FF] text-[#287FF5]'
                        : 'text-[#7A8495] hover:text-[#172033]'
                    }`}
                  >
                    <LayoutGrid className="w-4 h-4" />
                  </button>
                </div>

                <button
                  type="button"
                  onClick={() => onNavigateTab('documents')}
                  className="text-xs font-semibold text-[#287FF5] hover:text-[#1C6FE0] px-2 py-2 min-h-[38px] whitespace-nowrap"
                >
                  {t.viewAll}
                </button>
              </>
            )}
          </div>
        </div>

        {loading ? (
          <LoadingState label="Memuat arsip dokumen lokal..." />
        ) : activeDocuments.length === 0 ? (
          <EmptyState
            icon={<FileText className="w-7 h-7" />}
            title="Belum ada dokumen yang dipindai"
            description="Mulai pindai dokumen dengan kamera, unggah foto dari galeri, atau impor file PDF untuk disimpan secara lokal."
            action={
              <>
                <PrimaryButton onClick={onScanCamera}>
                  <Camera className="w-4 h-4" />
                  Smart Scan
                </PrimaryButton>
                <SecondaryButton onClick={() => void handleOpenImagePicker()}>
                  <Upload className="w-4 h-4 text-[#287FF5]" />
                  Unggah Gambar
                </SecondaryButton>
              </>
            }
          />
        ) : filteredDocs.length === 0 ? (
          <EmptyState
            icon={<FileText className="w-6 h-6" />}
            title="Tidak ada dokumen yang cocok"
            description={`Tidak ditemukan dokumen untuk kata kunci "${query}".`}
            action={
              <SecondaryButton onClick={() => setQuery('')}>
                Reset Pencarian
              </SecondaryButton>
            }
          />
        ) : (
          <div className="space-y-6">
            {groupedDocs.map((group) => (
              <div key={group.label} className="space-y-2.5">
                <h3 className="text-xs font-semibold text-[#7A8495] px-0.5">
                  {group.label}
                </h3>
                {viewMode === 'list' ? (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    {group.documents.map((doc) => (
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
                        onShare={onShareDocument}
                      />
                    ))}
                  </div>
                ) : (
                  <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4">
                    {group.documents.map((doc) => (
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
                        onShare={onShareDocument}
                      />
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
};
