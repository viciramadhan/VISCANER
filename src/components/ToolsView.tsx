import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpDown,
  BookOpen,
  Combine,
  CreditCard,
  Download,
  Eraser,
  FileOutput,
  FileSpreadsheet,
  FileType2,
  Image as ImageIcon,
  Images,
  Languages,
  Layers,
  Minimize2,
  PenTool,
  QrCode,
  RotateCw,
  ScanText,
  Scissors,
  Search,
  Sparkles,
  Stamp,
  Upload,
  UserSquare2,
  X,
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

type ToolCategoryKey = 'all' | 'scan' | 'convert' | 'edit' | 'utility';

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

  const [activeCategory, setActiveCategory] = useState<ToolCategoryKey>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [showWhatsNew, setShowWhatsNew] = useState(false);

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

  const scanItems: FeatureGridItem[] = useMemo(
    () => [
      {
        id: 'id-card-scan',
        label: 'Kartu ID (A4)',
        description: 'Susun foto KTP/SIM sisi depan & belakang rapi ke 1 halaman A4 siap cetak.',
        tone: 'mint',
        icon: <CreditCard className="w-5 h-5" />,
        onClick: () => onOpenToolWorkspace('id-card-scan'),
      },
      {
        id: 'book-split',
        label: 'Mode Buku',
        description: 'Foto 2 halaman buku terbuka lalu belah otomatis menjadi halaman kiri & kanan.',
        tone: 'sky',
        icon: <BookOpen className="w-5 h-5" />,
        onClick: () => onOpenToolWorkspace('book-split'),
      },
      {
        id: 'passport-photo',
        label: 'Pas Foto Resmi',
        description: 'Crop 2×3, 3×4, 4×6 & Paspor, ganti latar merah/biru/putih + lembar cetak 4R.',
        tone: 'blue',
        icon: <UserSquare2 className="w-5 h-5" />,
        onClick: () => onOpenToolWorkspace('passport-photo'),
      },
      {
        id: 'ocr-to-text',
        label: 'Ekstrak Teks (OCR)',
        description: 'Ekstrak teks & tabel dari dokumen menggunakan AI OCR lalu ekspor .TXT.',
        tone: 'green',
        icon: <ScanText className="w-5 h-5" />,
        onClick: () => onOpenToolWorkspace('ocr-to-text'),
      },
    ],
    [onOpenToolWorkspace]
  );

  const convertItems: FeatureGridItem[] = useMemo(
    () => [
      {
        id: 'ocr-to-word',
        label: 'Ke Word (.docx)',
        description: 'Ubah hasil pindaian menjadi file Microsoft Word (.docx) asli siap edit.',
        tone: 'blue',
        icon: <FileType2 className="w-5 h-5" />,
        onClick: () => onOpenToolWorkspace('ocr-to-word'),
      },
      {
        id: 'scan-to-excel',
        label: 'Ke Excel (.xlsx)',
        description: 'Kenali tabel, nota, & rekap angka lalu edit sel dan ekspor ke Excel/CSV.',
        tone: 'green',
        icon: <FileSpreadsheet className="w-5 h-5" />,
        onClick: () => onOpenToolWorkspace('scan-to-excel'),
      },
      {
        id: 'ai-translate',
        label: 'Terjemahkan AI',
        description: 'Terjemahkan dokumen gambar/teks ke 10 bahasa dengan tata letak tetap rapi.',
        tone: 'indigo',
        icon: <Languages className="w-5 h-5" />,
        onClick: () => onOpenToolWorkspace('ai-translate'),
      },
      {
        id: 'image-to-pdf',
        label: 'Gambar ke PDF',
        description: 'Gabungkan kumpulan foto JPG/PNG menjadi satu dokumen PDF rapi.',
        tone: 'mint',
        icon: <FileOutput className="w-5 h-5" />,
        onClick: () => onOpenToolWorkspace('image-to-pdf'),
      },
      {
        id: 'pdf-to-image',
        label: 'Ke JPG & Panjang',
        description: 'Ekspor halaman dokumen ke Multi-JPG atau gabungkan jadi 1 Gambar Panjang.',
        tone: 'sky',
        icon: <Images className="w-5 h-5" />,
        onClick: () => onOpenToolWorkspace('pdf-to-image'),
      },
    ],
    [onOpenToolWorkspace]
  );

  const editItems: FeatureGridItem[] = useMemo(
    () => [
      {
        id: 'sign-document',
        label: 'Tanda Tangani',
        description: 'Buat atau unggah tanda tangan digital lalu pasang langsung ke dokumen.',
        tone: 'indigo',
        icon: <PenTool className="w-5 h-5" />,
        onClick: () => onOpenToolWorkspace('sign-document'),
      },
      {
        id: 'watermark-tool',
        label: 'Watermark & Waktu',
        description: 'Tambahkan tanda air anti-pemalsuan atau stempel tanggal/jam otomatis.',
        tone: 'blue',
        icon: <Stamp className="w-5 h-5" />,
        onClick: () => onOpenToolWorkspace('watermark-tool'),
      },
      {
        id: 'smart-eraser',
        label: 'Hapus Cerdas',
        description: 'Kuas penghapus pintar untuk membersihkan jari, noda, atau coretan kertas.',
        tone: 'mint',
        icon: <Eraser className="w-5 h-5" />,
        onClick: () => onOpenToolWorkspace('smart-eraser'),
      },
      {
        id: 'merge-pdf',
        label: 'Gabungkan PDF',
        description: 'Satukan beberapa file PDF & hasil scan menjadi satu dokumen utuh.',
        tone: 'rose',
        icon: <Combine className="w-5 h-5" />,
        onClick: () => onOpenToolWorkspace('merge-pdf'),
      },
      {
        id: 'split-pdf',
        label: 'Pisah Halaman PDF',
        description: 'Pisahkan halaman PDF menjadi beberapa file berdasarkan rentang.',
        tone: 'amber',
        icon: <Scissors className="w-5 h-5" />,
        onClick: () => onOpenToolWorkspace('split-pdf'),
      },
      {
        id: 'extract-pages',
        label: 'Ekstrak Halaman',
        description: 'Pilih nomor halaman tertentu dari PDF dan simpan sebagai file baru.',
        tone: 'yellow',
        icon: <Layers className="w-5 h-5" />,
        onClick: () => onOpenToolWorkspace('extract-pages'),
      },
      {
        id: 'rotate-pdf',
        label: 'Putar PDF',
        description: 'Putar halaman PDF 90°, 180°, atau 270° secara lokal & cepat.',
        tone: 'indigo',
        icon: <RotateCw className="w-5 h-5" />,
        onClick: () => onOpenToolWorkspace('rotate-pdf'),
      },
      {
        id: 'reorder-pages',
        label: 'Urutkan Halaman',
        description: 'Susun ulang atau hapus halaman PDF dan dokumen multi-halaman.',
        tone: 'blue',
        icon: <ArrowUpDown className="w-5 h-5" />,
        onClick: () => onOpenToolWorkspace('reorder-pages'),
      },
      {
        id: 'compress-pdf',
        label: 'Kompres PDF',
        description: 'Perkecil ukuran file PDF dengan preset Ringan, Sedang, atau Maksimal.',
        tone: 'coral',
        icon: <Minimize2 className="w-5 h-5" />,
        onClick: () => onOpenToolWorkspace('compress-pdf'),
      },
      {
        id: 'compress-image',
        label: 'Kompres Gambar',
        description: 'Perkecil ukuran & resolusi foto dokumen dengan pratinjau sebelum-sesudah.',
        tone: 'sky',
        icon: <ImageIcon className="w-5 h-5" />,
        onClick: () => onOpenToolWorkspace('compress-image'),
      },
    ],
    [onOpenToolWorkspace]
  );

  const utilityItems: FeatureGridItem[] = useMemo(
    () => [
      {
        id: 'qr-scanner',
        label: 'Scan Kode QR',
        description: 'Pindai QR dari kamera langsung atau galeri foto secara offline.',
        tone: 'mint',
        icon: <QrCode className="w-5 h-5" />,
        onClick: () => onOpenToolWorkspace('qr-scanner'),
      },
    ],
    [onOpenToolWorkspace]
  );

  const sections = useMemo(
    () => [
      { key: 'scan' as const, title: 'Scan Khusus', items: scanItems },
      { key: 'convert' as const, title: 'Konversi & Terjemahan', items: convertItems },
      { key: 'edit' as const, title: 'Edit Dokumen & PDF', items: editItems },
      { key: 'utility' as const, title: 'Utilitas', items: utilityItems },
    ],
    [scanItems, convertItems, editItems, utilityItems]
  );

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const visibleSections = useMemo(() => {
    return sections
      .filter((sec) => activeCategory === 'all' || sec.key === activeCategory)
      .map((sec) => ({
        ...sec,
        items: normalizedQuery
          ? sec.items.filter(
              (item) =>
                item.label.toLowerCase().includes(normalizedQuery) ||
                (item.description || '').toLowerCase().includes(normalizedQuery)
            )
          : sec.items,
      }))
      .filter((sec) => sec.items.length > 0);
  }, [sections, activeCategory, normalizedQuery]);

  const categoryTabs: { key: ToolCategoryKey; label: string }[] = [
    { key: 'all', label: 'Semua' },
    { key: 'scan', label: 'Scan' },
    { key: 'convert', label: 'Konversi' },
    { key: 'edit', label: 'Edit' },
    { key: 'utility', label: 'Utilitas' },
  ];

  const whatsNewFeatures: { id: ToolWorkspaceId; title: string; subtitle: string }[] = [
    {
      id: 'scan-to-excel',
      title: 'Scan ke Excel (.xlsx)',
      subtitle: 'Ekstrak tabel & struk ke spreadsheet yang bisa diedit selnya langsung.',
    },
    {
      id: 'ai-translate',
      title: 'Terjemahkan Dokumen AI',
      subtitle: 'Terjemahkan foto dokumen atau teks ke 10 bahasa dengan tata letak terjaga.',
    },
    {
      id: 'id-card-scan',
      title: 'Kartu ID (KTP / SIM) A4',
      subtitle: 'Gabungkan foto depan & belakang kartu ke 1 halaman A4 siap cetak.',
    },
    {
      id: 'book-split',
      title: 'Mode Buku (Belah 2 Halaman)',
      subtitle: 'Foto buku terbuka sekali, otomatis terbelah menjadi halaman kiri & kanan.',
    },
    {
      id: 'smart-eraser',
      title: 'Hapus Cerdas (Smart Eraser)',
      subtitle: 'Hapus jari, coretan, dan noda menggunakan kuas pencocok warna kertas.',
    },
    {
      id: 'watermark-tool',
      title: 'Watermark & Stempel Waktu',
      subtitle: 'Tambahkan tanda air anti-pemalsuan atau stempel tanggal/waktu.',
    },
  ];

  return (
    <div className="space-y-6">
      <input
        ref={backupInputRef}
        type="file"
        accept="application/json,.json"
        onChange={(e) => void handleSelectBackupFile(e)}
        className="sr-only"
      />

      {/* Top Header + Yang Baru trigger */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl font-bold text-[#172033]">Alat VISCANER</h1>
          <p className="text-xs sm:text-sm text-[#7A8495] mt-0.5">
            20 ruang kerja pemindaian, konversi Office, penyuntingan, dan utilitas dokumen.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setShowWhatsNew((prev) => !prev)}
          className="btn-press self-start sm:self-auto inline-flex items-center gap-2 rounded-xl border border-[#287FF5]/25 bg-[#EAF3FF] hover:bg-[#DCEBFF] px-3.5 py-2 text-xs font-semibold text-[#287FF5] min-h-[40px] whitespace-nowrap shrink-0"
        >
          <Sparkles className="w-4 h-4" />
          Yang Baru
        </button>
      </div>

      {/* Expandable "Yang Baru" Feature Spotlight */}
      {showWhatsNew && (
        <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 space-y-3.5 animate-view-in">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="font-display text-sm font-bold text-[#172033]">Fitur Baru VISCANER Pro</h2>
              <p className="text-xs text-[#7A8495]">Pilih fitur di bawah untuk langsung mencobanya.</p>
            </div>
            <button
              type="button"
              aria-label="Tutup panel Yang Baru"
              onClick={() => setShowWhatsNew(false)}
              className="w-9 h-9 rounded-xl bg-[#F7F9FC] hover:bg-[#EAF3FF] flex items-center justify-center text-[#7A8495]"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {whatsNewFeatures.map((feat) => (
              <div
                key={feat.id}
                className="rounded-2xl bg-[#F7F9FC] border border-[#E8EDF4] p-3.5 flex flex-col justify-between gap-3"
              >
                <div>
                  <p className="font-display text-sm font-bold text-[#172033]">{feat.title}</p>
                  <p className="mt-1 text-xs text-[#7A8495] leading-relaxed">{feat.subtitle}</p>
                </div>
                <button
                  type="button"
                  onClick={() => onOpenToolWorkspace(feat.id)}
                  className="btn-press self-start rounded-xl bg-[#287FF5] hover:bg-[#1C6FE0] px-3.5 py-1.5 text-xs font-semibold text-white min-h-[36px]"
                >
                  Coba Sekarang
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Search + CamScanner-Style Category Navigation Bar */}
      <div className="space-y-3">
        <div className="relative">
          <Search className="w-4 h-4 text-[#7A8495] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Cari alat (mis. Excel, Kartu ID, Terjemahkan, Watermark, QR)..."
            className="w-full rounded-2xl bg-white border border-[#E8EDF4] pl-10 pr-4 py-2.5 text-sm text-[#172033] placeholder:text-[#7A8495] shadow-soft min-h-[44px]"
          />
        </div>

        <div
          role="tablist"
          aria-label="Kategori alat VISCANER"
          className="flex items-center gap-1.5 overflow-x-auto no-scrollbar border-b border-[#E8EDF4] pb-1"
        >
          {categoryTabs.map((tab) => {
            const active = activeCategory === tab.key;
            return (
              <button
                key={tab.key}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setActiveCategory(tab.key)}
                className={`relative px-4 py-2.5 text-xs sm:text-sm font-semibold whitespace-nowrap shrink-0 min-h-[44px] transition-colors ${
                  active ? 'text-[#287FF5]' : 'text-[#7A8495] hover:text-[#172033]'
                }`}
              >
                {tab.label}
                {active && (
                  <span className="absolute left-3 right-3 bottom-0 h-0.5 rounded-full bg-[#287FF5]" />
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* Filtered Categorized Tool Grids */}
      {visibleSections.length === 0 ? (
        <div className="rounded-3xl bg-white border border-[#E8EDF4] p-8 text-center space-y-2">
          <p className="text-sm font-semibold text-[#172033]">Alat tidak ditemukan</p>
          <p className="text-xs text-[#7A8495]">
            Coba kata kunci lain atau klik tab &ldquo;Semua&rdquo;.
          </p>
        </div>
      ) : (
        <div className="space-y-6">
          {visibleSections.map((sec) => (
            <section key={sec.key} className="space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="font-display text-sm font-bold text-[#172033]">{sec.title}</h2>
                <span className="text-xs text-[#7A8495] font-mono tabular-nums">
                  {sec.items.length} alat
                </span>
              </div>
              <FeatureGrid items={sec.items} variant="detailed" />
            </section>
          ))}
        </div>
      )}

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
