import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  BookOpen,
  Camera,
  Check,
  CheckCircle2,
  Copy,
  CreditCard,
  Download,
  Eraser,
  ExternalLink,
  FileSpreadsheet,
  FileText,
  FileType2,
  Image as ImageIcon,
  Images,
  Languages,
  Loader2,
  Plus,
  QrCode,
  RotateCcw,
  Save,
  Share2,
  Sparkles,
  Stamp,
  Trash2,
  Upload,
  UserSquare2,
  X,
} from 'lucide-react';
import {
  createThumbnailDataUrl,
  loadImageElement,
  processUploadedImageFile,
} from '../services/cameraService';
import { generateId } from '../services/dbService';
import {
  collectDocumentTables,
  getActiveDocumentOcrText,
} from '../services/documentIntelligenceService';
import { exportTextAsDocx } from '../services/docxService';
import {
  EXPORT_RESOLUTION_PRESETS,
  JPG_QUALITY_PRESETS,
  renderLongImageChunksToJpegBlobs,
  saveLongImageArtifacts,
  saveMultiPageJpgs,
  type ExportResolutionPreset,
  type JpgQualityPreset,
} from '../services/longImageService';
import {
  isNativeAndroid,
  pickNativeAndroidGalleryImages,
  saveBlobToDevice,
  shareBlobViaNativeSheet,
} from '../services/nativeBridge';
import { ocrService } from '../services/ocrService';
import {
  exportTextAsTxt,
  imagesToPdfBlob,
  sanitizeFileName,
} from '../services/pdfService';
import {
  PASSPORT_BG_COLORS,
  PASSPORT_SIZE_SPECS,
  composeIdCardA4Sheet,
  decodeQrFromImageData,
  decodeQrFromImageDataUrl,
  formatIndonesianTimestamp,
  parseSafeQrUrl,
  renderPassportPhoto,
  renderWatermarkOnImage,
  sampleLocalPaperColor,
  splitBookSpreadDataUrl,
  type IdCardLayoutMode,
  type PassportBgPreset,
  type PassportSizePreset,
  type WatermarkPattern,
} from '../services/proToolsService';
import { exportTableAsCsv, exportTableAsXlsx } from '../services/xlsxService';
import {
  DEFAULT_ADJUSTMENTS,
  FULL_FRAME_CORNERS,
  type DocumentPage,
  type ScannedDocument,
  type ToolWorkspaceId,
} from '../types/document';
import { PrimaryButton, SecondaryButton } from './ui/DesignPrimitives';

export const PRO_TOOL_IDS = new Set<ToolWorkspaceId>([
  'id-card-scan',
  'book-split',
  'passport-photo',
  'scan-to-excel',
  'ai-translate',
  'pdf-to-image',
  'watermark-tool',
  'smart-eraser',
  'qr-scanner',
]);

export function isProToolWorkspace(id: ToolWorkspaceId): boolean {
  return PRO_TOOL_IDS.has(id);
}

interface ProToolWorkspacesProps {
  toolId: ToolWorkspaceId;
  imageDocs: ScannedDocument[];
  onUpdateDocument: (doc: ScannedDocument) => Promise<void>;
  onCreateDocument?: (doc: ScannedDocument) => Promise<void>;
  onToast: (message: string, tone?: 'info' | 'success' | 'error') => void;
}

const TRANSLATE_LANGUAGES = [
  'Bahasa Indonesia',
  'English',
  'Bahasa Melayu',
  'العربية (Arabic)',
  '中文 (Mandarin)',
  '日本語 (Japanese)',
  '한국어 (Korean)',
  'Français (French)',
  'Deutsch (German)',
  'Español (Spanish)',
];

async function dataUrlToBlob(dataUrl: string): Promise<Blob> {
  const res = await fetch(dataUrl);
  return res.blob();
}

async function exportImagesAsPdfBlob(
  items: { dataUrl: string; width: number; height: number }[],
  baseName: string,
  marginMode: 'none' | 'compact' = 'compact'
): Promise<{ blob: Blob; fileName: string }> {
  const fileName = sanitizeFileName(baseName, 'pdf');
  const res = await imagesToPdfBlob(
    items.map((it, idx) => ({
      id: `pro_img_${idx}_${Date.now()}`,
      dataUrl: it.dataUrl,
      width: it.width,
      height: it.height,
    })),
    {
      fileName,
      pageSize: 'a4',
      orientation: 'portrait',
      quality: 0.92,
      qualityPreset: 'high',
      marginMode,
    }
  );
  return { blob: res.blob, fileName: res.fileName };
}

async function buildArchiveDocumentFromPages(
  name: string,
  category: string,
  items: { dataUrl: string; width: number; height: number }[]
): Promise<ScannedDocument> {
  const now = Date.now();
  const pages: DocumentPage[] = [];
  let estimatedBytes = 0;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const thumb = await createThumbnailDataUrl(it.dataUrl);
    estimatedBytes += Math.round((it.dataUrl.length * 3) / 4);
    pages.push({
      id: generateId('pg'),
      order: i,
      originalImage: it.dataUrl,
      processedImage: it.dataUrl,
      thumbnailImage: thumb,
      width: it.width,
      height: it.height,
      settings: {
        corners: { ...FULL_FRAME_CORNERS },
        applyPerspective: false,
        rotation: 0,
        fineRotation: 0,
        flipHorizontal: false,
        filter: 'original',
        adjustments: { ...DEFAULT_ADJUSTMENTS },
      },
      createdAt: now,
      updatedAt: now,
    });
  }
  return {
    id: generateId('doc'),
    name,
    category,
    tags: [category.toLowerCase()],
    folderId: null,
    isFavorite: false,
    isTrashed: false,
    pageCount: pages.length,
    fileSizeBytes: estimatedBytes,
    pages,
    ocrStatus: 'Not Run',
    ocrText: '',
    pdfMetadata: {
      pageSize: 'a4',
      orientation: 'portrait',
      quality: 0.92,
      qualityPreset: 'high',
      marginMode: 'compact',
    },
    createdAt: now,
    updatedAt: now,
  };
}

