import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowUpDown,
  CheckCircle2,
  Combine,
  Download,
  FileDown,
  FileOutput,
  FileType2,
  Image as ImageIcon,
  Layers,
  Loader2,
  Minimize2,
  RotateCw,
  ScanText,
  Scissors,
  Trash2,
  Upload,
} from 'lucide-react';
import { loadImageElement } from '../services/cameraService';
import {
  dbService,
  validateBackupJson,
  type BackupValidationResult,
} from '../services/dbService';
import {
  exportTextAsWordDoc,
  extractPdfPages,
  generateMultiPagePdfBlob,
  mergePdfBuffers,
  optimizePdfBytes,
  parsePageRangeExpression,
  rotatePdfBytes,
  sanitizeFileName,
  triggerBlobDownload,
  validatePdfBytes,
} from '../services/pdfService';
import { isNativeAndroid, pickNativeAndroidGalleryImages } from '../services/nativeBridge';
import type { BackupMetadataRecord, ScannedDocument } from '../types/document';
import { formatBytes, formatDocumentDate } from '../utils/formatters';
import { PrimaryButton, SecondaryButton } from './ui/DesignPrimitives';
import { FeatureGrid, type FeatureGridItem } from './ui/FeatureGrid';

export type ActiveToolPanel = 'merge' | 'split' | 'extract' | 'rotate' | 'optimize' | 'compress-image';

interface ToolsViewProps {
  documents: ScannedDocument[];
  initialTool?: ActiveToolPanel;
  onStartCamera: () => void;
  onUploadFiles: (files: FileList) => void;
  onImportDataUrls?: (dataUrls: string[]) => void;
  onImportPdf: (file: File) => void;
  onOpenForOcr: (doc: ScannedDocument) => void;
  onOpenDocument: (doc: ScannedDocument) => void;
  onReloadDocuments: () => Promise<void>;
  onToast: (message: string, tone?: 'info' | 'success' | 'error') => void;
}

interface QueuedPdfFile {
  id: string;
  name: string;
  bytes: Uint8Array;
  pageCount: number;
  byteLength: number;
}

async function dataUrlToUint8Array(dataUrl: string): Promise<Uint8Array> {
  const res = await fetch(dataUrl);
  const buf = await res.arrayBuffer();
  return new Uint8Array(buf);
}

