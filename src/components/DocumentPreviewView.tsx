import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Camera,
  Check,
  CheckCircle2,
  Copy,
  CopyPlus,
  Download,
  Eraser,
  Eye,
  FileDown,
  FileSpreadsheet,
  FileText,
  FileType2,
  Image as ImageIcon,
  Images,
  Languages,
  Layers,
  Loader2,
  MoreHorizontal,
  Pencil,
  Plus,
  Printer,
  RefreshCw,
  RotateCcw,
  RotateCw,
  ScanText,
  Search,
  Share2,
  ShieldCheck,
  Sparkles,
  Stamp,
  Star,
  Tag,
  Trash2,
  Upload,
  Wand2,
  X,
} from 'lucide-react';
import { createThumbnailDataUrl } from '../services/cameraService';
import { generateId, mapDocTypeToCategory } from '../services/dbService';
import {
  analyzeDocumentIntelligence,
  collectDocumentTables,
  DOCUMENT_TYPE_LABELS_ID,
  ENTITY_LABELS_ID,
  getActiveDocumentOcrText,
  hasUserOcrEdits,
} from '../services/documentIntelligenceService';
import { renderProcessedDocument } from '../services/imageProcessor';
import {
  EXPORT_RESOLUTION_PRESETS,
  JPG_QUALITY_PRESETS,
  saveMultiPageJpgs,
  saveSinglePageJpg,
  shareMultiPageJpgs,
  shareSinglePageJpg,
  type ExportResolutionPreset,
  type JpgQualityPreset,
} from '../services/longImageService';
import { exportTextAsDocx } from '../services/docxService';
import { isOcrCancelledError, ocrService } from '../services/ocrService';
import {
  exportPageAsImage,
  exportPagesAsPdf,
  exportTextAsTxt,
  generateMultiPagePdfBlob,
  PDF_QUALITY_PRESETS,
  shareDocumentFile,
  sharePdfBlob,
  triggerBlobDownload,
  sanitizeFileName,
  type PdfValidationReport,
} from '../services/pdfService';
import { maybeShowPostExportInterstitial } from '../services/adMobBridge';
import { executeWithFeatureQuota } from '../services/entitlementService';
import { isNativeAndroid, pickNativeAndroidGalleryImages } from '../services/nativeBridge';
import type { MonetizedFeatureKey } from '../types/monetization';
import {
  DEFAULT_CATEGORIES,
  type DocumentFolder,
  type DocumentPage,
  type LocalUserProfile,
  type OcrEnginePreference,
  type PdfMarginMode,
  type PdfOrientation,
  type PdfPageSize,
  type PdfQualityPreset,
  type ScannedDocument,
  type ToolWorkspaceId,
} from '../types/document';
import { formatBytes, formatDocumentDate } from '../utils/formatters';
import { LongImageModal } from './LongImageModal';
import { BottomSheet, PrimaryButton, SecondaryButton } from './ui/DesignPrimitives';
import { PageThumbnail } from './ui/EditorAndCameraParts';

interface DocumentPreviewViewProps {
  document: ScannedDocument;
  profile: LocalUserProfile;
  folders: DocumentFolder[];
  initialTab?: 'scan' | 'text';
  onBack: () => void;
  onUpdateDocument: (doc: ScannedDocument) => Promise<void>;
  onAddPageCamera: () => void;
  onAddPageUpload: (files: FileList) => void;
  onAddPageDataUrls?: (dataUrls: string[]) => void;
  onReeditPage: (page: DocumentPage) => void;
  onOpenToolWorkspace?: (toolId: ToolWorkspaceId) => void;
  onOpenProPaywall?: (triggerFeature?: MonetizedFeatureKey) => void;
  onToast: (message: string, tone?: 'info' | 'success' | 'error') => void;
}

type PreviewTab = 'document' | 'text' | 'summary';

