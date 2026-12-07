import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowUpDown,
  Combine,
  Download,
  FileOutput,
  FileType2,
  Image as ImageIcon,
  Layers,
  Minimize2,
  PenTool,
  RotateCw,
  ScanText,
  Scissors,
  Upload,
} from 'lucide-react';
import {
  dbService,
  validateBackupJson,
  type BackupValidationResult,
} from '../services/dbService';
import { triggerBlobDownload } from '../services/pdfService';
import type {
  BackupMetadataRecord,
  ScannedDocument,
  ToolWorkspaceId,
} from '../types/document';
import { formatDocumentDate } from '../utils/formatters';
import { PrimaryButton, SecondaryButton } from './ui/DesignPrimitives';
import { FeatureGrid, type FeatureGridItem } from './ui/FeatureGrid';

interface ToolsViewProps {
  documents: ScannedDocument[];
  onOpenToolWorkspace: (toolId: ToolWorkspaceId) => void;
  onReloadDocuments: () => Promise<void>;
  onToast: (message: string, tone?: 'info' | 'success' | 'error') => void;
}

export const ToolsView: React.FC<ToolsViewProps> = ({
  documents,
  onOpenToolWorkspace,
  onReloadDocuments,
  onToast,
}) => {
  const backupInputRef = useRef<HTMLInputElement | null>(null);

  const [busyBackup, setBusyBackup] = useState(false);
  const [backupMeta, setBackupMeta] = useState<BackupMetadataRecord | undefined>(undefined);
  const [pendingRestore, setPendingRestore] = useState<{
    fileName: string;
    rawJson: string;
    validation: BackupValidationResult;
    strategy: 'keep-both' | 'overwrite';
  } | null>(null);

  useEffect(() => {
    void dbService.getBackupMetadata().then(setBackupMeta);
  }, []);

  // Backup handlers
  const handleExportBackup = async () => {
    setBusyBackup(true);
    try {
      const json = await dbService.exportBackupJson();
      const blob = new Blob([json], { type: 'application/json' });
      const dateStr = new Date().toISOString().slice(0, 10);
      await triggerBlobDownload(blob, `VISCANER_Backup_${dateStr}.json`);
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

  // Dedicated workspace navigation items — each card navigates to its own screen
  const pdfToolkitItems: FeatureGridItem[] = [
    {
      id: 'merge-pdf',
      label: 'Merge PDF',
      description: 'Gabungkan beberapa file PDF & hasil scan menjadi satu dokumen.',
      tone: 'rose',
      icon: <Combine className="w-5 h-5" />,
      onClick: () => onOpenToolWorkspace('merge-pdf'),
    },
    {
      id: 'split-pdf',
      label: 'Split PDF',
      description: 'Pisahkan halaman PDF menjadi beberapa file berdasarkan rentang.',
      tone: 'amber',
      icon: <Scissors className="w-5 h-5" />,
      onClick: () => onOpenToolWorkspace('split-pdf'),
    },
    {
      id: 'compress-pdf',
      label: 'Compress PDF',
      description: 'Kompres gambar & struktur PDF dengan pilihan Ringan, Sedang, Maksimal.',
      tone: 'coral',
      icon: <Minimize2 className="w-5 h-5" />,
      onClick: () => onOpenToolWorkspace('compress-pdf'),
    },
    {
      id: 'extract-pages',
      label: 'Extract Pages',
      description: 'Pilih nomor halaman tertentu dari PDF dan simpan sebagai file baru.',
      tone: 'yellow',
      icon: <Layers className="w-5 h-5" />,
      onClick: () => onOpenToolWorkspace('extract-pages'),
    },
    {
      id: 'rotate-pdf',
      label: 'Rotate PDF',
      description: 'Putar halaman PDF 90°, 180°, atau 270° secara lokal & cepat.',
      tone: 'indigo',
      icon: <RotateCw className="w-5 h-5" />,
      onClick: () => onOpenToolWorkspace('rotate-pdf'),
    },
    {
      id: 'reorder-pages',
      label: 'Reorder Pages',
      description: 'Susun ulang atau hapus halaman PDF dan dokumen multi-halaman.',
      tone: 'blue',
      icon: <ArrowUpDown className="w-5 h-5" />,
      onClick: () => onOpenToolWorkspace('reorder-pages'),
    },
  ];

  const convertSignOcrItems: FeatureGridItem[] = [
    {
      id: 'sign-document',
      label: 'TTD Dokumen',
      description: 'Buat atau unggah tanda tangan digital lalu pasang langsung ke dokumen.',
      tone: 'indigo',
      icon: <PenTool className="w-5 h-5" />,
      onClick: () => onOpenToolWorkspace('sign-document'),
    },
    {
      id: 'image-to-pdf',
      label: 'Image to PDF',
      description: 'Ubah beberapa foto JPG/PNG menjadi satu PDF dengan pengaturan rapi.',
      tone: 'green',
      icon: <FileOutput className="w-5 h-5" />,
      onClick: () => onOpenToolWorkspace('image-to-pdf'),
    },
    {
      id: 'ocr-to-text',
      label: 'OCR to Text',
      description: 'Ekstrak teks & tabel dari dokumen menggunakan AI OCR lalu ekspor .TXT.',
      tone: 'mint',
      icon: <ScanText className="w-5 h-5" />,
      onClick: () => onOpenToolWorkspace('ocr-to-text'),
    },
    {
      id: 'ocr-to-word',
      label: 'OCR to Word',
      description: 'Ubah teks dokumen hasil OCR menjadi file Microsoft Word (.docx) asli.',
      tone: 'sky',
      icon: <FileType2 className="w-5 h-5" />,
      onClick: () => onOpenToolWorkspace('ocr-to-word'),
    },
    {
      id: 'compress-image',
      label: 'Compress Image',
      description: 'Perkecil ukuran & resolusi foto dokumen dengan pratinjau sebelum-sesudah.',
      tone: 'blue',
      icon: <ImageIcon className="w-5 h-5" />,
      onClick: () => onOpenToolWorkspace('compress-image'),
    },
  ];

  return (
    <div className="space-y-7">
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
          Pilih alat untuk membuka ruang kerja khusus. Seluruh alat PDF, TTD, dan kompresi berjalan lokal di perangkat.
        </p>
      </div>

      {/* Section 1: PDF Toolkit */}
      <section className="space-y-3">
        <h2 className="font-display text-sm font-bold text-[#172033]">Process PDF Files</h2>
        <FeatureGrid items={pdfToolkitItems} variant="detailed" />
      </section>

      {/* Section 2: Convert, Sign & AI OCR */}
      <section className="space-y-3">
        <h2 className="font-display text-sm font-bold text-[#172033]">
          Convert, TTD & AI OCR
        </h2>
        <FeatureGrid items={convertSignOcrItems} variant="detailed" />
      </section>

      {/* Section 3: Local Archive Backup & Restore */}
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
              <PrimaryButton
                size="sm"
                loading={busyBackup}
                onClick={() => void handleConfirmRestore()}
              >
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