export const ProToolWorkspaces: React.FC<ProToolWorkspacesProps> = ({
  toolId,
  imageDocs,
  onUpdateDocument,
  onCreateDocument,
  onToast,
}) => {
  const [busy, setBusy] = useState(false);

  // Shared helper to pick a single image from Android Photo Picker or file input
  const pickSingleImageDataUrl = useCallback(
    async (fallbackInput: HTMLInputElement | null): Promise<{ dataUrl: string; name: string } | null> => {
      if (isNativeAndroid()) {
        const picked = await pickNativeAndroidGalleryImages(false);
        if (picked.status === 'ok' && picked.dataUrls.length > 0) {
          return { dataUrl: picked.dataUrls[0], name: 'foto-galeri.jpg' };
        }
        if (picked.status === 'cancelled') return null;
      }
      fallbackInput?.click();
      return null;
    },
    []
  );

  // =========================================================================
  // 1. ID CARD SCANNER (KTP / SIM / PASPOR 2 SISI -> A4)
  // =========================================================================
  const idFrontInputRef = useRef<HTMLInputElement | null>(null);
  const idBackInputRef = useRef<HTMLInputElement | null>(null);
  const [idFront, setIdFront] = useState<string | null>(null);
  const [idBack, setIdBack] = useState<string | null>(null);
  const [idLayout, setIdLayout] = useState<IdCardLayoutMode>('stacked-a4');
  const [idCutGuides, setIdCutGuides] = useState(true);
  const [idTitle, setIdTitle] = useState('Salinan Kartu Identitas');
  const [idResult, setIdResult] = useState<{ dataUrl: string; width: number; height: number } | null>(null);

  const handleComposeIdCard = async () => {
    if (!idFront) {
      onToast('Unggah atau pilih foto sisi depan kartu terlebih dahulu.', 'error');
      return;
    }
    setBusy(true);
    try {
      const composed = await composeIdCardA4Sheet(idFront, idBack, {
        layout: idLayout,
        includeCutGuides: idCutGuides,
        includeHeaderLabel: Boolean(idTitle.trim()),
        titleLabel: idTitle,
      });
      setIdResult(composed);
      onToast('Halaman A4 Kartu ID berhasil disusun.', 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal menyusun halaman Kartu ID.', 'error');
    } finally {
      setBusy(false);
    }
  };

  // =========================================================================
  // 2. BOOK DUAL-PAGE SPLITTER
  // =========================================================================
  const bookInputRef = useRef<HTMLInputElement | null>(null);
  const [bookSpread, setBookSpread] = useState<string | null>(null);
  const [bookSplitRatio, setBookSplitRatio] = useState(0.5);
  const [bookSpineTrim, setBookSpineTrim] = useState(0.015);
  const [bookResult, setBookResult] = useState<{
    left: { dataUrl: string; width: number; height: number };
    right: { dataUrl: string; width: number; height: number };
  } | null>(null);

  const handleSplitBook = async () => {
    if (!bookSpread) {
      onToast('Pilih foto 2 halaman buku terlebih dahulu.', 'error');
      return;
    }
    setBusy(true);
    try {
      const split = await splitBookSpreadDataUrl(bookSpread, {
        splitRatio: bookSplitRatio,
        spineTrimRatio: bookSpineTrim,
      });
      setBookResult(split);
      onToast('Foto buku berhasil dibelah menjadi 2 halaman terpisah.', 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal membelah halaman buku.', 'error');
    } finally {
      setBusy(false);
    }
  };

  // =========================================================================
  // 3. PASSPORT PHOTO STUDIO
  // =========================================================================
  const passportInputRef = useRef<HTMLInputElement | null>(null);
  const [passportSrc, setPassportSrc] = useState<string | null>(null);
  const [passportSize, setPassportSize] = useState<PassportSizePreset>('3x4');
  const [passportBg, setPassportBg] = useState<PassportBgPreset>('red');
  const [passportZoom, setPassportZoom] = useState(1.08);
  const [passportOffsetY, setPassportOffsetY] = useState(-0.04);
  const [passportResult, setPassportResult] = useState<{
    singleDataUrl: string;
    sheetDataUrl: string;
    width: number;
    height: number;
    copiesOnSheet: number;
  } | null>(null);

  const handleRenderPassport = async () => {
    if (!passportSrc) {
      onToast('Pilih foto potret terlebih dahulu.', 'error');
      return;
    }
    setBusy(true);
    try {
      const rendered = await renderPassportPhoto(passportSrc, {
        size: passportSize,
        background: passportBg,
        zoom: passportZoom,
        offsetY: passportOffsetY,
      });
      setPassportResult(rendered);
      onToast(`Pas foto ${PASSPORT_SIZE_SPECS[passportSize].label} & lembar 4R siap diunduh.`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal memproses pas foto.', 'error');
    } finally {
      setBusy(false);
    }
  };

  // =========================================================================
  // 4. SCAN TO EXCEL (.XLSX / .CSV)
  // =========================================================================
  const excelInputRef = useRef<HTMLInputElement | null>(null);
  const [excelSrc, setExcelSrc] = useState<string | null>(null);
  const [excelSheetName, setExcelSheetName] = useState('Tabel VISCANER');
  const [excelHeaders, setExcelHeaders] = useState<string[]>([]);
  const [excelRows, setExcelRows] = useState<string[][]>([]);
  const [excelNotes, setExcelNotes] = useState('');
  const [excelAiConsentOpen, setExcelAiConsentOpen] = useState(false);

  const handleExtractExcel = async () => {
    if (!excelSrc) {
      onToast('Pilih gambar tabel, nota, atau laporan terlebih dahulu.', 'error');
      return;
    }
    setExcelAiConsentOpen(false);
    setBusy(true);
    try {
      const res = await ocrService.extractTableForExcel(excelSrc);
      setExcelSheetName(res.sheetName || 'Tabel VISCANER');
      setExcelHeaders(res.headers.length > 0 ? res.headers : ['Item', 'Nilai']);
      setExcelRows(res.rows.length > 0 ? res.rows : [['', '']]);
      setExcelNotes(res.notes || '');
      onToast(`Berhasil mengekstrak ${res.rows.length} baris tabel siap ekspor Excel.`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal mengekstrak tabel ke Excel.', 'error');
    } finally {
      setBusy(false);
    }
  };

  // =========================================================================
  // 5. AI DOCUMENT TRANSLATOR
  // =========================================================================
  const translateInputRef = useRef<HTMLInputElement | null>(null);
  const [translateSrcImage, setTranslateSrcImage] = useState<string | null>(null);
  const [translateSrcText, setTranslateSrcText] = useState('');
  const [targetLang, setTargetLang] = useState('Bahasa Indonesia');
  const [translateResult, setTranslateResult] = useState<{
    sourceLanguage: string;
    targetLanguage: string;
    originalText: string;
    translatedText: string;
  } | null>(null);
  const [translateAiConsentOpen, setTranslateAiConsentOpen] = useState(false);

  const handleRunTranslate = async () => {
    if (!translateSrcImage && !translateSrcText.trim()) {
      onToast('Pilih halaman dokumen atau ketik/tempel teks terlebih dahulu.', 'error');
      return;
    }
    setTranslateAiConsentOpen(false);
    setBusy(true);
    try {
      const res = await ocrService.translateDocument({
        imageDataUrl: translateSrcImage || undefined,
        text: translateSrcText.trim() || undefined,
        targetLanguage: targetLang,
      });
      setTranslateResult(res);
      onToast(`Terjemahan ke ${res.targetLanguage} selesai.`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal menerjemahkan dokumen.', 'error');
    } finally {
      setBusy(false);
    }
  };

  // =========================================================================
  // 6. PDF / DOCUMENT TO IMAGE & LONG IMAGE
  // =========================================================================
  const [imgExportDocId, setImgExportDocId] = useState<string>(imageDocs[0]?.id || '');
  const [imgExportMode, setImgExportMode] = useState<'multi-jpg' | 'long-image'>('long-image');
  const [imgResPreset, setImgResPreset] = useState<ExportResolutionPreset>('hd');
  const [imgQualPreset, setImgQualPreset] = useState<JpgQualityPreset>('high');
  const [longImgPreview, setLongImgPreview] = useState<{ blob: Blob; url: string; fileName: string } | null>(null);

  useEffect(() => {
    return () => {
      if (longImgPreview?.url) URL.revokeObjectURL(longImgPreview.url);
    };
  }, [longImgPreview]);

  const handleExportDocImages = async () => {
    const doc = imageDocs.find((d) => d.id === imgExportDocId);
    if (!doc || doc.pages.length === 0) {
      onToast('Pilih dokumen dari arsip VISCANER terlebih dahulu.', 'error');
      return;
    }
    setBusy(true);
    try {
      const qual = JPG_QUALITY_PRESETS[imgQualPreset].quality;
      const maxWidth = EXPORT_RESOLUTION_PRESETS[imgResPreset].maxWidth;
      if (imgExportMode === 'multi-jpg') {
        const res = await saveMultiPageJpgs(doc.pages, doc.name, { quality: qual, maxWidth });
        onToast(`Berhasil menyimpan ${res.savedCount} gambar halaman JPG.`, 'success');
      } else {
        const { artifacts } = await renderLongImageChunksToJpegBlobs(doc.pages, doc.name, {
          quality: qual,
          targetWidth: maxWidth ?? 1600,
        });
        if (!artifacts.length) {
          throw new Error('Tidak ada gambar panjang yang dihasilkan.');
        }
        const primary = artifacts[0];
        if (longImgPreview?.url) URL.revokeObjectURL(longImgPreview.url);
        const url = URL.createObjectURL(primary.blob);
        setLongImgPreview({ blob: primary.blob, url, fileName: primary.fileName });
        await saveLongImageArtifacts(artifacts);
        onToast(
          artifacts.length > 1
            ? `Gambar Panjang berhasil dibuat (${artifacts.length} bagian) dan disimpan.`
            : 'Gambar Panjang berhasil dibuat dan disimpan.',
          'success'
        );
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal mengekspor gambar.', 'error');
    } finally {
      setBusy(false);
    }
  };

  // =========================================================================
  // 7. WATERMARK & TIMESTAMP STAMPER
  // =========================================================================
  const wmInputRef = useRef<HTMLInputElement | null>(null);
  const [wmSource, setWmSource] = useState<{
    dataUrl: string;
    name: string;
    docRef?: ScannedDocument;
    pageId?: string;
  } | null>(null);
  const [wmPattern, setWmPattern] = useState<WatermarkPattern>('diagonal-tile');
  const [wmText, setWmText] = useState('HANYA UNTUK VERIFIKASI');
  const [wmOpacity, setWmOpacity] = useState(0.24);
  const [wmScale, setWmScale] = useState(1.0);
  const [wmAngle, setWmAngle] = useState(-32);
  const [wmColor, setWmColor] = useState('#172033');
  const [wmPreview, setWmPreview] = useState<{ dataUrl: string; width: number; height: number } | null>(null);

  const handleApplyWatermark = async () => {
    if (!wmSource) {
      onToast('Pilih dokumen atau unggah gambar terlebih dahulu.', 'error');
      return;
    }
    setBusy(true);
    try {
      const out = await renderWatermarkOnImage(wmSource.dataUrl, {
        text: wmText,
        pattern: wmPattern,
        opacity: wmOpacity,
        fontSizeScale: wmScale,
        angleDeg: wmAngle,
        colorHex: wmColor,
      });
      setWmPreview(out);
      onToast('Watermark / stempel berhasil diterapkan.', 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal menerapkan watermark.', 'error');
    } finally {
      setBusy(false);
    }
  };

  // =========================================================================
  // 8. SMART ERASER (INTERACTIVE TOUCH/POINTER BRUSH)
  // =========================================================================
  const eraserInputRef = useRef<HTMLInputElement | null>(null);
  const eraserCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const eraserHistoryRef = useRef<ImageData[]>([]);
  const isDrawingRef = useRef(false);
  const activeColorRef = useRef<string>('#FFFFFF');
  const [eraserSource, setEraserSource] = useState<{
    dataUrl: string;
    name: string;
    docRef?: ScannedDocument;
    pageId?: string;
  } | null>(null);
  const [brushSize, setBrushSize] = useState(32);
  const [eraserMode, setEraserMode] = useState<'smart-paper' | 'pure-white'>('smart-paper');
  const [undoDepth, setUndoDepth] = useState(0);

  useEffect(() => {
    if (toolId !== 'smart-eraser' || !eraserSource || !eraserCanvasRef.current) return;
    let cancelled = false;
    void (async () => {
      try {
        const img = await loadImageElement(eraserSource.dataUrl);
        if (cancelled || !eraserCanvasRef.current) return;
        const maxDim = 1400;
        const scale = Math.min(1, maxDim / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
        const w = Math.max(1, Math.round((img.naturalWidth || img.width) * scale));
        const h = Math.max(1, Math.round((img.naturalHeight || img.height) * scale));
        const canvas = eraserCanvasRef.current;
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) return;
        ctx.drawImage(img, 0, 0, w, h);
        eraserHistoryRef.current = [ctx.getImageData(0, 0, w, h)];
        setUndoDepth(0);
      } catch {
        onToast('Gagal memuat gambar ke kanvas Hapus Cerdas.', 'error');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [toolId, eraserSource, onToast]);

  const getCanvasPoint = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = eraserCanvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / Math.max(1, rect.width)) * canvas.width,
      y: ((e.clientY - rect.top) / Math.max(1, rect.height)) * canvas.height,
    };
  };

  const handleEraserPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = eraserCanvasRef.current;
    const ctx = canvas?.getContext('2d', { willReadFrequently: true });
    if (!canvas || !ctx) return;
    canvas.setPointerCapture(e.pointerId);
    isDrawingRef.current = true;

    const pt = getCanvasPoint(e);
    const scaledRadius = Math.max(6, (brushSize / Math.max(1, canvas.getBoundingClientRect().width)) * canvas.width * 0.5);
    activeColorRef.current =
      eraserMode === 'smart-paper'
        ? sampleLocalPaperColor(ctx, pt.x, pt.y, scaledRadius)
        : '#FFFFFF';

    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = scaledRadius * 2;
    ctx.strokeStyle = activeColorRef.current;
    ctx.fillStyle = activeColorRef.current;
    ctx.beginPath();
    ctx.arc(pt.x, pt.y, scaledRadius, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(pt.x, pt.y);
    ctx.restore();
  };

  const handleEraserPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!isDrawingRef.current) return;
    const canvas = eraserCanvasRef.current;
    const ctx = canvas?.getContext('2d', { willReadFrequently: true });
    if (!canvas || !ctx) return;
    const pt = getCanvasPoint(e);
    const scaledRadius = Math.max(6, (brushSize / Math.max(1, canvas.getBoundingClientRect().width)) * canvas.width * 0.5);
    ctx.save();
    ctx.fillStyle = activeColorRef.current;
    ctx.beginPath();
    ctx.arc(pt.x, pt.y, scaledRadius, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  };

  const handleEraserPointerUp = () => {
    if (!isDrawingRef.current) return;
    isDrawingRef.current = false;
    const canvas = eraserCanvasRef.current;
    const ctx = canvas?.getContext('2d', { willReadFrequently: true });
    if (!canvas || !ctx) return;
    const snap = ctx.getImageData(0, 0, canvas.width, canvas.height);
    eraserHistoryRef.current = [...eraserHistoryRef.current.slice(-14), snap];
    setUndoDepth(eraserHistoryRef.current.length - 1);
  };

  const handleEraserUndo = () => {
    const canvas = eraserCanvasRef.current;
    const ctx = canvas?.getContext('2d', { willReadFrequently: true });
    if (!canvas || !ctx || eraserHistoryRef.current.length <= 1) return;
    eraserHistoryRef.current.pop();
    const prev = eraserHistoryRef.current[eraserHistoryRef.current.length - 1];
    ctx.putImageData(prev, 0, 0);
    setUndoDepth(eraserHistoryRef.current.length - 1);
  };

  const handleEraserReset = () => {
    const canvas = eraserCanvasRef.current;
    const ctx = canvas?.getContext('2d', { willReadFrequently: true });
    if (!canvas || !ctx || eraserHistoryRef.current.length === 0) return;
    const initial = eraserHistoryRef.current[0];
    eraserHistoryRef.current = [initial];
    ctx.putImageData(initial, 0, 0);
    setUndoDepth(0);
  };

  // =========================================================================
  // 9. QR CODE SCANNER (LIVE CAMERA + PHOTO UPLOAD)
  // =========================================================================
  const qrInputRef = useRef<HTMLInputElement | null>(null);
  const qrVideoRef = useRef<HTMLVideoElement | null>(null);
  const qrStreamRef = useRef<MediaStream | null>(null);
  const qrTimerRef = useRef<number | null>(null);
  const [qrCameraActive, setQrCameraActive] = useState(false);
  const [qrDecoded, setQrDecoded] = useState<string | null>(null);
  const [qrHistory, setQrHistory] = useState<string[]>([]);

  const stopQrCamera = useCallback(() => {
    if (qrTimerRef.current) {
      window.clearInterval(qrTimerRef.current);
      qrTimerRef.current = null;
    }
    if (qrStreamRef.current) {
      qrStreamRef.current.getTracks().forEach((t) => t.stop());
      qrStreamRef.current = null;
    }
    setQrCameraActive(false);
  }, []);

  useEffect(() => {
    return () => stopQrCamera();
  }, [stopQrCamera]);

  const startQrCamera = async () => {
    if (!navigator.mediaDevices?.getUserMedia) {
      onToast('Kamera browser tidak tersedia. Gunakan tombol Pindai dari Foto.', 'error');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
      qrStreamRef.current = stream;
      setQrCameraActive(true);
      window.setTimeout(() => {
        if (qrVideoRef.current) {
          qrVideoRef.current.srcObject = stream;
          void qrVideoRef.current.play();
        }
      }, 60);

      const scanCanvas = document.createElement('canvas');
      qrTimerRef.current = window.setInterval(() => {
        const video = qrVideoRef.current;
        if (!video || video.readyState < 2 || !video.videoWidth) return;
        const scale = Math.min(1, 640 / video.videoWidth);
        scanCanvas.width = Math.round(video.videoWidth * scale);
        scanCanvas.height = Math.round(video.videoHeight * scale);
        const ctx = scanCanvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) return;
        ctx.drawImage(video, 0, 0, scanCanvas.width, scanCanvas.height);
        const frame = ctx.getImageData(0, 0, scanCanvas.width, scanCanvas.height);
        const decoded = decodeQrFromImageData(frame.data, scanCanvas.width, scanCanvas.height);
        if (decoded) {
          setQrDecoded(decoded);
          setQrHistory((prev) => (prev[0] === decoded ? prev : [decoded, ...prev.slice(0, 9)]));
          stopQrCamera();
          onToast('Kode QR berhasil dipindai.', 'success');
        }
      }, 220);
    } catch {
      onToast('Izin kamera ditolak atau kamera sedang dipakai. Gunakan Pindai dari Foto.', 'error');
      stopQrCamera();
    }
  };

  // =========================================================================
  // SHARED ARCHIVE PAGE PICKER STRIP
  // =========================================================================
  const renderArchivePicker = (
    onPick: (dataUrl: string, name: string, doc: ScannedDocument, page: DocumentPage) => void,
    label = 'Atau pilih dari dokumen tersimpan VISCANER:'
  ) => {
    if (imageDocs.length === 0) return null;
    return (
      <div className="space-y-2 pt-2 border-t border-[#E8EDF4]">
        <p className="text-xs font-medium text-[#7A8495]">{label}</p>
        <div className="flex gap-2.5 overflow-x-auto pb-1 no-scrollbar">
          {imageDocs.slice(0, 12).map((doc) => {
            const firstPage = doc.pages[0];
            if (!firstPage) return null;
            return (
              <button
                key={doc.id}
                type="button"
                onClick={() => onPick(firstPage.processedImage, doc.name, doc, firstPage)}
                className="btn-press shrink-0 w-24 rounded-2xl border border-[#E8EDF4] bg-[#F7F9FC] hover:border-[#287FF5] p-1.5 text-left transition-colors"
              >
                <img
                  src={firstPage.thumbnailImage || firstPage.processedImage}
                  alt={doc.name}
                  className="w-full h-24 object-cover rounded-xl bg-white"
                />
                <p className="mt-1.5 text-[11px] font-medium text-[#172033] truncate">{doc.name}</p>
              </button>
            );
          })}
        </div>
      </div>
    );
  };

  const handleSavePagesToArchive = async (
    name: string,
    category: string,
    items: { dataUrl: string; width: number; height: number }[]
  ) => {
    if (!onCreateDocument) {
      onToast('Penyimpanan langsung ke arsip tidak aktif pada mode ini.', 'info');
      return;
    }
    setBusy(true);
    try {
      const newDoc = await buildArchiveDocumentFromPages(name, category, items);
      await onCreateDocument(newDoc);
      onToast(`"${name}" disimpan ke arsip VISCANER.`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal menyimpan ke arsip.', 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleUpdateArchivePage = async (
    docRef: ScannedDocument,
    pageId: string,
    newDataUrl: string,
    newWidth: number,
    newHeight: number
  ) => {
    setBusy(true);
    try {
      const thumb = await createThumbnailDataUrl(newDataUrl);
      const updatedPages = docRef.pages.map((p) =>
        p.id === pageId
          ? { ...p, processedImage: newDataUrl, thumbnailImage: thumb, width: newWidth, height: newHeight, updatedAt: Date.now() }
          : p
      );
      await onUpdateDocument({ ...docRef, pages: updatedPages, updatedAt: Date.now() });
      onToast('Halaman dokumen pada arsip VISCANER berhasil diperbarui.', 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal memperbarui arsip.', 'error');
    } finally {
      setBusy(false);
    }
  };

  // =========================================================================
  // RENDER ACTIVE PRO WORKSPACE
  // =========================================================================

  if (toolId === 'id-card-scan') {
    return (
      <div className="space-y-5">
        <input
          ref={idFrontInputRef}
          type="file"
          accept="image/*"
          onChange={async (e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (!file) return;
            const p = await processUploadedImageFile(file);
            setIdFront(p.dataUrl);
            setIdResult(null);
          }}
          className="sr-only"
        />
        <input
          ref={idBackInputRef}
          type="file"
          accept="image/*"
          onChange={async (e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (!file) return;
            const p = await processUploadedImageFile(file);
            setIdBack(p.dataUrl);
            setIdResult(null);
          }}
          className="sr-only"
        />

        <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="rounded-2xl border border-dashed border-[#CBD5E1] bg-[#F7F9FC] p-4 space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-[#172033]">1. Sisi Depan (Wajib)</span>
                {idFront && (
                  <button
                    type="button"
                    onClick={() => {
                      setIdFront(null);
                      setIdResult(null);
                    }}
                    className="text-xs text-[#EB6464] hover:underline"
                  >
                    Hapus
                  </button>
                )}
              </div>
              {idFront ? (
                <img src={idFront} alt="Sisi depan kartu ID" className="w-full h-40 object-contain rounded-xl bg-white" />
              ) : (
                <div className="h-40 rounded-xl bg-white flex flex-col items-center justify-center text-[#7A8495] gap-2">
                  <CreditCard className="w-8 h-8 opacity-50" />
                  <span className="text-xs">Foto bagian depan KTP / SIM</span>
                </div>
              )}
              <SecondaryButton
                size="sm"
                fullWidth
                onClick={async () => {
                  const res = await pickSingleImageDataUrl(idFrontInputRef.current);
                  if (res) {
                    setIdFront(res.dataUrl);
                    setIdResult(null);
                  }
                }}
              >
                <Upload className="w-4 h-4 text-[#287FF5]" />
                {idFront ? 'Ganti Sisi Depan' : 'Pilih Foto Depan'}
              </SecondaryButton>
            </div>

            <div className="rounded-2xl border border-dashed border-[#CBD5E1] bg-[#F7F9FC] p-4 space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-[#172033]">2. Sisi Belakang (Opsional)</span>
                {idBack && (
                  <button
                    type="button"
                    onClick={() => {
                      setIdBack(null);
                      setIdResult(null);
                    }}
                    className="text-xs text-[#EB6464] hover:underline"
                  >
                    Hapus
                  </button>
                )}
              </div>
              {idBack ? (
                <img src={idBack} alt="Sisi belakang kartu ID" className="w-full h-40 object-contain rounded-xl bg-white" />
              ) : (
                <div className="h-40 rounded-xl bg-white flex flex-col items-center justify-center text-[#7A8495] gap-2">
                  <CreditCard className="w-8 h-8 opacity-50" />
                  <span className="text-xs">Foto bagian belakang kartu</span>
                </div>
              )}
              <SecondaryButton
                size="sm"
                fullWidth
                onClick={async () => {
                  const res = await pickSingleImageDataUrl(idBackInputRef.current);
                  if (res) {
                    setIdBack(res.dataUrl);
                    setIdResult(null);
                  }
                }}
              >
                <Upload className="w-4 h-4 text-[#287FF5]" />
                {idBack ? 'Ganti Sisi Belakang' : 'Pilih Foto Belakang'}
              </SecondaryButton>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-2">
            <label className="text-xs space-y-1.5">
              <span className="font-semibold text-[#172033]">Tata Letak A4</span>
              <select
                value={idLayout}
                onChange={(e) => {
                  setIdLayout(e.target.value as IdCardLayoutMode);
                  setIdResult(null);
                }}
                className="w-full rounded-xl border border-[#E8EDF4] bg-[#F7F9FC] px-3 py-2.5 text-xs text-[#172033]"
              >
                <option value="stacked-a4">Atas & Bawah (Vertikal)</option>
                <option value="side-by-side-a4">Kiri & Kanan (Berdampingan)</option>
              </select>
            </label>
            <label className="text-xs space-y-1.5">
              <span className="font-semibold text-[#172033]">Judul Lembar (Opsional)</span>
              <input
                type="text"
                value={idTitle}
                onChange={(e) => setIdTitle(e.target.value)}
                placeholder="Mis. Salinan KTP"
                className="w-full rounded-xl border border-[#E8EDF4] bg-[#F7F9FC] px-3 py-2.5 text-xs text-[#172033]"
              />
            </label>
            <label className="flex items-center gap-2.5 text-xs font-medium text-[#172033] pt-5 cursor-pointer">
              <input
                type="checkbox"
                checked={idCutGuides}
                onChange={(e) => setIdCutGuides(e.target.checked)}
                className="accent-[#287FF5] w-4 h-4"
              />
              Tampilkan garis potong rapi
            </label>
          </div>

          <PrimaryButton loading={busy} disabled={!idFront} onClick={() => void handleComposeIdCard()}>
            <CreditCard className="w-4 h-4" />
            Susun Halaman A4 Kartu ID
          </PrimaryButton>
        </section>

        {idResult && (
          <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 space-y-4">
            <h3 className="font-display text-sm font-bold text-[#172033]">Pratinjau Lembar A4 Siap Cetak</h3>
            <div className="rounded-2xl bg-[#F7F9FC] border border-[#E8EDF4] p-3 flex justify-center">
              <img src={idResult.dataUrl} alt="Hasil Kartu ID A4" className="max-h-[420px] rounded-xl shadow-soft object-contain bg-white" />
            </div>
            <div className="flex flex-wrap gap-2.5">
              <PrimaryButton
                size="sm"
                loading={busy}
                onClick={async () => {
                  const { blob, fileName } = await exportImagesAsPdfBlob(
                    [idResult],
                    `${idTitle || 'Kartu_ID'}_A4`,
                    'none'
                  );
                  await saveBlobToDevice(blob, fileName);
                  onToast('PDF A4 Kartu ID berhasil disimpan.', 'success');
                }}
              >
                <Download className="w-4 h-4" />
                Simpan PDF A4
              </PrimaryButton>
              <SecondaryButton
                size="sm"
                onClick={async () => {
                  const blob = await dataUrlToBlob(idResult.dataUrl);
                  await saveBlobToDevice(blob, sanitizeFileName(`${idTitle || 'Kartu_ID'}_A4`, 'jpg'));
                  onToast('Gambar JPG Kartu ID berhasil disimpan.', 'success');
                }}
              >
                <ImageIcon className="w-4 h-4 text-[#287FF5]" />
                Simpan JPG
              </SecondaryButton>
              {onCreateDocument && (
                <SecondaryButton
                  size="sm"
                  disabled={busy}
                  onClick={() => void handleSavePagesToArchive(idTitle || 'Kartu ID A4', 'Identitas', [idResult])}
                >
                  <Save className="w-4 h-4 text-[#38B87C]" />
                  Simpan ke Arsip
                </SecondaryButton>
              )}
              <SecondaryButton
                size="sm"
                onClick={async () => {
                  const { blob, fileName } = await exportImagesAsPdfBlob(
                    [idResult],
                    `${idTitle || 'Kartu_ID'}_A4`,
                    'none'
                  );
                  await shareBlobViaNativeSheet(blob, fileName, 'Kartu ID A4', 'Salinan Kartu ID VISCANER');
                }}
              >
                <Share2 className="w-4 h-4 text-[#287FF5]" />
                Bagikan
              </SecondaryButton>
            </div>
          </section>
        )}
      </div>
    );
  }

  if (toolId === 'book-split') {
    return (
      <div className="space-y-5">
        <input
          ref={bookInputRef}
          type="file"
          accept="image/*"
          onChange={async (e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (!file) return;
            const p = await processUploadedImageFile(file);
            setBookSpread(p.dataUrl);
            setBookResult(null);
          }}
          className="sr-only"
        />

        <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="font-display text-sm font-bold text-[#172033]">Pilih Foto 2 Halaman Buku Terbuka</h2>
              <p className="text-xs text-[#7A8495]">Geser garis punggung tengah untuk membelah halaman kiri & kanan secara presisi.</p>
            </div>
            <SecondaryButton
              size="sm"
              onClick={async () => {
                const res = await pickSingleImageDataUrl(bookInputRef.current);
                if (res) {
                  setBookSpread(res.dataUrl);
                  setBookResult(null);
                }
              }}
            >
              <Upload className="w-4 h-4 text-[#287FF5]" />
              Pilih Foto Buku
            </SecondaryButton>
          </div>

          {renderArchivePicker((dataUrl) => {
            setBookSpread(dataUrl);
            setBookResult(null);
          })}

          {bookSpread && (
            <div className="space-y-4 pt-2">
              <div className="relative rounded-2xl overflow-hidden border border-[#E8EDF4] bg-[#0F172A] max-h-[380px] flex justify-center">
                <div className="relative inline-block">
                  <img src={bookSpread} alt="Foto buku 2 halaman" className="max-h-[380px] object-contain block" />
                  <div
                    style={{ left: `${bookSplitRatio * 100}%` }}
                    className="absolute top-0 bottom-0 w-0.5 bg-[#287FF5] shadow-[0_0_0_2px_rgba(40,127,245,0.35)] pointer-events-none"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <label className="text-xs space-y-1.5">
                  <span className="flex justify-between font-medium text-[#172033]">
                    <span>Posisi Garis Punggung</span>
                    <span className="font-mono tabular-nums">{Math.round(bookSplitRatio * 100)}%</span>
                  </span>
                  <input
                    type="range"
                    min={0.35}
                    max={0.65}
                    step={0.01}
                    value={bookSplitRatio}
                    onChange={(e) => setBookSplitRatio(Number(e.target.value))}
                    className="w-full accent-[#287FF5]"
                  />
                </label>
                <label className="text-xs space-y-1.5">
                  <span className="flex justify-between font-medium text-[#172033]">
                    <span>Potong Bayangan Lipatan Tengah</span>
                    <span className="font-mono tabular-nums">{Math.round(bookSpineTrim * 100)}%</span>
                  </span>
                  <input
                    type="range"
                    min={0}
                    max={0.06}
                    step={0.005}
                    value={bookSpineTrim}
                    onChange={(e) => setBookSpineTrim(Number(e.target.value))}
                    className="w-full accent-[#287FF5]"
                  />
                </label>
              </div>

              <PrimaryButton loading={busy} onClick={() => void handleSplitBook()}>
                <BookOpen className="w-4 h-4" />
                Belah Jadi 2 Halaman Terpisah
              </PrimaryButton>
            </div>
          )}
        </section>

        {bookResult && (
          <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 space-y-4">
            <h3 className="font-display text-sm font-bold text-[#172033]">Hasil Belah Halaman Kiri & Kanan</h3>
            <div className="grid grid-cols-2 gap-3">
              <div className="rounded-2xl bg-[#F7F9FC] border border-[#E8EDF4] p-2.5 space-y-1.5">
                <p className="text-[11px] font-semibold text-[#7A8495]">Halaman 1 (Kiri)</p>
                <img src={bookResult.left.dataUrl} alt="Halaman kiri buku" className="w-full max-h-64 object-contain rounded-xl bg-white" />
              </div>
              <div className="rounded-2xl bg-[#F7F9FC] border border-[#E8EDF4] p-2.5 space-y-1.5">
                <p className="text-[11px] font-semibold text-[#7A8495]">Halaman 2 (Kanan)</p>
                <img src={bookResult.right.dataUrl} alt="Halaman kanan buku" className="w-full max-h-64 object-contain rounded-xl bg-white" />
              </div>
            </div>
            <div className="flex flex-wrap gap-2.5">
              <PrimaryButton
                size="sm"
                onClick={async () => {
                  const { blob, fileName } = await exportImagesAsPdfBlob(
                    [bookResult.left, bookResult.right],
                    `VISCANER_Buku_${Date.now().toString().slice(-4)}`
                  );
                  await saveBlobToDevice(blob, fileName);
                  onToast('PDF 2 halaman buku berhasil disimpan.', 'success');
                }}
              >
                <Download className="w-4 h-4" />
                Simpan PDF (2 Hal)
              </PrimaryButton>
              {onCreateDocument && (
                <SecondaryButton
                  size="sm"
                  disabled={busy}
                  onClick={() =>
                    void handleSavePagesToArchive(`Scan Buku ${new Date().toLocaleDateString('id-ID')}`, 'Buku', [
                      bookResult.left,
                      bookResult.right,
                    ])
                  }
                >
                  <Save className="w-4 h-4 text-[#38B87C]" />
                  Simpan ke Arsip (2 Hal)
                </SecondaryButton>
              )}
            </div>
          </section>
        )}
      </div>
    );
  }

  if (toolId === 'passport-photo') {
    return (
      <div className="space-y-5">
        <input
          ref={passportInputRef}
          type="file"
          accept="image/*"
          onChange={async (e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (!file) return;
            const p = await processUploadedImageFile(file);
            setPassportSrc(p.dataUrl);
            setPassportResult(null);
          }}
          className="sr-only"
        />

        <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="font-display text-sm font-bold text-[#172033]">Studio Pas Foto Resmi</h2>
              <p className="text-xs text-[#7A8495]">Pilih foto potret dengan latar polos untuk hasil ganti warna merah/biru/putih paling rapi.</p>
            </div>
            <SecondaryButton
              size="sm"
              onClick={async () => {
                const res = await pickSingleImageDataUrl(passportInputRef.current);
                if (res) {
                  setPassportSrc(res.dataUrl);
                  setPassportResult(null);
                }
              }}
            >
              <Upload className="w-4 h-4 text-[#287FF5]" />
              {passportSrc ? 'Ganti Foto' : 'Pilih Foto Potret'}
            </SecondaryButton>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            {(Object.keys(PASSPORT_SIZE_SPECS) as PassportSizePreset[]).map((key) => (
              <button
                key={key}
                type="button"
                onClick={() => setPassportSize(key)}
                className={`min-h-[44px] rounded-xl border px-3 py-2 text-xs font-semibold transition-colors ${
                  passportSize === key
                    ? 'bg-[#287FF5] text-white border-[#287FF5]'
                    : 'bg-[#F7F9FC] text-[#172033] border-[#E8EDF4]'
                }`}
              >
                {PASSPORT_SIZE_SPECS[key].label}
              </button>
            ))}
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            {(Object.keys(PASSPORT_BG_COLORS) as PassportBgPreset[]).map((bgKey) => (
              <button
                key={bgKey}
                type="button"
                onClick={() => setPassportBg(bgKey)}
                className={`min-h-[44px] rounded-xl border px-3 py-2 text-xs font-semibold flex items-center justify-center gap-2 transition-colors ${
                  passportBg === bgKey
                    ? 'border-[#287FF5] bg-[#EAF3FF] text-[#287FF5]'
                    : 'border-[#E8EDF4] bg-[#F7F9FC] text-[#172033]'
                }`}
              >
                {bgKey !== 'original' && (
                  <span
                    className="w-3.5 h-3.5 rounded-full border border-black/15 shrink-0"
                    style={{ backgroundColor: PASSPORT_BG_COLORS[bgKey].hex }}
                  />
                )}
                {PASSPORT_BG_COLORS[bgKey].label}
              </button>
            ))}
          </div>

          {passportSrc && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-1">
              <label className="text-xs space-y-1.5">
                <span className="flex justify-between font-medium text-[#172033]">
                  <span>Zoom Wajah</span>
                  <span className="font-mono tabular-nums">{passportZoom.toFixed(2)}×</span>
                </span>
                <input
                  type="range"
                  min={1}
                  max={1.75}
                  step={0.02}
                  value={passportZoom}
                  onChange={(e) => setPassportZoom(Number(e.target.value))}
                  className="w-full accent-[#287FF5]"
                />
              </label>
              <label className="text-xs space-y-1.5">
                <span className="flex justify-between font-medium text-[#172033]">
                  <span>Geser Vertikal</span>
                  <span className="font-mono tabular-nums">{Math.round(passportOffsetY * 100)}%</span>
                </span>
                <input
                  type="range"
                  min={-0.25}
                  max={0.25}
                  step={0.01}
                  value={passportOffsetY}
                  onChange={(e) => setPassportOffsetY(Number(e.target.value))}
                  className="w-full accent-[#287FF5]"
                />
              </label>
            </div>
          )}

          <PrimaryButton loading={busy} disabled={!passportSrc} onClick={() => void handleRenderPassport()}>
            <UserSquare2 className="w-4 h-4" />
            Buat Pas Foto & Lembar Cetak 4R
          </PrimaryButton>
        </section>

        {passportResult && (
          <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 items-center">
              <div className="rounded-2xl bg-[#F7F9FC] border border-[#E8EDF4] p-3 flex flex-col items-center gap-2">
                <span className="text-[11px] font-semibold text-[#7A8495]">Foto Tunggal ({PASSPORT_SIZE_SPECS[passportSize].label})</span>
                <img src={passportResult.singleDataUrl} alt="Pas foto tunggal" className="max-h-52 rounded-xl shadow-soft" />
              </div>
              <div className="sm:col-span-2 rounded-2xl bg-[#F7F9FC] border border-[#E8EDF4] p-3 flex flex-col items-center gap-2">
                <span className="text-[11px] font-semibold text-[#7A8495]">
                  Lembar Cetak 4R · {passportResult.copiesOnSheet} foto siap cetak
                </span>
                <img src={passportResult.sheetDataUrl} alt="Lembar cetak pas foto 4R" className="max-h-52 rounded-xl shadow-soft object-contain bg-white" />
              </div>
            </div>
            <div className="flex flex-wrap gap-2.5">
              <PrimaryButton
                size="sm"
                onClick={async () => {
                  const blob = await dataUrlToBlob(passportResult.singleDataUrl);
                  await saveBlobToDevice(blob, `VISCANER_PasFoto_${passportSize}.jpg`);
                  onToast('Pas foto tunggal berhasil disimpan.', 'success');
                }}
              >
                <Download className="w-4 h-4" />
                Simpan Foto Tunggal
              </PrimaryButton>
              <SecondaryButton
                size="sm"
                onClick={async () => {
                  const blob = await dataUrlToBlob(passportResult.sheetDataUrl);
                  await saveBlobToDevice(blob, `VISCANER_PasFoto_4R_${passportSize}.jpg`);
                  onToast('Lembar cetak 4R berhasil disimpan.', 'success');
                }}
              >
                <Images className="w-4 h-4 text-[#287FF5]" />
                Simpan Lembar 4R
              </SecondaryButton>
            </div>
          </section>
        )}
      </div>
    );
  }

  if (toolId === 'scan-to-excel') {
    return (
      <div className="space-y-5">
        <input
          ref={excelInputRef}
          type="file"
          accept="image/*"
          onChange={async (e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (!file) return;
            const p = await processUploadedImageFile(file);
            setExcelSrc(p.dataUrl);
          }}
          className="sr-only"
        />

        <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="font-display text-sm font-bold text-[#172033]">Ekstrak Tabel Dokumen ke Excel (.xlsx)</h2>
              <p className="text-xs text-[#7A8495]">Foto struk, faktur, absensi, atau tabel laporan — edit sel langsung lalu ekspor ke Excel.</p>
            </div>
            <SecondaryButton
              size="sm"
              onClick={async () => {
                const res = await pickSingleImageDataUrl(excelInputRef.current);
                if (res) setExcelSrc(res.dataUrl);
              }}
            >
              <Upload className="w-4 h-4 text-[#287FF5]" />
              Unggah Gambar Tabel
            </SecondaryButton>
          </div>

          {renderArchivePicker((dataUrl, name, doc) => {
            setExcelSrc(dataUrl);
            setExcelAiConsentOpen(false);
            const detectedTables = collectDocumentTables(doc);
            if (detectedTables.length > 0 && detectedTables[0].table.rows.length > 0) {
              const firstTable = detectedTables[0].table;
              const headerRow = firstTable.rows[0];
              const bodyRows = firstTable.rows.slice(1);
              setExcelSheetName(firstTable.title || name || 'Tabel VISCANER');
              setExcelHeaders(headerRow);
              setExcelRows(
                bodyRows.length > 0 ? bodyRows : [new Array(headerRow.length).fill('')]
              );
              setExcelNotes(
                `Dimuat langsung dari tabel hasil OCR lokal (${detectedTables.length} tabel terdeteksi, 100% offline).`
              );
              onToast(
                `Tabel lokal dari "${doc.name}" siap diedit & diekspor ke Excel (offline).`,
                'success'
              );
            }
          })}

          {excelSrc && (
            <div className="rounded-2xl bg-[#F7F9FC] border border-[#E8EDF4] p-3 flex justify-center">
              <img src={excelSrc} alt="Dokumen tabel sumber" className="max-h-56 object-contain rounded-xl bg-white" />
            </div>
          )}

          <PrimaryButton
            loading={busy}
            disabled={!excelSrc}
            onClick={() => setExcelAiConsentOpen(true)}
          >
            <Sparkles className="w-4 h-4" />
            Kenali Tabel dengan AI
          </PrimaryButton>

          {excelAiConsentOpen && !busy && (
            <div className="rounded-2xl border border-[#287FF5]/25 bg-[#F4F8FF] px-4 py-3 space-y-2.5 text-xs text-[#172033]">
              <p className="font-semibold text-[#172033]">
                Konfirmasi Analisis Tabel via Gemini AI (Online)
              </p>
              <p className="text-[#4B5565] leading-relaxed">
                Gambar tabel akan dikirim ke layanan Gemini AI melalui internet untuk ekstraksi
                baris dan kolom otomatis. Pilih Batal jika hanya ingin memakai tabel OCR lokal.
              </p>
              <div className="flex items-center gap-2 pt-0.5">
                <PrimaryButton size="sm" onClick={() => void handleExtractExcel()}>
                  <Sparkles className="w-3.5 h-3.5" />
                  Setuju &amp; Analisis AI
                </PrimaryButton>
                <SecondaryButton size="sm" onClick={() => setExcelAiConsentOpen(false)}>
                  Batal
                </SecondaryButton>
              </div>
            </div>
          )}
        </section>

        {excelHeaders.length > 0 && (
          <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <label className="text-xs flex items-center gap-2 font-semibold text-[#172033]">
                Nama Sheet:
                <input
                  type="text"
                  value={excelSheetName}
                  onChange={(e) => setExcelSheetName(e.target.value)}
                  className="rounded-xl border border-[#E8EDF4] bg-[#F7F9FC] px-3 py-1.5 text-xs font-normal"
                />
              </label>
              <button
                type="button"
                onClick={() => setExcelRows((prev) => [...prev, new Array(excelHeaders.length).fill('')])}
                className="inline-flex items-center gap-1 rounded-xl border border-[#E8EDF4] bg-[#F7F9FC] hover:bg-[#EAF3FF] px-3 py-1.5 text-xs font-semibold text-[#287FF5] min-h-[36px]"
              >
                <Plus className="w-3.5 h-3.5" />
                Tambah Baris
              </button>
            </div>

            {excelNotes && <p className="text-xs text-[#7A8495]">{excelNotes}</p>}

            <div className="overflow-x-auto rounded-2xl border border-[#E8EDF4]">
              <table className="w-full text-xs border-collapse">
                <thead>
                  <tr className="bg-[#EAF3FF]">
                    {excelHeaders.map((hdr, cIdx) => (
                      <th key={cIdx} className="p-2 border-b border-r border-[#E8EDF4] min-w-[110px]">
                        <input
                          type="text"
                          value={hdr}
                          onChange={(e) => {
                            const val = e.target.value;
                            setExcelHeaders((prev) => prev.map((h, i) => (i === cIdx ? val : h)));
                          }}
                          className="w-full bg-transparent font-bold text-[#172033] outline-none"
                        />
                      </th>
                    ))}
                    <th className="p-2 border-b border-[#E8EDF4] w-10" />
                  </tr>
                </thead>
                <tbody>
                  {excelRows.map((row, rIdx) => (
                    <tr key={rIdx} className="border-b border-[#E8EDF4] last:border-b-0">
                      {excelHeaders.map((_, cIdx) => (
                        <td key={cIdx} className="p-1.5 border-r border-[#E8EDF4]">
                          <input
                            type="text"
                            value={row[cIdx] ?? ''}
                            onChange={(e) => {
                              const val = e.target.value;
                              setExcelRows((prev) =>
                                prev.map((r, ri) =>
                                  ri === rIdx
                                    ? excelHeaders.map((__, ci) => (ci === cIdx ? val : r[ci] ?? ''))
                                    : r
                                )
                              );
                            }}
                            className="w-full bg-transparent px-1.5 py-1 text-[#172033] font-mono tabular-nums outline-none focus:bg-[#F7F9FC] rounded"
                          />
                        </td>
                      ))}
                      <td className="p-1 text-center">
                        <button
                          type="button"
                          aria-label="Hapus baris"
                          onClick={() => setExcelRows((prev) => prev.filter((_, i) => i !== rIdx))}
                          className="p-1.5 text-[#7A8495] hover:text-[#EB6464]"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="flex flex-wrap gap-2.5">
              <PrimaryButton
                size="sm"
                onClick={async () => {
                  const res = await exportTableAsXlsx(
                    { sheetName: excelSheetName, headers: excelHeaders, rows: excelRows },
                    excelSheetName
                  );
                  onToast(`File ${res.fileName} berhasil diekspor.`, 'success');
                }}
              >
                <FileSpreadsheet className="w-4 h-4" />
                Unduh Excel (.xlsx)
              </PrimaryButton>
              <SecondaryButton
                size="sm"
                onClick={async () => {
                  const res = await exportTableAsCsv(
                    { sheetName: excelSheetName, headers: excelHeaders, rows: excelRows },
                    excelSheetName
                  );
                  onToast(`File ${res.fileName} berhasil diekspor.`, 'success');
                }}
              >
                <Download className="w-4 h-4 text-[#287FF5]" />
                Unduh CSV
              </SecondaryButton>
            </div>
          </section>
        )}
      </div>
    );
  }

  if (toolId === 'ai-translate') {
    return (
      <div className="space-y-5">
        <input
          ref={translateInputRef}
          type="file"
          accept="image/*"
          onChange={async (e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (!file) return;
            const p = await processUploadedImageFile(file);
            setTranslateSrcImage(p.dataUrl);
          }}
          className="sr-only"
        />

        <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="font-display text-sm font-bold text-[#172033]">Terjemahkan Dokumen AI</h2>
              <p className="text-xs text-[#7A8495]">Pilih foto dokumen atau tempel teks untuk diterjemahkan sambil menjaga tata letak.</p>
            </div>
            <SecondaryButton
              size="sm"
              onClick={async () => {
                const res = await pickSingleImageDataUrl(translateInputRef.current);
                if (res) setTranslateSrcImage(res.dataUrl);
              }}
            >
              <Upload className="w-4 h-4 text-[#287FF5]" />
              Unggah Gambar
            </SecondaryButton>
          </div>

          {renderArchivePicker((dataUrl, _name, doc) => {
            setTranslateSrcImage(dataUrl);
            setTranslateAiConsentOpen(false);
            const activeText = getActiveDocumentOcrText(doc);
            if (activeText.trim()) {
              setTranslateSrcText(activeText);
            }
          })}

          {translateSrcImage && (
            <div className="relative rounded-2xl bg-[#F7F9FC] border border-[#E8EDF4] p-3 flex justify-center">
              <img src={translateSrcImage} alt="Dokumen yang akan diterjemahkan" className="max-h-52 object-contain rounded-xl bg-white" />
              <button
                type="button"
                aria-label="Hapus gambar"
                onClick={() => setTranslateSrcImage(null)}
                className="absolute top-3 right-3 w-8 h-8 rounded-full bg-white border border-[#E8EDF4] flex items-center justify-center text-[#7A8495] hover:text-[#EB6464]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="text-xs space-y-1.5">
              <span className="font-semibold text-[#172033]">Bahasa Tujuan</span>
              <select
                value={targetLang}
                onChange={(e) => setTargetLang(e.target.value)}
                className="w-full rounded-xl border border-[#E8EDF4] bg-[#F7F9FC] px-3 py-2.5 text-xs text-[#172033]"
              >
                {TRANSLATE_LANGUAGES.map((lang) => (
                  <option key={lang} value={lang}>
                    {lang}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <textarea
            rows={4}
            value={translateSrcText}
            onChange={(e) => setTranslateSrcText(e.target.value)}
            placeholder="Opsional: ketik atau tempel teks dokumen langsung di sini..."
            className="w-full rounded-2xl border border-[#E8EDF4] bg-[#F7F9FC] p-3 text-xs text-[#172033] leading-relaxed"
          />

          <PrimaryButton
            loading={busy}
            disabled={!translateSrcImage && !translateSrcText.trim()}
            onClick={() => setTranslateAiConsentOpen(true)}
          >
            <Languages className="w-4 h-4" />
            Terjemahkan Sekarang
          </PrimaryButton>

          {translateAiConsentOpen && !busy && (
            <div className="rounded-2xl border border-[#287FF5]/25 bg-[#F4F8FF] px-4 py-3 space-y-2.5 text-xs text-[#172033]">
              <p className="font-semibold text-[#172033]">
                Konfirmasi Terjemahan via Gemini AI (Online)
              </p>
              <p className="text-[#4B5565] leading-relaxed">
                Gambar atau teks dokumen akan dikirim ke layanan Gemini AI melalui internet untuk
                diterjemahkan ke {targetLang}. Tidak ada data yang dikirim sebelum Anda menyetujui.
              </p>
              <div className="flex items-center gap-2 pt-0.5">
                <PrimaryButton size="sm" onClick={() => void handleRunTranslate()}>
                  <Languages className="w-3.5 h-3.5" />
                  Setuju &amp; Terjemahkan
                </PrimaryButton>
                <SecondaryButton size="sm" onClick={() => setTranslateAiConsentOpen(false)}>
                  Batal
                </SecondaryButton>
              </div>
            </div>
          )}
        </section>

        {translateResult && (
          <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#7A8495]">
              <h3 className="font-display text-sm font-bold text-[#172033]">Hasil Terjemahan</h3>
              <span>
                {translateResult.sourceLanguage} → {translateResult.targetLanguage}
              </span>
            </div>
            <textarea
              rows={9}
              value={translateResult.translatedText}
              onChange={(e) =>
                setTranslateResult((prev) =>
                  prev ? { ...prev, translatedText: e.target.value } : null
                )
              }
              className="w-full rounded-2xl border border-[#E8EDF4] bg-[#F7F9FC] p-3.5 text-xs text-[#172033] leading-relaxed"
            />
            <div className="flex flex-wrap gap-2.5">
              <PrimaryButton
                size="sm"
                onClick={async () => {
                  await navigator.clipboard.writeText(translateResult.translatedText);
                  onToast('Teks terjemahan disalin ke clipboard.', 'success');
                }}
              >
                <Copy className="w-4 h-4" />
                Salin Teks
              </PrimaryButton>
              <SecondaryButton
                size="sm"
                onClick={async () => {
                  await exportTextAsDocx(
                    translateResult.translatedText,
                    `Terjemahan (${targetLang})`,
                    sanitizeFileName(`Terjemahan_${targetLang}`, 'docx')
                  );
                  onToast('File Word (.docx) terjemahan berhasil disimpan.', 'success');
                }}
              >
                <FileType2 className="w-4 h-4 text-[#287FF5]" />
                Simpan Word (.docx)
              </SecondaryButton>
              <SecondaryButton
                size="sm"
                onClick={async () => {
                  await exportTextAsTxt(translateResult.translatedText, `Terjemahan_${targetLang}`);
                  onToast('File .TXT terjemahan berhasil disimpan.', 'success');
                }}
              >
                <FileText className="w-4 h-4 text-[#287FF5]" />
                Simpan .TXT
              </SecondaryButton>
            </div>
          </section>
        )}
      </div>
    );
  }

  if (toolId === 'pdf-to-image') {
    const selectedDoc = imageDocs.find((d) => d.id === imgExportDocId);
    return (
      <div className="space-y-5">
        <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 space-y-4">
          <h2 className="font-display text-sm font-bold text-[#172033]">Ekspor Dokumen ke JPG atau Gambar Panjang</h2>
          {imageDocs.length === 0 ? (
            <p className="text-xs text-[#7A8495]">Belum ada dokumen pindaian di arsip lokal. Pindai dokumen terlebih dahulu.</p>
          ) : (
            <>
              <label className="text-xs block space-y-1.5">
                <span className="font-semibold text-[#172033]">Pilih Dokumen Arsip</span>
                <select
                  value={imgExportDocId}
                  onChange={(e) => setImgExportDocId(e.target.value)}
                  className="w-full rounded-xl border border-[#E8EDF4] bg-[#F7F9FC] px-3 py-2.5 text-xs text-[#172033]"
                >
                  {imageDocs.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name} ({d.pages.length} halaman)
                    </option>
                  ))}
                </select>
              </label>

              <div className="grid grid-cols-2 gap-2.5">
                <button
                  type="button"
                  onClick={() => setImgExportMode('long-image')}
                  className={`min-h-[44px] rounded-xl border px-3 py-2.5 text-xs font-semibold ${
                    imgExportMode === 'long-image'
                      ? 'bg-[#287FF5] text-white border-[#287FF5]'
                      : 'bg-[#F7F9FC] text-[#172033] border-[#E8EDF4]'
                  }`}
                >
                  1 Gambar Panjang (Vertikal)
                </button>
                <button
                  type="button"
                  onClick={() => setImgExportMode('multi-jpg')}
                  className={`min-h-[44px] rounded-xl border px-3 py-2.5 text-xs font-semibold ${
                    imgExportMode === 'multi-jpg'
                      ? 'bg-[#287FF5] text-white border-[#287FF5]'
                      : 'bg-[#F7F9FC] text-[#172033] border-[#E8EDF4]'
                  }`}
                >
                  Multi-JPG (Per Halaman)
                </button>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <label className="text-xs space-y-1.5">
                  <span className="font-semibold text-[#172033]">Resolusi</span>
                  <select
                    value={imgResPreset}
                    onChange={(e) => setImgResPreset(e.target.value as ExportResolutionPreset)}
                    className="w-full rounded-xl border border-[#E8EDF4] bg-[#F7F9FC] px-3 py-2 text-xs text-[#172033]"
                  >
                    {(Object.keys(EXPORT_RESOLUTION_PRESETS) as ExportResolutionPreset[]).map((k) => (
                      <option key={k} value={k}>
                        {EXPORT_RESOLUTION_PRESETS[k].label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="text-xs space-y-1.5">
                  <span className="font-semibold text-[#172033]">Kualitas JPG</span>
                  <select
                    value={imgQualPreset}
                    onChange={(e) => setImgQualPreset(e.target.value as JpgQualityPreset)}
                    className="w-full rounded-xl border border-[#E8EDF4] bg-[#F7F9FC] px-3 py-2 text-xs text-[#172033]"
                  >
                    {(Object.keys(JPG_QUALITY_PRESETS) as JpgQualityPreset[]).map((k) => (
                      <option key={k} value={k}>
                        {JPG_QUALITY_PRESETS[k].label}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <PrimaryButton loading={busy} disabled={!selectedDoc} onClick={() => void handleExportDocImages()}>
                <Images className="w-4 h-4" />
                {imgExportMode === 'long-image'
                  ? 'Gabungkan & Simpan Gambar Panjang'
                  : `Simpan ${selectedDoc?.pages.length ?? 0} Halaman JPG`}
              </PrimaryButton>
            </>
          )}
        </section>

        {longImgPreview && (
          <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 space-y-3">
            <h3 className="font-display text-sm font-bold text-[#172033]">Pratinjau Gambar Panjang</h3>
            <div className="rounded-2xl bg-[#F7F9FC] border border-[#E8EDF4] p-3 max-h-96 overflow-y-auto flex justify-center">
              <img src={longImgPreview.url} alt="Pratinjau gambar panjang" className="max-w-full rounded-xl" />
            </div>
            <SecondaryButton
              size="sm"
              onClick={() =>
                void shareBlobViaNativeSheet(longImgPreview.blob, longImgPreview.fileName, 'Gambar Panjang VISCANER', 'Ekspor Gambar Panjang')
              }
            >
              <Share2 className="w-4 h-4 text-[#287FF5]" />
              Bagikan Gambar Panjang
            </SecondaryButton>
          </section>
        )}
      </div>
    );
  }

  if (toolId === 'watermark-tool') {
    return (
      <div className="space-y-5">
        <input
          ref={wmInputRef}
          type="file"
          accept="image/*"
          onChange={async (e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (!file) return;
            const p = await processUploadedImageFile(file);
            setWmSource({ dataUrl: p.dataUrl, name: file.name });
            setWmPreview(null);
          }}
          className="sr-only"
        />

        <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="font-display text-sm font-bold text-[#172033]">Tambah Watermark & Stempel Waktu</h2>
              <p className="text-xs text-[#7A8495]">Lindungi dokumen penting (KTP, kontrak, slip) dengan watermark anti-penyalahgunaan atau stempel tanggal.</p>
            </div>
            <SecondaryButton
              size="sm"
              onClick={async () => {
                const res = await pickSingleImageDataUrl(wmInputRef.current);
                if (res) {
                  setWmSource({ dataUrl: res.dataUrl, name: res.name });
                  setWmPreview(null);
                }
              }}
            >
              <Upload className="w-4 h-4 text-[#287FF5]" />
              Unggah Gambar
            </SecondaryButton>
          </div>

          {renderArchivePicker((dataUrl, name, doc, page) => {
            setWmSource({ dataUrl, name, docRef: doc, pageId: page.id });
            setWmPreview(null);
          })}

          <div className="grid grid-cols-3 gap-2">
            {(
              [
                ['diagonal-tile', 'Miring Berulang'],
                ['center-single', 'Tengah Tunggal'],
                ['timestamp-corner', 'Stempel Waktu'],
              ] as [WatermarkPattern, string][]
            ).map(([pat, lbl]) => (
              <button
                key={pat}
                type="button"
                onClick={() => {
                  setWmPattern(pat);
                  if (pat === 'timestamp-corner') {
                    setWmText(`VISCANER · ${formatIndonesianTimestamp()}`);
                    setWmOpacity(0.85);
                  } else if (wmText.startsWith('VISCANER ·')) {
                    setWmText('HANYA UNTUK VERIFIKASI');
                    setWmOpacity(0.24);
                  }
                }}
                className={`min-h-[44px] rounded-xl border px-2.5 py-2 text-xs font-semibold ${
                  wmPattern === pat
                    ? 'bg-[#287FF5] text-white border-[#287FF5]'
                    : 'bg-[#F7F9FC] text-[#172033] border-[#E8EDF4]'
                }`}
              >
                {lbl}
              </button>
            ))}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="text-xs space-y-1.5">
              <span className="font-semibold text-[#172033]">Teks Watermark / Stempel</span>
              <input
                type="text"
                value={wmText}
                onChange={(e) => setWmText(e.target.value)}
                className="w-full rounded-xl border border-[#E8EDF4] bg-[#F7F9FC] px-3 py-2.5 text-xs text-[#172033]"
              />
            </label>
            <div className="text-xs space-y-1.5">
              <span className="font-semibold text-[#172033] block">Warna Teks</span>
              <div className="flex items-center gap-2 pt-1">
                {['#172033', '#287FF5', '#CC1F2F', '#0F766E', '#64748B'].map((hex) => (
                  <button
                    key={hex}
                    type="button"
                    aria-label={`Warna ${hex}`}
                    onClick={() => setWmColor(hex)}
                    style={{ backgroundColor: hex }}
                    className={`w-8 h-8 rounded-full border-2 ${
                      wmColor === hex ? 'border-[#287FF5] scale-110' : 'border-white shadow-sm'
                    }`}
                  />
                ))}
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <label className="text-xs space-y-1">
              <span className="flex justify-between font-medium text-[#172033]">
                <span>Opasitas</span>
                <span className="font-mono tabular-nums">{Math.round(wmOpacity * 100)}%</span>
              </span>
              <input type="range" min={0.08} max={0.85} step={0.02} value={wmOpacity} onChange={(e) => setWmOpacity(Number(e.target.value))} className="w-full accent-[#287FF5]" />
            </label>
            <label className="text-xs space-y-1">
              <span className="flex justify-between font-medium text-[#172033]">
                <span>Ukuran Teks</span>
                <span className="font-mono tabular-nums">{wmScale.toFixed(1)}×</span>
              </span>
              <input type="range" min={0.6} max={1.8} step={0.1} value={wmScale} onChange={(e) => setWmScale(Number(e.target.value))} className="w-full accent-[#287FF5]" />
            </label>
            <label className="text-xs space-y-1">
              <span className="flex justify-between font-medium text-[#172033]">
                <span>Sudut</span>
                <span className="font-mono tabular-nums">{wmAngle}°</span>
              </span>
              <input type="range" min={-55} max={55} step={1} value={wmAngle} onChange={(e) => setWmAngle(Number(e.target.value))} className="w-full accent-[#287FF5]" />
            </label>
          </div>

          <PrimaryButton loading={busy} disabled={!wmSource} onClick={() => void handleApplyWatermark()}>
            <Stamp className="w-4 h-4" />
            Terapkan Watermark & Pratinjau
          </PrimaryButton>
        </section>

        {wmPreview && (
          <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 space-y-4">
            <div className="rounded-2xl bg-[#F7F9FC] border border-[#E8EDF4] p-3 flex justify-center">
              <img src={wmPreview.dataUrl} alt="Dokumen berwatermark" className="max-h-[420px] rounded-xl object-contain bg-white" />
            </div>
            <div className="flex flex-wrap gap-2.5">
              <PrimaryButton
                size="sm"
                onClick={async () => {
                  const { blob, fileName } = await exportImagesAsPdfBlob(
                    [wmPreview],
                    `${wmSource?.name || 'Watermark'}_WM`
                  );
                  await saveBlobToDevice(blob, fileName);
                  onToast('PDF berwatermark berhasil disimpan.', 'success');
                }}
              >
                <Download className="w-4 h-4" />
                Simpan PDF
              </PrimaryButton>
              <SecondaryButton
                size="sm"
                onClick={async () => {
                  const blob = await dataUrlToBlob(wmPreview.dataUrl);
                  await saveBlobToDevice(blob, sanitizeFileName(`${wmSource?.name || 'Watermark'}_WM`, 'jpg'));
                  onToast('JPG berwatermark berhasil disimpan.', 'success');
                }}
              >
                <ImageIcon className="w-4 h-4 text-[#287FF5]" />
                Simpan JPG
              </SecondaryButton>
              {wmSource?.docRef && wmSource.pageId && (
                <SecondaryButton
                  size="sm"
                  disabled={busy}
                  onClick={() =>
                    void handleUpdateArchivePage(
                      wmSource.docRef!,
                      wmSource.pageId!,
                      wmPreview.dataUrl,
                      wmPreview.width,
                      wmPreview.height
                    )
                  }
                >
                  <Save className="w-4 h-4 text-[#38B87C]" />
                  Perbarui di Arsip
                </SecondaryButton>
              )}
            </div>
          </section>
        )}
      </div>
    );
  }

  if (toolId === 'smart-eraser') {
    return (
      <div className="space-y-5">
        <input
          ref={eraserInputRef}
          type="file"
          accept="image/*"
          onChange={async (e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (!file) return;
            const p = await processUploadedImageFile(file);
            setEraserSource({ dataUrl: p.dataUrl, name: file.name });
          }}
          className="sr-only"
        />

        <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="font-display text-sm font-bold text-[#172033]">Hapus Cerdas (Smart Eraser)</h2>
              <p className="text-xs text-[#7A8495]">Usap jari/kursor di atas noda, bayangan jari, atau coretan untuk menyamarkannya sesuai warna kertas sekitar.</p>
            </div>
            <SecondaryButton
              size="sm"
              onClick={async () => {
                const res = await pickSingleImageDataUrl(eraserInputRef.current);
                if (res) setEraserSource({ dataUrl: res.dataUrl, name: res.name });
              }}
            >
              <Upload className="w-4 h-4 text-[#287FF5]" />
              Unggah Gambar
            </SecondaryButton>
          </div>

          {renderArchivePicker((dataUrl, name, doc, page) => {
            setEraserSource({ dataUrl, name, docRef: doc, pageId: page.id });
          })}

          {eraserSource && (
            <div className="space-y-4 pt-2">
              <div className="flex flex-wrap items-center gap-3 justify-between">
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setEraserMode('smart-paper')}
                    className={`min-h-[40px] rounded-xl border px-3 py-1.5 text-xs font-semibold ${
                      eraserMode === 'smart-paper'
                        ? 'bg-[#287FF5] text-white border-[#287FF5]'
                        : 'bg-[#F7F9FC] text-[#172033] border-[#E8EDF4]'
                    }`}
                  >
                    Cocokkan Warna Kertas
                  </button>
                  <button
                    type="button"
                    onClick={() => setEraserMode('pure-white')}
                    className={`min-h-[40px] rounded-xl border px-3 py-1.5 text-xs font-semibold ${
                      eraserMode === 'pure-white'
                        ? 'bg-[#287FF5] text-white border-[#287FF5]'
                        : 'bg-[#F7F9FC] text-[#172033] border-[#E8EDF4]'
                    }`}
                  >
                    Putih Bersih
                  </button>
                </div>

                <div className="flex items-center gap-2">
                  <SecondaryButton size="sm" disabled={undoDepth === 0} onClick={handleEraserUndo}>
                    <RotateCcw className="w-3.5 h-3.5" />
                    Undo ({undoDepth})
                  </SecondaryButton>
                  <SecondaryButton size="sm" disabled={undoDepth === 0} onClick={handleEraserReset}>
                    Reset
                  </SecondaryButton>
                </div>
              </div>

              <label className="text-xs block space-y-1">
                <span className="flex justify-between font-medium text-[#172033]">
                  <span>Ukuran Kuas Penghapus</span>
                  <span className="font-mono tabular-nums">{brushSize} px</span>
                </span>
                <input
                  type="range"
                  min={10}
                  max={80}
                  step={2}
                  value={brushSize}
                  onChange={(e) => setBrushSize(Number(e.target.value))}
                  className="w-full accent-[#287FF5]"
                />
              </label>

              <div className="rounded-2xl bg-[#0F172A] p-2.5 flex justify-center overflow-hidden">
                <canvas
                  ref={eraserCanvasRef}
                  onPointerDown={handleEraserPointerDown}
                  onPointerMove={handleEraserPointerMove}
                  onPointerUp={handleEraserPointerUp}
                  onPointerCancel={handleEraserPointerUp}
                  className="max-h-[480px] max-w-full rounded-xl cursor-crosshair touch-none bg-white"
                />
              </div>

              <div className="flex flex-wrap gap-2.5">
                <PrimaryButton
                  size="sm"
                  onClick={async () => {
                    const canvas = eraserCanvasRef.current;
                    if (!canvas) return;
                    const dataUrl = canvas.toDataURL('image/jpeg', 0.94);
                    const blob = await dataUrlToBlob(dataUrl);
                    await saveBlobToDevice(blob, sanitizeFileName(`${eraserSource.name}_Bersih`, 'jpg'));
                    onToast('Gambar hasil Hapus Cerdas disimpan.', 'success');
                  }}
                >
                  <Download className="w-4 h-4" />
                  Simpan JPG
                </PrimaryButton>
                <SecondaryButton
                  size="sm"
                  onClick={async () => {
                    const canvas = eraserCanvasRef.current;
                    if (!canvas) return;
                    const dataUrl = canvas.toDataURL('image/jpeg', 0.94);
                    const { blob, fileName } = await exportImagesAsPdfBlob(
                      [{ dataUrl, width: canvas.width, height: canvas.height }],
                      `${eraserSource.name}_Bersih`
                    );
                    await saveBlobToDevice(blob, fileName);
                    onToast('PDF hasil Hapus Cerdas disimpan.', 'success');
                  }}
                >
                  <Eraser className="w-4 h-4 text-[#287FF5]" />
                  Simpan PDF
                </SecondaryButton>
                {eraserSource.docRef && eraserSource.pageId && (
                  <SecondaryButton
                    size="sm"
                    disabled={busy}
                    onClick={async () => {
                      const canvas = eraserCanvasRef.current;
                      if (!canvas) return;
                      const dataUrl = canvas.toDataURL('image/jpeg', 0.94);
                      await handleUpdateArchivePage(
                        eraserSource.docRef!,
                        eraserSource.pageId!,
                        dataUrl,
                        canvas.width,
                        canvas.height
                      );
                    }}
                  >
                    <Save className="w-4 h-4 text-[#38B87C]" />
                    Perbarui di Arsip
                  </SecondaryButton>
                )}
              </div>
            </div>
          )}
        </section>
      </div>
    );
  }

  // 9. QR CODE SCANNER
  const safeQrLink = qrDecoded ? parseSafeQrUrl(qrDecoded) : null;

  return (
    <div className="space-y-5">
      <input
        ref={qrInputRef}
        type="file"
        accept="image/*"
        onChange={async (e) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (!file) return;
          setBusy(true);
          try {
            const p = await processUploadedImageFile(file);
            const code = await decodeQrFromImageDataUrl(p.dataUrl);
            if (!code) {
              onToast('Kode QR tidak terdeteksi pada gambar tersebut.', 'error');
            } else {
              setQrDecoded(code);
              setQrHistory((prev) => (prev[0] === code ? prev : [code, ...prev.slice(0, 9)]));
              onToast('Kode QR berhasil dibaca dari foto.', 'success');
            }
          } finally {
            setBusy(false);
          }
        }}
        className="sr-only"
      />

      <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 space-y-4">
        <div className="flex flex-wrap gap-2.5">
          {!qrCameraActive ? (
            <PrimaryButton onClick={() => void startQrCamera()}>
              <Camera className="w-4 h-4" />
              Mulai Kamera QR
            </PrimaryButton>
          ) : (
            <SecondaryButton onClick={stopQrCamera}>
              <X className="w-4 h-4 text-[#EB6464]" />
              Hentikan Kamera
            </SecondaryButton>
          )}
          <SecondaryButton
            loading={busy}
            onClick={async () => {
              const res = await pickSingleImageDataUrl(qrInputRef.current);
              if (res) {
                setBusy(true);
                try {
                  const code = await decodeQrFromImageDataUrl(res.dataUrl);
                  if (!code) {
                    onToast('Kode QR tidak terdeteksi pada foto tersebut.', 'error');
                  } else {
                    setQrDecoded(code);
                    setQrHistory((prev) => (prev[0] === code ? prev : [code, ...prev.slice(0, 9)]));
                    onToast('Kode QR berhasil dibaca.', 'success');
                  }
                } finally {
                  setBusy(false);
                }
              }
            }}
          >
            <Upload className="w-4 h-4 text-[#287FF5]" />
            Pindai dari Foto
          </SecondaryButton>
        </div>

        {qrCameraActive && (
          <div className="relative rounded-2xl overflow-hidden bg-black aspect-[4/3] max-h-[360px] mx-auto">
            <video ref={qrVideoRef} playsInline muted className="w-full h-full object-cover" />
            <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
              <div className="w-48 h-48 rounded-2xl border-2 border-[#287FF5] shadow-[0_0_0_9999px_rgba(0,0,0,0.42)]" />
            </div>
          </div>
        )}
      </section>

      {qrDecoded && (
        <section className="rounded-3xl bg-[#EAF8F1] border border-[#38B87C]/30 p-5 space-y-3">
          <div className="flex items-start gap-2.5">
            <CheckCircle2 className="w-5 h-5 text-[#38B87C] shrink-0 mt-0.5" />
            <div className="min-w-0 flex-1">
              <h3 className="font-display text-sm font-bold text-[#172033]">Hasil Pindaian Kode QR</h3>
              <p className="mt-1 text-xs font-mono break-all text-[#172033] bg-white/80 rounded-xl p-3 border border-[#E8EDF4]">
                {qrDecoded}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap gap-2.5">
            <PrimaryButton
              size="sm"
              onClick={async () => {
                await navigator.clipboard.writeText(qrDecoded);
                onToast('Isi Kode QR disalin ke clipboard.', 'success');
              }}
            >
              <Copy className="w-4 h-4" />
              Salin Hasil
            </PrimaryButton>
            {safeQrLink && (
              <a
                href={safeQrLink}
                target="_blank"
                rel="noopener noreferrer"
                className="btn-press inline-flex items-center gap-1.5 rounded-2xl bg-white border border-[#E8EDF4] px-4 py-2 text-xs font-semibold text-[#287FF5] min-h-[40px]"
              >
                <ExternalLink className="w-4 h-4" />
                Buka Tautan
              </a>
            )}
          </div>
        </section>
      )}

      {qrHistory.length > 1 && (
        <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 space-y-2.5">
          <h3 className="font-display text-xs font-bold text-[#7A8495]">Riwayat Pindaian Sesi Ini</h3>
          <ul className="divide-y divide-[#E8EDF4]">
            {qrHistory.map((item, idx) => (
              <li key={idx} className="py-2 flex items-center justify-between gap-2 text-xs">
                <span className="font-mono truncate text-[#172033]">{item}</span>
                <button
                  type="button"
                  onClick={async () => {
                    await navigator.clipboard.writeText(item);
                    onToast('Disalin.', 'info');
                  }}
                  className="text-[#287FF5] font-semibold shrink-0"
                >
                  Salin
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
};
