import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  ArrowUpDown,
  BookOpen,
  Check,
  CheckCircle2,
  Combine,
  Copy,
  CreditCard,
  Download,
  Eraser,
  FileDown,
  FileOutput,
  FileSpreadsheet,
  FileText,
  FileType2,
  GripVertical,
  Image as ImageIcon,
  Images,
  Languages,
  Layers,
  Loader2,
  Minimize2,
  PenTool,
  Plus,
  QrCode,
  RotateCw,
  Save,
  ScanText,
  Scissors,
  Share2,
  ShieldCheck,
  Sparkles,
  Stamp,
  Trash2,
  Upload,
  UserSquare2,
} from 'lucide-react';
import {
  createThumbnailDataUrl,
  loadImageElement,
  processUploadedImageFile,
} from '../services/cameraService';
import { generateId } from '../services/dbService';
import {
  getActiveDocumentOcrText,
  hasUserOcrEdits,
} from '../services/documentIntelligenceService';
import { createDocxBytes, validateDocxBytes } from '../services/docxService';
import {
  isNativeAndroid,
  pickNativeAndroidGalleryImages,
  shareBlobViaNativeSheet,
} from '../services/nativeBridge';
import { isOcrCancelledError, ocrService } from '../services/ocrService';
import {
  compressPdfBytes,
  extractPdfPages,
  generateMultiPagePdfBlob,
  imagesToPdfBlob,
  inspectPdfPageDetails,
  mergePdfBuffers,
  parsePageRangeExpression,
  reorderPdfPages,
  rotatePdfBytes,
  sanitizeFileName,
  splitPdfByRanges,
  triggerBlobDownload,
  validatePdfBytes,
  type PdfCompressionLevel,
  type PdfPageSummary,
  type SplitPdfOutputItem,
} from '../services/pdfService';
import { renderSignaturesOntoCanvas } from '../services/signatureService';
import type {
  OcrEnginePreference,
  PdfMarginMode,
  PdfOrientation,
  PdfPageSize,
  PdfQualityPreset,
  PlacedSignature,
  ScannedDocument,
  ToolWorkspaceId,
} from '../types/document';
import { formatBytes } from '../utils/formatters';
import { isProToolWorkspace, ProToolWorkspaces } from './ProToolWorkspaces';
import { SignaturePadModal } from './SignaturePadModal';
import { PrimaryButton, SecondaryButton } from './ui/DesignPrimitives';

export const MAX_PDF_TOOL_BYTES = 50 * 1024 * 1024; // 50 MB safety cap for mobile WebView memory

interface ToolMeta {
  id: ToolWorkspaceId;
  title: string;
  description: string;
  modeBadge: string;
  isOnlineAi?: boolean;
  icon: React.ReactNode;
}

export const TOOL_WORKSPACE_META: Record<ToolWorkspaceId, ToolMeta> = {
  'merge-pdf': {
    id: 'merge-pdf',
    title: 'Merge PDF',
    description: 'Gabungkan beberapa file PDF dan dokumen tersimpan VISCANER sesuai urutan.',
    modeBadge: 'Offline Lokal',
    icon: <Combine className="w-5 h-5" />,
  },
  'split-pdf': {
    id: 'split-pdf',
    title: 'Split PDF',
    description: 'Pisahkan satu file PDF menjadi beberapa file PDF berdasarkan rentang atau jumlah halaman.',
    modeBadge: 'Offline Lokal',
    icon: <Scissors className="w-5 h-5" />,
  },
  'compress-pdf': {
    id: 'compress-pdf',
    title: 'Compress PDF',
    description: 'Perkecil ukuran file PDF secara lokal dengan kompresi gambar & struktur objek.',
    modeBadge: 'Offline Lokal',
    icon: <Minimize2 className="w-5 h-5" />,
  },
  'extract-pages': {
    id: 'extract-pages',
    title: 'Extract Pages',
    description: 'Pilih nomor halaman tertentu dari PDF dan simpan sebagai dokumen PDF baru.',
    modeBadge: 'Offline Lokal',
    icon: <Layers className="w-5 h-5" />,
  },
  'rotate-pdf': {
    id: 'rotate-pdf',
    title: 'Rotate PDF',
    description: 'Putar halaman PDF pilihan atau seluruh halaman sebesar 90°, 180°, atau 270°.',
    modeBadge: 'Offline Lokal',
    icon: <RotateCw className="w-5 h-5" />,
  },
  'reorder-pages': {
    id: 'reorder-pages',
    title: 'Reorder Pages',
    description: 'Susun ulang atau hapus halaman dari file PDF maupun dokumen tersimpan.',
    modeBadge: 'Offline Lokal',
    icon: <ArrowUpDown className="w-5 h-5" />,
  },
  'image-to-pdf': {
    id: 'image-to-pdf',
    title: 'Image to PDF',
    description: 'Konversi kumpulan foto JPG/PNG menjadi dokumen PDF multi-halaman yang rapi.',
    modeBadge: 'Offline Lokal',
    icon: <FileOutput className="w-5 h-5" />,
  },
  'ocr-to-text': {
    id: 'ocr-to-text',
    title: 'OCR to Text',
    description: 'Ekstrak teks dan tabel secara offline (ML Kit Lokal) atau AI Gemini, lalu edit atau simpan .TXT.',
    modeBadge: 'ML Kit + AI',
    isOnlineAi: true,
    icon: <ScanText className="w-5 h-5" />,
  },
  'ocr-to-word': {
    id: 'ocr-to-word',
    title: 'OCR to Word (.docx)',
    description: 'Ubah pindaian dokumen via ML Kit Lokal / AI OCR menjadi file Microsoft Word (.docx) yang siap diedit.',
    modeBadge: 'ML Kit + DOCX',
    isOnlineAi: true,
    icon: <FileType2 className="w-5 h-5" />,
  },
  'compress-image': {
    id: 'compress-image',
    title: 'Compress Image',
    description: 'Atur resolusi dan kualitas foto dokumen dengan perbandingan ukuran sebelum & sesudah.',
    modeBadge: 'Offline Lokal',
    icon: <ImageIcon className="w-5 h-5" />,
  },
  'sign-document': {
    id: 'sign-document',
    title: 'TTD Dokumen',
    description: 'Tambahkan tanda tangan digital langsung ke dokumen hasil scan atau foto, lalu ekspor JPG/PDF.',
    modeBadge: 'Offline Lokal',
    icon: <PenTool className="w-5 h-5" />,
  },
  'id-card-scan': {
    id: 'id-card-scan',
    title: 'Kartu ID (KTP / SIM)',
    description: 'Gabungkan sisi depan & belakang kartu identitas ke lembar A4 siap cetak dengan rasio resmi.',
    modeBadge: 'Offline Lokal',
    icon: <CreditCard className="w-5 h-5" />,
  },
  'book-split': {
    id: 'book-split',
    title: 'Mode Buku (Belah 2 Halaman)',
    description: 'Pisahkan foto 2 halaman buku terbuka menjadi halaman kiri & kanan terpisah secara otomatis.',
    modeBadge: 'Offline Lokal',
    icon: <BookOpen className="w-5 h-5" />,
  },
  'passport-photo': {
    id: 'passport-photo',
    title: 'Studio Pas Foto',
    description: 'Buat pas foto 2x3, 3x4, 4x6, atau Paspor, ganti latar merah/biru/putih, dan susun lembar cetak 4R.',
    modeBadge: 'Offline Lokal',
    icon: <UserSquare2 className="w-5 h-5" />,
  },
  'scan-to-excel': {
    id: 'scan-to-excel',
    title: 'Scan ke Excel (.xlsx)',
    description: 'Ekstrak tabel, nota, dan laporan keuangan menjadi spreadsheet Excel (.xlsx) & CSV yang bisa diedit.',
    modeBadge: 'AI Table + XLSX',
    isOnlineAi: true,
    icon: <FileSpreadsheet className="w-5 h-5" />,
  },
  'ai-translate': {
    id: 'ai-translate',
    title: 'Terjemahkan Dokumen AI',
    description: 'Terjemahkan foto atau dokumen scan ke 10 bahasa dengan mempertahankan struktur & angka penting.',
    modeBadge: 'AI Translate',
    isOnlineAi: true,
    icon: <Languages className="w-5 h-5" />,
  },
  'pdf-to-image': {
    id: 'pdf-to-image',
    title: 'Dokumen ke JPG & Gambar Panjang',
    description: 'Konversi setiap halaman dokumen menjadi JPG tajam atau gabungkan menjadi gambar panjang vertikal.',
    modeBadge: 'Offline Lokal',
    icon: <Images className="w-5 h-5" />,
  },
  'watermark-tool': {
    id: 'watermark-tool',
    title: 'Watermark & Stempel Waktu',
    description: 'Tambahkan teks watermark pengaman (RAHASIA, SALINAN) atau stempel tanggal & waktu otomatis.',
    modeBadge: 'Offline Lokal',
    icon: <Stamp className="w-5 h-5" />,
  },
  'smart-eraser': {
    id: 'smart-eraser',
    title: 'Hapus Cerdas (Smart Eraser)',
    description: 'Hapus coretan, noda, jari, atau catatan sensitif dengan kuas pintar yang menyatu dengan warna kertas.',
    modeBadge: 'Offline Lokal',
    icon: <Eraser className="w-5 h-5" />,
  },
  'qr-scanner': {
    id: 'qr-scanner',
    title: 'Scan Kode QR',
    description: 'Pindai QR Code langsung dari kamera atau foto galeri secara offline dengan validasi tautan aman.',
    modeBadge: 'Offline Lokal',
    icon: <QrCode className="w-5 h-5" />,
  },
};

interface ToolWorkspaceViewProps {
  toolId: ToolWorkspaceId;
  documents: ScannedDocument[];
  onBack: () => void;
  onUpdateDocument: (doc: ScannedDocument) => Promise<void>;
  onCreateDocument?: (doc: ScannedDocument) => Promise<void>;
  onToast: (message: string, tone?: 'info' | 'success' | 'error') => void;
}

interface LoadedPdf {
  id: string;
  name: string;
  bytes: Uint8Array;
  pageCount: number;
  byteLength: number;
  pages?: PdfPageSummary[];
  sourceDocId?: string;
}

interface QueuedImage {
  id: string;
  name: string;
  dataUrl: string;
  width: number;
  height: number;
  sizeBytes: number;
}

async function dataUrlToUint8Array(dataUrl: string): Promise<Uint8Array> {
  const res = await fetch(dataUrl);
  const buf = await res.arrayBuffer();
  return new Uint8Array(buf);
}

async function docToPdfBytes(doc: ScannedDocument): Promise<{ bytes: Uint8Array; pageCount: number }> {
  if (doc.pages.length > 0) {
    const { blob } = await generateMultiPagePdfBlob(doc.pages, {
      fileName: doc.name,
      pageSize: doc.pdfMetadata.pageSize,
      orientation: doc.pdfMetadata.orientation,
      quality: doc.pdfMetadata.quality,
    });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return { bytes, pageCount: doc.pages.length };
  }
  if (doc.pdfMetadata.importedPdfDataUrl) {
    const bytes = await dataUrlToUint8Array(doc.pdfMetadata.importedPdfDataUrl);
    const check = await validatePdfBytes(bytes);
    if (!check.valid) throw new Error(check.error || 'PDF tersimpan tidak valid.');
    return { bytes, pageCount: check.pageCount };
  }
  throw new Error(`Dokumen "${doc.name}" belum memiliki halaman.`);
}

async function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('Gagal membaca file gambar.'));
    reader.readAsDataURL(file);
  });
}