export const ToolsView: React.FC<ToolsViewProps> = ({
  documents,
  initialTool = 'merge',
  onUploadFiles,
  onImportDataUrls,
  onOpenForOcr,
  onOpenDocument,
  onReloadDocuments,
  onToast,
}) => {
  const activeDocuments = documents.filter((d) => !d.isTrashed);

  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const mergePdfInputRef = useRef<HTMLInputElement | null>(null);
  const singlePdfInputRef = useRef<HTMLInputElement | null>(null);
  const compressImageInputRef = useRef<HTMLInputElement | null>(null);
  const backupInputRef = useRef<HTMLInputElement | null>(null);
  const workstationRef = useRef<HTMLElement | null>(null);

  const [activeTool, setActiveTool] = useState<ActiveToolPanel>(initialTool);
  const [pdfBusy, setPdfBusy] = useState(false);

  // Merge PDF state
  const [mergeQueue, setMergeQueue] = useState<QueuedPdfFile[]>([]);
  const [selectedDocIdsForMerge, setSelectedDocIdsForMerge] = useState<Set<string>>(new Set());
  const [mergeOutputName, setMergeOutputName] = useState('VISCANER_Gabungan');

  // Split / Extract / Rotate / Optimize state
  const [activePdf, setActivePdf] = useState<QueuedPdfFile | null>(null);
  const [splitRange, setSplitRange] = useState('1');
  const [rotateAngle, setRotateAngle] = useState<90 | 180 | 270>(90);
  const [rotateRange, setRotateRange] = useState('');
  const [optimizeResult, setOptimizeResult] = useState<{
    originalSize: number;
    optimizedSize: number;
    pageCount: number;
  } | null>(null);

  // Compress Image state
  const [compressBusy, setCompressBusy] = useState(false);
  const [compressMaxWidth, setCompressMaxWidth] = useState(1600);
  const [compressQuality, setCompressQuality] = useState(0.78);
  const [compressSummary, setCompressSummary] = useState<{
    fileName: string;
    originalSize: number;
    compressedSize: number;
    dimensions: string;
  } | null>(null);

  // Backup state
  const [busyBackup, setBusyBackup] = useState(false);
  const [backupMeta, setBackupMeta] = useState<BackupMetadataRecord | undefined>(undefined);
  const [pendingRestore, setPendingRestore] = useState<{
    fileName: string;
    rawJson: string;
    validation: BackupValidationResult;
    strategy: 'keep-both' | 'overwrite';
  } | null>(null);

  useEffect(() => {
    setActiveTool(initialTool);
  }, [initialTool]);

  useEffect(() => {
    void dbService.getBackupMetadata().then(setBackupMeta);
  }, []);

  const selectWorkstationTool = (tool: ActiveToolPanel) => {
    setActiveTool(tool);
    window.setTimeout(() => {
      workstationRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }, 60);
  };

  const handleOpenImagePicker = async () => {
    if (isNativeAndroid() && onImportDataUrls) {
      const res = await pickNativeAndroidGalleryImages(true);
      if (res.status === 'ok' && res.dataUrls.length > 0) {
        onImportDataUrls(res.dataUrls);
        return;
      }
      if (res.status === 'cancelled') return;
    }
    imageInputRef.current?.click();
  };

  const handleOcrToText = () => {
    const target = activeDocuments.find((d) => d.pages.length > 0);
    if (target) {
      onOpenForOcr(target);
    } else {
      onToast('Pilih gambar dokumen terlebih dahulu untuk menjalankan AI OCR.', 'info');
      void handleOpenImagePicker();
    }
  };

  const handleOcrToWord = async () => {
    const withOcr = activeDocuments.find((d) => d.ocrText.trim().length > 0);
    if (withOcr) {
      try {
        await exportTextAsWordDoc(withOcr.ocrText, withOcr.name, `${withOcr.name}_Word`);
        onToast(`Dokumen Word (.doc) dari "${withOcr.name}" disimpan.`, 'success');
      } catch (err) {
        onToast(
          err instanceof Error ? err.message : 'Gagal menyimpan file Word (.doc).',
          'error'
        );
      }
      return;
    }
    const target = activeDocuments.find((d) => d.pages.length > 0);
    if (target) {
      onOpenForOcr(target);
      onToast('Jalankan AI OCR terlebih dahulu lalu klik Export Word (.doc).', 'info');
    } else {
      onToast('Pilih gambar dokumen terlebih dahulu untuk OCR ke Word.', 'info');
      void handleOpenImagePicker();
    }
  };

  const handleReorderPagesShortcut = () => {
    const multiDoc =
      activeDocuments.find((d) => d.pages.length >= 2) ||
      activeDocuments.find((d) => d.pages.length >= 1);
    if (multiDoc) {
      onOpenDocument(multiDoc);
      onToast(`Atur urutan halaman "${multiDoc.name}" langsung di pratinjau.`, 'info');
    } else {
      void handleOpenImagePicker();
      onToast('Unggah beberapa gambar terlebih dahulu untuk mengatur urutan halaman.', 'info');
    }
  };

  // --- PDF Tool Operations ---
  const MAX_PDF_TOOL_BYTES = 50 * 1024 * 1024; // 50 MB safety cap for mobile WebView memory

  const handleAddMergeFiles = async (files: FileList) => {
    setPdfBusy(true);
    try {
      const added: QueuedPdfFile[] = [];
      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        if (f.size > MAX_PDF_TOOL_BYTES) {
          onToast(`"${f.name}" dilewati: ukuran melebihi batas 50 MB.`, 'error');
          continue;
        }
        const bytes = new Uint8Array(await f.arrayBuffer());
        const validation = await validatePdfBytes(bytes);
        if (!validation.valid) {
          onToast(`"${f.name}" dilewati: ${validation.error || 'PDF tidak valid.'}`, 'error');
          continue;
        }
        added.push({
          id: `${Date.now()}_${i}_${f.name}`,
          name: f.name,
          bytes,
          pageCount: validation.pageCount,
          byteLength: validation.byteLength,
        });
      }
      if (added.length > 0) {
        setMergeQueue((prev) => [...prev, ...added]);
        onToast(`${added.length} file PDF ditambahkan.`, 'success');
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal membaca file PDF.', 'error');
    } finally {
      setPdfBusy(false);
    }
  };

  const toggleDocForMerge = (docId: string) => {
    setSelectedDocIdsForMerge((prev) => {
      const next = new Set(prev);
      if (next.has(docId)) next.delete(docId);
      else next.add(docId);
      return next;
    });
  };

  const handleRunMergePdf = async () => {
    const selectedDocs = activeDocuments.filter((d) => selectedDocIdsForMerge.has(d.id));
    const totalSources = mergeQueue.length + selectedDocs.length;
    if (totalSources < 2) {
      onToast('Pilih minimal 2 file PDF atau dokumen tersimpan.', 'error');
      return;
    }

    setPdfBusy(true);
    try {
      const buffers: Uint8Array[] = mergeQueue.map((item) => item.bytes);
      for (const doc of selectedDocs) {
        if (doc.pages.length > 0) {
          const { blob } = await generateMultiPagePdfBlob(doc.pages, {
            fileName: doc.name,
            pageSize: doc.pdfMetadata.pageSize,
            orientation: doc.pdfMetadata.orientation,
            quality: doc.pdfMetadata.quality,
          });
          buffers.push(new Uint8Array(await blob.arrayBuffer()));
        } else if (doc.pdfMetadata.importedPdfDataUrl) {
          buffers.push(await dataUrlToUint8Array(doc.pdfMetadata.importedPdfDataUrl));
        }
      }

      const { bytes, pageCount } = await mergePdfBuffers(buffers);
      const check = await validatePdfBytes(bytes, pageCount);
      if (!check.valid) throw new Error(check.error || 'Validasi PDF gabungan gagal.');

      const fileName = sanitizeFileName(mergeOutputName || 'VISCANER_Gabungan', 'pdf');
      await triggerBlobDownload(
        new Blob([bytes.buffer as ArrayBuffer], { type: 'application/pdf' }),
        fileName
      );
      onToast(
        `Berhasil menggabungkan ${totalSources} sumber (${pageCount} halaman).`,
        'success'
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal menggabungkan PDF.', 'error');
    } finally {
      setPdfBusy(false);
    }
  };

  const handleLoadSinglePdf = async (file: File) => {
    if (file.size > MAX_PDF_TOOL_BYTES) {
      onToast('Ukuran file PDF melebihi batas aman 50 MB.', 'error');
      return;
    }
    setPdfBusy(true);
    setOptimizeResult(null);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const validation = await validatePdfBytes(bytes);
      if (!validation.valid) throw new Error(validation.error || 'File PDF tidak valid.');
      setActivePdf({
        id: `${Date.now()}_${file.name}`,
        name: file.name,
        bytes,
        pageCount: validation.pageCount,
        byteLength: validation.byteLength,
      });
      setSplitRange(validation.pageCount > 1 ? `1-${Math.min(2, validation.pageCount)}` : '1');
      setRotateRange('');
      onToast(`PDF "${file.name}" dimuat (${validation.pageCount} halaman).`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal memuat PDF.', 'error');
    } finally {
      setPdfBusy(false);
    }
  };

  const handleRunExtractPages = async () => {
    if (!activePdf) return;
    setPdfBusy(true);
    try {
      const indices = parsePageRangeExpression(splitRange, activePdf.pageCount);
      if (indices.length === 0) {
        throw new Error(
          `Rentang "${splitRange}" tidak valid untuk ${activePdf.pageCount} halaman.`
        );
      }
      const { bytes, pageCount } = await extractPdfPages(activePdf.bytes, indices);
      const base = activePdf.name.replace(/\.pdf$/i, '');
      const outName = sanitizeFileName(`${base}_hal_${splitRange.replace(/\s+/g, '')}`, 'pdf');
      await triggerBlobDownload(
        new Blob([bytes.buffer as ArrayBuffer], { type: 'application/pdf' }),
        outName
      );
      onToast(`${pageCount} halaman diekstrak ke "${outName}".`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal mengekstrak halaman.', 'error');
    } finally {
      setPdfBusy(false);
    }
  };

  const handleRunRotatePdf = async () => {
    if (!activePdf) return;
    setPdfBusy(true);
    try {
      const targetIndices = rotateRange.trim()
        ? parsePageRangeExpression(rotateRange, activePdf.pageCount)
        : undefined;
      if (rotateRange.trim() && (!targetIndices || targetIndices.length === 0)) {
        throw new Error('Rentang halaman putar tidak valid.');
      }
      const { bytes } = await rotatePdfBytes(activePdf.bytes, rotateAngle, targetIndices);
      const base = activePdf.name.replace(/\.pdf$/i, '');
      const outName = sanitizeFileName(`${base}_rot${rotateAngle}`, 'pdf');
      await triggerBlobDownload(
        new Blob([bytes.buffer as ArrayBuffer], { type: 'application/pdf' }),
        outName
      );
      onToast(`PDF diputar ${rotateAngle}° dan diunduh.`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal memutar PDF.', 'error');
    } finally {
      setPdfBusy(false);
    }
  };

  const handleRunOptimizePdf = async () => {
    if (!activePdf) return;
    setPdfBusy(true);
    try {
      const { bytes, pageCount, originalSize } = await optimizePdfBytes(activePdf.bytes);
      setOptimizeResult({ originalSize, optimizedSize: bytes.byteLength, pageCount });
      const base = activePdf.name.replace(/\.pdf$/i, '');
      const outName = sanitizeFileName(`${base}_compressed`, 'pdf');
      await triggerBlobDownload(
        new Blob([bytes.buffer as ArrayBuffer], { type: 'application/pdf' }),
        outName
      );
      onToast(`PDF dioptimasi (${formatBytes(bytes.byteLength)}) dan diunduh.`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal mengoptimasi PDF.', 'error');
    } finally {
      setPdfBusy(false);
    }
  };

  const handleCompressImageFile = async (file: File) => {
    setCompressBusy(true);
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error('Gagal membaca gambar.'));
        reader.readAsDataURL(file);
      });
      const img = await loadImageElement(dataUrl);
      const scale = Math.min(1, compressMaxWidth / Math.max(1, img.naturalWidth));
      const targetW = Math.max(1, Math.round(img.naturalWidth * scale));
      const targetH = Math.max(1, Math.round(img.naturalHeight * scale));

      const canvas = document.createElement('canvas');
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas 2D tidak tersedia.');
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, targetW, targetH);
      ctx.drawImage(img, 0, 0, targetW, targetH);

      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, 'image/jpeg', compressQuality)
      );
      canvas.width = 0;
      canvas.height = 0;
      if (!blob) throw new Error('Gagal mengompresi gambar.');

      const base = file.name.replace(/\.[^.]+$/, '');
      const outName = sanitizeFileName(`${base}_kompres`, 'jpg');
      await triggerBlobDownload(blob, outName);
      setCompressSummary({
        fileName: outName,
        originalSize: file.size,
        compressedSize: blob.size,
        dimensions: `${targetW} × ${targetH} px`,
      });
      onToast(`Gambar dikompresi ke ${formatBytes(blob.size)}.`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal mengompresi gambar.', 'error');
    } finally {
      setCompressBusy(false);
    }
  };

  // Backup handlers
  const handleExportBackup = async () => {
    setBusyBackup(true);
    try {
      const json = await dbService.exportBackupJson();
      const blob = new Blob([json], { type: 'application/json' });
      const dateStr = new Date().toISOString().slice(0, 10);
      triggerBlobDownload(blob, `VISCANER_Backup_${dateStr}.json`);
      const meta = await dbService.getBackupMetadata();
      setBackupMeta(meta);
      onToast('Backup arsip lokal JSON berhasil diunduh.', 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal membuat backup.', 'error');
    } finally {
      setBusyBackup(false);
    }
  };

  const handleSelectBackupFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const rawJson = await file.text();
      const validation = validateBackupJson(rawJson);
      if (!validation.valid) {
        onToast(validation.error || 'File backup tidak valid.', 'error');
        return;
      }
      setPendingRestore({
        fileName: file.name,
        rawJson,
        validation,
        strategy: 'keep-both',
      });
    } catch {
      onToast('Gagal membaca file backup JSON.', 'error');
    }
  };

  const handleConfirmRestore = async () => {
    if (!pendingRestore) return;
    setBusyBackup(true);
    try {
      const result = await dbService.importBackupJson(
        pendingRestore.rawJson,
        pendingRestore.strategy
      );
      await onReloadDocuments();
      const meta = await dbService.getBackupMetadata();
      setBackupMeta(meta);
      setPendingRestore(null);
      onToast(
        `Berhasil memulihkan ${result.imported} dokumen dan ${result.foldersImported} folder.`,
        'success'
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal memulihkan backup.', 'error');
    } finally {
      setBusyBackup(false);
    }
  };

  // Pastel Toolkit Grid Items (ONLY 100% genuine implemented tools)
  const pdfToolkitItems: FeatureGridItem[] = [
    {
      id: 'merge',
      label: 'Merge PDF',
      description: 'Gabungkan beberapa PDF & hasil scan menjadi satu file.',
      tone: 'rose',
      icon: <Combine className="w-5 h-5" />,
      onClick: () => selectWorkstationTool('merge'),
    },
    {
      id: 'split',
      label: 'Split PDF',
      description: 'Pisahkan rentang halaman tertentu menjadi file baru.',
      tone: 'amber',
      icon: <Scissors className="w-5 h-5" />,
      onClick: () => selectWorkstationTool('split'),
    },
    {
      id: 'compress',
      label: 'Compress PDF',
      description: 'Optimasi struktur objek PDF agar lebih ringkas.',
      tone: 'coral',
      icon: <Minimize2 className="w-5 h-5" />,
      onClick: () => selectWorkstationTool('optimize'),
    },
    {
      id: 'extract',
      label: 'Extract Pages',
      description: 'Ambil halaman pilihan (mis. 1, 3-5) dari dokumen PDF.',
      tone: 'yellow',
      icon: <Layers className="w-5 h-5" />,
      onClick: () => selectWorkstationTool('extract'),
    },
    {
      id: 'rotate',
      label: 'Rotate PDF',
      description: 'Putar halaman PDF 90°, 180°, atau 270° secara lokal.',
      tone: 'indigo',
      icon: <RotateCw className="w-5 h-5" />,
      onClick: () => selectWorkstationTool('rotate'),
    },
    {
      id: 'reorder',
      label: 'Reorder Pages',
      description: 'Susun ulang urutan halaman dokumen multi-halaman.',
      tone: 'blue',
      icon: <ArrowUpDown className="w-5 h-5" />,
      onClick: handleReorderPagesShortcut,
    },
  ];

  const convertAndOcrItems: FeatureGridItem[] = [
    {
      id: 'img-to-pdf',
      label: 'Image to PDF',
      description: 'Ubah beberapa foto JPG/PNG menjadi satu dokumen PDF.',
      tone: 'green',
      icon: <FileOutput className="w-5 h-5" />,
      onClick: () => void handleOpenImagePicker(),
    },
    {
      id: 'ocr-text',
      label: 'OCR to Text',
      description: 'Baca teks & tabel dari dokumen menggunakan Gemini AI.',
      tone: 'mint',
      icon: <ScanText className="w-5 h-5" />,
      onClick: handleOcrToText,
    },
    {
      id: 'ocr-word',
      label: 'OCR to Word',
      description: 'Ekspor hasil teks OCR menjadi file Word (.doc) rapi.',
      tone: 'sky',
      icon: <FileType2 className="w-5 h-5" />,
      onClick: handleOcrToWord,
    },
    {
      id: 'compress-img',
      label: 'Compress Image',
      description: 'Perkecil resolusi & ukuran foto dokumen secara lokal.',
      tone: 'blue',
      icon: <ImageIcon className="w-5 h-5" />,
      onClick: () => selectWorkstationTool('compress-image'),
    },
  ];

  const totalMergeCount = mergeQueue.length + selectedDocIdsForMerge.size;

  return (
    <div className="space-y-7">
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
        ref={mergePdfInputRef}
        type="file"
        accept="application/pdf,.pdf"
        multiple
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) {
            void handleAddMergeFiles(e.target.files);
            e.target.value = '';
          }
        }}
        className="sr-only"
      />
      <input
        ref={singlePdfInputRef}
        type="file"
        accept="application/pdf,.pdf"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void handleLoadSinglePdf(f);
          e.target.value = '';
        }}
        className="sr-only"
      />
      <input
        ref={compressImageInputRef}
        type="file"
        accept="image/*"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void handleCompressImageFile(f);
          e.target.value = '';
        }}
        className="sr-only"
      />
      <input
        ref={backupInputRef}
        type="file"
        accept="application/json,.json"
        onChange={(e) => void handleSelectBackupFile(e)}
        className="sr-only"
      />

      <div>
        <h1 className="font-display text-2xl font-bold text-[#172033]">PDF & Document Tools</h1>
        <p className="text-sm text-[#7A8495] mt-0.5">
          Seluruh alat PDF dan kompresi berjalan lokal di perangkat secara offline-first.
        </p>
      </div>

      {/* Section 1: PDF Toolkit */}
      <section className="space-y-3">
        <h2 className="font-display text-sm font-bold text-[#172033]">Process PDF Files</h2>
        <FeatureGrid items={pdfToolkitItems} variant="detailed" />
      </section>

      {/* Section 2: Convert & OCR */}
      <section className="space-y-3">
        <h2 className="font-display text-sm font-bold text-[#172033]">Convert & AI OCR</h2>
        <FeatureGrid items={convertAndOcrItems} variant="detailed" />
      </section>

      {/* Active Tool Interactive Workstation */}
      <section
        ref={workstationRef}
        className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 sm:p-6 space-y-5"
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="font-display text-base font-bold text-[#172033]">
              {activeTool === 'merge' && 'Merge PDF — Gabung Beberapa PDF'}
              {activeTool === 'split' && 'Split PDF — Pisahkan Halaman'}
              {activeTool === 'extract' && 'Extract Pages — Ambil Halaman Pilihan'}
              {activeTool === 'rotate' && 'Rotate PDF — Putar Orientasi Halaman'}
              {activeTool === 'optimize' && 'Compress / Optimize PDF'}
              {activeTool === 'compress-image' && 'Compress & Resize Image'}
            </h2>
            <p className="text-xs text-[#7A8495] mt-0.5">
              File diproses langsung di memori browser tanpa dikirim ke server eksternal.
            </p>
          </div>

          <div className="inline-flex flex-wrap items-center gap-1 p-1 rounded-2xl bg-[#F2F5FA]">
            {(
              [
                ['merge', 'Merge'],
                ['split', 'Split'],
                ['rotate', 'Rotate'],
                ['optimize', 'Compress'],
                ['compress-image', 'Image'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setActiveTool(id)}
                className={`px-3 py-1.5 rounded-xl text-xs font-semibold min-h-[34px] transition-colors ${
                  activeTool === id || (activeTool === 'extract' && id === 'split')
                    ? 'bg-white text-[#287FF5] shadow-xs'
                    : 'text-[#7A8495] hover:text-[#172033]'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {/* Merge Panel */}
        {activeTool === 'merge' && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-3">
              <SecondaryButton
                size="sm"
                disabled={pdfBusy}
                onClick={() => mergePdfInputRef.current?.click()}
              >
                <Upload className="w-4 h-4 text-[#287FF5]" />
                Tambah File PDF
              </SecondaryButton>
              <input
                type="text"
                value={mergeOutputName}
                onChange={(e) => setMergeOutputName(e.target.value)}
                placeholder="Nama file PDF gabungan..."
                className="rounded-xl border border-[#E8EDF4] bg-[#F7F9FC] focus:bg-white focus:border-[#287FF5] px-3.5 py-2 text-xs text-[#172033] min-h-[40px] min-w-[210px]"
              />
            </div>

            {mergeQueue.length > 0 && (
              <div className="divide-y divide-[#E8EDF4] rounded-2xl border border-[#E8EDF4]">
                {mergeQueue.map((item, idx) => (
                  <div
                    key={item.id}
                    className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs"
                  >
                    <div className="min-w-0">
                      <span className="font-mono text-[#7A8495] mr-2">{idx + 1}.</span>
                      <span className="font-semibold text-[#172033] truncate">{item.name}</span>
                      <span className="text-[#7A8495] ml-2 font-mono tabular-nums">
                        {item.pageCount} hal · {formatBytes(item.byteLength)}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        setMergeQueue((prev) => prev.filter((x) => x.id !== item.id))
                      }
                      aria-label={`Hapus ${item.name}`}
                      className="p-1.5 text-[#7A8495] hover:text-[#EB6464] rounded-lg"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                ))}
              </div>
            )}

            {activeDocuments.length > 0 && (
              <div className="space-y-2">
                <p className="text-xs font-semibold text-[#7A8495]">
                  Atau Centang Dokumen Tersimpan VISCANER
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2 max-h-44 overflow-y-auto">
                  {activeDocuments.map((doc) => {
                    const checked = selectedDocIdsForMerge.has(doc.id);
                    return (
                      <label
                        key={doc.id}
                        className={`flex items-center gap-2.5 rounded-2xl border p-2.5 cursor-pointer text-xs transition-colors ${
                          checked
                            ? 'border-[#287FF5] bg-[#EAF3FF]/50 text-[#172033]'
                            : 'border-[#E8EDF4] bg-white text-[#7A8495] hover:bg-[#F7F9FC]'
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleDocForMerge(doc.id)}
                          className="w-4 h-4 accent-[#287FF5]"
                        />
                        <div className="min-w-0">
                          <p className="font-semibold text-[#172033] truncate">{doc.name}</p>
                          <p className="text-[11px] text-[#7A8495] font-mono tabular-nums">
                            {doc.pageCount} hal
                          </p>
                        </div>
                      </label>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="flex items-center gap-3">
              <PrimaryButton
                size="sm"
                loading={pdfBusy}
                disabled={totalMergeCount < 2}
                onClick={() => void handleRunMergePdf()}
              >
                <FileDown className="w-4 h-4" />
                Gabungkan {totalMergeCount} Sumber & Unduh PDF
              </PrimaryButton>
              {totalMergeCount > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setMergeQueue([]);
                    setSelectedDocIdsForMerge(new Set());
                  }}
                  className="text-xs font-medium text-[#7A8495] hover:text-[#172033] px-2 py-2"
                >
                  Reset
                </button>
              )}
            </div>
          </div>
        )}

        {/* Single-PDF Panels (Split / Extract / Rotate / Optimize) */}
        {(activeTool === 'split' ||
          activeTool === 'extract' ||
          activeTool === 'rotate' ||
          activeTool === 'optimize') && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-[#F7F9FC] border border-[#E8EDF4] p-4">
              {activePdf ? (
                <div className="text-xs">
                  <p className="font-semibold text-[#172033]">{activePdf.name}</p>
                  <p className="text-[#7A8495] mt-0.5 font-mono tabular-nums">
                    {activePdf.pageCount} halaman · {formatBytes(activePdf.byteLength)}
                  </p>
                </div>
              ) : (
                <p className="text-xs text-[#7A8495]">
                  Pilih satu file PDF dari perangkat untuk diproses.
                </p>
              )}
              <SecondaryButton
                size="sm"
                disabled={pdfBusy}
                onClick={() => singlePdfInputRef.current?.click()}
              >
                <Upload className="w-4 h-4 text-[#287FF5]" />
                {activePdf ? 'Ganti File PDF' : 'Pilih File PDF'}
              </SecondaryButton>
            </div>

            {(activeTool === 'split' || activeTool === 'extract') && (
              <div className="space-y-3">
                <label className="block space-y-1.5 max-w-md">
                  <span className="text-xs font-medium text-[#7A8495]">
                    Rentang Halaman (contoh: 1-2, 4)
                  </span>
                  <input
                    type="text"
                    value={splitRange}
                    onChange={(e) => setSplitRange(e.target.value)}
                    disabled={!activePdf}
                    placeholder="1-2, 4"
                    className="w-full rounded-xl border border-[#E8EDF4] bg-white px-3.5 py-2.5 text-sm font-mono text-[#172033] disabled:bg-[#F7F9FC] min-h-[42px]"
                  />
                </label>
                <PrimaryButton
                  size="sm"
                  loading={pdfBusy}
                  disabled={!activePdf}
                  onClick={() => void handleRunExtractPages()}
                >
                  <Scissors className="w-4 h-4" />
                  Ekstrak Halaman & Unduh PDF
                </PrimaryButton>
              </div>
            )}

            {activeTool === 'rotate' && (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center gap-3">
                  <div className="space-y-1">
                    <span className="text-xs font-medium text-[#7A8495] block">Sudut Rotasi</span>
                    <div className="inline-flex items-center gap-1 p-1 bg-[#F2F5FA] rounded-xl">
                      {([90, 180, 270] as const).map((deg) => (
                        <button
                          key={deg}
                          type="button"
                          onClick={() => setRotateAngle(deg)}
                          className={`px-3 py-1.5 text-xs font-mono font-semibold rounded-lg min-h-[34px] ${
                            rotateAngle === deg
                              ? 'bg-white text-[#287FF5] shadow-xs'
                              : 'text-[#7A8495]'
                          }`}
                        >
                          +{deg}°
                        </button>
                      ))}
                    </div>
                  </div>
                  <label className="space-y-1 flex-1 min-w-[200px] max-w-xs">
                    <span className="text-xs font-medium text-[#7A8495] block">
                      Halaman Tertentu (kosong = semua)
                    </span>
                    <input
                      type="text"
                      value={rotateRange}
                      onChange={(e) => setRotateRange(e.target.value)}
                      disabled={!activePdf}
                      placeholder="Semua halaman"
                      className="w-full rounded-xl border border-[#E8EDF4] bg-white px-3.5 py-2 text-xs font-mono text-[#172033] disabled:bg-[#F7F9FC] min-h-[40px]"
                    />
                  </label>
                </div>
                <PrimaryButton
                  size="sm"
                  loading={pdfBusy}
                  disabled={!activePdf}
                  onClick={() => void handleRunRotatePdf()}
                >
                  <RotateCw className="w-4 h-4" />
                  Putar PDF & Unduh
                </PrimaryButton>
              </div>
            )}

            {activeTool === 'optimize' && (
              <div className="space-y-3">
                <p className="text-xs text-[#7A8495]">
                  Menyusun ulang objek internal PDF menggunakan Object Streams untuk ukuran yang lebih efisien.
                </p>
                {optimizeResult && (
                  <div className="rounded-2xl bg-[#EAF8F1] border border-[#38B87C]/25 px-4 py-3 text-xs text-[#172033] flex items-center gap-2">
                    <CheckCircle2 className="w-4 h-4 text-[#38B87C] shrink-0" />
                    <span>
                      Selesai ({optimizeResult.pageCount} hal):{' '}
                      <strong className="font-mono tabular-nums">
                        {formatBytes(optimizeResult.originalSize)}
                      </strong>{' '}
                      →{' '}
                      <strong className="font-mono tabular-nums">
                        {formatBytes(optimizeResult.optimizedSize)}
                      </strong>
                    </span>
                  </div>
                )}
                <PrimaryButton
                  size="sm"
                  loading={pdfBusy}
                  disabled={!activePdf}
                  onClick={() => void handleRunOptimizePdf()}
                >
                  <Minimize2 className="w-4 h-4" />
                  Optimasi PDF & Unduh
                </PrimaryButton>
              </div>
            )}
          </div>
        )}

        {/* Compress Image Panel */}
        {activeTool === 'compress-image' && (
          <div className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 max-w-xl">
              <label className="space-y-1.5">
                <span className="text-xs font-medium text-[#7A8495]">Lebar Maksimum</span>
                <select
                  value={compressMaxWidth}
                  onChange={(e) => setCompressMaxWidth(Number(e.target.value))}
                  className="w-full rounded-xl border border-[#E8EDF4] bg-white px-3.5 py-2 text-xs font-medium text-[#172033] min-h-[42px]"
                >
                  <option value={1200}>1200 px (Ringan)</option>
                  <option value={1600}>1600 px (Standar Dokumen)</option>
                  <option value={2200}>2200 px (Resolusi Tinggi)</option>
                </select>
              </label>
              <label className="space-y-1.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium text-[#7A8495]">Kualitas JPEG</span>
                  <span className="font-mono tabular-nums font-semibold text-[#172033]">
                    {Math.round(compressQuality * 100)}%
                  </span>
                </div>
                <input
                  type="range"
                  min={0.55}
                  max={0.95}
                  step={0.05}
                  value={compressQuality}
                  onChange={(e) => setCompressQuality(Number(e.target.value))}
                  className="w-full accent-[#287FF5] mt-2"
                />
              </label>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <PrimaryButton
                size="sm"
                loading={compressBusy}
                onClick={() => compressImageInputRef.current?.click()}
              >
                <Upload className="w-4 h-4" />
                Pilih Gambar & Kompres
              </PrimaryButton>
              {compressSummary && (
                <span className="text-xs text-[#7A8495]">
                  Hasil: <strong className="text-[#172033]">{compressSummary.dimensions}</strong> ·{' '}
                  <span className="font-mono tabular-nums">
                    {formatBytes(compressSummary.originalSize)} →{' '}
                    {formatBytes(compressSummary.compressedSize)}
                  </span>
                </span>
              )}
            </div>
          </div>
        )}
      </section>

      {/* Local Archive Backup & Restore */}
      <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 sm:p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-2">
          <div>
            <h2 className="font-display text-base font-bold text-[#172033]">
              Backup & Pemulihan Arsip Lokal
            </h2>
            <p className="mt-0.5 text-xs text-[#7A8495]">
              Cadangkan semua dokumen, folder, tag, dan pengaturan IndexedDB ke satu file JSON.
            </p>
          </div>
          {backupMeta?.lastExportedAt && (
            <p className="text-xs text-[#7A8495] whitespace-nowrap">
              Terakhir: {formatDocumentDate(backupMeta.lastExportedAt)}
            </p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <PrimaryButton
            size="sm"
            loading={busyBackup}
            disabled={documents.length === 0}
            onClick={() => void handleExportBackup()}
          >
            <Download className="w-4 h-4" />
            Unduh Backup ({documents.length})
          </PrimaryButton>
          <SecondaryButton
            size="sm"
            disabled={busyBackup}
            onClick={() => backupInputRef.current?.click()}
          >
            <Upload className="w-4 h-4 text-[#287FF5]" />
            Pulihkan Backup JSON
          </SecondaryButton>
        </div>

        {pendingRestore && (
          <div className="rounded-2xl bg-[#F7F9FC] border border-[#E8EDF4] p-4 space-y-3">
            <div className="text-xs space-y-1">
              <p className="font-semibold text-[#172033]">
                Backup Valid: {pendingRestore.fileName}
              </p>
              <p className="text-[#7A8495]">
                Skema v{pendingRestore.validation.schemaVersion} ·{' '}
                <span className="font-mono tabular-nums">
                  {pendingRestore.validation.documentCount}
                </span>{' '}
                dokumen ·{' '}
                <span className="font-mono tabular-nums">
                  {pendingRestore.validation.folderCount}
                </span>{' '}
                folder
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-4 text-xs text-[#172033]">
              <span className="font-medium text-[#7A8495]">Jika ID sama:</span>
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="radio"
                  name="restore-strategy"
                  checked={pendingRestore.strategy === 'keep-both'}
                  onChange={() =>
                    setPendingRestore((p) => (p ? { ...p, strategy: 'keep-both' } : null))
                  }
                  className="accent-[#287FF5]"
                />
                Simpan Keduanya
              </label>
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="radio"
                  name="restore-strategy"
                  checked={pendingRestore.strategy === 'overwrite'}
                  onChange={() =>
                    setPendingRestore((p) => (p ? { ...p, strategy: 'overwrite' } : null))
                  }
                  className="accent-[#287FF5]"
                />
                Timpa Lama
              </label>
            </div>
            <div className="flex items-center gap-2">
              <PrimaryButton size="sm" loading={busyBackup} onClick={() => void handleConfirmRestore()}>
                Konfirmasi Pulihkan
              </PrimaryButton>
              <SecondaryButton size="sm" onClick={() => setPendingRestore(null)}>
                Batal
              </SecondaryButton>
            </div>
          </div>
        )}
      </section>
    </div>
  );
};
