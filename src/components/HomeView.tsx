import React, { useMemo, useRef, useState } from 'react';
import {
  Camera,
  FileInput,
  FileOutput,
  FileText,
  FileType2,
  ImagePlus,
  LayoutGrid,
  List,
  Minimize2,
  ScanLine,
  ScanText,
  Upload,
  Wrench,
} from 'lucide-react';
import { isNativeAndroid, pickNativeAndroidGalleryImages } from '../services/nativeBridge';
import { exportTextAsWordDoc } from '../services/pdfService';
import type {
  DocumentFolder,
  LocalUserProfile,
  NavTab,
  ScannedDocument,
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
  searchInputRef?: React.RefObject<HTMLInputElement | null>;
  onScanCamera: () => void;
  onUploadFiles: (files: FileList) => void;
  onImportDataUrls: (dataUrls: string[]) => void;
  onImportPdf: (file: File) => void;
  onOpenTools: (initialTool?: 'merge' | 'split' | 'rotate' | 'optimize') => void;
  onNavigateTab: (tab: NavTab) => void;
  onOpenDocument: (doc: ScannedDocument) => void;
  onOpenDocumentOcr: (doc: ScannedDocument) => void;
  onRenameDocument: (id: string, newName: string) => Promise<void>;
  onDuplicateDocument: (doc: ScannedDocument) => Promise<void>;
  onToggleFavorite: (doc: ScannedDocument) => Promise<void>;
  onDeleteDocument: (doc: ScannedDocument) => void;
  onShareDocument: (doc: ScannedDocument) => Promise<void>;
  onToast: (message: string, tone?: 'info' | 'success' | 'error') => void;
}

export const HomeView: React.FC<HomeViewProps> = ({
  profile,
  documents,
  folders,
  loading,
  searchInputRef,
  onScanCamera,
  onUploadFiles,
  onImportDataUrls,
  onImportPdf,
  onOpenTools,
  onNavigateTab,
  onOpenDocument,
  onOpenDocumentOcr,
  onRenameDocument,
  onDuplicateDocument,
  onToggleFavorite,
  onDeleteDocument,
  onShareDocument,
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

  const filteredDocs = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = activeDocuments.filter((doc) => {
      if (!q) return true;
      return (
        doc.name.toLowerCase().includes(q) ||
        doc.ocrText.toLowerCase().includes(q) ||
        doc.category.toLowerCase().includes(q) ||
        doc.tags.some((t) => t.toLowerCase().includes(q))
      );
    });
    return [...list].sort((a, b) => b.updatedAt - a.updatedAt);
  }, [activeDocuments, query]);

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

  const handleOcrToTextShortcut = () => {
    const firstImageDoc = activeDocuments.find((d) => d.pages.length > 0);
    if (firstImageDoc) {
      onOpenDocumentOcr(firstImageDoc);
    } else {
      onToast('Pilih gambar atau pindai dokumen terlebih dahulu untuk menjalankan AI OCR.', 'info');
      void handleOpenImagePicker();
    }
  };

  const handleOcrToWordShortcut = () => {
    const docWithOcr = activeDocuments.find((d) => d.ocrText.trim().length > 0);
    if (docWithOcr) {
      void exportTextAsWordDoc(docWithOcr.ocrText, docWithOcr.name, `${docWithOcr.name}_OCR`)
        .then(() =>
          onToast(`File Word (.doc) dari "${docWithOcr.name}" berhasil diekspor.`, 'success')
        )
        .catch((err) =>
          onToast(
            err instanceof Error ? err.message : 'Gagal mengekspor dokumen Word (.doc).',
            'error'
          )
        );
      return;
    }
    const firstImageDoc = activeDocuments.find((d) => d.pages.length > 0);
    if (firstImageDoc) {
      onOpenDocumentOcr(firstImageDoc);
      onToast('Jalankan AI OCR pada tab Teks lalu ketuk Export Word (.doc).', 'info');
    } else {
      onToast('Pilih gambar dokumen terlebih dahulu untuk OCR ke Word.', 'info');
      void handleOpenImagePicker();
    }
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
      onClick: () => onOpenTools('merge'),
    },
    {
      id: 'image-import',
      label: 'Image Import',
      tone: 'green',
      icon: <ImagePlus className="w-5 h-5" />,
      onClick: () => void handleOpenImagePicker(),
    },
    {
      id: 'import-pdf',
      label: 'Import PDF',
      tone: 'amber',
      icon: <FileInput className="w-5 h-5" />,
      onClick: () => pdfInputRef.current?.click(),
    },
    {
      id: 'compress-pdf',
      label: 'Compress PDF',
      tone: 'coral',
      icon: <Minimize2 className="w-5 h-5" />,
      onClick: () => onOpenTools('optimize'),
    },
    {
      id: 'image-to-pdf',
      label: 'Image to PDF',
      tone: 'yellow',
      icon: <FileOutput className="w-5 h-5" />,
      onClick: () => void handleOpenImagePicker(),
    },
    {
      id: 'ocr-word',
      label: 'OCR to Word',
      tone: 'sky',
      icon: <FileType2 className="w-5 h-5" />,
      onClick: handleOcrToWordShortcut,
    },
    {
      id: 'ocr-text',
      label: 'OCR to Text',
      tone: 'mint',
      icon: <ScanText className="w-5 h-5" />,
      onClick: handleOcrToTextShortcut,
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

      {/* Top Search & Desktop Welcome Row */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3.5">
        <div className="hidden lg:block min-w-0">
          <h1 className="font-display text-2xl font-bold text-[#172033] tracking-tight truncate">
            {t.hello}, {profile.displayName}
          </h1>
          <p className="text-sm text-[#7A8495]">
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
          placeholder={t.searchPlaceholder}
          className="w-full lg:max-w-sm"
        />
      </div>

      {/* 8-Feature Pastel Quick Access Grid */}
      <section aria-label="Akses Cepat">
        <FeatureGrid items={quickFeatures} variant="compact" />
      </section>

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