export const ToolWorkspaceView: React.FC<ToolWorkspaceViewProps> = ({
  toolId,
  documents,
  onBack,
  onUpdateDocument,
  onCreateDocument,
  onToast,
}) => {
  const meta = TOOL_WORKSPACE_META[toolId];
  const activeDocuments = useMemo(
    () => documents.filter((d) => !d.isTrashed),
    [documents]
  );
  const imageDocs = useMemo(
    () => activeDocuments.filter((d) => d.pages.length > 0),
    [activeDocuments]
  );

  // Common processing state
  const [busy, setBusy] = useState(false);
  const [progressPct, setProgressPct] = useState<number>(0);
  const [statusMessage, setStatusMessage] = useState<string>('');

  // File input refs
  const multiPdfInputRef = useRef<HTMLInputElement | null>(null);
  const singlePdfInputRef = useRef<HTMLInputElement | null>(null);
  const multiImageInputRef = useRef<HTMLInputElement | null>(null);
  const singleImageInputRef = useRef<HTMLInputElement | null>(null);

  // --- Merge PDF state ---
  const [mergeItems, setMergeItems] = useState<LoadedPdf[]>([]);
  const [mergeOutputName, setMergeOutputName] = useState('VISCANER_Gabungan');
  const [mergeResult, setMergeResult] = useState<{
    blob: Blob;
    fileName: string;
    pageCount: number;
    byteLength: number;
  } | null>(null);

  // --- Shared single PDF state (Split / Compress / Extract / Rotate / Reorder) ---
  const [activePdf, setActivePdf] = useState<LoadedPdf | null>(null);
  const [singlePdfResult, setSinglePdfResult] = useState<{
    blob: Blob;
    fileName: string;
    pageCount: number;
    byteLength: number;
    note?: string;
    originalSize?: number;
    savedPercent?: number;
  } | null>(null);

  // --- Split PDF state ---
  const [splitMode, setSplitMode] = useState<'ranges' | 'every-n' | 'each-page'>('ranges');
  const [splitRangesText, setSplitRangesText] = useState('1-1; 2-2');
  const [splitChunkSize, setSplitChunkSize] = useState(2);
  const [splitResults, setSplitResults] = useState<
    Array<SplitPdfOutputItem & { fileName: string; blob: Blob }>
  >([]);

  // --- Compress PDF state ---
  const [compressLevel, setCompressLevel] = useState<PdfCompressionLevel>('medium');

  // --- Extract Pages state ---
  const [extractSelectedPages, setExtractSelectedPages] = useState<Set<number>>(new Set([1]));
  const [extractRangeInput, setExtractRangeInput] = useState('1');

  // --- Rotate PDF state ---
  const [rotateAngle, setRotateAngle] = useState<90 | 180 | 270>(90);
  const [rotateScope, setRotateScope] = useState<'all' | 'selected'>('all');
  const [rotateSelectedPages, setRotateSelectedPages] = useState<Set<number>>(new Set());

  // --- Reorder Pages state ---
  const [reorderDocSource, setReorderDocSource] = useState<ScannedDocument | null>(null);
  const [reorderOrder, setReorderOrder] = useState<
    Array<{
      key: string;
      origIndex: number;
      label: string;
      subtitle: string;
      thumb?: string;
    }>
  >([]);
  const [draggedIdx, setDraggedIdx] = useState<number | null>(null);

  // --- Image to PDF state ---
  const [imageQueue, setImageQueue] = useState<QueuedImage[]>([]);
  const [imgPdfName, setImgPdfName] = useState('VISCANER_Gambar_PDF');
  const [imgPdfPageSize, setImgPdfPageSize] = useState<PdfPageSize>('a4');
  const [imgPdfOrientation, setImgPdfOrientation] = useState<PdfOrientation>('auto');
  const [imgPdfMargin, setImgPdfMargin] = useState<PdfMarginMode>('compact');
  const [imgPdfQuality, setImgPdfQuality] = useState<PdfQualityPreset>('standard');
  const [imgPdfResult, setImgPdfResult] = useState<{
    blob: Blob;
    fileName: string;
    pageCount: number;
    byteLength: number;
  } | null>(null);

  // --- OCR to Text & OCR to Word state (WP-03 Hybrid ML Kit + Gemini) ---
  const [ocrSourceImage, setOcrSourceImage] = useState<{
    name: string;
    dataUrl: string;
    pageImages?: string[];
  } | null>(null);
  const [ocrTitle, setOcrTitle] = useState('Dokumen OCR VISCANER');
  const [ocrText, setOcrText] = useState('');
  const [ocrCopied, setOcrCopied] = useState(false);
  const [ocrEnginePref, setOcrEnginePref] = useState<OcrEnginePreference>('auto');
  const [ocrLastEngineLabel, setOcrLastEngineLabel] = useState<string>('');
  const [ocrGeminiConsentOpen, setOcrGeminiConsentOpen] = useState(false);
  const ocrWorkspaceAbortRef = useRef<AbortController | null>(null);
  const localMlKitAvailable = ocrService.isLocalMlKitAvailable();
  const [docxResult, setDocxResult] = useState<{
    blob: Blob;
    fileName: string;
    byteLength: number;
  } | null>(null);

  // --- Compress Image state ---
  const [compImgSource, setCompImgSource] = useState<QueuedImage | null>(null);
  const [compMaxWidth, setCompMaxWidth] = useState(1600);
  const [compQuality, setCompQuality] = useState(0.76);
  const [compFormat, setCompFormat] = useState<'image/jpeg' | 'image/webp'>('image/jpeg');
  const [compImgResult, setCompImgResult] = useState<{
    blob: Blob;
    previewUrl: string;
    fileName: string;
    width: number;
    height: number;
    originalSize: number;
    compressedSize: number;
    savedPercent: number;
  } | null>(null);

  // --- Sign Document (TTD) state ---
  const [signSource, setSignSource] = useState<{
    name: string;
    dataUrl: string;
    width: number;
    height: number;
    docRef?: ScannedDocument;
    pageId?: string;
  } | null>(null);
  const [placedSignatures, setPlacedSignatures] = useState<PlacedSignature[]>([]);
  const [selectedSigId, setSelectedSigId] = useState<string | null>(null);
  const [sigPadOpen, setSigPadOpen] = useState(false);
  const [draggingSigId, setDraggingSigId] = useState<string | null>(null);
  const signStageRef = useRef<HTMLDivElement | null>(null);
  const sigDragStartRef = useRef<{
    sigId: string;
    startClientX: number;
    startClientY: number;
    origX: number;
    origY: number;
  } | null>(null);
  const [signedResult, setSignedResult] = useState<{
    jpgBlob: Blob;
    jpgDataUrl: string;
    jpgFileName: string;
    pdfBlob: Blob;
    pdfFileName: string;
  } | null>(null);

  // Reset per-tool transient outputs if toolId changes
  useEffect(() => {
    setBusy(false);
    setProgressPct(0);
    setStatusMessage('');
  }, [toolId]);

  // Cleanup object URLs for compress image preview
  useEffect(() => {
    return () => {
      if (compImgResult?.previewUrl) {
        URL.revokeObjectURL(compImgResult.previewUrl);
      }
    };
  }, [compImgResult]);

  // Helper: Load a PDF file into single-PDF tools
  const loadSinglePdfBytes = useCallback(
    async (name: string, bytes: Uint8Array, sourceDocId?: string) => {
      if (bytes.byteLength > MAX_PDF_TOOL_BYTES) {
        onToast('Ukuran file PDF melebihi batas aman 50 MB.', 'error');
        return;
      }
      setBusy(true);
      setSinglePdfResult(null);
      setSplitResults([]);
      try {
        const validation = await validatePdfBytes(bytes);
        if (!validation.valid) {
          throw new Error(validation.error || 'File PDF tidak valid atau rusak.');
        }
        const details = await inspectPdfPageDetails(bytes);
        const loaded: LoadedPdf = {
          id: generateId('pdf'),
          name,
          bytes,
          pageCount: details.pageCount,
          byteLength: details.byteLength,
          pages: details.pages,
          sourceDocId,
        };
        setActivePdf(loaded);
        setReorderDocSource(null);

        // Initialize tool defaults for loaded PDF
        const half = Math.max(1, Math.floor(details.pageCount / 2));
        setSplitRangesText(
          details.pageCount > 1 ? `1-${half}; ${half + 1}-${details.pageCount}` : '1'
        );
        setExtractSelectedPages(new Set([1]));
        setExtractRangeInput('1');
        setRotateSelectedPages(new Set());
        setReorderOrder(
          details.pages.map((p) => ({
            key: `pdf-p-${p.index}`,
            origIndex: p.index,
            label: `Halaman ${p.pageNumber}`,
            subtitle: `${p.widthPt}×${p.heightPt} pt · ${p.orientation === 'landscape' ? 'Lanskap' : 'Potret'}`,
          }))
        );
        onToast(`"${name}" dimuat (${details.pageCount} halaman).`, 'success');
      } catch (err) {
        onToast(err instanceof Error ? err.message : 'Gagal memuat PDF.', 'error');
      } finally {
        setBusy(false);
      }
    },
    [onToast]
  );

  const handleLoadSinglePdfFile = async (file: File) => {
    if (file.size > MAX_PDF_TOOL_BYTES) {
      onToast('Ukuran file PDF melebihi batas aman 50 MB.', 'error');
      return;
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    await loadSinglePdfBytes(file.name, bytes);
  };

  const handleLoadSavedDocAsPdf = async (doc: ScannedDocument) => {
    setBusy(true);
    try {
      const { bytes } = await docToPdfBytes(doc);
      await loadSinglePdfBytes(`${doc.name}.pdf`, bytes, doc.id);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal menyiapkan PDF dari dokumen.', 'error');
      setBusy(false);
    }
  };

  // =========================================================================
  // 1. MERGE PDF HANDLERS
  // =========================================================================
  const handleAddMergeFiles = async (files: FileList) => {
    if (busy) return;
    setBusy(true);
    setMergeResult(null);
    try {
      const added: LoadedPdf[] = [];
      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        if (f.size > MAX_PDF_TOOL_BYTES) {
          onToast(`"${f.name}" dilewati (>50 MB).`, 'error');
          continue;
        }
        const bytes = new Uint8Array(await f.arrayBuffer());
        const validation = await validatePdfBytes(bytes);
        if (!validation.valid) {
          onToast(`"${f.name}" tidak valid: ${validation.error || 'Format rusak.'}`, 'error');
          continue;
        }
        added.push({
          id: generateId('mpdf'),
          name: f.name,
          bytes,
          pageCount: validation.pageCount,
          byteLength: validation.byteLength,
        });
      }
      if (added.length > 0) {
        setMergeItems((prev) => [...prev, ...added]);
        onToast(`${added.length} file PDF ditambahkan ke antrean.`, 'success');
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal membaca file PDF.', 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleAddSavedDocToMerge = async (doc: ScannedDocument) => {
    if (busy) return;
    setBusy(true);
    setMergeResult(null);
    try {
      const { bytes, pageCount } = await docToPdfBytes(doc);
      setMergeItems((prev) => [
        ...prev,
        {
          id: generateId('mdoc'),
          name: `${doc.name}.pdf`,
          bytes,
          pageCount,
          byteLength: bytes.byteLength,
          sourceDocId: doc.id,
        },
      ]);
      onToast(`"${doc.name}" ditambahkan ke antrean gabung.`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal menambahkan dokumen.', 'error');
    } finally {
      setBusy(false);
    }
  };

  const moveItem = <T,>(arr: T[], from: number, to: number): T[] => {
    if (to < 0 || to >= arr.length) return arr;
    const copy = [...arr];
    const [picked] = copy.splice(from, 1);
    copy.splice(to, 0, picked);
    return copy;
  };

  const handleRunMerge = async () => {
    if (busy || mergeItems.length < 2) return;
    setBusy(true);
    setProgressPct(30);
    setStatusMessage('Menggabungkan halaman PDF...');
    try {
      const { bytes, pageCount } = await mergePdfBuffers(mergeItems.map((m) => m.bytes));
      setProgressPct(80);
      const check = await validatePdfBytes(bytes, pageCount);
      if (!check.valid) throw new Error(check.error || 'Validasi PDF gabungan gagal.');
      const fileName = sanitizeFileName(mergeOutputName || 'VISCANER_Gabungan', 'pdf');
      const blob = new Blob([bytes.buffer as ArrayBuffer], { type: 'application/pdf' });
      setMergeResult({ blob, fileName, pageCount, byteLength: bytes.byteLength });
      setProgressPct(100);
      onToast(`Berhasil menggabungkan ${mergeItems.length} PDF (${pageCount} halaman).`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal menggabungkan PDF.', 'error');
    } finally {
      setBusy(false);
      setStatusMessage('');
    }
  };

  // =========================================================================
  // 2. SPLIT PDF HANDLERS
  // =========================================================================
  const handleRunSplit = async () => {
    if (busy || !activePdf) return;
    setBusy(true);
    setProgressPct(25);
    setStatusMessage('Memisahkan halaman PDF...');
    setSplitResults([]);
    try {
      let specs: string[] = [];
      if (splitMode === 'each-page') {
        specs = Array.from({ length: activePdf.pageCount }, (_, i) => String(i + 1));
      } else if (splitMode === 'every-n') {
        const n = Math.max(1, Math.min(activePdf.pageCount, splitChunkSize));
        for (let start = 1; start <= activePdf.pageCount; start += n) {
          const end = Math.min(activePdf.pageCount, start + n - 1);
          specs.push(start === end ? `${start}` : `${start}-${end}`);
        }
      } else {
        specs = splitRangesText
          .split(/[;\n]+/)
          .map((s) => s.trim())
          .filter(Boolean);
      }
      if (specs.length === 0) {
        throw new Error('Masukkan minimal satu rentang halaman (contoh: 1-2; 3-4).');
      }
      const outputs = await splitPdfByRanges(activePdf.bytes, specs);
      const base = activePdf.name.replace(/\.pdf$/i, '');
      const formatted = outputs.map((item, idx) => ({
        ...item,
        fileName: sanitizeFileName(`${base}_bagian_${idx + 1}`, 'pdf'),
        blob: new Blob([item.bytes.buffer as ArrayBuffer], { type: 'application/pdf' }),
      }));
      setSplitResults(formatted);
      setProgressPct(100);
      onToast(`PDF berhasil dipisah menjadi ${formatted.length} file.`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal memisahkan PDF.', 'error');
    } finally {
      setBusy(false);
      setStatusMessage('');
    }
  };

  // =========================================================================
  // 3. COMPRESS PDF HANDLERS
  // =========================================================================
  const handleRunCompressPdf = async () => {
    if (busy || !activePdf) return;
    setBusy(true);
    setProgressPct(10);
    setStatusMessage('Mengompresi gambar & struktur PDF...');
    setSinglePdfResult(null);
    try {
      const result = await compressPdfBytes(activePdf.bytes, compressLevel, (pct) => {
        setProgressPct(pct);
      });
      const check = await validatePdfBytes(result.bytes, result.pageCount);
      if (!check.valid) throw new Error(check.error || 'PDF terkompresi tidak valid.');
      const base = activePdf.name.replace(/\.pdf$/i, '');
      const fileName = sanitizeFileName(`${base}_kompres_${compressLevel}`, 'pdf');
      const blob = new Blob([result.bytes.buffer as ArrayBuffer], { type: 'application/pdf' });
      setSinglePdfResult({
        blob,
        fileName,
        pageCount: result.pageCount,
        byteLength: result.compressedSize,
        originalSize: result.originalSize,
        savedPercent: result.savedPercent,
        note:
          result.reencodedImagesCount > 0
            ? `${result.reencodedImagesCount} gambar tertanam dioptimalkan tanpa merusak keterbacaan teks.`
            : 'Struktur PDF & object streams telah dioptimalkan secara lokal.',
      });
      onToast(
        `Kompresi selesai: ${formatBytes(result.originalSize)} → ${formatBytes(result.compressedSize)}.`,
        'success'
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal mengompresi PDF.', 'error');
    } finally {
      setBusy(false);
      setStatusMessage('');
    }
  };

  // =========================================================================
  // 4. EXTRACT PAGES HANDLERS
  // =========================================================================
  const syncExtractRangeFromSet = (nextSet: Set<number>) => {
    const sorted = Array.from(nextSet).sort((a, b) => a - b);
    setExtractRangeInput(sorted.join(', '));
  };

  const toggleExtractPage = (pageNum: number) => {
    setExtractSelectedPages((prev) => {
      const next = new Set(prev);
      if (next.has(pageNum)) next.delete(pageNum);
      else next.add(pageNum);
      syncExtractRangeFromSet(next);
      return next;
    });
  };

  const handleRunExtract = async () => {
    if (busy || !activePdf) return;
    setBusy(true);
    setProgressPct(35);
    setStatusMessage('Mengekstrak halaman terpilih...');
    setSinglePdfResult(null);
    try {
      const indices = parsePageRangeExpression(extractRangeInput, activePdf.pageCount);
      if (indices.length === 0) {
        throw new Error(`Pilih minimal 1 halaman valid (1-${activePdf.pageCount}).`);
      }
      const { bytes, pageCount } = await extractPdfPages(activePdf.bytes, indices);
      const base = activePdf.name.replace(/\.pdf$/i, '');
      const fileName = sanitizeFileName(`${base}_ekstrak`, 'pdf');
      const blob = new Blob([bytes.buffer as ArrayBuffer], { type: 'application/pdf' });
      setSinglePdfResult({
        blob,
        fileName,
        pageCount,
        byteLength: bytes.byteLength,
        note: `Halaman diekstrak: ${indices.map((i) => i + 1).join(', ')}`,
      });
      setProgressPct(100);
      onToast(`${pageCount} halaman berhasil diekstrak.`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal mengekstrak halaman.', 'error');
    } finally {
      setBusy(false);
      setStatusMessage('');
    }
  };

  // =========================================================================
  // 5. ROTATE PDF HANDLERS
  // =========================================================================
  const handleRunRotate = async () => {
    if (busy || !activePdf) return;
    setBusy(true);
    setProgressPct(35);
    setStatusMessage(`Memutar halaman PDF +${rotateAngle}°...`);
    setSinglePdfResult(null);
    try {
      const targetIndices =
        rotateScope === 'selected'
          ? Array.from(rotateSelectedPages)
              .map((n) => n - 1)
              .filter((idx) => idx >= 0 && idx < activePdf.pageCount)
              .sort((a, b) => a - b)
          : undefined;
      if (rotateScope === 'selected' && (!targetIndices || targetIndices.length === 0)) {
        throw new Error('Pilih minimal satu halaman untuk diputar.');
      }
      const { bytes, pageCount } = await rotatePdfBytes(
        activePdf.bytes,
        rotateAngle,
        targetIndices
      );
      const base = activePdf.name.replace(/\.pdf$/i, '');
      const fileName = sanitizeFileName(`${base}_putar_${rotateAngle}`, 'pdf');
      const blob = new Blob([bytes.buffer as ArrayBuffer], { type: 'application/pdf' });
      setSinglePdfResult({
        blob,
        fileName,
        pageCount,
        byteLength: bytes.byteLength,
        note:
          rotateScope === 'all'
            ? `Seluruh ${pageCount} halaman diputar +${rotateAngle}°.`
            : `${targetIndices?.length ?? 0} halaman pilihan diputar +${rotateAngle}°.`,
      });
      setProgressPct(100);
      onToast(`PDF berhasil diputar +${rotateAngle}°.`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal memutar PDF.', 'error');
    } finally {
      setBusy(false);
      setStatusMessage('');
    }
  };

  // =========================================================================
  // 6. REORDER PAGES HANDLERS
  // =========================================================================
  const handleSelectSavedDocForReorder = (doc: ScannedDocument) => {
    if (doc.pages.length === 0) {
      void handleLoadSavedDocAsPdf(doc);
      return;
    }
    setActivePdf(null);
    setSinglePdfResult(null);
    setReorderDocSource(doc);
    setReorderOrder(
      doc.pages.map((p, idx) => ({
        key: p.id,
        origIndex: idx,
        label: `Halaman ${idx + 1}`,
        subtitle: `${p.width}×${p.height} px`,
        thumb: p.thumbnailImage || p.processedImage,
      }))
    );
    onToast(`"${doc.name}" (${doc.pages.length} hal) siap disusun ulang.`, 'success');
  };

  const handleRunReorderSavePdf = async () => {
    if (busy || reorderOrder.length === 0) return;
    setBusy(true);
    setProgressPct(35);
    setStatusMessage('Menyusun ulang urutan halaman...');
    setSinglePdfResult(null);
    try {
      if (reorderDocSource) {
        const orderedPages = reorderOrder
          .map((item, idx) => {
            const orig = reorderDocSource.pages[item.origIndex];
            return orig ? { ...orig, order: idx } : null;
          })
          .filter((p): p is NonNullable<typeof p> => Boolean(p));
        const { blob, fileName } = await generateMultiPagePdfBlob(orderedPages, {
          fileName: `${reorderDocSource.name}_urut`,
          pageSize: reorderDocSource.pdfMetadata.pageSize,
          orientation: reorderDocSource.pdfMetadata.orientation,
          quality: reorderDocSource.pdfMetadata.quality,
        });
        setSinglePdfResult({
          blob,
          fileName,
          pageCount: orderedPages.length,
          byteLength: blob.size,
          note: `Urutan baru diterapkan (${orderedPages.length} halaman).`,
        });
        setProgressPct(100);
        onToast('PDF dengan urutan halaman baru berhasil dibuat.', 'success');
      } else if (activePdf) {
        const newIndices = reorderOrder.map((item) => item.origIndex);
        const { bytes, pageCount } = await reorderPdfPages(activePdf.bytes, newIndices);
        const base = activePdf.name.replace(/\.pdf$/i, '');
        const fileName = sanitizeFileName(`${base}_urut`, 'pdf');
        const blob = new Blob([bytes.buffer as ArrayBuffer], { type: 'application/pdf' });
        setSinglePdfResult({
          blob,
          fileName,
          pageCount,
          byteLength: bytes.byteLength,
          note: `Urutan baru diterapkan (${pageCount} halaman).`,
        });
        setProgressPct(100);
        onToast('Urutan halaman PDF berhasil disimpan.', 'success');
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal menyusun ulang halaman.', 'error');
    } finally {
      setBusy(false);
      setStatusMessage('');
    }
  };

  const handleApplyReorderToArchiveDoc = async () => {
    if (busy || !reorderDocSource || reorderOrder.length === 0) return;
    setBusy(true);
    try {
      const nextPages = reorderOrder
        .map((item, idx) => {
          const orig = reorderDocSource.pages[item.origIndex];
          return orig ? { ...orig, order: idx } : null;
        })
        .filter((p): p is NonNullable<typeof p> => Boolean(p));
      await onUpdateDocument({
        ...reorderDocSource,
        pages: nextPages,
        pageCount: nextPages.length,
        updatedAt: Date.now(),
      });
      onToast(`Urutan halaman dokumen "${reorderDocSource.name}" diperbarui di arsip.`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal memperbarui arsip dokumen.', 'error');
    } finally {
      setBusy(false);
    }
  };

  // =========================================================================
  // 7. IMAGE TO PDF HANDLERS
  // =========================================================================
  const handleAddImagesToPdfQueue = async (files: FileList) => {
    if (busy) return;
    setBusy(true);
    setImgPdfResult(null);
    try {
      const added: QueuedImage[] = [];
      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        const processed = await processUploadedImageFile(f);
        added.push({
          id: generateId('img'),
          name: f.name,
          dataUrl: processed.dataUrl,
          width: processed.width,
          height: processed.height,
          sizeBytes: f.size,
        });
      }
      if (added.length > 0) {
        setImageQueue((prev) => [...prev, ...added]);
        onToast(`${added.length} gambar ditambahkan.`, 'success');
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal memuat gambar.', 'error');
    } finally {
      setBusy(false);
    }
  };

  const handlePickNativeImagesForPdf = async () => {
    if (isNativeAndroid()) {
      const res = await pickNativeAndroidGalleryImages(true);
      if (res.status === 'ok' && res.dataUrls.length > 0) {
        setBusy(true);
        try {
          const added: QueuedImage[] = [];
          for (let i = 0; i < res.dataUrls.length; i++) {
            const img = await loadImageElement(res.dataUrls[i]);
            added.push({
              id: generateId('img'),
              name: `Foto_${i + 1}.jpg`,
              dataUrl: res.dataUrls[i],
              width: img.naturalWidth,
              height: img.naturalHeight,
              sizeBytes: Math.round((res.dataUrls[i].length * 3) / 4),
            });
          }
          setImageQueue((prev) => [...prev, ...added]);
          setImgPdfResult(null);
        } finally {
          setBusy(false);
        }
        return;
      }
      if (res.status === 'cancelled') return;
    }
    multiImageInputRef.current?.click();
  };

  const handleRunImageToPdf = async () => {
    if (busy || imageQueue.length === 0) return;
    setBusy(true);
    setProgressPct(30);
    setStatusMessage('Membuat dokumen PDF dari gambar...');
    setImgPdfResult(null);
    try {
      const { blob, fileName, validation } = await imagesToPdfBlob(imageQueue, {
        fileName: imgPdfName || 'VISCANER_Gambar_PDF',
        pageSize: imgPdfPageSize,
        orientation: imgPdfOrientation,
        marginMode: imgPdfMargin,
        qualityPreset: imgPdfQuality,
        quality: imgPdfQuality === 'high' ? 0.94 : imgPdfQuality === 'compressed' ? 0.72 : 0.85,
      });
      setImgPdfResult({
        blob,
        fileName,
        pageCount: validation.pageCount,
        byteLength: blob.size,
      });
      setProgressPct(100);
      onToast(`PDF berhasil dibuat (${validation.pageCount} halaman).`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal membuat PDF dari gambar.', 'error');
    } finally {
      setBusy(false);
      setStatusMessage('');
    }
  };

  // =========================================================================
  // 8 & 9. OCR TO TEXT / OCR TO WORD (.docx) HANDLERS
  // =========================================================================
  const handleSelectOcrImageFile = async (file: File) => {
    setBusy(true);
    setDocxResult(null);
    try {
      const processed = await processUploadedImageFile(file);
      const cleanName = file.name.replace(/\.[^.]+$/, '');
      setOcrSourceImage({ name: file.name, dataUrl: processed.dataUrl });
      setOcrTitle(cleanName || 'Dokumen OCR VISCANER');
      setOcrText('');
      onToast(`Gambar "${file.name}" siap diproses AI OCR.`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal memuat gambar.', 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleSelectSavedDocForOcr = (doc: ScannedDocument) => {
    setDocxResult(null);
    setOcrTitle(doc.name);
    if (doc.pages.length > 0) {
      setOcrSourceImage({
        name: `${doc.name} (${doc.pages.length} hal)`,
        dataUrl: doc.pages[0].processedImage,
        pageImages: doc.pages.map((p) => p.processedImage),
      });
    }
    const activeText = getActiveDocumentOcrText(doc);
    if (activeText.trim()) {
      setOcrText(activeText);
      onToast(
        hasUserOcrEdits(doc)
          ? `Teks OCR hasil edit pengguna dari "${doc.name}" dimuat.`
          : `Teks OCR tersimpan dari "${doc.name}" dimuat.`,
        'success'
      );
    } else {
      setOcrText('');
      onToast(`"${doc.name}" dipilih — ketuk Jalankan OCR untuk mengekstrak teks.`, 'info');
    }
  };

  const handleCancelOcrExtraction = () => {
    ocrWorkspaceAbortRef.current?.abort();
    void ocrService.cancelActiveLocalOcr();
  };

  useEffect(() => {
    return () => {
      if (ocrWorkspaceAbortRef.current) {
        ocrWorkspaceAbortRef.current.abort();
        ocrWorkspaceAbortRef.current = null;
        void ocrService.cancelActiveLocalOcr();
      }
    };
  }, []);

  const handleRunOcrExtraction = async (engineOverride?: OcrEnginePreference) => {
    if (busy || !ocrSourceImage) return;
    const effectiveEngine = engineOverride ?? ocrEnginePref;
    setOcrGeminiConsentOpen(false);
    ocrWorkspaceAbortRef.current?.abort();
    const controller = new AbortController();
    ocrWorkspaceAbortRef.current = controller;

    setBusy(true);
    setDocxResult(null);
    setProgressPct(10);
    const images = ocrSourceImage.pageImages?.length
      ? ocrSourceImage.pageImages
      : [ocrSourceImage.dataUrl];
    try {
      const chunks: string[] = [];
      let lastEngine = '';
      for (let i = 0; i < images.length; i++) {
        if (controller.signal.aborted) {
          throw new Error('__OCR_CANCELLED__');
        }
        setStatusMessage(`Membaca teks halaman ${i + 1} dari ${images.length}...`);
        setProgressPct(Math.round(15 + ((i + 0.5) / images.length) * 75));
        const res = await ocrService.extractTextFromPage(images[i], i + 1, {
          engine: effectiveEngine,
          allowGeminiFallback: effectiveEngine === 'gemini-ai',
          signal: controller.signal,
          onProgress: (stage) => {
            if (!controller.signal.aborted) setStatusMessage(stage);
          },
        });
        if (controller.signal.aborted) {
          throw new Error('__OCR_CANCELLED__');
        }
        if (res.engineUsed === 'mlkit-local') lastEngine = 'ML Kit Lokal (Offline)';
        else if (res.engineUsed === 'gemini-ai') lastEngine = 'Gemini AI';
        const pageText = (res.structuredText || res.extractedText || res.rawText || '').trim();
        if (pageText) {
          chunks.push(images.length > 1 ? `## Halaman ${i + 1}\n\n${pageText}` : pageText);
        }
      }
      if (controller.signal.aborted) {
        throw new Error('__OCR_CANCELLED__');
      }
      const combined = chunks.join('\n\n').trim();
      setOcrText(combined);
      setOcrLastEngineLabel(lastEngine);
      setProgressPct(100);
      if (combined) {
        onToast(
          lastEngine ? `Ekstraksi teks berhasil (${lastEngine}).` : 'Ekstraksi teks OCR berhasil.',
          'success'
        );
      } else {
        onToast('Tidak ada teks terbaca pada gambar. Coba gambar yang lebih jelas.', 'info');
      }
    } catch (err) {
      if (
        isOcrCancelledError(err) ||
        (err instanceof Error && err.message === '__OCR_CANCELLED__') ||
        controller.signal.aborted
      ) {
        onToast('Proses OCR dibatalkan.', 'info');
      } else {
        onToast(err instanceof Error ? err.message : 'Gagal menjalankan OCR.', 'error');
      }
    } finally {
      if (ocrWorkspaceAbortRef.current === controller) {
        ocrWorkspaceAbortRef.current = null;
      }
      setBusy(false);
      setStatusMessage('');
    }
  };

  const requestRunOcrExtraction = () => {
    if (busy || !ocrSourceImage) return;
    if (ocrEnginePref === 'gemini-ai' || !localMlKitAvailable) {
      setOcrGeminiConsentOpen(true);
      return;
    }
    void handleRunOcrExtraction('local-mlkit');
  };

  const handleBuildDocx = async () => {
    if (busy || !ocrText.trim()) return;
    setBusy(true);
    setProgressPct(40);
    setStatusMessage('Menyusun dokumen Word (.docx) OOXML...');
    try {
      const bytes = createDocxBytes(ocrText, ocrTitle || 'Dokumen OCR VISCANER');
      const check = validateDocxBytes(bytes);
      if (!check.valid) throw new Error(check.error || 'Validasi file .docx gagal.');
      const blob = new Blob([bytes.buffer as ArrayBuffer], {
        type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      });
      const fileName = sanitizeFileName(ocrTitle || 'VISCANER_OCR', 'docx');
      setDocxResult({ blob, fileName, byteLength: bytes.byteLength });
      setProgressPct(100);
      onToast(`File Word "${fileName}" (${formatBytes(bytes.byteLength)}) siap disimpan.`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal membuat file Word (.docx).', 'error');
    } finally {
      setBusy(false);
      setStatusMessage('');
    }
  };

  // =========================================================================
  // 10. COMPRESS IMAGE HANDLERS
  // =========================================================================
  const handleSelectImageToCompress = async (file: File) => {
    setBusy(true);
    setCompImgResult(null);
    try {
      const dataUrl = await fileToDataUrl(file);
      const img = await loadImageElement(dataUrl);
      setCompImgSource({
        id: generateId('cimg'),
        name: file.name,
        dataUrl,
        width: img.naturalWidth,
        height: img.naturalHeight,
        sizeBytes: file.size,
      });
      onToast(`Gambar "${file.name}" dimuat (${formatBytes(file.size)}).`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal memuat gambar.', 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleRunCompressImage = async () => {
    if (busy || !compImgSource) return;
    setBusy(true);
    setProgressPct(40);
    setStatusMessage('Mengompresi resolusi & kualitas gambar...');
    try {
      const img = await loadImageElement(compImgSource.dataUrl);
      const scale = Math.min(1, compMaxWidth / Math.max(1, img.naturalWidth));
      const targetW = Math.max(1, Math.round(img.naturalWidth * scale));
      const targetH = Math.max(1, Math.round(img.naturalHeight * scale));

      const canvas = document.createElement('canvas');
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas 2D tidak tersedia.');
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, targetW, targetH);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, targetW, targetH);

      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, compFormat, compQuality)
      );
      canvas.width = 0;
      canvas.height = 0;
      if (!blob) throw new Error('Gagal menghasilkan gambar terkompresi.');

      if (compImgResult?.previewUrl) {
        URL.revokeObjectURL(compImgResult.previewUrl);
      }
      const previewUrl = URL.createObjectURL(blob);
      const ext = compFormat === 'image/webp' ? 'webp' : 'jpg';
      const base = compImgSource.name.replace(/\.[^.]+$/, '');
      const fileName = sanitizeFileName(`${base}_kompres`, ext);
      const savedPercent =
        compImgSource.sizeBytes > 0
          ? Math.max(0, Math.round(((compImgSource.sizeBytes - blob.size) / compImgSource.sizeBytes) * 100))
          : 0;

      setCompImgResult({
        blob,
        previewUrl,
        fileName,
        width: targetW,
        height: targetH,
        originalSize: compImgSource.sizeBytes,
        compressedSize: blob.size,
        savedPercent,
      });
      setProgressPct(100);
      onToast(
        `Kompresi selesai: ${formatBytes(compImgSource.sizeBytes)} → ${formatBytes(blob.size)}.`,
        'success'
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal mengompresi gambar.', 'error');
    } finally {
      setBusy(false);
      setStatusMessage('');
    }
  };

  // =========================================================================
  // 11. SIGN DOCUMENT (TTD DOKUMEN) HANDLERS
  // =========================================================================
  const handleSelectSignImageFile = async (file: File) => {
    setBusy(true);
    setSignedResult(null);
    try {
      const processed = await processUploadedImageFile(file);
      setSignSource({
        name: file.name.replace(/\.[^.]+$/, '') || 'Dokumen_TTD',
        dataUrl: processed.dataUrl,
        width: processed.width,
        height: processed.height,
      });
      setPlacedSignatures([]);
      setSelectedSigId(null);
      onToast(`Dokumen "${file.name}" siap ditandatangani.`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal memuat gambar dokumen.', 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleSelectSavedPageForSign = (doc: ScannedDocument, pageIdx = 0) => {
    const page = doc.pages[pageIdx];
    if (!page) return;
    setSignedResult(null);
    setSignSource({
      name: doc.name,
      dataUrl: page.processedImage,
      width: page.width,
      height: page.height,
      docRef: doc,
      pageId: page.id,
    });
    setPlacedSignatures([]);
    setSelectedSigId(null);
    onToast(`Halaman ${pageIdx + 1} dari "${doc.name}" siap diberi TTD.`, 'success');
  };

  const handleAddWorkspaceSignature = (signatureDataUrl: string) => {
    const item: PlacedSignature = {
      id: generateId('wsig'),
      signatureDataUrl,
      x: 0.72,
      y: 0.8,
      width: 0.28,
      rotation: 0,
      opacity: 1,
    };
    setPlacedSignatures((prev) => [...prev, item]);
    setSelectedSigId(item.id);
    setSignedResult(null);
  };

  const handleWorkspaceSigPointerDown = (sig: PlacedSignature) => (e: React.PointerEvent) => {
    e.stopPropagation();
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    setSelectedSigId(sig.id);
    setDraggingSigId(sig.id);
    setSignedResult(null);
    sigDragStartRef.current = {
      sigId: sig.id,
      startClientX: e.clientX,
      startClientY: e.clientY,
      origX: sig.x,
      origY: sig.y,
    };
  };

  useEffect(() => {
    if (!draggingSigId) return;
    const onMove = (ev: PointerEvent) => {
      const start = sigDragStartRef.current;
      const box = signStageRef.current?.getBoundingClientRect();
      if (!start || !box || box.width === 0 || box.height === 0) return;
      ev.preventDefault();
      const dx = (ev.clientX - start.startClientX) / box.width;
      const dy = (ev.clientY - start.startClientY) / box.height;
      const nextX = Math.max(0.06, Math.min(0.94, start.origX + dx));
      const nextY = Math.max(0.06, Math.min(0.94, start.origY + dy));
      setPlacedSignatures((prev) =>
        prev.map((s) => (s.id === start.sigId ? { ...s, x: nextX, y: nextY } : s))
      );
    };
    const onUp = () => {
      sigDragStartRef.current = null;
      setDraggingSigId(null);
    };
    window.addEventListener('pointermove', onMove, { passive: false });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, [draggingSigId]);

  const handleRenderSignedDocument = async () => {
    if (busy || !signSource || placedSignatures.length === 0) return;
    setBusy(true);
    setProgressPct(35);
    setStatusMessage('Menggabungkan TTD resolusi penuh ke dokumen...');
    try {
      const img = await loadImageElement(signSource.dataUrl);
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth || signSource.width;
      canvas.height = img.naturalHeight || signSource.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas 2D tidak tersedia.');
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      await renderSignaturesOntoCanvas(canvas, placedSignatures);

      const jpgDataUrl = canvas.toDataURL('image/jpeg', 0.93);
      const jpgBlob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, 'image/jpeg', 0.93)
      );
      const outW = canvas.width;
      const outH = canvas.height;
      canvas.width = 0;
      canvas.height = 0;
      if (!jpgBlob) throw new Error('Gagal menghasilkan gambar bertanda tangan.');

      setProgressPct(75);
      const { blob: pdfBlob, fileName: pdfFileName } = await imagesToPdfBlob(
        [{ id: generateId('sp'), dataUrl: jpgDataUrl, width: outW, height: outH }],
        {
          fileName: `${signSource.name}_TTD`,
          pageSize: 'a4',
          orientation: 'auto',
          quality: 0.92,
          marginMode: 'compact',
        }
      );

      setSignedResult({
        jpgBlob,
        jpgDataUrl,
        jpgFileName: sanitizeFileName(`${signSource.name}_TTD`, 'jpg'),
        pdfBlob,
        pdfFileName,
      });
      setProgressPct(100);
      onToast('Dokumen bertanda tangan siap disimpan atau dibagikan.', 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal menerapkan tanda tangan.', 'error');
    } finally {
      setBusy(false);
      setStatusMessage('');
    }
  };

  const handleSaveSignedBackToArchive = async () => {
    if (!signSource?.docRef || !signSource.pageId || !signedResult) return;
    setBusy(true);
    try {
      const thumb = await createThumbnailDataUrl(signedResult.jpgDataUrl, 480);
      const nextPages = signSource.docRef.pages.map((p) =>
        p.id === signSource.pageId
          ? {
              ...p,
              processedImage: signedResult.jpgDataUrl,
              thumbnailImage: thumb,
              settings: {
                ...p.settings,
                signatures: [...(p.settings.signatures ?? []), ...placedSignatures],
              },
              updatedAt: Date.now(),
            }
          : p
      );
      await onUpdateDocument({
        ...signSource.docRef,
        pages: nextPages,
        updatedAt: Date.now(),
      });
      onToast(`TTD disimpan permanen ke dokumen "${signSource.docRef.name}".`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal menyimpan ke arsip VISCANER.', 'error');
    } finally {
      setBusy(false);
    }
  };

  // Shared Download & Share action helpers
  const handleSaveOutput = async (blob: Blob, fileName: string) => {
    try {
      await triggerBlobDownload(blob, fileName);
      onToast(`"${fileName}" berhasil disimpan.`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal menyimpan file.', 'error');
    }
  };

  const handleShareOutput = async (blob: Blob, fileName: string, title: string) => {
    try {
      const res = await shareBlobViaNativeSheet(blob, fileName, title, `${title} — VISCANER`);
      if (res === 'downloaded') {
        onToast('Browser mengunduh file karena Share langsung tidak didukung.', 'info');
      } else {
        onToast('File siap dibagikan.', 'success');
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal membagikan file.', 'error');
    }
  };

  // Helper UI block for single PDF selection (Upload + Saved VISCANER docs)
  const renderSinglePdfSelector = () => (
    <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-display text-sm font-bold text-[#172033]">1. Pilih File PDF</h2>
          <p className="text-xs text-[#7A8495]">
            Unggah PDF dari perangkat (maks. 50 MB) atau pilih dokumen tersimpan VISCANER.
          </p>
        </div>
        <SecondaryButton
          size="sm"
          disabled={busy}
          onClick={() => singlePdfInputRef.current?.click()}
        >
          <Upload className="w-4 h-4 text-[#287FF5]" />
          {activePdf ? 'Ganti File PDF' : 'Pilih File PDF'}
        </SecondaryButton>
      </div>

      {activePdf && (
        <div className="rounded-2xl bg-[#EAF3FF]/60 border border-[#CFE3FF] px-4 py-3 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="text-xs font-bold text-[#172033] truncate">{activePdf.name}</p>
            <p className="text-[11px] text-[#1C6FE0] font-mono tabular-nums mt-0.5">
              {activePdf.pageCount} halaman · {formatBytes(activePdf.byteLength)}
            </p>
          </div>
          <CheckCircle2 className="w-5 h-5 text-[#287FF5] shrink-0" />
        </div>
      )}

      {activeDocuments.length > 0 && (
        <div className="space-y-2 pt-1">
          <p className="text-xs font-semibold text-[#7A8495]">Atau Pilih Dokumen Tersimpan:</p>
          <div className="flex items-center gap-2 overflow-x-auto pb-1 no-scrollbar">
            {activeDocuments.slice(0, 12).map((doc) => (
              <button
                key={doc.id}
                type="button"
                disabled={busy}
                onClick={() =>
                  toolId === 'reorder-pages'
                    ? handleSelectSavedDocForReorder(doc)
                    : void handleLoadSavedDocAsPdf(doc)
                }
                className={`shrink-0 rounded-2xl border px-3 py-2 text-left text-xs transition-colors max-w-[180px] ${
                  activePdf?.sourceDocId === doc.id || reorderDocSource?.id === doc.id
                    ? 'border-[#287FF5] bg-[#EAF3FF] text-[#172033]'
                    : 'border-[#E8EDF4] bg-[#F7F9FC] hover:bg-white text-[#172033]'
                }`}
              >
                <p className="font-semibold truncate">{doc.name}</p>
                <p className="text-[11px] text-[#7A8495] font-mono tabular-nums">
                  {doc.pageCount} hal
                </p>
              </button>
            ))}
          </div>
        </div>
      )}
    </section>
  );

  // Reusable Progress Banner
  const renderProgressBanner = () =>
    busy ? (
      <div className="rounded-2xl bg-[#EAF3FF] border border-[#CFE3FF] p-4 space-y-2">
        <div className="flex items-center justify-between text-xs font-semibold text-[#1C6FE0]">
          <span className="flex items-center gap-2">
            <Loader2 className="w-4 h-4 animate-spin" />
            {statusMessage || 'Memproses dokumen...'}
          </span>
          <span className="font-mono tabular-nums">{progressPct}%</span>
        </div>
        <div className="h-1.5 w-full rounded-full bg-white overflow-hidden">
          <div
            className="h-full bg-[#287FF5] transition-all duration-200"
            style={{ width: `${Math.max(12, progressPct)}%` }}
          />
        </div>
      </div>
    ) : null;

  // Reusable Result Banner for Single PDF Output
  const renderSinglePdfResultCard = () =>
    singlePdfResult ? (
      <section className="rounded-3xl bg-[#EAF8F1] border border-[#38B87C]/30 p-5 space-y-4">
        <div className="flex items-start gap-3">
          <CheckCircle2 className="w-5 h-5 text-[#38B87C] shrink-0 mt-0.5" />
          <div className="min-w-0 flex-1 space-y-1">
            <h3 className="font-display text-sm font-bold text-[#172033]">
              File PDF Siap Disimpan
            </h3>
            <p className="text-xs font-semibold text-[#172033] break-all">
              {singlePdfResult.fileName}
            </p>
            <p className="text-xs text-[#3A5A4A] font-mono tabular-nums">
              {singlePdfResult.pageCount} halaman ·{' '}
              {singlePdfResult.originalSize !== undefined ? (
                <>
                  {formatBytes(singlePdfResult.originalSize)} →{' '}
                  <strong>{formatBytes(singlePdfResult.byteLength)}</strong>
                  {singlePdfResult.savedPercent !== undefined && singlePdfResult.savedPercent > 0
                    ? ` (Hemat ${singlePdfResult.savedPercent}%)`
                    : ''}
                </>
              ) : (
                formatBytes(singlePdfResult.byteLength)
              )}
            </p>
            {singlePdfResult.note && (
              <p className="text-xs text-[#3A5A4A]">{singlePdfResult.note}</p>
            )}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2.5">
          <PrimaryButton
            size="sm"
            onClick={() => void handleSaveOutput(singlePdfResult.blob, singlePdfResult.fileName)}
          >
            <Download className="w-4 h-4" />
            Simpan PDF
          </PrimaryButton>
          <SecondaryButton
            size="sm"
            onClick={() =>
              void handleShareOutput(singlePdfResult.blob, singlePdfResult.fileName, meta.title)
            }
          >
            <Share2 className="w-4 h-4 text-[#287FF5]" />
            Bagikan
          </SecondaryButton>
        </div>
      </section>
    ) : null;

  return (
    <div className="min-h-[100dvh] bg-[#F7F9FC] text-[#172033] flex flex-col">
      {/* Hidden File Inputs */}
      <input
        ref={multiPdfInputRef}
        type="file"
        accept="application/pdf,.pdf"
        multiple
        onChange={(e) => {
          if (e.target.files?.length) void handleAddMergeFiles(e.target.files);
          e.target.value = '';
        }}
        className="sr-only"
      />
      <input
        ref={singlePdfInputRef}
        type="file"
        accept="application/pdf,.pdf"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void handleLoadSinglePdfFile(f);
          e.target.value = '';
        }}
        className="sr-only"
      />
      <input
        ref={multiImageInputRef}
        type="file"
        accept="image/*"
        multiple
        onChange={(e) => {
          if (e.target.files?.length) void handleAddImagesToPdfQueue(e.target.files);
          e.target.value = '';
        }}
        className="sr-only"
      />
      <input
        ref={singleImageInputRef}
        type="file"
        accept="image/*"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) {
            if (toolId === 'compress-image') void handleSelectImageToCompress(f);
            else if (toolId === 'sign-document') void handleSelectSignImageFile(f);
            else void handleSelectOcrImageFile(f);
          }
          e.target.value = '';
        }}
        className="sr-only"
      />

      {/* Sticky Dedicated Workspace Header */}
      <header className="sticky top-0 z-30 bg-white border-b border-[#E8EDF4] px-3 sm:px-6 min-h-[64px] flex items-center justify-between gap-3 pt-safe">
        <div className="flex items-center gap-2.5 min-w-0">
          <button
            type="button"
            onClick={onBack}
            aria-label="Kembali ke menu Alat"
            className="btn-press min-w-[44px] min-h-[44px] flex items-center justify-center rounded-xl text-[#172033] hover:bg-[#F7F9FC] shrink-0"
          >
            <ArrowLeft className="w-5 h-5" />
          </button>
          <div className="w-9 h-9 rounded-xl bg-[#EAF3FF] text-[#287FF5] hidden sm:flex items-center justify-center shrink-0">
            {meta.icon}
          </div>
          <div className="min-w-0">
            <h1 className="font-display text-base sm:text-lg font-bold text-[#172033] truncate">
              {meta.title}
            </h1>
            <p className="text-[11px] sm:text-xs text-[#7A8495] truncate">{meta.description}</p>
          </div>
        </div>

        <span
          className={`shrink-0 inline-flex items-center gap-1 rounded-xl px-2.5 py-1 text-[11px] font-semibold ${
            meta.isOnlineAi
              ? 'bg-[#EAF3FF] text-[#287FF5]'
              : 'bg-[#EAF8F1] text-[#25855A]'
          }`}
        >
          {meta.isOnlineAi ? (
            <Sparkles className="w-3.5 h-3.5" />
          ) : (
            <ShieldCheck className="w-3.5 h-3.5" />
          )}
          <span className="hidden xs:inline">{meta.modeBadge}</span>
        </span>
      </header>

      {/* Main Dedicated Workspace Body */}
      <main className="flex-1 w-full max-w-4xl mx-auto px-4 sm:px-6 py-5 sm:py-7 space-y-5 pb-16">
        {renderProgressBanner()}

        {/* PRO TOOLS WORKSPACES (ID Card, Book Split, Passport, Excel, Translate, PDF->JPG, Watermark, Eraser, QR) */}
        {isProToolWorkspace(toolId) && (
          <ProToolWorkspaces
            toolId={toolId}
            imageDocs={imageDocs}
            onUpdateDocument={onUpdateDocument}
            onCreateDocument={onCreateDocument}
            onToast={onToast}
          />
        )}

        {/* ================================================================ */}
        {/* TOOL 1: MERGE PDF */}
        {/* ================================================================ */}
        {toolId === 'merge-pdf' && (
          <>
            <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="font-display text-sm font-bold text-[#172033]">
                    1. Pilih & Urutkan File PDF ({mergeItems.length} sumber)
                  </h2>
                  <p className="text-xs text-[#7A8495]">
                    Tambahkan minimal 2 file PDF atau dokumen VISCANER lalu atur urutannya.
                  </p>
                </div>
                <SecondaryButton
                  size="sm"
                  disabled={busy}
                  onClick={() => multiPdfInputRef.current?.click()}
                >
                  <Upload className="w-4 h-4 text-[#287FF5]" />
                  Unggah PDF
                </SecondaryButton>
              </div>

              {activeDocuments.length > 0 && (
                <div className="space-y-2">
                  <p className="text-xs font-semibold text-[#7A8495]">
                    Tambah dari Dokumen Tersimpan VISCANER:
                  </p>
                  <div className="flex items-center gap-2 overflow-x-auto pb-1 no-scrollbar">
                    {activeDocuments.slice(0, 12).map((doc) => (
                      <button
                        key={doc.id}
                        type="button"
                        disabled={busy}
                        onClick={() => void handleAddSavedDocToMerge(doc)}
                        className="shrink-0 inline-flex items-center gap-1.5 rounded-xl border border-[#E8EDF4] bg-[#F7F9FC] hover:border-[#287FF5] hover:bg-white px-3 py-2 text-xs font-medium text-[#172033] max-w-[190px]"
                      >
                        <Plus className="w-3.5 h-3.5 text-[#287FF5] shrink-0" />
                        <span className="truncate">{doc.name}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {mergeItems.length === 0 ? (
                <div className="rounded-2xl border-2 border-dashed border-[#CBD5E1] bg-[#FAFBFD] p-6 text-center text-xs text-[#7A8495]">
                  Belum ada file PDF di antrean. Unggah PDF atau pilih dokumen tersimpan di atas.
                </div>
              ) : (
                <div className="divide-y divide-[#E8EDF4] rounded-2xl border border-[#E8EDF4] overflow-hidden">
                  {mergeItems.map((item, idx) => (
                    <div
                      key={item.id}
                      className="flex items-center justify-between gap-2 px-3.5 py-2.5 bg-white text-xs"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span className="w-6 h-6 rounded-lg bg-[#EAF3FF] text-[#287FF5] font-mono font-bold text-[11px] flex items-center justify-center shrink-0">
                          {idx + 1}
                        </span>
                        <div className="min-w-0">
                          <p className="font-semibold text-[#172033] truncate">{item.name}</p>
                          <p className="text-[11px] text-[#7A8495] font-mono tabular-nums">
                            {item.pageCount} hal · {formatBytes(item.byteLength)}
                          </p>
                        </div>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          disabled={idx === 0}
                          onClick={() => {
                            setMergeItems((prev) => moveItem(prev, idx, idx - 1));
                            setMergeResult(null);
                          }}
                          aria-label="Geser ke atas"
                          className="p-1.5 rounded-lg text-[#7A8495] hover:bg-[#F7F9FC] disabled:opacity-30"
                        >
                          <ArrowUp className="w-4 h-4" />
                        </button>
                        <button
                          type="button"
                          disabled={idx === mergeItems.length - 1}
                          onClick={() => {
                            setMergeItems((prev) => moveItem(prev, idx, idx + 1));
                            setMergeResult(null);
                          }}
                          aria-label="Geser ke bawah"
                          className="p-1.5 rounded-lg text-[#7A8495] hover:bg-[#F7F9FC] disabled:opacity-30"
                        >
                          <ArrowDown className="w-4 h-4" />
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setMergeItems((prev) => prev.filter((x) => x.id !== item.id));
                            setMergeResult(null);
                          }}
                          aria-label={`Hapus ${item.name}`}
                          className="p-1.5 rounded-lg text-[#7A8495] hover:text-[#EB6464]"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 space-y-4">
              <h2 className="font-display text-sm font-bold text-[#172033]">
                2. Nama File & Gabungkan
              </h2>
              <div className="flex flex-col sm:flex-row gap-3">
                <input
                  type="text"
                  value={mergeOutputName}
                  onChange={(e) => setMergeOutputName(e.target.value)}
                  placeholder="Nama file PDF gabungan..."
                  className="flex-1 rounded-xl border border-[#E8EDF4] bg-[#F7F9FC] focus:bg-white focus:border-[#287FF5] px-3.5 py-2.5 text-sm text-[#172033] min-h-[44px]"
                />
                <PrimaryButton
                  loading={busy}
                  disabled={mergeItems.length < 2}
                  onClick={() => void handleRunMerge()}
                >
                  <FileDown className="w-4 h-4" />
                  Gabungkan {mergeItems.length} PDF
                </PrimaryButton>
              </div>
            </section>

            {mergeResult && (
              <section className="rounded-3xl bg-[#EAF8F1] border border-[#38B87C]/30 p-5 space-y-4">
                <div className="flex items-start gap-3">
                  <CheckCircle2 className="w-5 h-5 text-[#38B87C] shrink-0 mt-0.5" />
                  <div>
                    <p className="text-sm font-bold text-[#172033]">{mergeResult.fileName}</p>
                    <p className="text-xs text-[#3A5A4A] font-mono tabular-nums mt-0.5">
                      {mergeResult.pageCount} halaman gabungan · {formatBytes(mergeResult.byteLength)}
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap gap-2.5">
                  <PrimaryButton
                    size="sm"
                    onClick={() => void handleSaveOutput(mergeResult.blob, mergeResult.fileName)}
                  >
                    <Download className="w-4 h-4" />
                    Simpan PDF
                  </PrimaryButton>
                  <SecondaryButton
                    size="sm"
                    onClick={() =>
                      void handleShareOutput(mergeResult.blob, mergeResult.fileName, 'Merge PDF')
                    }
                  >
                    <Share2 className="w-4 h-4 text-[#287FF5]" />
                    Bagikan
                  </SecondaryButton>
                </div>
              </section>
            )}
          </>
        )}

        {/* ================================================================ */}
        {/* TOOL 2: SPLIT PDF */}
        {/* ================================================================ */}
        {toolId === 'split-pdf' && (
          <>
            {renderSinglePdfSelector()}

            <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 space-y-4">
              <h2 className="font-display text-sm font-bold text-[#172033]">
                2. Pengaturan Pemisahan Halaman
              </h2>
              <div className="grid grid-cols-3 gap-2 p-1 rounded-2xl bg-[#F2F5FA]">
                {(
                  [
                    ['ranges', 'Rentang Kustom'],
                    ['every-n', 'Per N Halaman'],
                    ['each-page', 'Setiap 1 Hal'],
                  ] as const
                ).map(([m, label]) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setSplitMode(m)}
                    className={`rounded-xl py-2 px-2 text-xs font-semibold min-h-[38px] ${
                      splitMode === m
                        ? 'bg-white text-[#287FF5] shadow-xs'
                        : 'text-[#7A8495] hover:text-[#172033]'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {splitMode === 'ranges' && (
                <label className="block space-y-1.5">
                  <span className="text-xs font-medium text-[#7A8495]">
                    Pisahkan beberapa rentang dengan tanda titik koma (contoh: 1-2; 3-5)
                  </span>
                  <input
                    type="text"
                    value={splitRangesText}
                    onChange={(e) => setSplitRangesText(e.target.value)}
                    disabled={!activePdf}
                    placeholder="1-2; 3-4"
                    className="w-full rounded-xl border border-[#E8EDF4] bg-white px-3.5 py-2.5 text-sm font-mono text-[#172033] disabled:bg-[#F7F9FC] min-h-[44px]"
                  />
                </label>
              )}

              {splitMode === 'every-n' && (
                <label className="block space-y-1.5 max-w-xs">
                  <span className="text-xs font-medium text-[#7A8495]">
                    Jumlah halaman per file PDF baru
                  </span>
                  <input
                    type="number"
                    min={1}
                    max={activePdf?.pageCount ?? 100}
                    value={splitChunkSize}
                    onChange={(e) => setSplitChunkSize(Math.max(1, Number(e.target.value) || 1))}
                    disabled={!activePdf}
                    className="w-full rounded-xl border border-[#E8EDF4] bg-white px-3.5 py-2.5 text-sm font-mono text-[#172033] min-h-[44px]"
                  />
                </label>
              )}

              {splitMode === 'each-page' && activePdf && (
                <p className="text-xs text-[#7A8495]">
                  Akan menghasilkan <strong className="text-[#172033]">{activePdf.pageCount}</strong>{' '}
                  file PDF terpisah (masing-masing 1 halaman).
                </p>
              )}

              <PrimaryButton
                loading={busy}
                disabled={!activePdf}
                onClick={() => void handleRunSplit()}
              >
                <Scissors className="w-4 h-4" />
                Pisahkan PDF
              </PrimaryButton>
            </section>

            {splitResults.length > 0 && (
              <section className="rounded-3xl bg-white border border-[#38B87C]/30 shadow-soft p-5 space-y-3">
                <h3 className="font-display text-sm font-bold text-[#172033]">
                  Hasil Pemisahan ({splitResults.length} File PDF)
                </h3>
                <div className="divide-y divide-[#E8EDF4] rounded-2xl border border-[#E8EDF4]">
                  {splitResults.map((item) => (
                    <div
                      key={item.fileName}
                      className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-xs"
                    >
                      <div className="min-w-0">
                        <p className="font-semibold text-[#172033]">{item.label}</p>
                        <p className="text-[11px] text-[#7A8495] font-mono tabular-nums">
                          {item.fileName} · {item.pageCount} hal · {formatBytes(item.byteLength)}
                        </p>
                      </div>
                      <div className="flex items-center gap-2">
                        <SecondaryButton
                          size="sm"
                          onClick={() => void handleSaveOutput(item.blob, item.fileName)}
                        >
                          <Download className="w-3.5 h-3.5 text-[#287FF5]" />
                          Simpan
                        </SecondaryButton>
                        <SecondaryButton
                          size="sm"
                          onClick={() =>
                            void handleShareOutput(item.blob, item.fileName, item.label)
                          }
                        >
                          <Share2 className="w-3.5 h-3.5 text-[#7A8495]" />
                          Bagikan
                        </SecondaryButton>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </>
        )}

        {/* ================================================================ */}
        {/* TOOL 3: COMPRESS PDF */}
        {/* ================================================================ */}
        {toolId === 'compress-pdf' && (
          <>
            {renderSinglePdfSelector()}

            <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 space-y-4">
              <h2 className="font-display text-sm font-bold text-[#172033]">
                2. Pilih Tingkat Kompresi
              </h2>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                {(
                  [
                    ['low', 'Ringan', 'Kualitas tinggi, kompresi halus (maks 2000px)'],
                    ['medium', 'Sedang (Rekomendasi)', 'Seimbang antara ukuran kecil & teks tajam'],
                    ['high', 'Maksimal', 'Ukuran paling ringkas untuk kirim chat/email'],
                  ] as const
                ).map(([lvl, label, desc]) => (
                  <button
                    key={lvl}
                    type="button"
                    onClick={() => setCompressLevel(lvl)}
                    className={`rounded-2xl border p-3.5 text-left transition-colors ${
                      compressLevel === lvl
                        ? 'border-[#287FF5] bg-[#EAF3FF]/60'
                        : 'border-[#E8EDF4] bg-[#F7F9FC] hover:bg-white'
                    }`}
                  >
                    <p className="text-xs font-bold text-[#172033]">{label}</p>
                    <p className="text-[11px] text-[#7A8495] mt-1 leading-snug">{desc}</p>
                  </button>
                ))}
              </div>
              <PrimaryButton
                loading={busy}
                disabled={!activePdf}
                onClick={() => void handleRunCompressPdf()}
              >
                <Minimize2 className="w-4 h-4" />
                Kompres PDF Sekarang
              </PrimaryButton>
            </section>

            {renderSinglePdfResultCard()}
          </>
        )}

        {/* ================================================================ */}
        {/* TOOL 4: EXTRACT PAGES */}
        {/* ================================================================ */}
        {toolId === 'extract-pages' && (
          <>
            {renderSinglePdfSelector()}

            <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 space-y-4">
              <h2 className="font-display text-sm font-bold text-[#172033]">
                2. Pilih Halaman yang Akan Diekstrak
              </h2>

              {activePdf && (
                <div className="flex flex-wrap gap-2">
                  {Array.from({ length: activePdf.pageCount }, (_, i) => i + 1).map((pageNum) => {
                    const selected = extractSelectedPages.has(pageNum);
                    return (
                      <button
                        key={pageNum}
                        type="button"
                        onClick={() => toggleExtractPage(pageNum)}
                        className={`min-w-[44px] min-h-[40px] px-3 rounded-xl font-mono text-xs font-bold border transition-colors ${
                          selected
                            ? 'border-[#287FF5] bg-[#287FF5] text-white'
                            : 'border-[#E8EDF4] bg-[#F7F9FC] text-[#172033] hover:border-[#287FF5]'
                        }`}
                      >
                        {pageNum}
                      </button>
                    );
                  })}
                </div>
              )}

              <label className="block space-y-1.5 max-w-md">
                <span className="text-xs font-medium text-[#7A8495]">
                  Atau ketik rentang halaman (contoh: 1, 3-5)
                </span>
                <input
                  type="text"
                  value={extractRangeInput}
                  onChange={(e) => {
                    setExtractRangeInput(e.target.value);
                    if (activePdf) {
                      const idx = parsePageRangeExpression(e.target.value, activePdf.pageCount);
                      setExtractSelectedPages(new Set(idx.map((n) => n + 1)));
                    }
                  }}
                  disabled={!activePdf}
                  placeholder="1, 3-5"
                  className="w-full rounded-xl border border-[#E8EDF4] bg-white px-3.5 py-2.5 text-sm font-mono text-[#172033] min-h-[44px]"
                />
              </label>

              <PrimaryButton
                loading={busy}
                disabled={!activePdf}
                onClick={() => void handleRunExtract()}
              >
                <Layers className="w-4 h-4" />
                Ekstrak Halaman Terpilih
              </PrimaryButton>
            </section>

            {renderSinglePdfResultCard()}
          </>
        )}

        {/* ================================================================ */}
        {/* TOOL 5: ROTATE PDF */}
        {/* ================================================================ */}
        {toolId === 'rotate-pdf' && (
          <>
            {renderSinglePdfSelector()}

            <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 space-y-4">
              <h2 className="font-display text-sm font-bold text-[#172033]">
                2. Sudut & Halaman Rotasi
              </h2>

              <div className="flex flex-wrap items-center gap-3">
                <div className="inline-flex items-center gap-1 p-1 rounded-2xl bg-[#F2F5FA]">
                  {([90, 180, 270] as const).map((deg) => (
                    <button
                      key={deg}
                      type="button"
                      onClick={() => setRotateAngle(deg)}
                      className={`px-4 py-2 rounded-xl text-xs font-mono font-bold min-h-[38px] ${
                        rotateAngle === deg
                          ? 'bg-white text-[#287FF5] shadow-xs'
                          : 'text-[#7A8495]'
                      }`}
                    >
                      +{deg}°
                    </button>
                  ))}
                </div>

                <div className="inline-flex items-center gap-1 p-1 rounded-2xl bg-[#F2F5FA]">
                  <button
                    type="button"
                    onClick={() => setRotateScope('all')}
                    className={`px-3.5 py-2 rounded-xl text-xs font-semibold min-h-[38px] ${
                      rotateScope === 'all' ? 'bg-white text-[#287FF5] shadow-xs' : 'text-[#7A8495]'
                    }`}
                  >
                    Semua Halaman
                  </button>
                  <button
                    type="button"
                    onClick={() => setRotateScope('selected')}
                    className={`px-3.5 py-2 rounded-xl text-xs font-semibold min-h-[38px] ${
                      rotateScope === 'selected'
                        ? 'bg-white text-[#287FF5] shadow-xs'
                        : 'text-[#7A8495]'
                    }`}
                  >
                    Halaman Tertentu
                  </button>
                </div>
              </div>

              {rotateScope === 'selected' && activePdf && (
                <div className="flex flex-wrap gap-2">
                  {Array.from({ length: activePdf.pageCount }, (_, i) => i + 1).map((pageNum) => {
                    const selected = rotateSelectedPages.has(pageNum);
                    return (
                      <button
                        key={pageNum}
                        type="button"
                        onClick={() =>
                          setRotateSelectedPages((prev) => {
                            const next = new Set(prev);
                            if (next.has(pageNum)) next.delete(pageNum);
                            else next.add(pageNum);
                            return next;
                          })
                        }
                        className={`min-w-[44px] min-h-[40px] px-3 rounded-xl font-mono text-xs font-bold border ${
                          selected
                            ? 'border-[#287FF5] bg-[#287FF5] text-white'
                            : 'border-[#E8EDF4] bg-[#F7F9FC] text-[#172033]'
                        }`}
                      >
                        {pageNum}
                      </button>
                    );
                  })}
                </div>
              )}

              <PrimaryButton
                loading={busy}
                disabled={!activePdf}
                onClick={() => void handleRunRotate()}
              >
                <RotateCw className="w-4 h-4" />
                Putar PDF +{rotateAngle}°
              </PrimaryButton>
            </section>

            {renderSinglePdfResultCard()}
          </>
        )}

        {/* ================================================================ */}
        {/* TOOL 6: REORDER PAGES */}
        {/* ================================================================ */}
        {toolId === 'reorder-pages' && (
          <>
            {renderSinglePdfSelector()}

            <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 space-y-4">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h2 className="font-display text-sm font-bold text-[#172033]">
                    2. Susun Ulang Urutan Halaman ({reorderOrder.length})
                  </h2>
                  <p className="text-xs text-[#7A8495]">
                    Tarik kartu (drag) atau gunakan tombol panah untuk mengatur ulang posisi halaman.
                  </p>
                </div>
              </div>

              {reorderOrder.length === 0 ? (
                <div className="rounded-2xl border-2 border-dashed border-[#CBD5E1] bg-[#FAFBFD] p-6 text-center text-xs text-[#7A8495]">
                  Pilih file PDF atau dokumen tersimpan di atas untuk menampilkan daftar halamannya.
                </div>
              ) : (
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
                  {reorderOrder.map((item, idx) => (
                    <div
                      key={`${item.key}_${idx}`}
                      draggable
                      onDragStart={() => setDraggedIdx(idx)}
                      onDragOver={(e) => e.preventDefault()}
                      onDrop={() => {
                        if (draggedIdx !== null && draggedIdx !== idx) {
                          setReorderOrder((prev) => moveItem(prev, draggedIdx, idx));
                          setSinglePdfResult(null);
                        }
                        setDraggedIdx(null);
                      }}
                      className="rounded-2xl border border-[#E8EDF4] bg-[#F7F9FC] p-2.5 flex flex-col gap-2"
                    >
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="inline-flex items-center gap-1 font-mono font-bold text-[#287FF5]">
                          <GripVertical className="w-3.5 h-3.5 text-[#94A3B8]" />#{idx + 1}
                        </span>
                        <button
                          type="button"
                          disabled={reorderOrder.length <= 1}
                          onClick={() => {
                            setReorderOrder((prev) => prev.filter((_, i) => i !== idx));
                            setSinglePdfResult(null);
                          }}
                          aria-label="Hapus halaman dari urutan"
                          className="p-1 text-[#7A8495] hover:text-[#EB6464] disabled:opacity-30"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>

                      {item.thumb ? (
                        <img
                          src={item.thumb}
                          alt={item.label}
                          className="w-full h-28 object-contain rounded-xl bg-white border border-[#E8EDF4]"
                        />
                      ) : (
                        <div className="w-full h-24 rounded-xl bg-white border border-[#E8EDF4] flex flex-col items-center justify-center text-center p-2">
                          <FileText className="w-6 h-6 text-[#287FF5] mb-1" />
                          <span className="text-xs font-bold text-[#172033]">{item.label}</span>
                          <span className="text-[10px] text-[#7A8495]">{item.subtitle}</span>
                        </div>
                      )}

                      <div className="grid grid-cols-2 gap-1">
                        <button
                          type="button"
                          disabled={idx === 0}
                          onClick={() => {
                            setReorderOrder((prev) => moveItem(prev, idx, idx - 1));
                            setSinglePdfResult(null);
                          }}
                          className="rounded-lg border border-[#E8EDF4] bg-white py-1 flex items-center justify-center text-[#172033] disabled:opacity-30"
                          aria-label="Geser mundur"
                        >
                          <ArrowUp className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={idx === reorderOrder.length - 1}
                          onClick={() => {
                            setReorderOrder((prev) => moveItem(prev, idx, idx + 1));
                            setSinglePdfResult(null);
                          }}
                          className="rounded-lg border border-[#E8EDF4] bg-white py-1 flex items-center justify-center text-[#172033] disabled:opacity-30"
                          aria-label="Geser maju"
                        >
                          <ArrowDown className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2.5">
                <PrimaryButton
                  loading={busy}
                  disabled={reorderOrder.length === 0}
                  onClick={() => void handleRunReorderSavePdf()}
                >
                  <ArrowUpDown className="w-4 h-4" />
                  Buat PDF Urutan Baru
                </PrimaryButton>
                {reorderDocSource && (
                  <SecondaryButton
                    disabled={busy || reorderOrder.length === 0}
                    onClick={() => void handleApplyReorderToArchiveDoc()}
                  >
                    <Save className="w-4 h-4 text-[#287FF5]" />
                    Simpan ke Arsip VISCANER
                  </SecondaryButton>
                )}
              </div>
            </section>

            {renderSinglePdfResultCard()}
          </>
        )}

        {/* ================================================================ */}
        {/* TOOL 7: IMAGE TO PDF */}
        {/* ================================================================ */}
        {toolId === 'image-to-pdf' && (
          <>
            <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="font-display text-sm font-bold text-[#172033]">
                    1. Pilih Gambar JPG / PNG ({imageQueue.length} foto)
                  </h2>
                  <p className="text-xs text-[#7A8495]">
                    Tambahkan satu atau beberapa gambar lalu susun urutannya sebelum dijadikan PDF.
                  </p>
                </div>
                <SecondaryButton
                  size="sm"
                  disabled={busy}
                  onClick={() => void handlePickNativeImagesForPdf()}
                >
                  <Upload className="w-4 h-4 text-[#287FF5]" />
                  Tambah Gambar
                </SecondaryButton>
              </div>

              {imageQueue.length === 0 ? (
                <div className="rounded-2xl border-2 border-dashed border-[#CBD5E1] bg-[#FAFBFD] p-6 text-center text-xs text-[#7A8495]">
                  Belum ada gambar dipilih. Ketuk "Tambah Gambar" untuk memilih foto dari galeri.
                </div>
              ) : (
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
                  {imageQueue.map((img, idx) => (
                    <div
                      key={img.id}
                      className="rounded-2xl border border-[#E8EDF4] bg-[#F7F9FC] p-2 space-y-2"
                    >
                      <div className="relative">
                        <img
                          src={img.dataUrl}
                          alt={img.name}
                          className="w-full h-28 object-cover rounded-xl bg-white"
                        />
                        <span className="absolute top-1.5 left-1.5 rounded-md bg-[#172033]/80 px-1.5 py-0.5 text-[10px] font-mono text-white">
                          {idx + 1}
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            setImageQueue((prev) => prev.filter((x) => x.id !== img.id));
                            setImgPdfResult(null);
                          }}
                          aria-label={`Hapus ${img.name}`}
                          className="absolute top-1.5 right-1.5 w-6 h-6 rounded-full bg-white/95 text-[#EB6464] flex items-center justify-center shadow-xs"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                      <div className="grid grid-cols-2 gap-1">
                        <button
                          type="button"
                          disabled={idx === 0}
                          onClick={() => {
                            setImageQueue((prev) => moveItem(prev, idx, idx - 1));
                            setImgPdfResult(null);
                          }}
                          className="rounded-lg border border-[#E8EDF4] bg-white py-1 flex items-center justify-center disabled:opacity-30"
                        >
                          <ArrowUp className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={idx === imageQueue.length - 1}
                          onClick={() => {
                            setImageQueue((prev) => moveItem(prev, idx, idx + 1));
                            setImgPdfResult(null);
                          }}
                          className="rounded-lg border border-[#E8EDF4] bg-white py-1 flex items-center justify-center disabled:opacity-30"
                        >
                          <ArrowDown className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 space-y-4">
              <h2 className="font-display text-sm font-bold text-[#172033]">
                2. Pengaturan Halaman PDF
              </h2>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                <label className="space-y-1 text-xs">
                  <span className="font-medium text-[#7A8495]">Ukuran Kertas</span>
                  <select
                    value={imgPdfPageSize}
                    onChange={(e) => setImgPdfPageSize(e.target.value as PdfPageSize)}
                    className="w-full rounded-xl border border-[#E8EDF4] bg-white px-3 py-2 text-xs font-medium min-h-[40px]"
                  >
                    <option value="a4">A4</option>
                    <option value="letter">Letter</option>
                    <option value="legal">Legal</option>
                    <option value="a5">A5</option>
                    <option value="original">Sesuai Gambar</option>
                  </select>
                </label>
                <label className="space-y-1 text-xs">
                  <span className="font-medium text-[#7A8495]">Orientasi</span>
                  <select
                    value={imgPdfOrientation}
                    onChange={(e) => setImgPdfOrientation(e.target.value as PdfOrientation)}
                    className="w-full rounded-xl border border-[#E8EDF4] bg-white px-3 py-2 text-xs font-medium min-h-[40px]"
                  >
                    <option value="auto">Otomatis</option>
                    <option value="portrait">Potret</option>
                    <option value="landscape">Lanskap</option>
                  </select>
                </label>
                <label className="space-y-1 text-xs">
                  <span className="font-medium text-[#7A8495]">Margin</span>
                  <select
                    value={imgPdfMargin}
                    onChange={(e) => setImgPdfMargin(e.target.value as PdfMarginMode)}
                    className="w-full rounded-xl border border-[#E8EDF4] bg-white px-3 py-2 text-xs font-medium min-h-[40px]"
                  >
                    <option value="none">Tanpa Margin</option>
                    <option value="compact">Rapat (Rekomendasi)</option>
                    <option value="standard">Standar</option>
                  </select>
                </label>
                <label className="space-y-1 text-xs">
                  <span className="font-medium text-[#7A8495]">Kualitas</span>
                  <select
                    value={imgPdfQuality}
                    onChange={(e) => setImgPdfQuality(e.target.value as PdfQualityPreset)}
                    className="w-full rounded-xl border border-[#E8EDF4] bg-white px-3 py-2 text-xs font-medium min-h-[40px]"
                  >
                    <option value="high">Tinggi</option>
                    <option value="standard">Standar</option>
                    <option value="compressed">Ringkas</option>
                  </select>
                </label>
              </div>
              <div className="flex flex-col sm:flex-row gap-3">
                <input
                  type="text"
                  value={imgPdfName}
                  onChange={(e) => setImgPdfName(e.target.value)}
                  placeholder="Nama file PDF..."
                  className="flex-1 rounded-xl border border-[#E8EDF4] bg-[#F7F9FC] focus:bg-white focus:border-[#287FF5] px-3.5 py-2.5 text-sm min-h-[44px]"
                />
                <PrimaryButton
                  loading={busy}
                  disabled={imageQueue.length === 0}
                  onClick={() => void handleRunImageToPdf()}
                >
                  <FileOutput className="w-4 h-4" />
                  Buat PDF ({imageQueue.length} Hal)
                </PrimaryButton>
              </div>
            </section>

            {imgPdfResult && (
              <section className="rounded-3xl bg-[#EAF8F1] border border-[#38B87C]/30 p-5 space-y-4">
                <div className="flex items-start gap-3">
                  <CheckCircle2 className="w-5 h-5 text-[#38B87C] shrink-0 mt-0.5" />
                  <div>
                    <p className="text-sm font-bold text-[#172033]">{imgPdfResult.fileName}</p>
                    <p className="text-xs text-[#3A5A4A] font-mono tabular-nums mt-0.5">
                      {imgPdfResult.pageCount} halaman · {formatBytes(imgPdfResult.byteLength)}
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap gap-2.5">
                  <PrimaryButton
                    size="sm"
                    onClick={() => void handleSaveOutput(imgPdfResult.blob, imgPdfResult.fileName)}
                  >
                    <Download className="w-4 h-4" />
                    Simpan PDF
                  </PrimaryButton>
                  <SecondaryButton
                    size="sm"
                    onClick={() =>
                      void handleShareOutput(imgPdfResult.blob, imgPdfResult.fileName, 'Image to PDF')
                    }
                  >
                    <Share2 className="w-4 h-4 text-[#287FF5]" />
                    Bagikan
                  </SecondaryButton>
                </div>
              </section>
            )}
          </>
        )}

        {/* ================================================================ */}
        {/* TOOL 8 & 9: OCR TO TEXT & OCR TO WORD (.docx) */}
        {/* ================================================================ */}
        {(toolId === 'ocr-to-text' || toolId === 'ocr-to-word') && (
          <>
            <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="font-display text-sm font-bold text-[#172033]">
                    1. Pilih Gambar atau Dokumen Tersimpan
                  </h2>
                  <p className="text-xs text-[#7A8495]">
                    Unggah foto dokumen atau pilih dokumen yang sudah dipindai di VISCANER.
                  </p>
                </div>
                <SecondaryButton
                  size="sm"
                  disabled={busy}
                  onClick={() => singleImageInputRef.current?.click()}
                >
                  <Upload className="w-4 h-4 text-[#287FF5]" />
                  Unggah Gambar
                </SecondaryButton>
              </div>

              {imageDocs.length > 0 && (
                <div className="flex items-center gap-2 overflow-x-auto pb-1 no-scrollbar">
                  {imageDocs.slice(0, 12).map((doc) => (
                    <button
                      key={doc.id}
                      type="button"
                      disabled={busy}
                      onClick={() => handleSelectSavedDocForOcr(doc)}
                      className="shrink-0 flex items-center gap-2 rounded-2xl border border-[#E8EDF4] bg-[#F7F9FC] hover:border-[#287FF5] hover:bg-white p-2 pr-3 text-left max-w-[200px]"
                    >
                      <img
                        src={doc.pages[0].thumbnailImage || doc.pages[0].processedImage}
                        alt={doc.name}
                        className="w-9 h-11 rounded-lg object-cover bg-white border border-[#E8EDF4] shrink-0"
                      />
                      <div className="min-w-0">
                        <p className="text-xs font-semibold text-[#172033] truncate">{doc.name}</p>
                        <p className="text-[10px] text-[#7A8495]">
                          {hasUserOcrEdits(doc)
                            ? 'OCR Diedit'
                            : getActiveDocumentOcrText(doc).trim()
                              ? 'OCR Tersedia'
                              : `${doc.pages.length} hal`}
                        </p>
                      </div>
                    </button>
                  ))}
                </div>
              )}

              {ocrSourceImage && (
                <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 rounded-2xl bg-[#F7F9FC] border border-[#E8EDF4] p-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <img
                      src={ocrSourceImage.dataUrl}
                      alt={ocrSourceImage.name}
                      className="w-14 h-16 rounded-xl object-cover bg-white border border-[#E8EDF4] shrink-0"
                    />
                    <div className="min-w-0 space-y-1">
                      <p className="text-xs font-bold text-[#172033] truncate">
                        {ocrSourceImage.name}
                      </p>
                      <p className="text-[11px] text-[#7A8495]">
                        {localMlKitAvailable
                          ? 'Siap dibaca dengan ML Kit Lokal (Offline) atau Gemini AI'
                          : 'Siap dibaca dengan Hybrid OCR (Gemini AI)'}
                        {ocrLastEngineLabel ? ` · Terakhir: ${ocrLastEngineLabel}` : ''}
                      </p>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {localMlKitAvailable && (
                      <select
                        aria-label="Pilih mesin OCR"
                        value={ocrEnginePref}
                        disabled={busy}
                        onChange={(e) => setOcrEnginePref(e.target.value as OcrEnginePreference)}
                        className="rounded-xl border border-[#E8EDF4] bg-white px-2.5 py-2 text-xs font-semibold text-[#172033] min-h-[38px]"
                      >
                        <option value="auto">Otomatis (Lokal · AI Atas Izin)</option>
                        <option value="local-mlkit">ML Kit Lokal (Offline)</option>
                        <option value="gemini-ai">Gemini AI (Online)</option>
                      </select>
                    )}
                    <PrimaryButton
                      size="sm"
                      loading={busy}
                      onClick={requestRunOcrExtraction}
                    >
                      <ScanText className="w-4 h-4" />
                      {localMlKitAvailable && ocrEnginePref !== 'gemini-ai'
                        ? 'Jalankan OCR Lokal'
                        : 'Jalankan OCR'}
                    </PrimaryButton>
                    {busy && (
                      <button
                        type="button"
                        onClick={handleCancelOcrExtraction}
                        className="btn-press rounded-xl border border-[#EB6464]/30 bg-[#FDEFEF] px-3 py-2 text-xs font-semibold text-[#EB6464] min-h-[38px]"
                      >
                        Batalkan
                      </button>
                    )}
                  </div>
                </div>
              )}

              {ocrGeminiConsentOpen && !busy && ocrSourceImage && (
                <div className="rounded-2xl border border-[#287FF5]/25 bg-[#F4F8FF] px-4 py-3 space-y-2.5 text-xs text-[#172033]">
                  <p className="font-semibold text-[#172033]">
                    Konfirmasi Kirim Dokumen ke Gemini AI (Online)
                  </p>
                  <p className="text-[#4B5565] leading-relaxed">
                    Gambar dokumen akan dikirim ke layanan Gemini AI melalui internet untuk
                    ekstraksi teks. Tidak ada data yang dikirim sebelum Anda menekan tombol setuju.
                  </p>
                  <div className="flex items-center gap-2 pt-0.5">
                    <PrimaryButton
                      size="sm"
                      onClick={() => void handleRunOcrExtraction('gemini-ai')}
                    >
                      <Sparkles className="w-3.5 h-3.5" />
                      Setuju &amp; Jalankan Gemini AI
                    </PrimaryButton>
                    <SecondaryButton size="sm" onClick={() => setOcrGeminiConsentOpen(false)}>
                      Batal
                    </SecondaryButton>
                  </div>
                </div>
              )}
            </section>

            <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="font-display text-sm font-bold text-[#172033]">
                  2. Hasil Teks OCR (Dapat Diedit)
                </h2>
                <span className="text-[11px] font-mono text-[#7A8495]">
                  {ocrText.trim() ? `${ocrText.trim().split(/\s+/).length} kata` : '0 kata'} ·{' '}
                  {ocrText.length} karakter
                </span>
              </div>

              {toolId === 'ocr-to-word' && (
                <input
                  type="text"
                  value={ocrTitle}
                  onChange={(e) => setOcrTitle(e.target.value)}
                  placeholder="Judul dokumen Word..."
                  className="w-full rounded-xl border border-[#E8EDF4] bg-[#F7F9FC] focus:bg-white focus:border-[#287FF5] px-3.5 py-2.5 text-sm font-semibold text-[#172033] min-h-[42px]"
                />
              )}

              <textarea
                rows={10}
                value={ocrText}
                onChange={(e) => {
                  setOcrText(e.target.value);
                  setDocxResult(null);
                }}
                placeholder="Hasil ekstraksi teks AI OCR akan muncul di sini, atau Anda dapat menempelkan/mengedit teks secara langsung..."
                className="w-full rounded-2xl border border-[#E8EDF4] bg-[#FAFBFD] focus:bg-white focus:border-[#287FF5] p-3.5 text-sm text-[#172033] leading-relaxed focus:outline-none"
              />

              {toolId === 'ocr-to-text' ? (
                <div className="flex flex-wrap items-center gap-2.5">
                  <PrimaryButton
                    size="sm"
                    disabled={!ocrText.trim()}
                    onClick={() => {
                      const blob = new Blob([ocrText], { type: 'text/plain;charset=utf-8' });
                      const fileName = sanitizeFileName(ocrTitle || 'VISCANER_OCR', 'txt');
                      void handleSaveOutput(blob, fileName);
                    }}
                  >
                    <Download className="w-4 h-4" />
                    Simpan .TXT
                  </PrimaryButton>
                  <SecondaryButton
                    size="sm"
                    disabled={!ocrText.trim()}
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(ocrText);
                        setOcrCopied(true);
                        onToast('Teks berhasil disalin ke clipboard.', 'success');
                        window.setTimeout(() => setOcrCopied(false), 2000);
                      } catch {
                        onToast('Gagal menyalin teks.', 'error');
                      }
                    }}
                  >
                    {ocrCopied ? (
                      <Check className="w-4 h-4 text-[#38B87C]" />
                    ) : (
                      <Copy className="w-4 h-4 text-[#287FF5]" />
                    )}
                    {ocrCopied ? 'Tersalin' : 'Salin Teks'}
                  </SecondaryButton>
                  <SecondaryButton
                    size="sm"
                    disabled={!ocrText.trim()}
                    onClick={() => {
                      const blob = new Blob([ocrText], { type: 'text/plain;charset=utf-8' });
                      const fileName = sanitizeFileName(ocrTitle || 'VISCANER_OCR', 'txt');
                      void handleShareOutput(blob, fileName, 'Teks OCR VISCANER');
                    }}
                  >
                    <Share2 className="w-4 h-4 text-[#7A8495]" />
                    Bagikan .TXT
                  </SecondaryButton>
                </div>
              ) : (
                <div className="space-y-4">
                  <PrimaryButton
                    loading={busy}
                    disabled={!ocrText.trim()}
                    onClick={() => void handleBuildDocx()}
                  >
                    <FileType2 className="w-4 h-4" />
                    Buat Dokumen Word (.docx)
                  </PrimaryButton>

                  {docxResult && (
                    <div className="rounded-2xl bg-[#EAF8F1] border border-[#38B87C]/30 p-4 space-y-3">
                      <div className="flex items-start gap-2.5">
                        <CheckCircle2 className="w-5 h-5 text-[#38B87C] shrink-0 mt-0.5" />
                        <div>
                          <p className="text-xs font-bold text-[#172033]">{docxResult.fileName}</p>
                          <p className="text-[11px] text-[#3A5A4A] font-mono tabular-nums">
                            OOXML .docx valid · {formatBytes(docxResult.byteLength)}
                          </p>
                        </div>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        <PrimaryButton
                          size="sm"
                          onClick={() =>
                            void handleSaveOutput(docxResult.blob, docxResult.fileName)
                          }
                        >
                          <Download className="w-4 h-4" />
                          Simpan .DOCX
                        </PrimaryButton>
                        <SecondaryButton
                          size="sm"
                          onClick={() =>
                            void handleShareOutput(
                              docxResult.blob,
                              docxResult.fileName,
                              'OCR to Word'
                            )
                          }
                        >
                          <Share2 className="w-4 h-4 text-[#287FF5]" />
                          Bagikan .DOCX
                        </SecondaryButton>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </section>
          </>
        )}

        {/* ================================================================ */}
        {/* TOOL 10: COMPRESS IMAGE */}
        {/* ================================================================ */}
        {toolId === 'compress-image' && (
          <>
            <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="font-display text-sm font-bold text-[#172033]">
                    1. Pilih Gambar JPG / PNG
                  </h2>
                  <p className="text-xs text-[#7A8495]">
                    File yang sudah dipilih tetap terjaga saat Anda mengubah pengaturan kompresi.
                  </p>
                </div>
                <SecondaryButton
                  size="sm"
                  disabled={busy}
                  onClick={() => singleImageInputRef.current?.click()}
                >
                  <Upload className="w-4 h-4 text-[#287FF5]" />
                  {compImgSource ? 'Ganti Gambar' : 'Pilih Gambar'}
                </SecondaryButton>
              </div>

              {compImgSource && (
                <div className="flex items-center gap-3 rounded-2xl bg-[#F7F9FC] border border-[#E8EDF4] p-3">
                  <img
                    src={compImgSource.dataUrl}
                    alt={compImgSource.name}
                    className="w-16 h-16 rounded-xl object-cover bg-white border border-[#E8EDF4]"
                  />
                  <div className="text-xs min-w-0">
                    <p className="font-bold text-[#172033] truncate">{compImgSource.name}</p>
                    <p className="text-[#7A8495] font-mono tabular-nums mt-0.5">
                      {compImgSource.width} × {compImgSource.height} px ·{' '}
                      {formatBytes(compImgSource.sizeBytes)}
                    </p>
                  </div>
                </div>
              )}
            </section>

            <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 space-y-4">
              <h2 className="font-display text-sm font-bold text-[#172033]">
                2. Pengaturan Kompresi
              </h2>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <label className="space-y-1.5 text-xs">
                  <span className="font-medium text-[#7A8495]">Lebar Maksimum</span>
                  <select
                    value={compMaxWidth}
                    onChange={(e) => setCompMaxWidth(Number(e.target.value))}
                    className="w-full rounded-xl border border-[#E8EDF4] bg-white px-3 py-2 text-xs font-medium min-h-[42px]"
                  >
                    <option value={800}>800 px (Sangat Kecil)</option>
                    <option value={1200}>1200 px (Ringan)</option>
                    <option value={1600}>1600 px (Standar Dokumen)</option>
                    <option value={2200}>2200 px (Resolusi Tinggi)</option>
                  </select>
                </label>

                <label className="space-y-1.5 text-xs">
                  <span className="font-medium text-[#7A8495]">Format Output</span>
                  <select
                    value={compFormat}
                    onChange={(e) => setCompFormat(e.target.value as 'image/jpeg' | 'image/webp')}
                    className="w-full rounded-xl border border-[#E8EDF4] bg-white px-3 py-2 text-xs font-medium min-h-[42px]"
                  >
                    <option value="image/jpeg">JPG (Kompatibel Luas)</option>
                    <option value="image/webp">WebP (Lebih Hemat)</option>
                  </select>
                </label>

                <label className="space-y-1.5 text-xs">
                  <div className="flex justify-between">
                    <span className="font-medium text-[#7A8495]">Kualitas</span>
                    <span className="font-mono font-bold text-[#172033]">
                      {Math.round(compQuality * 100)}%
                    </span>
                  </div>
                  <input
                    type="range"
                    min={0.4}
                    max={0.95}
                    step={0.05}
                    value={compQuality}
                    onChange={(e) => setCompQuality(Number(e.target.value))}
                    className="w-full accent-[#287FF5] mt-2"
                  />
                </label>
              </div>

              <PrimaryButton
                loading={busy}
                disabled={!compImgSource}
                onClick={() => void handleRunCompressImage()}
              >
                <ImageIcon className="w-4 h-4" />
                Kompres Gambar Sekarang
              </PrimaryButton>
            </section>

            {compImgResult && compImgSource && (
              <section className="rounded-3xl bg-white border border-[#38B87C]/35 shadow-soft p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="font-display text-sm font-bold text-[#172033]">
                    Perbandingan Sebelum & Sesudah
                  </h3>
                  <span className="rounded-xl bg-[#EAF8F1] px-3 py-1 text-xs font-mono font-bold text-[#25855A]">
                    {formatBytes(compImgResult.originalSize)} →{' '}
                    {formatBytes(compImgResult.compressedSize)}
                    {compImgResult.savedPercent > 0 ? ` (-${compImgResult.savedPercent}%)` : ''}
                  </span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="rounded-2xl border border-[#E8EDF4] bg-[#F7F9FC] p-3 space-y-2">
                    <p className="text-[11px] font-semibold text-[#7A8495]">
                      Asli ({compImgSource.width}×{compImgSource.height} ·{' '}
                      {formatBytes(compImgResult.originalSize)})
                    </p>
                    <img
                      src={compImgSource.dataUrl}
                      alt="Sebelum kompresi"
                      className="w-full max-h-56 object-contain rounded-xl bg-white"
                    />
                  </div>
                  <div className="rounded-2xl border border-[#38B87C]/40 bg-[#EAF8F1]/40 p-3 space-y-2">
                    <p className="text-[11px] font-semibold text-[#25855A]">
                      Hasil ({compImgResult.width}×{compImgResult.height} ·{' '}
                      {formatBytes(compImgResult.compressedSize)})
                    </p>
                    <img
                      src={compImgResult.previewUrl}
                      alt="Sesudah kompresi"
                      className="w-full max-h-56 object-contain rounded-xl bg-white"
                    />
                  </div>
                </div>

                <div className="flex flex-wrap gap-2.5">
                  <PrimaryButton
                    size="sm"
                    onClick={() =>
                      void handleSaveOutput(compImgResult.blob, compImgResult.fileName)
                    }
                  >
                    <Download className="w-4 h-4" />
                    Simpan Gambar
                  </PrimaryButton>
                  <SecondaryButton
                    size="sm"
                    onClick={() =>
                      void handleShareOutput(
                        compImgResult.blob,
                        compImgResult.fileName,
                        'Compress Image'
                      )
                    }
                  >
                    <Share2 className="w-4 h-4 text-[#287FF5]" />
                    Bagikan
                  </SecondaryButton>
                </div>
              </section>
            )}
          </>
        )}

        {/* ================================================================ */}
        {/* TOOL 11: SIGN DOCUMENT (TTD DOKUMEN) */}
        {/* ================================================================ */}
        {toolId === 'sign-document' && (
          <>
            <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="font-display text-sm font-bold text-[#172033]">
                    1. Pilih Dokumen untuk Ditandatangani
                  </h2>
                  <p className="text-xs text-[#7A8495]">
                    Unggah foto dokumen atau pilih halaman dari arsip VISCANER.
                  </p>
                </div>
                <SecondaryButton
                  size="sm"
                  disabled={busy}
                  onClick={() => singleImageInputRef.current?.click()}
                >
                  <Upload className="w-4 h-4 text-[#287FF5]" />
                  {signSource ? 'Ganti Gambar' : 'Unggah Dokumen'}
                </SecondaryButton>
              </div>

              {imageDocs.length > 0 && (
                <div className="flex items-center gap-2 overflow-x-auto pb-1 no-scrollbar">
                  {imageDocs.slice(0, 12).map((doc) => (
                    <button
                      key={doc.id}
                      type="button"
                      onClick={() => handleSelectSavedPageForSign(doc, 0)}
                      className={`shrink-0 flex items-center gap-2 rounded-2xl border p-2 pr-3 text-left max-w-[200px] ${
                        signSource?.docRef?.id === doc.id
                          ? 'border-[#287FF5] bg-[#EAF3FF]'
                          : 'border-[#E8EDF4] bg-[#F7F9FC] hover:bg-white'
                      }`}
                    >
                      <img
                        src={doc.pages[0].thumbnailImage || doc.pages[0].processedImage}
                        alt={doc.name}
                        className="w-9 h-11 rounded-lg object-cover bg-white border border-[#E8EDF4]"
                      />
                      <div className="min-w-0">
                        <p className="text-xs font-semibold text-[#172033] truncate">{doc.name}</p>
                        <p className="text-[10px] text-[#7A8495]">{doc.pages.length} hal</p>
                      </div>
                    </button>
                  ))}
                </div>
              )}

              {signSource?.docRef && signSource.docRef.pages.length > 1 && (
                <div className="flex items-center gap-1.5 flex-wrap text-xs">
                  <span className="text-[#7A8495] font-medium">Pilih Halaman:</span>
                  {signSource.docRef.pages.map((pg, idx) => (
                    <button
                      key={pg.id}
                      type="button"
                      onClick={() => handleSelectSavedPageForSign(signSource.docRef!, idx)}
                      className={`px-2.5 py-1 rounded-lg font-mono font-semibold border ${
                        signSource.pageId === pg.id
                          ? 'border-[#287FF5] bg-[#287FF5] text-white'
                          : 'border-[#E8EDF4] bg-white text-[#172033]'
                      }`}
                    >
                      Hal {idx + 1}
                    </button>
                  ))}
                </div>
              )}
            </section>

            {signSource && (
              <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="font-display text-sm font-bold text-[#172033]">
                      2. Tempatkan Tanda Tangan
                    </h2>
                    <p className="text-xs text-[#7A8495]">
                      Geser tanda tangan langsung di atas pratinjau, lalu atur ukuran & kemiringan.
                    </p>
                  </div>
                  <PrimaryButton size="sm" onClick={() => setSigPadOpen(true)}>
                    <PenTool className="w-4 h-4" />
                    Buat / Pilih TTD
                  </PrimaryButton>
                </div>

                <div className="flex justify-center bg-[#F7F9FC] rounded-2xl border border-[#E8EDF4] p-3">
                  <div
                    ref={signStageRef}
                    className="relative inline-flex items-center justify-center select-none max-w-full"
                  >
                    <img
                      src={signSource.dataUrl}
                      alt={signSource.name}
                      draggable={false}
                      className="max-w-full max-h-[56vh] object-contain rounded-xl bg-white shadow-xs"
                    />
                    {placedSignatures.map((sig) => {
                      const active = sig.id === selectedSigId;
                      return (
                        <div
                          key={sig.id}
                          onPointerDown={handleWorkspaceSigPointerDown(sig)}
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelectedSigId(sig.id);
                          }}
                          style={{
                            left: `${sig.x * 100}%`,
                            top: `${sig.y * 100}%`,
                            width: `${sig.width * 100}%`,
                            transform: `translate(-50%, -50%) rotate(${sig.rotation}deg)`,
                            opacity: sig.opacity ?? 1,
                          }}
                          className={`absolute touch-none cursor-grab active:cursor-grabbing rounded-lg p-1 ${
                            active
                              ? 'ring-2 ring-[#287FF5] bg-[#287FF5]/5'
                              : 'ring-1 ring-dashed ring-[#287FF5]/60'
                          }`}
                        >
                          <img
                            src={sig.signatureDataUrl}
                            alt="Tanda tangan"
                            draggable={false}
                            className="w-full h-auto block pointer-events-none select-none"
                          />
                        </div>
                      );
                    })}
                  </div>
                </div>

                {placedSignatures.length > 0 && (() => {
                  const activeSig =
                    placedSignatures.find((s) => s.id === selectedSigId) ??
                    placedSignatures[placedSignatures.length - 1];
                  if (!activeSig) return null;
                  return (
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 rounded-2xl bg-[#F7F9FC] border border-[#E8EDF4] p-3.5 text-xs">
                      <label className="space-y-1">
                        <div className="flex justify-between">
                          <span className="text-[#7A8495] font-medium">Ukuran</span>
                          <span className="font-mono font-bold">
                            {Math.round(activeSig.width * 100)}%
                          </span>
                        </div>
                        <input
                          type="range"
                          min={0.1}
                          max={0.75}
                          step={0.01}
                          value={activeSig.width}
                          onChange={(e) => {
                            const val = Number(e.target.value);
                            setPlacedSignatures((prev) =>
                              prev.map((s) => (s.id === activeSig.id ? { ...s, width: val } : s))
                            );
                            setSignedResult(null);
                          }}
                          className="w-full accent-[#287FF5]"
                        />
                      </label>

                      <label className="space-y-1">
                        <div className="flex justify-between">
                          <span className="text-[#7A8495] font-medium">Rotasi</span>
                          <span className="font-mono font-bold">{activeSig.rotation}°</span>
                        </div>
                        <input
                          type="range"
                          min={-30}
                          max={30}
                          step={1}
                          value={activeSig.rotation}
                          onChange={(e) => {
                            const val = Number(e.target.value);
                            setPlacedSignatures((prev) =>
                              prev.map((s) => (s.id === activeSig.id ? { ...s, rotation: val } : s))
                            );
                            setSignedResult(null);
                          }}
                          className="w-full accent-[#287FF5]"
                        />
                      </label>

                      <div className="flex items-end justify-end">
                        <button
                          type="button"
                          onClick={() => {
                            setPlacedSignatures((prev) =>
                              prev.filter((s) => s.id !== activeSig.id)
                            );
                            setSignedResult(null);
                          }}
                          className="inline-flex items-center gap-1.5 rounded-xl border border-[#EB6464]/30 bg-white hover:bg-[#FFF1F1] px-3 py-2 text-xs font-semibold text-[#EB6464]"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          Hapus TTD Ini
                        </button>
                      </div>
                    </div>
                  );
                })()}

                <PrimaryButton
                  loading={busy}
                  disabled={placedSignatures.length === 0}
                  onClick={() => void handleRenderSignedDocument()}
                >
                  <Check className="w-4 h-4" />
                  Terapkan TTD & Siapkan Ekspor
                </PrimaryButton>
              </section>
            )}

            {signedResult && (
              <section className="rounded-3xl bg-[#EAF8F1] border border-[#38B87C]/30 p-5 space-y-4">
                <div className="flex items-start gap-3">
                  <CheckCircle2 className="w-5 h-5 text-[#38B87C] shrink-0 mt-0.5" />
                  <div>
                    <h3 className="font-display text-sm font-bold text-[#172033]">
                      Dokumen Bertanda Tangan Siap!
                    </h3>
                    <p className="text-xs text-[#3A5A4A]">
                      Pilih simpan sebagai PDF, gambar JPG, bagikan, atau perbarui arsip VISCANER.
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap gap-2.5">
                  <PrimaryButton
                    size="sm"
                    onClick={() =>
                      void handleSaveOutput(signedResult.pdfBlob, signedResult.pdfFileName)
                    }
                  >
                    <Download className="w-4 h-4" />
                    Simpan PDF
                  </PrimaryButton>
                  <SecondaryButton
                    size="sm"
                    onClick={() =>
                      void handleSaveOutput(signedResult.jpgBlob, signedResult.jpgFileName)
                    }
                  >
                    <ImageIcon className="w-4 h-4 text-[#287FF5]" />
                    Simpan JPG
                  </SecondaryButton>
                  <SecondaryButton
                    size="sm"
                    onClick={() =>
                      void handleShareOutput(
                        signedResult.pdfBlob,
                        signedResult.pdfFileName,
                        'Dokumen Bertanda Tangan'
                      )
                    }
                  >
                    <Share2 className="w-4 h-4 text-[#287FF5]" />
                    Bagikan PDF
                  </SecondaryButton>
                  {signSource?.docRef && signSource.pageId && (
                    <SecondaryButton
                      size="sm"
                      disabled={busy}
                      onClick={() => void handleSaveSignedBackToArchive()}
                    >
                      <Save className="w-4 h-4 text-[#38B87C]" />
                      Simpan ke Arsip
                    </SecondaryButton>
                  )}
                </div>
              </section>
            )}
          </>
        )}
      </main>

      <SignaturePadModal
        open={sigPadOpen}
        onClose={() => setSigPadOpen(false)}
        onSelectSignature={(dataUrl) => handleAddWorkspaceSignature(dataUrl)}
        onToast={onToast}
      />
    </div>
  );
};