export const DocumentPreviewView: React.FC<DocumentPreviewViewProps> = ({
  document: doc,
  profile,
  folders,
  initialTab = 'scan',
  onBack,
  onUpdateDocument,
  onAddPageCamera,
  onAddPageUpload,
  onAddPageDataUrls,
  onReeditPage,
  onOpenToolWorkspace,
  onOpenProPaywall,
  onToast,
}) => {
  const [activeTab, setActiveTab] = useState<PreviewTab>(
    initialTab === 'text' ? 'text' : 'document'
  );
  const [selectedPageIdx, setSelectedPageIdx] = useState(0);
  const [isRenaming, setIsRenaming] = useState(false);
  const [draftName, setDraftName] = useState(doc.name);
  const [tagInput, setTagInput] = useState('');
  const [moreSheetOpen, setMoreSheetOpen] = useState(false);
  const [addPageSheetOpen, setAddPageSheetOpen] = useState(false);
  const [shareSheetOpen, setShareSheetOpen] = useState(false);
  const [longImageOpen, setLongImageOpen] = useState(false);
  const [shareJpgQuality, setShareJpgQuality] = useState<JpgQualityPreset>('high');
  const [shareResolution, setShareResolution] = useState<ExportResolutionPreset>('original');
  const [shareBusyAction, setShareBusyAction] = useState<string | null>(null);
  const [rotatingPageId, setRotatingPageId] = useState<string | null>(null);
  const [sharing, setSharing] = useState(false);

  // OCR & Document Intelligence state (WP-03 Hybrid + WP-04 Non-Destructive Review)
  const [ocrViewMode, setOcrViewMode] = useState<'edited' | 'original' | 'raw'>('edited');
  const [ocrEnginePref, setOcrEnginePref] = useState<OcrEnginePreference>('auto');
  const [ocrEditDraft, setOcrEditDraft] = useState(() => getActiveDocumentOcrText(doc));
  const [ocrSavePending, setOcrSavePending] = useState(false);
  const [ocrLoading, setOcrLoading] = useState(false);
  const [ocrProgressLabel, setOcrProgressLabel] = useState('');
  const [ocrProgressPct, setOcrProgressPct] = useState(0);
  const [ocrError, setOcrError] = useState<string | null>(null);
  const [ocrEmptyNotice, setOcrEmptyNotice] = useState(false);
  const [summaryLoading, setSummaryLoading] = useState(false);
  const [cleanupLoading, setCleanupLoading] = useState(false);
  const [ocrSearchQuery, setOcrSearchQuery] = useState('');
  const [copiedText, setCopiedText] = useState(false);
  const [copiedFieldKey, setCopiedFieldKey] = useState<string | null>(null);
  const [geminiConsentOpen, setGeminiConsentOpen] = useState(false);
  const [pendingGeminiOcrScope, setPendingGeminiOcrScope] = useState<'current' | 'all'>('all');
  const [cleanupConsentOpen, setCleanupConsentOpen] = useState(false);
  const [summaryConsentOpen, setSummaryConsentOpen] = useState(false);
  const localMlKitReady = ocrService.isLocalMlKitAvailable();

  const ocrAbortRef = useRef<AbortController | null>(null);
  const ocrDebounceRef = useRef<number | null>(null);
  const pendingOcrDraftRef = useRef<string | null>(null);
  const latestDocRef = useRef(doc);
  latestDocRef.current = doc;

  // Advanced PDF Export modal
  const [pdfModalOpen, setPdfModalOpen] = useState(false);
  const [pdfFileName, setPdfFileName] = useState(doc.name);
  const [pdfPageSize, setPdfPageSize] = useState<PdfPageSize>(
    doc.pdfMetadata.pageSize || profile.defaultPdfSize
  );
  const [pdfOrientation, setPdfOrientation] = useState<PdfOrientation>(
    doc.pdfMetadata.orientation || 'auto'
  );
  const [pdfQualityPreset, setPdfQualityPreset] = useState<PdfQualityPreset>(
    doc.pdfMetadata.qualityPreset || profile.defaultPdfCompression || 'standard'
  );
  const [pdfQuality, setPdfQuality] = useState<number>(
    doc.pdfMetadata.quality || profile.defaultPdfQuality
  );
  const [pdfMarginMode, setPdfMarginMode] = useState<PdfMarginMode>(
    doc.pdfMetadata.marginMode || 'compact'
  );
  const [includePageNumbers, setIncludePageNumbers] = useState<boolean>(
    doc.pdfMetadata.includePageNumbers ?? true
  );
  const [includeDateMetadata, setIncludeDateMetadata] = useState<boolean>(
    doc.pdfMetadata.includeDateMetadata ?? true
  );
  const [exportingPdf, setExportingPdf] = useState(false);
  const [pdfPreviewUrl, setPdfPreviewUrl] = useState<string | null>(null);
  const [pdfPreviewValidation, setPdfPreviewValidation] =
    useState<PdfValidationReport | null>(null);
  const [generatingPreviewPdf, setGeneratingPreviewPdf] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (ocrAbortRef.current) {
        ocrAbortRef.current.abort();
        ocrAbortRef.current = null;
        void ocrService.cancelActiveLocalOcr();
      }
    };
  }, []);

  const safeIdx = Math.min(selectedPageIdx, Math.max(0, doc.pages.length - 1));
  const currentPage = doc.pages[safeIdx];
  const allCategories = useMemo(
    () => [...DEFAULT_CATEGORIES, ...(profile.customCategories ?? [])],
    [profile.customCategories]
  );

  const persistEditedOcr = useCallback(
    (nextText: string) => {
      const current = latestDocRef.current;
      const matchesOriginal = nextText === (current.ocrText || '');
      const nextDoc: ScannedDocument = {
        ...current,
        editedOcrText: matchesOriginal ? undefined : nextText,
        ocrEditedAt: matchesOriginal ? undefined : Date.now(),
      };
      nextDoc.intelligence = analyzeDocumentIntelligence(nextDoc);
      void onUpdateDocument(nextDoc);
    },
    [onUpdateDocument]
  );

  const flushOcrDraft = useCallback(() => {
    if (ocrDebounceRef.current !== null) {
      window.clearTimeout(ocrDebounceRef.current);
      ocrDebounceRef.current = null;
    }
    const pending = pendingOcrDraftRef.current;
    if (pending !== null) {
      pendingOcrDraftRef.current = null;
      setOcrSavePending(false);
      if (pending !== getActiveDocumentOcrText(latestDocRef.current)) {
        persistEditedOcr(pending);
      }
    }
  }, [persistEditedOcr]);

  const activeDocOcrText = getActiveDocumentOcrText(doc);

  useEffect(() => {
    if (pendingOcrDraftRef.current === null || activeDocOcrText === pendingOcrDraftRef.current) {
      setOcrEditDraft(activeDocOcrText);
      pendingOcrDraftRef.current = null;
      setOcrSavePending(false);
    }
  }, [doc.id, activeDocOcrText]);

  useEffect(() => {
    return () => {
      if (ocrDebounceRef.current !== null) {
        window.clearTimeout(ocrDebounceRef.current);
        ocrDebounceRef.current = null;
      }
      const pending = pendingOcrDraftRef.current;
      if (pending !== null && pending !== getActiveDocumentOcrText(latestDocRef.current)) {
        pendingOcrDraftRef.current = null;
        persistEditedOcr(pending);
      }
    };
  }, [persistEditedOcr]);

  useEffect(() => {
    return () => {
      if (pdfPreviewUrl) URL.revokeObjectURL(pdfPreviewUrl);
    };
  }, [pdfPreviewUrl]);

  const handleClosePdfModal = () => {
    setPdfModalOpen(false);
    if (pdfPreviewUrl) {
      URL.revokeObjectURL(pdfPreviewUrl);
      setPdfPreviewUrl(null);
      setPdfPreviewValidation(null);
    }
  };

  const handleRenameCommit = async () => {
    const trimmed = draftName.trim();
    if (trimmed && trimmed !== doc.name) {
      await onUpdateDocument({ ...doc, name: trimmed });
      setPdfFileName(trimmed);
      onToast('Nama dokumen diperbarui.', 'success');
    } else {
      setDraftName(doc.name);
    }
    setIsRenaming(false);
  };

  const handleAddTag = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = tagInput.trim().replace(/^#/, '');
    if (!cleaned || doc.tags.includes(cleaned)) {
      setTagInput('');
      return;
    }
    await onUpdateDocument({ ...doc, tags: [...doc.tags, cleaned] });
    setTagInput('');
  };

  const handleRemoveTag = async (tag: string) => {
    await onUpdateDocument({ ...doc, tags: doc.tags.filter((t) => t !== tag) });
  };

  const reorderPages = async (fromIdx: number, toIdx: number) => {
    if (fromIdx === toIdx || toIdx < 0 || toIdx >= doc.pages.length) return;
    const nextPages = [...doc.pages];
    const [moved] = nextPages.splice(fromIdx, 1);
    nextPages.splice(toIdx, 0, moved);
    const reindexed = nextPages.map((p, idx) => ({ ...p, order: idx }));
    setSelectedPageIdx(toIdx);
    await onUpdateDocument({ ...doc, pages: reindexed, pageCount: reindexed.length });
  };

  const handleDuplicatePage = async (page: DocumentPage, idx: number) => {
    const now = Date.now();
    const cloned: DocumentPage = {
      ...page,
      id: generateId('page'),
      createdAt: now,
      updatedAt: now,
    };
    const nextPages = [...doc.pages];
    nextPages.splice(idx + 1, 0, cloned);
    const reindexed = nextPages.map((p, i) => ({ ...p, order: i }));
    setSelectedPageIdx(idx + 1);
    await onUpdateDocument({ ...doc, pages: reindexed, pageCount: reindexed.length });
    onToast(`Halaman ${idx + 1} diduplikasi.`, 'success');
  };

  const handleQuickRotatePage = async (page: DocumentPage) => {
    setRotatingPageId(page.id);
    try {
      const nextSettings = {
        ...page.settings,
        rotation: (page.settings.rotation + 90) % 360,
      };
      const rendered = await renderProcessedDocument(page.originalImage, nextSettings, {
        maxSide: 2200,
        quality: 0.92,
      });
      const thumbnailImage = await createThumbnailDataUrl(rendered.dataUrl, 360);
      const nextPages = doc.pages.map((p) =>
        p.id === page.id
          ? {
              ...p,
              processedImage: rendered.dataUrl,
              thumbnailImage,
              width: rendered.width,
              height: rendered.height,
              settings: nextSettings,
              updatedAt: Date.now(),
            }
          : p
      );
      await onUpdateDocument({ ...doc, pages: nextPages });
      onToast('Halaman diputar 90°.', 'success');
    } catch {
      onToast('Gagal memutar halaman.', 'error');
    } finally {
      setRotatingPageId(null);
    }
  };

  const handleDeletePage = async (pageId: string) => {
    if (doc.pages.length <= 1) {
      onToast('Dokumen minimal harus memiliki 1 halaman.', 'info');
      return;
    }
    const remaining = doc.pages
      .filter((p) => p.id !== pageId)
      .map((p, idx) => ({ ...p, order: idx }));
    setSelectedPageIdx((prev) => Math.min(prev, remaining.length - 1));
    await onUpdateDocument({ ...doc, pages: remaining, pageCount: remaining.length });
    onToast('Halaman dihapus.', 'success');
  };

  const handleCancelOcr = () => {
    ocrAbortRef.current?.abort();
    void ocrService.cancelActiveLocalOcr();
  };

  const requestRunOcr = (scope: 'current' | 'all', engineOverride?: OcrEnginePreference) => {
    if (!doc.pages.length) {
      onToast('Tambahkan halaman gambar terlebih dahulu untuk menjalankan OCR.', 'info');
      return;
    }
    const chosenEngine = engineOverride ?? ocrEnginePref;
    if (chosenEngine === 'gemini-ai' || !localMlKitReady) {
      setPendingGeminiOcrScope(scope);
      setActiveTab('text');
      setGeminiConsentOpen(true);
      return;
    }
    void handleRunOcr(scope, 'local-mlkit');
  };

  const handleRunOcr = async (scope: 'current' | 'all', engineOverride?: OcrEnginePreference) => {
    if (!doc.pages.length) {
      onToast('Tambahkan halaman gambar terlebih dahulu untuk menjalankan OCR.', 'info');
      return;
    }
    ocrAbortRef.current?.abort();
    const controller = new AbortController();
    ocrAbortRef.current = controller;

    const chosenEngine = engineOverride ?? ocrEnginePref;
    setOcrError(null);
    setOcrEmptyNotice(false);
    setOcrLoading(true);
    setOcrProgressPct(5);
    setActiveTab('text');

    try {
      const updatedPages = [...doc.pages];
      const indices = scope === 'current' ? [safeIdx] : doc.pages.map((_, idx) => idx);
      let detectedType = doc.documentType;
      let anyPartial = false;
      let anyCompleted = false;
      let lastEngineUsed: string | undefined;

      for (let step = 0; step < indices.length; step++) {
        if (!mountedRef.current || controller.signal.aborted) {
          throw new Error('__OCR_CANCELLED__');
        }
        const idx = indices[step];
        const pg = updatedPages[idx];
        setOcrProgressPct(Math.round(((step + 0.25) / indices.length) * 90));
        setOcrProgressLabel(`Membaca teks halaman ${idx + 1} dari ${doc.pages.length}...`);
        const ocrResult = await ocrService.extractTextFromPage(pg.processedImage, idx + 1, {
          engine: chosenEngine,
          allowGeminiFallback: chosenEngine === 'gemini-ai',
          signal: controller.signal,
          onProgress: (stage) => {
            if (mountedRef.current) setOcrProgressLabel(stage);
          },
        });
        if (!mountedRef.current || controller.signal.aborted) {
          throw new Error('__OCR_CANCELLED__');
        }
        // Preserve originalImage and processedImage completely untouched
        updatedPages[idx] = { ...pg, ocr: ocrResult, updatedAt: Date.now() };
        lastEngineUsed = ocrResult.engineUsed;
        if (idx === 0 || !detectedType) detectedType = ocrResult.documentType;
        if (ocrResult.ocrStatus === 'Partially Readable') anyPartial = true;
        if (ocrResult.ocrStatus === 'Completed') anyCompleted = true;
        setOcrProgressPct(Math.round(((step + 1) / indices.length) * 95));
      }

      if (!mountedRef.current) return;

      const combinedStructured = updatedPages
        .map((pg, idx) => {
          const text = pg.ocr?.structuredText?.trim() || pg.ocr?.extractedText?.trim();
          if (!text) return '';
          return updatedPages.length > 1 ? `--- Halaman ${idx + 1} ---\n${text}` : text;
        })
        .filter(Boolean)
        .join('\n\n');

      const combinedRaw = updatedPages
        .map((pg, idx) => {
          const text = pg.ocr?.rawText?.trim();
          if (!text) return '';
          return updatedPages.length > 1 ? `--- Halaman ${idx + 1} ---\n${text}` : text;
        })
        .filter(Boolean)
        .join('\n\n');

      const overallOcrStatus = !combinedStructured && !combinedRaw
        ? 'Partially Readable'
        : anyPartial
          ? 'Partially Readable'
          : anyCompleted
            ? 'Completed'
            : 'Failed';

      const nextDocBase: ScannedDocument = {
        ...latestDocRef.current,
        pages: updatedPages,
        ocrText: combinedStructured,
        rawOcrText: combinedRaw,
        editedOcrText: undefined,
        ocrEditedAt: undefined,
        ocrReviewedAt: undefined,
        ocrStatus: overallOcrStatus,
        documentType: detectedType,
      };
      const localIntelligence = analyzeDocumentIntelligence(nextDocBase);
      const nextDoc: ScannedDocument = {
        ...nextDocBase,
        documentType: detectedType || localIntelligence.classifiedType,
        category:
          doc.category === 'Personal' || doc.category === 'Other'
            ? mapDocTypeToCategory(detectedType || localIntelligence.classifiedType)
            : doc.category,
        intelligence: localIntelligence,
      };

      await onUpdateDocument(nextDoc);

      if (!mountedRef.current) return;
      setOcrProgressPct(100);
      if (!combinedStructured && !combinedRaw) {
        setOcrEmptyNotice(true);
        onToast('Tidak ada teks terbaca pada halaman ini.', 'info');
      } else {
        setOcrEmptyNotice(false);
        const engineTag =
          lastEngineUsed === 'mlkit-local'
            ? 'ML Kit Lokal (Offline)'
            : lastEngineUsed === 'gemini-ai'
              ? 'Gemini AI'
              : 'OCR Hybrid';
        onToast(`Ekstraksi ${engineTag} selesai dan tersimpan.`, 'success');
      }
    } catch (err) {
      if (!mountedRef.current) return;
      if (
        isOcrCancelledError(err) ||
        (err instanceof Error && err.message === '__OCR_CANCELLED__') ||
        controller.signal.aborted
      ) {
        onToast('Proses OCR dibatalkan.', 'info');
      } else {
        const message =
          err instanceof Error
            ? err.message
            : 'Layanan OCR sedang tidak dapat diproses. Dokumen Anda tetap aman tersimpan.';
        setOcrError(message);
        onToast(message, 'error');
      }
    } finally {
      if (ocrAbortRef.current === controller) {
        ocrAbortRef.current = null;
      }
      if (mountedRef.current) {
        setOcrLoading(false);
        setOcrProgressLabel('');
        setOcrProgressPct(0);
      }
    }
  };

  const handleRunSummary = async () => {
    flushOcrDraft();
    const sourceText = getActiveDocumentOcrText(latestDocRef.current).trim();
    if (!sourceText) {
      onToast('Jalankan OCR terlebih dahulu sebelum membuat ringkasan AI.', 'info');
      return;
    }
    setSummaryConsentOpen(false);
    setSummaryLoading(true);
    setActiveTab('summary');
    try {
      const current = latestDocRef.current;
      const gated = await executeWithFeatureQuota('ai_ocr_cloud', () =>
        ocrService.summarizeDocument(
          sourceText,
          current.name,
          current.documentType || intelligence.classifiedType
        )
      );
      if (!gated.ok || !gated.value) {
        if (gated.quotaExceeded) {
          onToast(gated.error || 'Kuota gratis harian tercapai.', 'info');
          onOpenProPaywall?.('ai_ocr_cloud');
        } else {
          onToast(gated.error || 'Gagal membuat ringkasan AI.', 'error');
        }
        return;
      }
      const result = gated.value;
      await onUpdateDocument({
        ...current,
        aiSummary: result,
        documentType: result.documentType || current.documentType,
      });
      onToast('Ringkasan AI Gemini berhasil dibuat.', 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal membuat ringkasan AI.', 'error');
    } finally {
      setSummaryLoading(false);
    }
  };

  const handleRunCleanup = async () => {
    const sourceText = ocrEditDraft.trim() || getActiveDocumentOcrText(doc).trim();
    if (!sourceText) return;
    setCleanupConsentOpen(false);
    flushOcrDraft();
    setCleanupLoading(true);
    try {
      const gated = await executeWithFeatureQuota('ai_ocr_cloud', () =>
        ocrService.cleanupOcrText(sourceText)
      );
      if (!gated.ok || typeof gated.value !== 'string') {
        if (gated.quotaExceeded) {
          onToast(gated.error || 'Kuota gratis harian tercapai.', 'info');
          onOpenProPaywall?.('ai_ocr_cloud');
        } else {
          onToast(gated.error || 'Gagal merapikan teks OCR.', 'error');
        }
        return;
      }
      const cleaned = gated.value;
      setOcrEditDraft(cleaned);
      pendingOcrDraftRef.current = null;
      setOcrViewMode('edited');
      const current = latestDocRef.current;
      const updatedDoc: ScannedDocument = {
        ...current,
        editedOcrText: cleaned,
        ocrEditedAt: Date.now(),
      };
      updatedDoc.intelligence = analyzeDocumentIntelligence(updatedDoc);
      await onUpdateDocument(updatedDoc);
      onToast('Teks hasil edit dirapikan (teks OCR asli & RAW tetap utuh).', 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal merapikan teks OCR.', 'error');
    } finally {
      setCleanupLoading(false);
    }
  };

  const handleRevertOcrEdits = async () => {
    if (ocrDebounceRef.current !== null) {
      window.clearTimeout(ocrDebounceRef.current);
      ocrDebounceRef.current = null;
    }
    pendingOcrDraftRef.current = null;
    setOcrSavePending(false);
    const originalText = doc.ocrText || doc.rawOcrText || '';
    setOcrEditDraft(originalText);
    const nextDoc: ScannedDocument = {
      ...latestDocRef.current,
      editedOcrText: undefined,
      ocrEditedAt: undefined,
    };
    nextDoc.intelligence = analyzeDocumentIntelligence(nextDoc);
    await onUpdateDocument(nextDoc);
    onToast('Dikembalikan ke teks asli hasil OCR.', 'success');
  };

  const handleMarkOcrReviewed = async () => {
    flushOcrDraft();
    const current = latestDocRef.current;
    const nextDoc: ScannedDocument = {
      ...current,
      ocrReviewedAt: Date.now(),
    };
    nextDoc.intelligence = analyzeDocumentIntelligence(nextDoc);
    await onUpdateDocument(nextDoc);
    onToast('Hasil OCR ditandai sudah diperiksa.', 'success');
  };

  const handleApplySuggestedMetadata = async () => {
    const current = latestDocRef.current;
    const mergedTags = Array.from(
      new Set([...current.tags, ...intelligence.suggestedTags])
    ).slice(0, 10);
    await onUpdateDocument({
      ...current,
      category: intelligence.suggestedCategory || current.category,
      documentType: intelligence.classifiedType,
      tags: mergedTags,
      intelligence,
    });
    onToast(
      `Kategori "${intelligence.suggestedCategory}" & tag lokal diterapkan.`,
      'success'
    );
  };

  const activeDisplayedText =
    ocrViewMode === 'raw'
      ? doc.rawOcrText || doc.ocrText || ocrEditDraft
      : ocrViewMode === 'original'
        ? doc.ocrText || doc.rawOcrText || ''
        : ocrEditDraft;

  const handleCopyText = async () => {
    if (!activeDisplayedText?.trim()) return;
    try {
      await navigator.clipboard.writeText(activeDisplayedText);
      setCopiedText(true);
      onToast('Teks disalin ke clipboard.', 'success');
      window.setTimeout(() => setCopiedText(false), 1800);
    } catch {
      onToast('Tidak dapat menyalin teks di browser ini.', 'error');
    }
  };

  const handleCopyEntityValue = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedFieldKey(key);
      onToast('Nilai berhasil disalin.', 'success');
      window.setTimeout(() => setCopiedFieldKey(null), 1500);
    } catch {
      onToast('Tidak dapat menyalin nilai di browser ini.', 'error');
    }
  };

  const handleSharePdfDirect = async () => {
    setSharing(true);
    setShareBusyAction('pdf');
    try {
      if (doc.pages.length === 0 && doc.pdfMetadata.importedPdfDataUrl) {
        const resp = await fetch(doc.pdfMetadata.importedPdfDataUrl);
        const blob = await resp.blob();
        const res = await sharePdfBlob(blob, doc.name, doc.pageCount);
        onToast(
          res === 'shared'
            ? 'Dokumen PDF siap dibagikan.'
            : 'File PDF disimpan agar mudah dibagikan.',
          'success'
        );
        setShareSheetOpen(false);
        return;
      }
      const res = await shareDocumentFile(doc.pages, doc.name);
      onToast(
        res === 'shared'
          ? 'Dokumen PDF siap dibagikan.'
          : 'Browser mengunduh PDF agar mudah dibagikan.',
        'success'
      );
      setShareSheetOpen(false);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal membagikan dokumen PDF.', 'error');
    } finally {
      setSharing(false);
      setShareBusyAction(null);
    }
  };

  const handleOpenShareMenu = () => {
    if (doc.pages.length === 0 && doc.pdfMetadata.importedPdfDataUrl) {
      void handleSharePdfDirect();
      return;
    }
    setShareSheetOpen(true);
  };

  const handleShareOrSaveSingleJpg = async (mode: 'share' | 'save') => {
    if (!currentPage) return;
    setShareBusyAction(`single-${mode}`);
    try {
      const opts = {
        quality: JPG_QUALITY_PRESETS[shareJpgQuality].quality,
        maxWidth: EXPORT_RESOLUTION_PRESETS[shareResolution].maxWidth,
      };
      if (mode === 'share') {
        const { mode: resMode } = await shareSinglePageJpg(
          currentPage,
          doc.name,
          safeIdx + 1,
          opts
        );
        onToast(
          resMode === 'shared'
            ? `Halaman ${safeIdx + 1} (JPG) siap dibagikan.`
            : `Halaman ${safeIdx + 1} (JPG) diunduh.`,
          'success'
        );
      } else {
        const { artifact } = await saveSinglePageJpg(currentPage, doc.name, safeIdx + 1, opts);
        onToast(`Gambar "${artifact.fileName}" berhasil disimpan.`, 'success');
      }
      setShareSheetOpen(false);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal mengekspor halaman JPG.', 'error');
    } finally {
      setShareBusyAction(null);
    }
  };

  const handleShareOrSaveMultiJpg = async (mode: 'share' | 'save') => {
    if (!doc.pages.length) return;
    setShareBusyAction(`multi-${mode}`);
    try {
      const opts = {
        quality: JPG_QUALITY_PRESETS[shareJpgQuality].quality,
        maxWidth: EXPORT_RESOLUTION_PRESETS[shareResolution].maxWidth,
      };
      if (mode === 'share') {
        const { mode: resMode, artifacts } = await shareMultiPageJpgs(doc.pages, doc.name, opts);
        onToast(
          resMode === 'shared'
            ? `${artifacts.length} halaman JPG siap dibagikan.`
            : `${artifacts.length} file JPG diunduh.`,
          'success'
        );
      } else {
        const { savedCount } = await saveMultiPageJpgs(doc.pages, doc.name, opts);
        onToast(`${savedCount} halaman JPG berhasil disimpan.`, 'success');
      }
      setShareSheetOpen(false);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal mengekspor kumpulan JPG.', 'error');
    } finally {
      setShareBusyAction(null);
    }
  };

  const handlePreviewPdfInModal = async () => {
    if (!doc.pages.length) return;
    setGeneratingPreviewPdf(true);
    try {
      if (pdfPreviewUrl) URL.revokeObjectURL(pdfPreviewUrl);
      const { blob, validation } = await generateMultiPagePdfBlob(doc.pages, {
        fileName: pdfFileName || doc.name,
        pageSize: pdfPageSize,
        orientation: pdfOrientation,
        quality: pdfQuality,
        qualityPreset: pdfQualityPreset,
        marginMode: pdfMarginMode,
        includePageNumbers,
        includeDateMetadata,
        documentTitle: doc.name,
      });
      setPdfPreviewUrl(URL.createObjectURL(blob));
      setPdfPreviewValidation(validation);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal membuat pratinjau PDF.', 'error');
    } finally {
      setGeneratingPreviewPdf(false);
    }
  };

  const handleExportPdf = async () => {
    if (doc.pages.length === 0 && doc.pdfMetadata.importedPdfDataUrl) {
      setExportingPdf(true);
      try {
        const resp = await fetch(doc.pdfMetadata.importedPdfDataUrl);
        const blob = await resp.blob();
        await triggerBlobDownload(blob, sanitizeFileName(pdfFileName || doc.name, 'pdf'));
        handleClosePdfModal();
        onToast('PDF berhasil diunduh.', 'success');
      } catch (err) {
        onToast(err instanceof Error ? err.message : 'Gagal menyimpan file PDF.', 'error');
      } finally {
        setExportingPdf(false);
      }
      return;
    }

    setExportingPdf(true);
    try {
      const { fileName, validation } = await exportPagesAsPdf(doc.pages, {
        fileName: pdfFileName || doc.name,
        pageSize: pdfPageSize,
        orientation: pdfOrientation,
        quality: pdfQuality,
        qualityPreset: pdfQualityPreset,
        marginMode: pdfMarginMode,
        includePageNumbers,
        includeDateMetadata,
        documentTitle: doc.name,
      });
      await onUpdateDocument({
        ...doc,
        pdfMetadata: {
          ...doc.pdfMetadata,
          pageSize: pdfPageSize,
          orientation: pdfOrientation,
          quality: pdfQuality,
          qualityPreset: pdfQualityPreset,
          marginMode: pdfMarginMode,
          includePageNumbers,
          includeDateMetadata,
          lastExportedAt: Date.now(),
          lastFileName: fileName,
        },
      });
      handleClosePdfModal();
      onToast(
        `PDF "${fileName}" valid (${validation.pageCount} halaman, ${formatBytes(validation.byteLength)}) dan diunduh.`,
        'success'
      );
      void maybeShowPostExportInterstitial();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal mengekspor PDF.', 'error');
    } finally {
      setExportingPdf(false);
    }
  };

  const intelligence = useMemo(
    () => doc.intelligence ?? analyzeDocumentIntelligence(doc),
    [doc]
  );
  const detectedTables = useMemo(() => collectDocumentTables(doc), [doc]);
  const isOcrEditedByUser = hasUserOcrEdits(doc);
  const hasAnyOcrText = Boolean(
    ocrEditDraft.trim() || doc.ocrText?.trim() || doc.rawOcrText?.trim()
  );
  const entityEntries = useMemo(
    () =>
      (
        Object.entries(intelligence.entities) as Array<
          [keyof typeof ENTITY_LABELS_ID, string | undefined]
        >
      ).filter(([, val]) => Boolean(val && val.trim())),
    [intelligence.entities]
  );

  const searchMatchCount = useMemo(() => {
    const q = ocrSearchQuery.trim().toLowerCase();
    if (!q || !activeDisplayedText) return 0;
    return activeDisplayedText.toLowerCase().split(q).length - 1;
  }, [activeDisplayedText, ocrSearchQuery]);

  const handlePickAddPagePhotos = async () => {
    setAddPageSheetOpen(false);
    if (isNativeAndroid() && onAddPageDataUrls) {
      const res = await pickNativeAndroidGalleryImages(true);
      if (res.status === 'ok' && res.dataUrls.length > 0) {
        onAddPageDataUrls(res.dataUrls);
        return;
      }
      if (res.status === 'cancelled') return;
    }
    fileInputRef.current?.click();
  };

  return (
    <div className="min-h-[100dvh] bg-[#F7F9FC] text-[#172033] flex flex-col">
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        multiple
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) {
            onAddPageUpload(e.target.files);
            e.target.value = '';
          }
        }}
        className="sr-only"
      />

      {/* Minimalist White Top Header (Back — Document Name — More Options) */}
      <header className="sticky top-0 z-30 bg-white border-b border-[#E8EDF4] px-3 sm:px-5 min-h-[60px] flex items-center justify-between gap-2 pt-safe">
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <button
            type="button"
            onClick={() => {
              flushOcrDraft();
              onBack();
            }}
            aria-label="Kembali"
            className="btn-press min-w-[42px] min-h-[42px] flex items-center justify-center rounded-xl text-[#172033] hover:bg-[#F7F9FC] shrink-0"
          >
            <ArrowLeft className="w-5 h-5" />
          </button>

          {isRenaming ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void handleRenameCommit();
              }}
              className="flex items-center gap-1.5 flex-1 max-w-sm"
            >
              <input
                type="text"
                value={draftName}
                onChange={(e) => setDraftName(e.target.value)}
                autoFocus
                maxLength={120}
                className="flex-1 min-w-0 rounded-xl border border-[#287FF5] bg-white px-3 py-1.5 text-sm font-semibold text-[#172033] min-h-[38px]"
              />
              <button
                type="submit"
                className="p-2 rounded-xl bg-[#287FF5] text-white min-w-[38px] min-h-[38px] flex items-center justify-center"
                aria-label="Simpan nama"
              >
                <Check className="w-4 h-4" />
              </button>
            </form>
          ) : (
            <button
              type="button"
              onClick={() => {
                setDraftName(doc.name);
                setIsRenaming(true);
              }}
              className="min-w-0 text-left group"
              title="Klik untuk ganti nama"
            >
              <h1 className="font-display text-sm sm:text-base font-bold text-[#172033] truncate group-hover:text-[#287FF5] transition-colors">
                {doc.name}
              </h1>
              <p className="text-[11px] text-[#7A8495] truncate">
                <span className="font-mono tabular-nums">{doc.pageCount} halaman</span>
                <span className="mx-1.5" aria-hidden="true">·</span>
                <span>{doc.category}</span>
                <span className="mx-1.5" aria-hidden="true">·</span>
                <span>{formatBytes(doc.fileSizeBytes || 0)}</span>
              </p>
            </button>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => void onUpdateDocument({ ...doc, isFavorite: !doc.isFavorite })}
            aria-label={doc.isFavorite ? 'Hapus dari favorit' : 'Tandai favorit'}
            className="btn-press w-10 h-10 rounded-xl hover:bg-[#F7F9FC] flex items-center justify-center"
          >
            <Star
              className={`w-4 h-4 ${
                doc.isFavorite ? 'fill-[#F2B94B] text-[#F2B94B]' : 'text-[#7A8495]'
              }`}
            />
          </button>
          <button
            type="button"
            onClick={() => setMoreSheetOpen(true)}
            aria-label="Opsi lainnya"
            className="btn-press w-10 h-10 rounded-xl text-[#172033] hover:bg-[#F7F9FC] flex items-center justify-center"
          >
            <MoreHorizontal className="w-5 h-5" />
          </button>
        </div>
      </header>

      {/* Clean 3-Tab Switcher (Dokumen | Smart OCR | Inteligensi) */}
      <div className="bg-white border-b border-[#E8EDF4] px-4 py-2">
        <div className="max-w-3xl mx-auto grid grid-cols-3 gap-1 p-1 rounded-2xl bg-[#F2F5FA]">
          {(
            [
              ['document', 'Dokumen'],
              [
                'text',
                intelligence.needsReview && !doc.ocrReviewedAt && hasAnyOcrText
                  ? 'Smart OCR · Cek'
                  : 'Smart OCR',
              ],
              ['summary', 'Inteligensi'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setActiveTab(id)}
              className={`btn-press py-2 px-3 rounded-xl text-xs font-semibold transition-all min-h-[38px] whitespace-nowrap ${
                activeTab === id
                  ? 'bg-white text-[#287FF5] shadow-xs'
                  : 'text-[#7A8495] hover:text-[#172033]'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* Main Scrollable Content Area */}
      <main className="flex-1 max-w-5xl w-full mx-auto px-4 sm:px-6 py-5 pb-28 space-y-5">
        {/* TAB 1: DOCUMENT PREVIEW */}
        {activeTab === 'document' && (
          <div className="space-y-4 animate-view-in">
            {doc.pdfMetadata.importedPdfDataUrl && doc.pages.length === 0 ? (
              <div className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-3">
                    <div className="w-12 h-12 rounded-2xl bg-[#EAF3FF] text-[#287FF5] flex items-center justify-center shrink-0">
                      <FileText className="w-6 h-6" />
                    </div>
                    <div>
                      <p className="font-display text-sm font-bold text-[#172033]">
                        {doc.pdfMetadata.lastFileName || `${doc.name}.pdf`}
                      </p>
                      <p className="text-xs text-[#7A8495]">
                        PDF Impor · {doc.pageCount} halaman · {formatBytes(doc.fileSizeBytes || 0)}
                      </p>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <PrimaryButton size="sm" loading={sharing} onClick={() => void handleSharePdfDirect()}>
                      <Share2 className="w-3.5 h-3.5" />
                      Buka / Bagikan PDF
                    </PrimaryButton>
                    <SecondaryButton size="sm" onClick={() => void handleExportPdf()}>
                      <Download className="w-3.5 h-3.5 text-[#287FF5]" />
                      Simpan PDF
                    </SecondaryButton>
                  </div>
                </div>
                {isNativeAndroid() ? (
                  <div className="rounded-2xl bg-[#F7F9FC] border border-[#E8EDF4] p-6 text-center space-y-2">
                    <p className="text-sm font-semibold text-[#172033]">
                      Dokumen PDF tersimpan aman di arsip lokal VISCANER
                    </p>
                    <p className="text-xs text-[#7A8495] max-w-md mx-auto">
                      Android WebView tidak menampilkan pratinjau PDF inline. Ketuk &ldquo;Buka / Bagikan PDF&rdquo; untuk membukanya dengan penampil PDF Android atau olah di menu Alat.
                    </p>
                  </div>
                ) : (
                  <iframe
                    src={doc.pdfMetadata.importedPdfDataUrl}
                    title={`Pratinjau ${doc.name}`}
                    className="w-full h-[64vh] rounded-2xl border border-[#E8EDF4]"
                  />
                )}
              </div>
            ) : currentPage ? (
              <>
                {/* Large Clean White Document Preview Frame */}
                <div className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft overflow-hidden">
                  <div className="px-4 py-3 border-b border-[#E8EDF4] flex flex-wrap items-center justify-between gap-2">
                    <div className="text-xs text-[#7A8495]">
                      <span className="font-semibold text-[#172033] font-mono tabular-nums">
                        Halaman {safeIdx + 1} / {doc.pages.length}
                      </span>
                      <span className="mx-2" aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums">
                        {currentPage.width} × {currentPage.height} px
                      </span>
                    </div>

                    <div className="flex items-center gap-1.5">
                      {doc.pages.length > 1 && (
                        <>
                          <button
                            type="button"
                            disabled={safeIdx === 0}
                            onClick={() => void reorderPages(safeIdx, safeIdx - 1)}
                            aria-label="Geser halaman ke kiri"
                            className="btn-press p-2 rounded-xl border border-[#E8EDF4] bg-white hover:bg-[#F7F9FC] disabled:opacity-35 min-w-[36px] min-h-[36px] flex items-center justify-center"
                          >
                            <ArrowUp className="w-3.5 h-3.5 -rotate-90" />
                          </button>
                          <button
                            type="button"
                            disabled={safeIdx === doc.pages.length - 1}
                            onClick={() => void reorderPages(safeIdx, safeIdx + 1)}
                            aria-label="Geser halaman ke kanan"
                            className="btn-press p-2 rounded-xl border border-[#E8EDF4] bg-white hover:bg-[#F7F9FC] disabled:opacity-35 min-w-[36px] min-h-[36px] flex items-center justify-center"
                          >
                            <ArrowDown className="w-3.5 h-3.5 -rotate-90" />
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        disabled={rotatingPageId === currentPage.id}
                        onClick={() => void handleQuickRotatePage(currentPage)}
                        aria-label="Putar halaman 90 derajat"
                        className="btn-press inline-flex items-center gap-1 rounded-xl border border-[#E8EDF4] bg-white hover:bg-[#F7F9FC] px-2.5 py-1.5 text-xs font-medium text-[#172033] min-h-[36px]"
                      >
                        <RotateCw
                          className={`w-3.5 h-3.5 text-[#287FF5] ${
                            rotatingPageId === currentPage.id ? 'animate-spin' : ''
                          }`}
                        />
                        Putar
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDuplicatePage(currentPage, safeIdx)}
                        aria-label="Duplikasi halaman"
                        className="btn-press p-2 rounded-xl border border-[#E8EDF4] bg-white hover:bg-[#F7F9FC] min-w-[36px] min-h-[36px] flex items-center justify-center"
                        title="Duplikasi halaman"
                      >
                        <CopyPlus className="w-3.5 h-3.5 text-[#7A8495]" />
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const imgFmt =
                            profile.defaultExportFormat === 'png' ? 'png' : 'jpg';
                          void exportPageAsImage(
                            currentPage.processedImage,
                            `${doc.name}_hal${safeIdx + 1}`,
                            imgFmt
                          )
                            .then(() =>
                              onToast(
                                `Gambar halaman ${safeIdx + 1} (${imgFmt.toUpperCase()}) disimpan.`,
                                'success'
                              )
                            )
                            .catch((err) =>
                              onToast(
                                err instanceof Error ? err.message : 'Gagal menyimpan gambar.',
                                'error'
                              )
                            );
                        }}
                        aria-label="Unduh gambar halaman ini"
                        className="btn-press p-2 rounded-xl border border-[#E8EDF4] bg-white hover:bg-[#F7F9FC] min-w-[36px] min-h-[36px] flex items-center justify-center"
                        title={
                          profile.defaultExportFormat === 'png' ? 'Unduh PNG' : 'Unduh JPG'
                        }
                      >
                        <ImageIcon className="w-3.5 h-3.5 text-[#7A8495]" />
                      </button>
                    </div>
                  </div>

                  <div className="bg-[#F7F9FC] p-4 sm:p-6 flex items-center justify-center min-h-[360px]">
                    <img
                      src={currentPage.processedImage}
                      alt={`${doc.name} halaman ${safeIdx + 1}`}
                      referrerPolicy="no-referrer"
                      className="max-w-full max-h-[60vh] object-contain rounded-2xl bg-white border border-[#E8EDF4] shadow-soft"
                    />
                  </div>
                </div>

                {/* Horizontal Page Thumbnail Strip */}
                <div className="flex items-center gap-2.5 overflow-x-auto no-scrollbar pb-1">
                  {doc.pages.map((pg, idx) => (
                    <PageThumbnail
                      key={pg.id}
                      page={pg}
                      index={idx}
                      active={idx === safeIdx}
                      onSelect={() => setSelectedPageIdx(idx)}
                      canDelete={doc.pages.length > 1}
                      onDelete={() => void handleDeletePage(pg.id)}
                    />
                  ))}
                  <button
                    type="button"
                    onClick={() => setAddPageSheetOpen(true)}
                    className="btn-press shrink-0 w-[68px] h-[90px] sm:w-[76px] sm:h-[100px] rounded-2xl border-2 border-dashed border-[#4B9BFF]/50 bg-[#EAF3FF]/40 hover:bg-[#EAF3FF] text-[#287FF5] flex flex-col items-center justify-center gap-1"
                  >
                    <Plus className="w-5 h-5" />
                    <span className="text-[10px] font-semibold">Tambah</span>
                  </button>
                </div>
              </>
            ) : null}
          </div>
        )}

        {/* TAB 2: SMART OCR REVIEW (WP-04) */}
        {activeTab === 'text' && (
          <div className="space-y-4 animate-view-in max-w-3xl mx-auto">
            <div className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="space-y-1">
                  <h2 className="font-display text-base font-bold text-[#172033]">
                    Smart OCR Review
                  </h2>
                  <p className="text-xs text-[#7A8495] flex flex-wrap items-center gap-x-1.5 gap-y-1">
                    <span>
                      Status: <strong className="text-[#172033]">{doc.ocrStatus}</strong>
                    </span>
                    <span aria-hidden="true">·</span>
                    <span
                      className={
                        isOcrEditedByUser ? 'font-semibold text-[#287FF5]' : 'text-[#4B5565]'
                      }
                    >
                      {isOcrEditedByUser ? 'Diedit Pengguna' : 'Asli Hasil OCR'}
                    </span>
                    {doc.ocrReviewedAt && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="font-semibold text-[#25855A]">Terverifikasi</span>
                      </>
                    )}
                    {currentPage?.ocr?.engineUsed && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="font-medium text-[#172033]">
                          {currentPage.ocr.engineUsed === 'mlkit-local'
                            ? 'ML Kit Lokal (Offline)'
                            : currentPage.ocr.engineUsed === 'mlkit+gemini'
                              ? 'ML Kit + Gemini AI'
                              : 'Gemini AI (Online)'}
                        </span>
                      </>
                    )}
                    {currentPage?.ocr?.confidence && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono tabular-nums text-[#4B5565]">
                          Mutu {currentPage.ocr.confidence}
                          {typeof currentPage.ocr.confidenceScore === 'number'
                            ? ` (${Math.round(currentPage.ocr.confidenceScore * 100)}%)`
                            : ''}
                        </span>
                      </>
                    )}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {localMlKitReady && (
                    <select
                      aria-label="Pilih mesin OCR"
                      value={ocrEnginePref}
                      disabled={ocrLoading}
                      onChange={(e) => setOcrEnginePref(e.target.value as OcrEnginePreference)}
                      className="rounded-xl border border-[#E8EDF4] bg-[#F7F9FC] px-2.5 py-2 text-xs font-semibold text-[#172033] min-h-[38px]"
                    >
                      <option value="auto">Otomatis (ML Kit Lokal · AI Atas Izin)</option>
                      <option value="local-mlkit">ML Kit Lokal (Offline)</option>
                      <option value="gemini-ai">Gemini AI (Online)</option>
                    </select>
                  )}
                  <PrimaryButton
                    size="sm"
                    loading={ocrLoading}
                    disabled={doc.pages.length === 0}
                    onClick={() => requestRunOcr(doc.pages.length > 1 ? 'all' : 'current')}
                  >
                    <ScanText className="w-3.5 h-3.5" />
                    {hasAnyOcrText
                      ? 'Scan Ulang OCR'
                      : localMlKitReady && ocrEnginePref !== 'gemini-ai'
                        ? 'Jalankan OCR Lokal'
                        : 'Jalankan OCR'}
                  </PrimaryButton>
                  {localMlKitReady &&
                    hasAnyOcrText &&
                    currentPage?.ocr?.engineUsed === 'mlkit-local' && (
                      <SecondaryButton
                        size="sm"
                        disabled={ocrLoading}
                        onClick={() => {
                          setPendingGeminiOcrScope(doc.pages.length > 1 ? 'all' : 'current');
                          setGeminiConsentOpen(true);
                        }}
                      >
                        <Sparkles className="w-3.5 h-3.5 text-[#287FF5]" />
                        Analisis AI Gemini
                      </SecondaryButton>
                    )}
                  {hasAnyOcrText && (
                    <SecondaryButton
                      size="sm"
                      loading={cleanupLoading}
                      onClick={() => setCleanupConsentOpen(true)}
                    >
                      <Wand2 className="w-3.5 h-3.5 text-[#287FF5]" />
                      Rapikan AI
                    </SecondaryButton>
                  )}
                </div>
              </div>

              {/* Explicit Consent: Gemini AI Vision OCR */}
              {geminiConsentOpen && !ocrLoading && (
                <div className="rounded-2xl border border-[#287FF5]/25 bg-[#F4F8FF] px-4 py-3 space-y-2.5 text-xs text-[#172033]">
                  <p className="font-semibold text-[#172033]">
                    Konfirmasi Kirim ke Gemini AI (Online)
                  </p>
                  <p className="text-[#4B5565] leading-relaxed">
                    Gambar dokumen akan dikirim ke layanan AI Gemini melalui koneksi internet untuk
                    analisis struktur &amp; teks lanjutan. Jika Gemini gagal atau offline, hasil OCR
                    lokal ML Kit Anda tetap tersimpan utuh.
                  </p>
                  <div className="flex items-center gap-2 pt-0.5">
                    <PrimaryButton
                      size="sm"
                      onClick={() => {
                        setGeminiConsentOpen(false);
                        void handleRunOcr(pendingGeminiOcrScope, 'gemini-ai');
                      }}
                    >
                      <Sparkles className="w-3.5 h-3.5" />
                      Setuju &amp; Analisis Gemini
                    </PrimaryButton>
                    <SecondaryButton size="sm" onClick={() => setGeminiConsentOpen(false)}>
                      Batal
                    </SecondaryButton>
                  </div>
                </div>
              )}

              {/* Explicit Consent: Gemini AI Text Cleanup */}
              {cleanupConsentOpen && !cleanupLoading && (
                <div className="rounded-2xl border border-[#287FF5]/25 bg-[#F4F8FF] px-4 py-3 space-y-2.5 text-xs text-[#172033]">
                  <p className="font-semibold text-[#172033]">
                    Konfirmasi Rapikan Teks via Gemini AI (Online)
                  </p>
                  <p className="text-[#4B5565] leading-relaxed">
                    Teks OCR akan dikirim ke Gemini AI secara online untuk merapikan pemenggalan
                    paragraf tanpa mengubah angka/fakta. Hasilnya disimpan sebagai{' '}
                    <strong>Edit Pengguna</strong> sehingga teks OCR asli &amp; RAW tetap utuh.
                  </p>
                  <div className="flex items-center gap-2 pt-0.5">
                    <PrimaryButton size="sm" onClick={() => void handleRunCleanup()}>
                      <Wand2 className="w-3.5 h-3.5" />
                      Setuju &amp; Rapikan
                    </PrimaryButton>
                    <SecondaryButton size="sm" onClick={() => setCleanupConsentOpen(false)}>
                      Batal
                    </SecondaryButton>
                  </div>
                </div>
              )}

              {ocrLoading && (
                <div className="rounded-2xl bg-[#EAF3FF] px-4 py-3 space-y-2 text-xs text-[#287FF5] font-medium">
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                      <span className="truncate">
                        {ocrProgressLabel || 'Memproses OCR dokumen...'}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={handleCancelOcr}
                      className="btn-press shrink-0 rounded-lg bg-white/90 hover:bg-white border border-[#287FF5]/25 px-2.5 py-1 text-[11px] font-semibold text-[#EB6464]"
                    >
                      Batalkan
                    </button>
                  </div>
                  <div className="h-1.5 w-full rounded-full bg-[#287FF5]/15 overflow-hidden">
                    <div
                      className="h-full rounded-full bg-[#287FF5] transition-all duration-300"
                      style={{ width: `${Math.max(8, ocrProgressPct)}%` }}
                    />
                  </div>
                </div>
              )}

              {ocrError && !ocrLoading && (
                <div
                  role="alert"
                  className="rounded-2xl bg-[#FDEFEF] border border-[#F5C2C2] px-4 py-3.5 space-y-2.5 text-xs text-[#9E2A2B]"
                >
                  <div className="flex items-start gap-2.5">
                    <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-[#EB6464]" />
                    <div className="space-y-1 flex-1">
                      <p className="font-semibold text-[#7F1D1D]">
                        OCR tidak dapat diproses saat ini
                      </p>
                      <p className="leading-relaxed">{ocrError}</p>
                      <p className="text-[11px] text-[#7F1D1D]/80">
                        Dokumen dan hasil pindaian Anda tetap tersimpan aman di perangkat (PDF &amp; JPG tetap dapat diekspor).
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 pl-6">
                    <SecondaryButton
                      size="sm"
                      onClick={() => void handleRunOcr(doc.pages.length > 1 ? 'all' : 'current')}
                    >
                      <RefreshCw className="w-3.5 h-3.5 text-[#287FF5]" />
                      Coba Lagi
                    </SecondaryButton>
                  </div>
                </div>
              )}

              {ocrEmptyNotice && !hasAnyOcrText && !ocrLoading && !ocrError && (
                <div className="rounded-2xl bg-[#FFF8EB] border border-[#F5D08A] px-4 py-3 text-xs text-[#9A630A] space-y-1">
                  <p className="font-semibold">Tidak ada teks yang terdeteksi pada halaman ini.</p>
                  <p>
                    Pastikan pencahayaan cukup atau coba proses ulang dengan mode{' '}
                    <strong>Clean Document</strong> / <strong>Receipt</strong> di Editor lalu jalankan OCR kembali.
                  </p>
                </div>
              )}

              {/* WP-04 Review Flags: Parts that need user re-checking */}
              {hasAnyOcrText && intelligence.reviewFlags.length > 0 && (
                <div className="rounded-2xl border border-[#F5D08A]/80 bg-[#FFFBF2] px-4 py-3.5 space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-xs font-bold text-[#8A5600]">
                      <AlertTriangle className="w-4 h-4 shrink-0 text-[#D9822B]" />
                      <span>
                        Bagian Perlu Diperiksa Ulang ({intelligence.reviewFlags.length})
                      </span>
                    </div>
                    {!doc.ocrReviewedAt && (
                      <button
                        type="button"
                        onClick={() => void handleMarkOcrReviewed()}
                        className="btn-press inline-flex items-center gap-1 rounded-xl border border-[#38B87C]/35 bg-white hover:bg-[#EAF8F1] px-2.5 py-1 text-[11px] font-semibold text-[#25855A] min-h-[32px]"
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        Tandai Sudah Diperiksa
                      </button>
                    )}
                  </div>
                  <p className="text-[11px] text-[#7A6238] leading-relaxed">
                    Bagian tidak terbaca atau berisiko salah baca tidak diubah secara otomatis.
                    Periksa langsung pada kotak teks di bawah ini.
                  </p>
                  <ul className="space-y-1.5">
                    {intelligence.reviewFlags.slice(0, 6).map((flag) => (
                      <li
                        key={flag.id}
                        className="rounded-xl bg-white/90 border border-[#F5D08A]/50 px-3 py-2 text-xs space-y-0.5"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold text-[#172033]">
                            {flag.title}
                            {flag.pageNumber ? ` (Hal. ${flag.pageNumber})` : ''}
                          </span>
                          <span className="font-mono text-[10px] text-[#9A630A]">
                            {flag.severity === 'warning' ? 'Periksa' : 'Info'}
                          </span>
                        </div>
                        <p className="text-[11px] text-[#4B5565]">{flag.detail}</p>
                        {flag.excerpt && (
                          <p className="font-mono text-[11px] text-[#8A5600] bg-[#FFF8EB] rounded-lg px-2 py-1 truncate">
                            {flag.excerpt}
                          </p>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {/* Non-Destructive 3-Way Switch: User Edit vs Original Auto-OCR vs RAW Verbatim */}
              {hasAnyOcrText && (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-2.5 pt-1">
                    <div className="inline-flex items-center gap-1 p-1 rounded-xl bg-[#F2F5FA]">
                      {(
                        [
                          ['edited', isOcrEditedByUser ? 'Edit Pengguna' : 'Teks Review'],
                          ['original', 'OCR Asli'],
                          ['raw', 'RAW Verbatim'],
                        ] as const
                      ).map(([mode, label]) => (
                        <button
                          key={mode}
                          type="button"
                          onClick={() => {
                            if (ocrViewMode === 'edited') flushOcrDraft();
                            setOcrViewMode(mode);
                          }}
                          className={`px-2.5 sm:px-3 py-1.5 rounded-lg text-xs font-semibold min-h-[32px] whitespace-nowrap ${
                            ocrViewMode === mode
                              ? 'bg-white text-[#287FF5] shadow-xs'
                              : 'text-[#7A8495] hover:text-[#172033]'
                          }`}
                        >
                          {label}
                        </button>
                      ))}
                    </div>

                    <div className="relative flex-1 min-w-[160px] max-w-xs">
                      <Search className="w-3.5 h-3.5 text-[#7A8495] absolute left-3 top-1/2 -translate-y-1/2" />
                      <input
                        type="search"
                        value={ocrSearchQuery}
                        onChange={(e) => setOcrSearchQuery(e.target.value)}
                        placeholder="Cari kata di teks..."
                        className="w-full rounded-xl bg-[#F2F5FA] pl-8 pr-3 py-1.5 text-xs text-[#172033] min-h-[36px]"
                      />
                    </div>
                    {ocrSearchQuery.trim() && (
                      <span className="font-mono text-xs text-[#287FF5] tabular-nums">
                        {searchMatchCount} cocok
                      </span>
                    )}
                  </div>

                  <textarea
                    value={activeDisplayedText}
                    readOnly={ocrViewMode !== 'edited'}
                    aria-label={
                      ocrViewMode === 'edited'
                        ? 'Editor teks review OCR pengguna'
                        : ocrViewMode === 'original'
                          ? 'Teks asli hasil OCR (hanya baca)'
                          : 'Teks RAW verbatim OCR (hanya baca)'
                    }
                    onChange={(e) => {
                      if (ocrViewMode === 'edited') {
                        const nextVal = e.target.value;
                        setOcrEditDraft(nextVal);
                        pendingOcrDraftRef.current = nextVal;
                        setOcrSavePending(true);
                        if (ocrDebounceRef.current !== null) {
                          window.clearTimeout(ocrDebounceRef.current);
                        }
                        ocrDebounceRef.current = window.setTimeout(() => {
                          flushOcrDraft();
                        }, 500);
                      }
                    }}
                    onBlur={() => {
                      if (ocrViewMode === 'edited') {
                        flushOcrDraft();
                      }
                    }}
                    rows={12}
                    className={`w-full rounded-2xl border p-4 text-sm text-[#172033] leading-relaxed focus:outline-none ${
                      ocrViewMode === 'edited'
                        ? 'border-[#E8EDF4] bg-[#F7F9FC] focus:bg-white focus:border-[#287FF5]'
                        : 'border-[#E8EDF4] bg-[#F2F5FA]/70 text-[#334155]'
                    }`}
                  />

                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#7A8495]">
                    <span>
                      {ocrViewMode === 'edited'
                        ? ocrSavePending
                          ? 'Menyimpan koreksi pengguna secara lokal...'
                          : isOcrEditedByUser
                            ? 'Koreksi pengguna tersimpan terpisah (teks OCR asli, RAW & gambar pindaian tetap utuh).'
                            : 'Edit langsung di sini bila perlu koreksi — teks OCR asli tetap tersimpan terpisah.'
                        : ocrViewMode === 'original'
                          ? 'Hanya baca: teks asli hasil ekstraksi otomatis OCR sebelum diedit pengguna.'
                          : 'Hanya baca: keluaran RAW verbatim langsung dari mesin OCR.'}
                    </span>
                    <div className="flex items-center gap-2">
                      {isOcrEditedByUser && (
                        <button
                          type="button"
                          onClick={() => void handleRevertOcrEdits()}
                          className="inline-flex items-center gap-1 font-semibold text-[#EB6464] hover:underline"
                        >
                          <RotateCcw className="w-3 h-3" />
                          Pulihkan OCR Asli
                        </button>
                      )}
                      {!doc.ocrReviewedAt && intelligence.reviewFlags.length === 0 && (
                        <button
                          type="button"
                          onClick={() => void handleMarkOcrReviewed()}
                          className="inline-flex items-center gap-1 font-semibold text-[#25855A] hover:underline"
                        >
                          <CheckCircle2 className="w-3 h-3" />
                          Tandai Terverifikasi
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Seamless Document Workflow Actions */}
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <SecondaryButton size="sm" onClick={() => void handleCopyText()}>
                      {copiedText ? (
                        <Check className="w-3.5 h-3.5 text-[#38B87C]" />
                      ) : (
                        <Copy className="w-3.5 h-3.5 text-[#287FF5]" />
                      )}
                      {copiedText ? 'Tersalin' : 'Salin Teks'}
                    </SecondaryButton>
                    <SecondaryButton
                      size="sm"
                      onClick={() => {
                        void exportTextAsDocx(activeDisplayedText, doc.name, `${doc.name}_OCR`)
                          .then(() => onToast('Dokumen Word (.docx) berhasil disimpan.', 'success'))
                          .catch((err) =>
                            onToast(
                              err instanceof Error
                                ? err.message
                                : 'Gagal menyimpan file Word (.docx).',
                              'error'
                            )
                          );
                      }}
                    >
                      <FileType2 className="w-3.5 h-3.5 text-[#287FF5]" />
                      Export Word (.docx)
                    </SecondaryButton>
                    <SecondaryButton
                      size="sm"
                      onClick={() => {
                        void exportTextAsTxt(activeDisplayedText, `${doc.name}_OCR`)
                          .then(() => onToast('File teks (.txt) berhasil disimpan.', 'success'))
                          .catch((err) =>
                            onToast(
                              err instanceof Error ? err.message : 'Gagal menyimpan file teks.',
                              'error'
                            )
                          );
                      }}
                    >
                      <Download className="w-3.5 h-3.5 text-[#7A8495]" />
                      Unduh .TXT
                    </SecondaryButton>
                    <SecondaryButton size="sm" onClick={() => setPdfModalOpen(true)}>
                      <FileDown className="w-3.5 h-3.5 text-[#287FF5]" />
                      Ekspor PDF
                    </SecondaryButton>
                  </div>
                </>
              )}

              {!hasAnyOcrText && !ocrLoading && (
                <div className="rounded-2xl bg-[#F7F9FC] border border-[#E8EDF4] p-8 text-center space-y-2">
                  <ScanText className="w-8 h-8 text-[#287FF5] mx-auto" />
                  <p className="text-sm font-semibold text-[#172033]">
                    Belum ada teks yang diekstrak
                  </p>
                  <p className="text-xs text-[#7A8495]">
                    Ketuk &ldquo;Jalankan OCR&rdquo; untuk membaca teks cetak, tabel, maupun struk
                    pada dokumen ini secara lokal maupun hybrid.
                  </p>
                </div>
              )}

              {/* WP-04 Recognized Key Entities (Verbatim, Indonesian Labels, 1-Tap Copy) */}
              {hasAnyOcrText && (
                <div className="pt-4 border-t border-[#E8EDF4] space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-xs font-bold text-[#172033]">
                      Informasi Penting Terdeteksi (Ekstraksi Lokal)
                    </h3>
                    <span className="text-[11px] font-medium text-[#7A8495]">
                      Jenis: <strong className="text-[#172033]">{DOCUMENT_TYPE_LABELS_ID[intelligence.classifiedType]}</strong>
                    </span>
                  </div>
                  {entityEntries.length > 0 ? (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
                      {entityEntries.map(([key, val]) => (
                        <div
                          key={key}
                          className="rounded-xl bg-[#F7F9FC] border border-[#E8EDF4] px-3 py-2.5 flex items-start justify-between gap-2"
                        >
                          <div className="min-w-0">
                            <span className="text-[11px] text-[#7A8495] block">
                              {ENTITY_LABELS_ID[key]}
                            </span>
                            <span className="font-semibold font-mono tabular-nums text-[#172033] break-words">
                              {val}
                            </span>
                          </div>
                          <button
                            type="button"
                            onClick={() => void handleCopyEntityValue(key, val || '')}
                            aria-label={`Salin ${ENTITY_LABELS_ID[key]}`}
                            className="shrink-0 p-1.5 rounded-lg text-[#7A8495] hover:text-[#287FF5] hover:bg-white"
                          >
                            {copiedFieldKey === key ? (
                              <Check className="w-3.5 h-3.5 text-[#38B87C]" />
                            ) : (
                              <Copy className="w-3.5 h-3.5" />
                            )}
                          </button>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="text-xs text-[#7A8495]">
                      Belum ada nomor dokumen, tanggal, atau nominal terstruktur yang terdeteksi
                      otomatis dari teks OCR.
                    </p>
                  )}
                </div>
              )}

              {/* WP-04 Detected Tables Preview + Workflow to Scan to Excel */}
              {detectedTables.length > 0 && (
                <div className="pt-4 border-t border-[#E8EDF4] space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-xs font-bold text-[#172033]">
                      Tabel Terdeteksi ({detectedTables.length})
                    </h3>
                    {onOpenToolWorkspace && (
                      <SecondaryButton
                        size="sm"
                        onClick={() => onOpenToolWorkspace('scan-to-excel')}
                      >
                        <FileSpreadsheet className="w-3.5 h-3.5 text-[#25855A]" />
                        Olah di Scan ke Excel
                      </SecondaryButton>
                    )}
                  </div>
                  <div className="space-y-3">
                    {detectedTables.slice(0, 3).map((tbl, tIdx) => (
                      <div
                        key={tIdx}
                        className="rounded-2xl border border-[#E8EDF4] overflow-x-auto bg-[#F7F9FC]"
                      >
                        <div className="px-3 py-1.5 text-[11px] font-semibold text-[#7A8495] border-b border-[#E8EDF4]">
                          Halaman {tbl.pageNumber}
                          {tbl.table.title ? ` · ${tbl.table.title}` : ''} · {tbl.table.rows.length}{' '}
                          baris
                        </div>
                        <table className="w-full text-xs border-collapse bg-white">
                          <tbody>
                            {tbl.table.rows.slice(0, 8).map((row, rIdx) => (
                              <tr
                                key={rIdx}
                                className={rIdx === 0 ? 'bg-[#F2F5FA] font-semibold' : 'border-t border-[#E8EDF4]'}
                              >
                                {row.map((cell, cIdx) => (
                                  <td
                                    key={cIdx}
                                    className="px-3 py-2 text-[#172033] font-mono tabular-nums whitespace-nowrap"
                                  >
                                    {cell}
                                  </td>
                                ))}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {/* TAB 3: DOCUMENT INTELLIGENCE (OFFLINE LOCAL) + AI SUMMARY (ONLINE WITH CONSENT) */}
        {activeTab === 'summary' && (
          <div className="space-y-4 animate-view-in max-w-3xl mx-auto">
            {/* SECTION 1: LOCAL OFFLINE DOCUMENT INTELLIGENCE */}
            <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="space-y-0.5">
                  <div className="flex items-center gap-2">
                    <ShieldCheck className="w-4 h-4 text-[#25855A] shrink-0" />
                    <h2 className="font-display text-base font-bold text-[#172033]">
                      Ekstraksi Otomatis Lokal
                    </h2>
                  </div>
                  <p className="text-xs text-[#7A8495]">
                    Offline di perangkat · Klasifikasi dokumen, informasi penting, dan struktur
                    bacaan tanpa mengubah teks asli.
                  </p>
                </div>
                {hasAnyOcrText && (
                  <SecondaryButton size="sm" onClick={() => void handleApplySuggestedMetadata()}>
                    <Tag className="w-3.5 h-3.5 text-[#287FF5]" />
                    Terapkan Kategori &amp; Tag
                  </SecondaryButton>
                )}
              </div>

              {hasAnyOcrText ? (
                <div className="space-y-4 text-sm">
                  <div className="rounded-2xl bg-[#F7F9FC] border border-[#E8EDF4] p-4 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="font-semibold text-[#172033]">
                        Jenis Dokumen: {DOCUMENT_TYPE_LABELS_ID[intelligence.classifiedType]}
                      </span>
                      <span className="font-mono text-[11px] text-[#7A8495] tabular-nums">
                        Keyakinan{' '}
                        {intelligence.classificationConfidence === 'High'
                          ? 'Tinggi'
                          : intelligence.classificationConfidence === 'Medium'
                            ? 'Sedang'
                            : 'Rendah'}
                      </span>
                    </div>
                    <p className="text-xs text-[#4B5565] leading-relaxed">
                      {intelligence.localSummary}
                    </p>
                    <p className="text-[11px] text-[#7A8495]">
                      Dasar klasifikasi: {intelligence.classificationReason}
                    </p>
                  </div>

                  {intelligence.keyFacts.length > 0 && (
                    <div className="space-y-1.5">
                      <h3 className="text-xs font-semibold text-[#7A8495]">
                        Informasi Kunci Terdeteksi
                      </h3>
                      <ul className="space-y-1.5 text-xs text-[#172033] list-disc list-inside">
                        {intelligence.keyFacts.map((fact, idx) => (
                          <li key={idx} className="leading-relaxed">
                            {fact}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {intelligence.headings.length > 0 && (
                    <div className="space-y-1.5">
                      <h3 className="text-xs font-semibold text-[#7A8495]">
                        Struktur Judul &amp; Bagian
                      </h3>
                      <ul className="space-y-1 text-xs text-[#172033]">
                        {intelligence.headings.map((h, idx) => (
                          <li
                            key={idx}
                            className="rounded-xl bg-[#F7F9FC] border border-[#E8EDF4] px-3 py-1.5 font-medium"
                          >
                            {h}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {intelligence.listItems.length > 0 && (
                    <div className="space-y-1.5">
                      <h3 className="text-xs font-semibold text-[#7A8495]">
                        Butir Daftar Terdeteksi ({intelligence.listItems.length})
                      </h3>
                      <ul className="space-y-1 text-xs text-[#4B5565] list-disc list-inside">
                        {intelligence.listItems.slice(0, 6).map((item, idx) => (
                          <li key={idx}>{item}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  <div className="pt-2 border-t border-[#E8EDF4] flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#7A8495]">
                    <span>
                      Saran kategori:{' '}
                      <strong className="text-[#172033]">{intelligence.suggestedCategory}</strong>
                      {intelligence.suggestedTags.length > 0 && (
                        <>
                          {' '}· Saran tag:{' '}
                          <span className="text-[#172033]">
                            {intelligence.suggestedTags.map((t) => `#${t}`).join(' ')}
                          </span>
                        </>
                      )}
                    </span>
                    <span className="font-mono tabular-nums">
                      {activeDocOcrText.trim()
                        ? activeDocOcrText.trim().split(/\s+/).length
                        : 0}{' '}
                      kata · {intelligence.tableCount} tabel
                    </span>
                  </div>
                </div>
              ) : (
                <div className="rounded-2xl bg-[#F7F9FC] border border-[#E8EDF4] p-6 text-center space-y-2">
                  <ScanText className="w-7 h-7 text-[#287FF5] mx-auto" />
                  <p className="text-sm font-semibold text-[#172033]">
                    Jalankan OCR untuk mengaktifkan Ekstraksi Lokal
                  </p>
                  <p className="text-xs text-[#7A8495]">
                    Klasifikasi jenis dokumen, nomor dokumen, tanggal, dan nominal bekerja 100%
                    offline setelah teks OCR tersedia.
                  </p>
                </div>
              )}
            </section>

            {/* SECTION 2: OPTIONAL ONLINE GEMINI AI ANALYSIS (EXPLICIT USER CONSENT) */}
            <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="space-y-0.5">
                  <div className="flex items-center gap-2">
                    <Sparkles className="w-4 h-4 text-[#287FF5] shrink-0" />
                    <h2 className="font-display text-base font-bold text-[#172033]">
                      Analisis AI Gemini (Online)
                    </h2>
                  </div>
                  <p className="text-xs text-[#7A8495]">
                    Opsional · Hanya dijalankan atas persetujuan Anda untuk ringkasan mendalam &amp;
                    daftar tindak lanjut.
                  </p>
                </div>
                <PrimaryButton
                  size="sm"
                  loading={summaryLoading}
                  disabled={!hasAnyOcrText}
                  onClick={() => setSummaryConsentOpen(true)}
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  {doc.aiSummary ? 'Perbarui Analisis AI' : 'Buat Ringkasan AI'}
                </PrimaryButton>
              </div>

              {summaryConsentOpen && !summaryLoading && (
                <div className="rounded-2xl border border-[#287FF5]/25 bg-[#F4F8FF] px-4 py-3 space-y-2.5 text-xs text-[#172033]">
                  <p className="font-semibold text-[#172033]">
                    Konfirmasi Kirim Teks ke Gemini AI (Online)
                  </p>
                  <p className="text-[#4B5565] leading-relaxed">
                    Teks OCR dokumen akan dikirim ke layanan AI Gemini melalui internet untuk
                    membuat ringkasan &amp; tindak lanjut. Dokumen asli, teks OCR, dan hasil
                    ekstraksi lokal Anda tidak diubah.
                  </p>
                  <div className="flex items-center gap-2 pt-0.5">
                    <PrimaryButton size="sm" onClick={() => void handleRunSummary()}>
                      <Sparkles className="w-3.5 h-3.5" />
                      Setuju &amp; Analisis Gemini
                    </PrimaryButton>
                    <SecondaryButton size="sm" onClick={() => setSummaryConsentOpen(false)}>
                      Batal
                    </SecondaryButton>
                  </div>
                </div>
              )}

              {doc.aiSummary ? (
                <div className="space-y-4 text-sm">
                  <div className="rounded-2xl bg-[#F4F8FF] border border-[#287FF5]/20 p-4 leading-relaxed text-[#172033]">
                    {doc.aiSummary.summary}
                  </div>

                  {doc.aiSummary.keyPoints.length > 0 && (
                    <div className="space-y-1.5">
                      <h3 className="text-xs font-semibold text-[#7A8495]">
                        Poin Utama (Gemini AI)
                      </h3>
                      <ul className="space-y-1.5 text-sm text-[#172033] list-disc list-inside">
                        {doc.aiSummary.keyPoints.map((pt, idx) => (
                          <li key={idx}>{pt}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {doc.aiSummary.actionItems && doc.aiSummary.actionItems.length > 0 && (
                    <div className="space-y-1.5">
                      <h3 className="text-xs font-semibold text-[#7A8495]">Tindak Lanjut</h3>
                      <ul className="space-y-1.5 text-sm text-[#172033] list-disc list-inside">
                        {doc.aiSummary.actionItems.map((act, idx) => (
                          <li key={idx}>{act}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {doc.aiSummary.detectedDates && doc.aiSummary.detectedDates.length > 0 && (
                    <div className="text-xs text-[#7A8495]">
                      <span className="font-semibold text-[#172033]">Tanggal Terdeteksi: </span>
                      <span className="font-mono tabular-nums">
                        {doc.aiSummary.detectedDates.join(' · ')}
                      </span>
                    </div>
                  )}

                  <p className="text-[11px] text-[#7A8495]">
                    Analisis AI Gemini · Dibuat {formatDocumentDate(doc.aiSummary.generatedAt)}
                  </p>
                </div>
              ) : (
                <div className="rounded-2xl bg-[#F7F9FC] border border-[#E8EDF4] p-6 text-center space-y-1.5">
                  <p className="text-xs font-semibold text-[#172033]">
                    Belum ada analisis AI Gemini
                  </p>
                  <p className="text-xs text-[#7A8495]">
                    Anda tetap dapat menggunakan Ekstraksi Otomatis Lokal di atas secara offline,
                    atau ketuk &ldquo;Buat Ringkasan AI&rdquo; bila membutuhkan ringkasan online.
                  </p>
                </div>
              )}
            </section>
          </div>
        )}
      </main>

      {/* Clean White Sticky Bottom Action Bar (Add Page | Edit | OCR | Share | Export PDF) */}
      <footer className="fixed bottom-0 inset-x-0 z-30 bg-white border-t border-[#E8EDF4] pb-safe shadow-[0_-4px_18px_-8px_rgba(23,32,51,0.08)]">
        <div className="max-w-3xl mx-auto grid grid-cols-5 h-[62px] px-1">
          <button
            type="button"
            onClick={() => setAddPageSheetOpen(true)}
            className="btn-press flex flex-col items-center justify-center gap-1 text-[#172033] hover:text-[#287FF5] min-h-[44px]"
          >
            <Plus className="w-[18px] h-[18px]" />
            <span className="text-[10px] font-semibold">Add Page</span>
          </button>

          <button
            type="button"
            disabled={!currentPage}
            onClick={() => currentPage && onReeditPage(currentPage)}
            className="btn-press flex flex-col items-center justify-center gap-1 text-[#172033] hover:text-[#287FF5] disabled:opacity-35 min-h-[44px]"
          >
            <Pencil className="w-[18px] h-[18px]" />
            <span className="text-[10px] font-semibold">Edit</span>
          </button>

          <button
            type="button"
            disabled={ocrLoading || doc.pages.length === 0}
            onClick={() => requestRunOcr('current')}
            className="btn-press flex flex-col items-center justify-center gap-1 text-[#287FF5] disabled:opacity-40 min-h-[44px]"
          >
            {ocrLoading ? (
              <Loader2 className="w-[18px] h-[18px] animate-spin" />
            ) : (
              <ScanText className="w-[18px] h-[18px]" />
            )}
            <span className="text-[10px] font-semibold">OCR</span>
          </button>

          <button
            type="button"
            disabled={sharing || shareBusyAction !== null}
            onClick={handleOpenShareMenu}
            className="btn-press flex flex-col items-center justify-center gap-1 text-[#172033] hover:text-[#287FF5] disabled:opacity-40 min-h-[44px]"
          >
            <Share2 className="w-[18px] h-[18px]" />
            <span className="text-[10px] font-semibold">Share</span>
          </button>

          <button
            type="button"
            onClick={() => setPdfModalOpen(true)}
            className="btn-press flex flex-col items-center justify-center gap-1 text-[#287FF5] font-semibold min-h-[44px]"
          >
            <FileDown className="w-[18px] h-[18px]" />
            <span className="text-[10px] font-bold">Export PDF</span>
          </button>
        </div>
      </footer>

      {/* Add Page BottomSheet */}
      <BottomSheet
        open={addPageSheetOpen}
        onClose={() => setAddPageSheetOpen(false)}
        title="Tambah Halaman ke Dokumen"
      >
        <div className="grid grid-cols-2 gap-3">
          <button
            type="button"
            onClick={() => {
              setAddPageSheetOpen(false);
              onAddPageCamera();
            }}
            className="btn-press rounded-2xl border border-[#E8EDF4] hover:border-[#287FF5] bg-[#F7F9FC] p-4 flex flex-col items-center gap-2 text-center"
          >
            <div className="w-11 h-11 rounded-full bg-[#EAF3FF] text-[#287FF5] flex items-center justify-center">
              <Camera className="w-5 h-5" />
            </div>
            <span className="text-xs font-semibold text-[#172033]">Pindai Kamera</span>
          </button>
          <button
            type="button"
            onClick={() => void handlePickAddPagePhotos()}
            className="btn-press rounded-2xl border border-[#E8EDF4] hover:border-[#287FF5] bg-[#F7F9FC] p-4 flex flex-col items-center gap-2 text-center"
          >
            <div className="w-11 h-11 rounded-full bg-[#EAF8F1] text-[#38B87C] flex items-center justify-center">
              <Upload className="w-5 h-5" />
            </div>
            <span className="text-xs font-semibold text-[#172033]">Unggah Foto</span>
          </button>
        </div>
      </BottomSheet>

      {/* More Options BottomSheet (Category, Folder, Tags, Rename) */}
      <BottomSheet
        open={moreSheetOpen}
        onClose={() => setMoreSheetOpen(false)}
        title="Detail & Pengaturan Dokumen"
      >
        <div className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="space-y-1">
              <span className="text-xs font-medium text-[#7A8495]">Kategori</span>
              <select
                value={doc.category}
                onChange={(e) => void onUpdateDocument({ ...doc, category: e.target.value })}
                className="w-full rounded-xl border border-[#E8EDF4] bg-white px-3 py-2 text-xs font-medium text-[#172033] min-h-[40px]"
              >
                {allCategories.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </label>

            <label className="space-y-1">
              <span className="text-xs font-medium text-[#7A8495]">Folder</span>
              <select
                value={doc.folderId || ''}
                onChange={(e) =>
                  void onUpdateDocument({ ...doc, folderId: e.target.value || null })
                }
                className="w-full rounded-xl border border-[#E8EDF4] bg-white px-3 py-2 text-xs font-medium text-[#172033] min-h-[40px]"
              >
                <option value="">Tanpa Folder</option>
                {folders.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.name}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="space-y-2">
            <span className="text-xs font-medium text-[#7A8495] flex items-center gap-1.5">
              <Tag className="w-3.5 h-3.5 text-[#287FF5]" />
              Tag Dokumen
            </span>
            <form onSubmit={(e) => void handleAddTag(e)} className="flex items-center gap-2">
              <input
                type="text"
                value={tagInput}
                onChange={(e) => setTagInput(e.target.value)}
                placeholder="Tambah tag..."
                maxLength={28}
                className="flex-1 rounded-xl border border-[#E8EDF4] bg-[#F7F9FC] px-3 py-2 text-xs text-[#172033] min-h-[38px]"
              />
              <SecondaryButton type="submit" size="sm">
                Tambah
              </SecondaryButton>
            </form>
            {doc.tags.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 pt-1">
                {doc.tags.map((t) => (
                  <span
                    key={t}
                    className="inline-flex items-center gap-1 text-xs text-[#172033] bg-[#F7F9FC] border border-[#E8EDF4] rounded-lg px-2 py-1"
                  >
                    #{t}
                    <button
                      type="button"
                      onClick={() => void handleRemoveTag(t)}
                      aria-label={`Hapus tag ${t}`}
                      className="text-[#7A8495] hover:text-[#EB6464]"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>

          {onOpenToolWorkspace && doc.pages.length > 0 && (
            <div className="pt-2 border-t border-[#E8EDF4] space-y-2">
              <p className="text-xs font-semibold text-[#7A8495]">Alat Pro Cepat</p>
              <div className="grid grid-cols-3 gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setMoreSheetOpen(false);
                    onOpenToolWorkspace('ai-translate');
                  }}
                  className="btn-press rounded-2xl border border-[#E8EDF4] bg-[#F7F9FC] hover:border-[#287FF5] p-2.5 flex flex-col items-center gap-1.5 text-center"
                >
                  <Languages className="w-4 h-4 text-[#287FF5]" />
                  <span className="text-[11px] font-semibold text-[#172033]">Terjemahkan</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMoreSheetOpen(false);
                    onOpenToolWorkspace('watermark-tool');
                  }}
                  className="btn-press rounded-2xl border border-[#E8EDF4] bg-[#F7F9FC] hover:border-[#287FF5] p-2.5 flex flex-col items-center gap-1.5 text-center"
                >
                  <Stamp className="w-4 h-4 text-[#287FF5]" />
                  <span className="text-[11px] font-semibold text-[#172033]">Watermark</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMoreSheetOpen(false);
                    onOpenToolWorkspace('smart-eraser');
                  }}
                  className="btn-press rounded-2xl border border-[#E8EDF4] bg-[#F7F9FC] hover:border-[#287FF5] p-2.5 flex flex-col items-center gap-1.5 text-center"
                >
                  <Eraser className="w-4 h-4 text-[#287FF5]" />
                  <span className="text-[11px] font-semibold text-[#172033]">Hapus Cerdas</span>
                </button>
              </div>
            </div>
          )}

          <div className="pt-2 border-t border-[#E8EDF4] flex flex-wrap gap-2">
            <SecondaryButton
              size="sm"
              onClick={() => {
                setMoreSheetOpen(false);
                if (doc.pages.length === 0) {
                  onToast('Dokumen tidak memiliki halaman gambar untuk dicetak.', 'info');
                  return;
                }
                if (typeof window !== 'undefined' && typeof window.print === 'function') {
                  window.print();
                } else {
                  onToast('Gunakan tombol Bagikan PDF untuk mencetak dari perangkat ini.', 'info');
                }
              }}
            >
              <Printer className="w-3.5 h-3.5" />
              Cetak
            </SecondaryButton>
            <SecondaryButton
              size="sm"
              onClick={() => {
                setMoreSheetOpen(false);
                setDraftName(doc.name);
                setIsRenaming(true);
              }}
            >
              <Pencil className="w-3.5 h-3.5" />
              Ganti Nama
            </SecondaryButton>
            {currentPage && doc.pages.length > 1 && (
              <button
                type="button"
                onClick={() => {
                  setMoreSheetOpen(false);
                  void handleDeletePage(currentPage.id);
                }}
                className="btn-press inline-flex items-center gap-1.5 rounded-xl border border-[#EB6464]/30 bg-[#FDEFEF] px-3.5 py-2 text-xs font-semibold text-[#EB6464] min-h-[38px]"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Hapus Halaman Aktif
              </button>
            )}
          </div>
        </div>
      </BottomSheet>

      {/* Advanced PDF Export Modal with Live Preview & pdf-lib Validation */}
      {pdfModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-[#172033]/45 backdrop-blur-xs p-0 sm:p-4"
          onClick={handleClosePdfModal}
        >
          <div
            className="animate-sheet-up w-full sm:max-w-xl rounded-t-3xl sm:rounded-3xl bg-white border border-[#E8EDF4] shadow-xl overflow-hidden max-h-[90vh] flex flex-col pb-safe"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-4 border-b border-[#E8EDF4] flex items-center justify-between">
              <div className="flex items-center gap-2">
                <FileText className="w-5 h-5 text-[#287FF5]" />
                <h2 className="font-display text-base font-bold text-[#172033]">
                  Ekspor Dokumen PDF
                </h2>
              </div>
              <button
                type="button"
                onClick={handleClosePdfModal}
                aria-label="Tutup"
                className="p-2 rounded-xl text-[#7A8495] hover:bg-[#F7F9FC]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4 overflow-y-auto">
              <label className="block space-y-1">
                <span className="text-xs font-medium text-[#7A8495]">Nama File PDF</span>
                <input
                  type="text"
                  value={pdfFileName}
                  onChange={(e) => setPdfFileName(e.target.value)}
                  className="w-full rounded-xl border border-[#E8EDF4] bg-[#F7F9FC] px-3.5 py-2.5 text-sm text-[#172033] min-h-[42px]"
                />
              </label>

              {doc.pages.length > 0 && (
                <>
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                    <label className="space-y-1">
                      <span className="text-xs font-medium text-[#7A8495]">Ukuran Kertas</span>
                      <select
                        value={pdfPageSize}
                        onChange={(e) => setPdfPageSize(e.target.value as PdfPageSize)}
                        className="w-full rounded-xl border border-[#E8EDF4] bg-white px-3 py-2 text-xs font-medium text-[#172033] min-h-[40px]"
                      >
                        <option value="a4">A4</option>
                        <option value="a5">A5</option>
                        <option value="letter">Letter</option>
                        <option value="legal">Legal</option>
                        <option value="original">Original Ratio</option>
                      </select>
                    </label>

                    <label className="space-y-1">
                      <span className="text-xs font-medium text-[#7A8495]">Orientasi</span>
                      <select
                        value={pdfOrientation}
                        onChange={(e) => setPdfOrientation(e.target.value as PdfOrientation)}
                        className="w-full rounded-xl border border-[#E8EDF4] bg-white px-3 py-2 text-xs font-medium text-[#172033] min-h-[40px]"
                      >
                        <option value="auto">Otomatis</option>
                        <option value="portrait">Portrait</option>
                        <option value="landscape">Landscape</option>
                      </select>
                    </label>

                    <label className="space-y-1 col-span-2 sm:col-span-1">
                      <span className="text-xs font-medium text-[#7A8495]">Margin</span>
                      <select
                        value={pdfMarginMode}
                        onChange={(e) => setPdfMarginMode(e.target.value as PdfMarginMode)}
                        className="w-full rounded-xl border border-[#E8EDF4] bg-white px-3 py-2 text-xs font-medium text-[#172033] min-h-[40px]"
                      >
                        <option value="none">Tanpa Margin</option>
                        <option value="compact">Ringkas (6 mm)</option>
                        <option value="standard">Standar (14 mm)</option>
                      </select>
                    </label>
                  </div>

                  <div className="space-y-1.5">
                    <span className="text-xs font-medium text-[#7A8495]">Preset Kualitas</span>
                    <div className="grid grid-cols-3 gap-2">
                      {(Object.keys(PDF_QUALITY_PRESETS) as PdfQualityPreset[]).map((presetKey) => {
                        const preset = PDF_QUALITY_PRESETS[presetKey];
                        const active = pdfQualityPreset === presetKey;
                        return (
                          <button
                            key={presetKey}
                            type="button"
                            onClick={() => {
                              setPdfQualityPreset(presetKey);
                              setPdfQuality(preset.quality);
                            }}
                            className={`rounded-xl border p-2.5 text-left transition-colors ${
                              active
                                ? 'border-[#287FF5] bg-[#EAF3FF] text-[#287FF5]'
                                : 'border-[#E8EDF4] bg-white text-[#172033]'
                            }`}
                          >
                            <p className="text-xs font-semibold">{preset.label}</p>
                            <p className="text-[10px] text-[#7A8495] mt-0.5 font-mono">
                              {Math.round(preset.quality * 100)}%
                            </p>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-4 text-xs text-[#172033]">
                    <label className="inline-flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={includePageNumbers}
                        onChange={(e) => setIncludePageNumbers(e.target.checked)}
                        className="w-4 h-4 accent-[#287FF5]"
                      />
                      Nomor Halaman
                    </label>
                    <label className="inline-flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={includeDateMetadata}
                        onChange={(e) => setIncludeDateMetadata(e.target.checked)}
                        className="w-4 h-4 accent-[#287FF5]"
                      />
                      Tanggal Ekspor
                    </label>
                  </div>

                  {pdfPreviewUrl && (
                    <div className="space-y-1.5">
                      {pdfPreviewValidation && (
                        <p className="text-xs text-[#38B87C] font-medium">
                          PDF Valid · {pdfPreviewValidation.pageCount} halaman ·{' '}
                          {formatBytes(pdfPreviewValidation.byteLength)}
                        </p>
                      )}
                      {isNativeAndroid() ? (
                        <div className="rounded-2xl bg-[#F7F9FC] border border-[#E8EDF4] p-4 text-center space-y-2">
                          <p className="text-xs font-semibold text-[#172033]">
                            Dokumen PDF siap disimpan atau dibagikan
                          </p>
                          <p className="text-[11px] text-[#7A8495]">
                            Android WebView tidak menampilkan pratinjau PDF inline. Ketuk &ldquo;Unduh PDF&rdquo; untuk menyimpan atau buka melalui menu Bagikan.
                          </p>
                        </div>
                      ) : (
                        <iframe
                          src={pdfPreviewUrl}
                          title="Pratinjau PDF"
                          className="w-full h-56 rounded-2xl border border-[#E8EDF4]"
                        />
                      )}
                    </div>
                  )}
                </>
              )}
            </div>

            <div className="px-5 py-3.5 border-t border-[#E8EDF4] bg-[#F7F9FC] flex flex-wrap items-center justify-end gap-2.5">
              {doc.pages.length > 0 && (
                <SecondaryButton
                  size="sm"
                  loading={generatingPreviewPdf}
                  onClick={() => void handlePreviewPdfInModal()}
                >
                  <Eye className="w-3.5 h-3.5 text-[#287FF5]" />
                  Pratinjau PDF
                </SecondaryButton>
              )}
              <PrimaryButton size="sm" loading={exportingPdf} onClick={() => void handleExportPdf()}>
                <FileDown className="w-3.5 h-3.5" />
                Unduh PDF
              </PrimaryButton>
            </div>
          </div>
        </div>
      )}
      {/* Share & Export BottomSheet (Single JPG, Multi-JPG, PDF, Long Image) */}
      <BottomSheet
        open={shareSheetOpen}
        onClose={() => setShareSheetOpen(false)}
        title="Bagikan & Ekspor Dokumen"
      >
        <div className="space-y-4">
          {/* JPG Quality & Resolution Controls */}
          <div className="grid grid-cols-2 gap-2.5">
            <label className="space-y-1">
              <span className="text-[11px] font-medium text-[#7A8495]">Kualitas JPG</span>
              <select
                value={shareJpgQuality}
                onChange={(e) => setShareJpgQuality(e.target.value as JpgQualityPreset)}
                className="w-full rounded-xl border border-[#E8EDF4] bg-[#F7F9FC] px-3 py-2 text-xs font-semibold text-[#172033] min-h-[38px]"
              >
                {(Object.keys(JPG_QUALITY_PRESETS) as JpgQualityPreset[]).map((k) => (
                  <option key={k} value={k}>
                    {JPG_QUALITY_PRESETS[k].label} ({Math.round(JPG_QUALITY_PRESETS[k].quality * 100)}%)
                  </option>
                ))}
              </select>
            </label>
            <label className="space-y-1">
              <span className="text-[11px] font-medium text-[#7A8495]">Resolusi JPG</span>
              <select
                value={shareResolution}
                onChange={(e) => setShareResolution(e.target.value as ExportResolutionPreset)}
                className="w-full rounded-xl border border-[#E8EDF4] bg-[#F7F9FC] px-3 py-2 text-xs font-semibold text-[#172033] min-h-[38px]"
              >
                {(Object.keys(EXPORT_RESOLUTION_PRESETS) as ExportResolutionPreset[]).map((k) => (
                  <option key={k} value={k}>
                    {EXPORT_RESOLUTION_PRESETS[k].label}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="space-y-2">
            {/* 1. Single Page JPG */}
            <div className="rounded-2xl border border-[#E8EDF4] bg-[#F7F9FC] p-3 flex items-center justify-between gap-2">
              <button
                type="button"
                disabled={!currentPage || shareBusyAction !== null}
                onClick={() => void handleShareOrSaveSingleJpg('share')}
                className="flex items-center gap-3 flex-1 min-w-0 text-left disabled:opacity-45"
              >
                <div className="w-10 h-10 rounded-xl bg-[#EAF3FF] text-[#287FF5] flex items-center justify-center shrink-0">
                  {shareBusyAction === 'single-share' ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <ImageIcon className="w-4 h-4" />
                  )}
                </div>
                <div className="min-w-0">
                  <p className="text-xs font-bold text-[#172033]">
                    Bagikan Halaman Ini sebagai JPG
                  </p>
                  <p className="text-[11px] text-[#7A8495] truncate">
                    Halaman {safeIdx + 1} · format image/jpeg valid
                  </p>
                </div>
              </button>
              <button
                type="button"
                disabled={!currentPage || shareBusyAction !== null}
                onClick={() => void handleShareOrSaveSingleJpg('save')}
                aria-label="Simpan halaman ini sebagai JPG"
                className="btn-press rounded-xl border border-[#E8EDF4] bg-white hover:bg-[#EAF3FF] hover:text-[#287FF5] px-2.5 py-2 text-[11px] font-semibold text-[#172033] shrink-0"
              >
                {shareBusyAction === 'single-save' ? '...' : 'Simpan'}
              </button>
            </div>

            {/* 2. Multiple Pages as JPG Collection */}
            {doc.pages.length > 1 && (
              <div className="rounded-2xl border border-[#E8EDF4] bg-[#F7F9FC] p-3 flex items-center justify-between gap-2">
                <button
                  type="button"
                  disabled={shareBusyAction !== null}
                  onClick={() => void handleShareOrSaveMultiJpg('share')}
                  className="flex items-center gap-3 flex-1 min-w-0 text-left disabled:opacity-45"
                >
                  <div className="w-10 h-10 rounded-xl bg-[#EAF8F1] text-[#2DA16A] flex items-center justify-center shrink-0">
                    {shareBusyAction === 'multi-share' ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <Images className="w-4 h-4" />
                    )}
                  </div>
                  <div className="min-w-0">
                    <p className="text-xs font-bold text-[#172033]">
                      Bagikan Semua Halaman ({doc.pages.length} JPG)
                    </p>
                    <p className="text-[11px] text-[#7A8495] truncate">
                      Kirim kumpulan file JPG melalui Share Sheet
                    </p>
                  </div>
                </button>
                <button
                  type="button"
                  disabled={shareBusyAction !== null}
                  onClick={() => void handleShareOrSaveMultiJpg('save')}
                  aria-label="Simpan semua halaman sebagai JPG"
                  className="btn-press rounded-xl border border-[#E8EDF4] bg-white hover:bg-[#EAF3FF] hover:text-[#287FF5] px-2.5 py-2 text-[11px] font-semibold text-[#172033] shrink-0"
                >
                  {shareBusyAction === 'multi-save' ? '...' : 'Simpan'}
                </button>
              </div>
            )}

            {/* 3. Full Document as PDF */}
            <button
              type="button"
              disabled={shareBusyAction !== null}
              onClick={() => void handleSharePdfDirect()}
              className="btn-press w-full rounded-2xl border border-[#E8EDF4] bg-[#F7F9FC] hover:border-[#287FF5] p-3 flex items-center gap-3 text-left disabled:opacity-45"
            >
              <div className="w-10 h-10 rounded-xl bg-[#FFF3E8] text-[#E67E22] flex items-center justify-center shrink-0">
                {shareBusyAction === 'pdf' ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <FileText className="w-4 h-4" />
                )}
              </div>
              <div className="min-w-0">
                <p className="text-xs font-bold text-[#172033]">
                  Bagikan Seluruh Dokumen sebagai PDF
                </p>
                <p className="text-[11px] text-[#7A8495] truncate">
                  {doc.pages.length} halaman tergabung dalam 1 dokumen PDF
                </p>
              </div>
            </button>

            {/* 4. Long Image Vertical Stitching */}
            <button
              type="button"
              disabled={doc.pages.length === 0 || shareBusyAction !== null}
              onClick={() => {
                setShareSheetOpen(false);
                setLongImageOpen(true);
              }}
              className="btn-press w-full rounded-2xl border border-[#287FF5]/35 bg-[#F2F7FF] hover:border-[#287FF5] p-3 flex items-center gap-3 text-left disabled:opacity-45"
            >
              <div className="w-10 h-10 rounded-xl bg-[#287FF5] text-white flex items-center justify-center shrink-0">
                <Layers className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <p className="text-xs font-bold text-[#172033]">
                  Gabungkan Menjadi Long Image (JPG Vertikal)
                </p>
                <p className="text-[11px] text-[#7A8495] truncate">
                  Pilih &amp; urutkan halaman, atur jarak, pratinjau, lalu simpan/bagikan
                </p>
              </div>
            </button>
            {/* 5. Direct Print (Cetak) */}
            <button
              type="button"
              disabled={doc.pages.length === 0 || shareBusyAction !== null}
              onClick={() => {
                setShareSheetOpen(false);
                if (typeof window !== 'undefined' && typeof window.print === 'function') {
                  window.print();
                } else {
                  onToast('Fitur cetak langsung tidak tersedia; silakan ekspor PDF untuk mencetak.', 'info');
                }
              }}
              className="btn-press w-full rounded-2xl border border-[#E8EDF4] bg-[#F7F9FC] hover:border-[#287FF5] p-3 flex items-center gap-3 text-left disabled:opacity-45"
            >
              <div className="w-10 h-10 rounded-xl bg-[#EAF8F1] text-[#25855A] flex items-center justify-center shrink-0">
                <Printer className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <p className="text-xs font-bold text-[#172033]">
                  Cetak Langsung (Print)
                </p>
                <p className="text-[11px] text-[#7A8495] truncate">
                  Kirim {doc.pages.length} halaman dokumen ke printer atau Simpan sebagai PDF sistem
                </p>
              </div>
            </button>
          </div>
        </div>
      </BottomSheet>

      {/* Long Image Vertical Stitching Studio Modal */}
      <LongImageModal
        open={longImageOpen}
        docName={doc.name}
        pages={doc.pages}
        onClose={() => setLongImageOpen(false)}
        onToast={onToast}
      />

      {/* Print-Only Clean Document Sheet */}
      {doc.pages.length > 0 && (
        <div className="viscaner-print-sheet hidden" aria-hidden="true">
          {doc.pages.map((p, idx) => (
            <div key={p.id} className="viscaner-print-page">
              <img
                src={p.processedImage}
                alt={`${doc.name} halaman ${idx + 1}`}
                className="viscaner-print-img"
              />
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
