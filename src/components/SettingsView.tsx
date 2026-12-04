import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Check,
  Database,
  Download,
  Globe,
  HardDrive,
  Info,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Tag,
  Trash2,
  Upload,
  User,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import { jsPDF } from 'jspdf';
import {
  getApiBaseUrl,
  resolveApiUrl,
  saveCustomApiBaseUrl,
} from '../services/apiConfig';
import { isCameraSupported } from '../services/cameraService';
import { dbService } from '../services/dbService';
import {
  getRuntimePlatformLabel,
  isNativePlatform,
  saveBlobToDevice,
} from '../services/nativeBridge';
import {
  getOpenCVSource,
  getOpenCVStatus,
  loadOpenCV,
  subscribeOpenCVStatus,
  type OpenCVStatus,
} from '../services/opencvLoader';
import { validatePdfBytes } from '../services/pdfService';
import {
  DEFAULT_CATEGORIES,
  type AppLanguage,
  type BackupMetadataRecord,
  type CaptureResolutionPreset,
  type FilterMode,
  type LocalUserProfile,
  type PdfPageSize,
} from '../types/document';
import { formatBytes, formatDocumentDate } from '../utils/formatters';
import { ANDROID_PACKAGE_ID, APP_VERSION, getTranslations } from '../utils/i18n';
import { PWAInstallButton } from './PWAInstallButton';
import { PrimaryButton, SecondaryButton } from './ui/DesignPrimitives';
import { ViscanerLogo } from './ui/ViscanerLogo';

interface SettingsViewProps {
  profile: LocalUserProfile;
  onUpdateProfile: (next: LocalUserProfile) => void;
  onClearAllDocuments: () => Promise<void>;
  onReloadDocuments?: () => Promise<void>;
  onReplayOnboarding: () => void;
  onToast: (message: string, tone?: 'info' | 'success' | 'error') => void;
}

interface QaCheckItem {
  id: string;
  label: string;
  status: 'PASS' | 'FAIL' | 'NOT TESTED';
  detail: string;
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  profile,
  onUpdateProfile,
  onClearAllDocuments,
  onReloadDocuments,
  onReplayOnboarding,
  onToast,
}) => {
  const t = getTranslations(profile.language);
  const backupInputRef = useRef<HTMLInputElement | null>(null);

  const [language, setLanguage] = useState<AppLanguage>(profile.language ?? 'id');
  const [displayName, setDisplayName] = useState(profile.displayName);
  const [workspaceLabel, setWorkspaceLabel] = useState(profile.workspaceLabel);
  const [defaultFilter, setDefaultFilter] = useState<FilterMode>(profile.defaultFilter);
  const [defaultPdfSize, setDefaultPdfSize] = useState<PdfPageSize>(profile.defaultPdfSize);
  const [defaultPdfQuality, setDefaultPdfQuality] = useState(profile.defaultPdfQuality);
  const [defaultResolution, setDefaultResolution] = useState<CaptureResolutionPreset>(
    profile.defaultResolution ?? 'hd'
  );
  const [autoCaptureDefault, setAutoCaptureDefault] = useState(profile.autoCaptureDefault);
  const [customCategories, setCustomCategories] = useState<string[]>(
    profile.customCategories ?? []
  );
  const [newCategoryInput, setNewCategoryInput] = useState('');

  const [saving, setSaving] = useState(false);
  const [backupBusy, setBackupBusy] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [cvStatus, setCvStatus] = useState<OpenCVStatus>(getOpenCVStatus());
  const [backupMeta, setBackupMeta] = useState<BackupMetadataRecord | undefined>(undefined);
  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [backendStatus, setBackendStatus] = useState<{
    state: 'idle' | 'checking' | 'connected' | 'unreachable';
    message: string;
  }>({
    state: 'idle',
    message: 'Belum diperiksa. Ketuk "Periksa Koneksi" untuk menguji server AI OCR.',
  });

  const [stats, setStats] = useState<{
    documentCount: number;
    trashedCount: number;
    pageCount: number;
    folderCount: number;
    estimatedBytes: number;
    quotaBytes: number | null;
    usageBytes: number | null;
    percentUsed: number | null;
    nearQuotaLimit: boolean;
  } | null>(null);

  const [qaRunning, setQaRunning] = useState(false);
  const [apiProxyInput, setApiProxyInput] = useState(() => getApiBaseUrl());
  const [qaChecks, setQaChecks] = useState<QaCheckItem[]>([
    {
      id: 'idb',
      label: 'IndexedDB Read/Write/Delete',
      status: 'NOT TESTED',
      detail: 'Klik "Jalankan Uji Mandiri" untuk menguji penyimpanan lokal.',
    },
    {
      id: 'pdf',
      label: 'PDF Engine (jsPDF + pdf-lib Validation)',
      status: 'NOT TESTED',
      detail: 'Membuat dan memvalidasi biner PDF nyata di memori browser.',
    },
    {
      id: 'api',
      label: 'Backend Server & API Health',
      status: 'NOT TESTED',
      detail: 'Memeriksa endpoint /api/health pada server proxy.',
    },
    {
      id: 'vision',
      label: 'Canvas 2D & Computer Vision Engine',
      status: 'NOT TESTED',
      detail: 'Memeriksa dukungan Canvas 2D dan status OpenCV.js.',
    },
    {
      id: 'camera-hw',
      label: 'Tangkapan Kamera Fisik & Gestur Sentuh Perangkat',
      status: 'NOT TESTED',
      detail: 'Memerlukan sesi kamera interaktif langsung dari pengguna.',
    },
  ]);

  const refreshStats = async () => {
    const [s, meta] = await Promise.all([
      dbService.getStorageStats(),
      dbService.getBackupMetadata(),
    ]);
    setStats(s);
    setBackupMeta(meta);
  };

  useEffect(() => {
    void refreshStats();
    const unsubCv = subscribeOpenCVStatus(setCvStatus);
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      unsubCv();
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  const handleLanguageChange = async (nextLang: AppLanguage) => {
    setLanguage(nextLang);
    try {
      const updated = await dbService.saveUserProfile({ language: nextLang });
      onUpdateProfile(updated);
      onToast(
        nextLang === 'en'
          ? 'Language switched to English.'
          : 'Bahasa aplikasi diubah ke Bahasa Indonesia.',
        'success'
      );
    } catch {
      onToast('Gagal menyimpan pilihan bahasa.', 'error');
    }
  };

  const handleExportBackup = async () => {
    setBackupBusy(true);
    try {
      const json = await dbService.exportBackupJson();
      const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
      const dateStr = new Date().toISOString().slice(0, 10);
      const res = await saveBlobToDevice(blob, `VISCANER_Backup_${dateStr}.json`);
      await refreshStats();
      onToast(
        res.mode === 'native-documents'
          ? 'Backup JSON disimpan ke folder Documents/VISCANER.'
          : 'File backup JSON VISCANER berhasil diekspor.',
        'success'
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal mengekspor backup JSON.', 'error');
    } finally {
      setBackupBusy(false);
    }
  };

  const handleImportBackupFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    setBackupBusy(true);
    try {
      const text = await file.text();
      const result = await dbService.importBackupJson(text, 'keep-both');
      if (onReloadDocuments) {
        await onReloadDocuments();
      }
      await refreshStats();
      onToast(
        `Pemulihan selesai: ${result.imported} dokumen dan ${result.foldersImported} folder dipulihkan.`,
        'success'
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'File backup JSON tidak valid.', 'error');
    } finally {
      setBackupBusy(false);
    }
  };

  const handleCheckBackend = async () => {
    setBackendStatus({ state: 'checking', message: 'Menghubungi endpoint /api/health...' });
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 7000);
    const started = performance.now();

    try {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        throw new Error('Perangkat sedang offline.');
      }
      const resp = await fetch(resolveApiUrl('/api/health'), { signal: controller.signal });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = (await resp.json()) as { ok?: boolean; version?: string };
      if (!data.ok) throw new Error('Respons server tidak valid.');
      const ms = Math.round(performance.now() - started);
      setBackendStatus({
        state: 'connected',
        message: `Terhubung ke backend VISCANER (${ms} ms). AI OCR dan Ringkasan siap digunakan.`,
      });
    } catch (err) {
      const isAbort =
        (err instanceof DOMException && err.name === 'AbortError') ||
        (err instanceof Error && err.name === 'AbortError');
      setBackendStatus({
        state: 'unreachable',
        message: isAbort
          ? 'Koneksi timeout (7 detik). Periksa URL Server Proxy AI OCR atau koneksi internet.'
          : err instanceof Error
            ? `Backend belum terhubung (${err.message}). Fitur scan, crop, filter, dan PDF tetap berjalan penuh secara offline.`
            : 'Backend belum terhubung.',
      });
    } finally {
      window.clearTimeout(timer);
    }
  };

  const handleAddCategory = () => {
    const trimmed = newCategoryInput.trim();
    if (!trimmed) return;
    const exists =
      DEFAULT_CATEGORIES.some((c) => c.toLowerCase() === trimmed.toLowerCase()) ||
      customCategories.some((c) => c.toLowerCase() === trimmed.toLowerCase());
    if (exists) {
      onToast('Kategori tersebut sudah tersedia.', 'info');
      return;
    }
    setCustomCategories((prev) => [...prev, trimmed]);
    setNewCategoryInput('');
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const updated = await dbService.saveUserProfile({
        language,
        displayName: displayName.trim() || 'Pengguna Lokal',
        workspaceLabel: workspaceLabel.trim() || 'Ruang Dokumen Pribadi',
        defaultFilter,
        defaultPdfSize,
        defaultPdfQuality,
        defaultResolution,
        autoCaptureDefault,
        customCategories,
      });
      onUpdateProfile(updated);
      onToast('Pengaturan berhasil disimpan di IndexedDB.', 'success');
    } catch {
      onToast('Gagal menyimpan pengaturan.', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleClear = async () => {
    await onClearAllDocuments();
    await refreshStats();
    setConfirmClear(false);
  };

  const handleRunDiagnostics = async () => {
    setQaRunning(true);
    const results: QaCheckItem[] = [];

    const idbRes = await dbService.runStorageSelfTest();
    results.push({
      id: 'idb',
      label: 'IndexedDB Read/Write/Delete',
      status: idbRes.ok ? 'PASS' : 'FAIL',
      detail: idbRes.ok
        ? `Transaksi baca/tulis/hapus berhasil dalam ${idbRes.latencyMs} ms.`
        : idbRes.error || 'Gagal mengakses IndexedDB.',
    });

    try {
      const testPdf = new jsPDF({ unit: 'mm', format: 'a4' });
      testPdf.text('VISCANER QA Self-Test', 14, 20);
      const buf = new Uint8Array(testPdf.output('arraybuffer'));
      const check = await validatePdfBytes(buf, 1);
      results.push({
        id: 'pdf',
        label: 'PDF Engine (jsPDF + pdf-lib Validation)',
        status: check.valid ? 'PASS' : 'FAIL',
        detail: check.valid
          ? `Header %PDF- valid, ${check.pageCount} halaman terbaca (${formatBytes(check.byteLength)}).`
          : check.error || 'Validasi PDF gagal.',
      });
    } catch (err) {
      results.push({
        id: 'pdf',
        label: 'PDF Engine (jsPDF + pdf-lib Validation)',
        status: 'FAIL',
        detail: err instanceof Error ? err.message : 'PDF self-test gagal.',
      });
    }

    const healthController = new AbortController();
    const healthTimer = window.setTimeout(() => healthController.abort(), 8000);
    try {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        throw new Error('Perangkat sedang offline');
      }
      const healthUrl = resolveApiUrl('/api/health');
      const resp = await fetch(healthUrl, { signal: healthController.signal });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const json = (await resp.json()) as { ok?: boolean; service?: string; version?: string };
      const ok = json.ok === true;
      results.push({
        id: 'api',
        label: 'Backend Server & API Health',
        status: ok ? 'PASS' : 'FAIL',
        detail: ok
          ? `Server aktif (${json.service || 'VISCANER'} v${json.version || APP_VERSION}) — endpoint /api/ocr dan /api/ai/* siap.`
          : 'Respons health check tidak valid.',
      });
    } catch (err) {
      const isAbort =
        (err instanceof DOMException && err.name === 'AbortError') ||
        (err instanceof Error && err.name === 'AbortError');
      results.push({
        id: 'api',
        label: 'Backend Server & API Health',
        status: 'FAIL',
        detail: isAbort
          ? 'Waktu tunggu pemeriksaan server habis (8 detik). Periksa koneksi internet atau URL Server Proxy.'
          : err instanceof Error
            ? `Server tidak terjangkau (mode offline atau error: ${err.message}).`
            : 'Server tidak terjangkau.',
      });
    } finally {
      window.clearTimeout(healthTimer);
    }

    try {
      const c = document.createElement('canvas');
      c.width = 16;
      c.height = 16;
      const ctx = c.getContext('2d');
      const canvasOk = Boolean(ctx);
      c.width = 0;
      c.height = 0;
      const cv = getOpenCVStatus();
      const cvSource = getOpenCVSource();
      const cvSourceText =
        cvSource === 'local'
          ? 'OpenCV lokal (/vendor/opencv.js — siap offline)'
          : cvSource === 'cdn'
            ? 'OpenCV via CDN (memerlukan internet saat muat awal; Canvas-CV fallback siap offline)'
            : 'Canvas-CV lokal bawaan (aktif offline tanpa OpenCV CDN)';
      results.push({
        id: 'vision',
        label: 'Canvas 2D & Computer Vision Engine',
        status: canvasOk ? 'PASS' : 'FAIL',
        detail: canvasOk
          ? `Canvas 2D aktif · Status OpenCV: ${cv} · Sumber: ${cvSourceText}.`
          : 'Canvas 2D context tidak tersedia.',
      });
    } catch {
      results.push({
        id: 'vision',
        label: 'Canvas 2D & Computer Vision Engine',
        status: 'FAIL',
        detail: 'Gagal inisialisasi Canvas 2D.',
      });
    }

    const camApi = isCameraSupported();
    results.push({
      id: 'camera-hw',
      label: 'Tangkapan Kamera Fisik & Gestur Sentuh Perangkat',
      status: 'NOT TESTED',
      detail: camApi
        ? 'MediaDevices API tersedia, namun izin & tangkapan kamera fisik harus diuji langsung di layar Scan.'
        : 'Browser ini tidak mengekspos MediaDevices API (gunakan Kamera Native atau Galeri).',
    });

    setQaChecks(results);
    setQaRunning(false);
    onToast('Uji mandiri diagnostik selesai.', 'info');
  };

  const cvLabel =
    cvStatus === 'ready'
      ? 'OpenCV.js WebAssembly aktif'
      : cvStatus === 'loading'
        ? 'Sedang memuat OpenCV.js...'
        : cvStatus === 'fallback'
          ? 'Mesin Canvas CV lokal aktif (Offline-ready)'
          : 'OpenCV.js siap dimuat saat dibutuhkan';

  return (
    <div className="space-y-6 max-w-3xl">
      <input
        ref={backupInputRef}
        type="file"
        accept="application/json,.json"
        onChange={(e) => void handleImportBackupFile(e)}
        className="sr-only"
      />

      <div>
        <h1 className="font-display text-2xl font-bold text-[#172033]">{t.settingsTitle}</h1>
        <p className="text-sm text-[#7A8495] mt-0.5">{t.settingsSubtitle}</p>
      </div>

      {/* Language Selector Card */}
      <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 sm:p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="w-11 h-11 rounded-2xl bg-[#EAF3FF] text-[#287FF5] flex items-center justify-center shrink-0">
            <Globe className="w-5 h-5" />
          </div>
          <div>
            <h2 className="font-display text-base font-bold text-[#172033]">{t.languageLabel}</h2>
            <p className="text-xs text-[#7A8495]">{t.languageHint}</p>
          </div>
        </div>
        <div className="inline-flex items-center gap-1 p-1 rounded-2xl bg-[#F2F5FA] self-start sm:self-auto">
          {(
            [
              ['id', 'Indonesia'],
              ['en', 'English'],
            ] as const
          ).map(([code, label]) => (
            <button
              key={code}
              type="button"
              onClick={() => void handleLanguageChange(code)}
              className={`btn-press px-4 py-2 rounded-xl text-xs font-semibold min-h-[38px] transition-colors ${
                language === code
                  ? 'bg-white text-[#287FF5] shadow-xs'
                  : 'text-[#7A8495] hover:text-[#172033]'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </section>

      {/* Local Storage Space & Backup/Restore Card */}
      {stats && (
        <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 sm:p-6 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-3">
              <div className="w-11 h-11 rounded-2xl bg-[#EAF3FF] text-[#287FF5] flex items-center justify-center">
                <Database className="w-5 h-5" />
              </div>
              <div>
                <h2 className="font-display text-base font-bold text-[#172033]">
                  Local Storage Space
                </h2>
                <p className="text-xs text-[#7A8495]">
                  Arsip permanen di IndexedDB perangkat ini (viscaner-local-db)
                </p>
              </div>
            </div>
            {backupMeta?.lastExportedAt && (
              <span className="text-xs text-[#7A8495]">
                Backup: {formatDocumentDate(backupMeta.lastExportedAt)}
              </span>
            )}
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
            <div>
              <p className="text-xs text-[#7A8495]">Dokumen Aktif</p>
              <p className="font-mono text-xl font-bold tabular-nums text-[#172033]">
                {stats.documentCount}
              </p>
            </div>
            <div>
              <p className="text-xs text-[#7A8495]">Di Sampah</p>
              <p className="font-mono text-xl font-bold tabular-nums text-[#172033]">
                {stats.trashedCount}
              </p>
            </div>
            <div>
              <p className="text-xs text-[#7A8495]">Total Halaman</p>
              <p className="font-mono text-xl font-bold tabular-nums text-[#172033]">
                {stats.pageCount}
              </p>
            </div>
            <div>
              <p className="text-xs text-[#7A8495]">Ukuran Arsip</p>
              <p className="font-mono text-xl font-bold tabular-nums text-[#287FF5]">
                {formatBytes(stats.estimatedBytes)}
              </p>
            </div>
          </div>

          {stats.quotaBytes !== null && stats.usageBytes !== null && (
            <div className="space-y-2">
              <div className="h-2.5 w-full rounded-full bg-[#EAF3FF] overflow-hidden">
                <div
                  className={`h-full rounded-full transition-all ${
                    stats.nearQuotaLimit ? 'bg-[#F2B94B]' : 'bg-[#287FF5]'
                  }`}
                  style={{ width: `${Math.min(100, Math.max(3, stats.percentUsed ?? 0))}%` }}
                />
              </div>
              <div className="flex items-center justify-between text-xs text-[#7A8495] font-mono tabular-nums">
                <span>
                  {formatBytes(stats.usageBytes)} / {formatBytes(stats.quotaBytes)}
                </span>
                <span>{stats.percentUsed ?? 0}%</span>
              </div>
              {stats.nearQuotaLimit && (
                <div className="flex items-center gap-2 rounded-2xl bg-[#FFF6E4] border border-[#F2B94B]/30 px-3.5 py-2.5 text-xs text-[#172033]">
                  <AlertTriangle className="w-4 h-4 text-[#E6A024] shrink-0" />
                  <span>
                    Kapasitas penyimpanan mendekati batas kuota. Buat backup JSON dan kosongkan Sampah.
                  </span>
                </div>
              )}
            </div>
          )}

          {/* Direct Backup & Restore Controls */}
          <div className="pt-3 border-t border-[#E8EDF4] space-y-3">
            <div>
              <p className="text-sm font-semibold text-[#172033]">{t.backupTitle}</p>
              <p className="text-xs text-[#7A8495]">{t.backupDescription}</p>
            </div>
            <div className="flex flex-wrap items-center gap-2.5">
              <PrimaryButton size="sm" loading={backupBusy} onClick={() => void handleExportBackup()}>
                <Download className="w-3.5 h-3.5" />
                {t.exportBackup}
              </PrimaryButton>
              <SecondaryButton
                size="sm"
                disabled={backupBusy}
                onClick={() => backupInputRef.current?.click()}
              >
                <Upload className="w-3.5 h-3.5 text-[#287FF5]" />
                {t.importBackup}
              </SecondaryButton>
            </div>
          </div>

          <div className="pt-3 border-t border-[#E8EDF4]">
            {!confirmClear ? (
              <button
                type="button"
                onClick={() => setConfirmClear(true)}
                disabled={stats.documentCount === 0 && stats.trashedCount === 0}
                className="btn-press inline-flex items-center gap-2 rounded-xl border border-[#EB6464]/30 bg-[#FDEFEF] hover:bg-[#fbdcdc] disabled:opacity-45 px-4 py-2.5 text-xs font-semibold text-[#EB6464] min-h-[42px]"
              >
                <Trash2 className="w-4 h-4" />
                Hapus Seluruh Dokumen & Folder Lokal
              </button>
            ) : (
              <div className="flex flex-wrap items-center gap-2.5">
                <span className="text-xs font-semibold text-[#EB6464]">
                  Hapus permanen semua dokumen dan folder?
                </span>
                <button
                  type="button"
                  onClick={() => void handleClear()}
                  className="rounded-xl bg-[#EB6464] hover:bg-[#D95151] px-3.5 py-2 text-xs font-semibold text-white min-h-[40px]"
                >
                  Ya, Hapus Semua
                </button>
                <SecondaryButton size="sm" onClick={() => setConfirmClear(false)}>
                  Batal
                </SecondaryButton>
              </div>
            )}
          </div>
        </section>
      )}

      {/* Profile & Scanner Preferences */}
      <form
        onSubmit={(e) => void handleSave(e)}
        className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 sm:p-6 space-y-5"
      >
        <div className="flex items-center gap-2.5">
          <User className="w-5 h-5 text-[#287FF5]" />
          <h2 className="font-display text-base font-bold text-[#172033]">
            Identitas & Preferensi Pemindaian
          </h2>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-[#7A8495]">Nama Pengguna</span>
            <input
              type="text"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              maxLength={60}
              className="w-full rounded-xl border border-[#E8EDF4] bg-[#F7F9FC] focus:bg-white focus:border-[#287FF5] px-3.5 py-2.5 text-sm text-[#172033] min-h-[44px]"
            />
          </label>
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-[#7A8495]">Label Ruang Kerja</span>
            <input
              type="text"
              value={workspaceLabel}
              onChange={(e) => setWorkspaceLabel(e.target.value)}
              maxLength={80}
              className="w-full rounded-xl border border-[#E8EDF4] bg-[#F7F9FC] focus:bg-white focus:border-[#287FF5] px-3.5 py-2.5 text-sm text-[#172033] min-h-[44px]"
            />
          </label>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-[#7A8495]">Filter Bawaan</span>
            <select
              value={defaultFilter}
              onChange={(e) => setDefaultFilter(e.target.value as FilterMode)}
              className="w-full rounded-xl border border-[#E8EDF4] bg-white px-3.5 py-2.5 text-sm text-[#172033] min-h-[44px]"
            >
              <option value="magic">Magic Color</option>
              <option value="enhance">Document Enhance</option>
              <option value="original">Original</option>
              <option value="grayscale">Grayscale</option>
              <option value="bw">Black & White</option>
              <option value="photo">Photo Mode</option>
            </select>
          </label>

          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-[#7A8495]">Ukuran PDF</span>
            <select
              value={defaultPdfSize}
              onChange={(e) => setDefaultPdfSize(e.target.value as PdfPageSize)}
              className="w-full rounded-xl border border-[#E8EDF4] bg-white px-3.5 py-2.5 text-sm text-[#172033] min-h-[44px]"
            >
              <option value="a4">A4 (210 × 297 mm)</option>
              <option value="a5">A5 (148 × 210 mm)</option>
              <option value="letter">Letter</option>
              <option value="legal">Legal</option>
              <option value="original">Original Size</option>
            </select>
          </label>

          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-[#7A8495]">Resolusi Kamera</span>
            <select
              value={defaultResolution}
              onChange={(e) => setDefaultResolution(e.target.value as CaptureResolutionPreset)}
              className="w-full rounded-xl border border-[#E8EDF4] bg-white px-3.5 py-2.5 text-sm text-[#172033] min-h-[44px]"
            >
              <option value="sd">SD (1280 × 720)</option>
              <option value="hd">Full HD (1920 × 1080)</option>
              <option value="full">Ultra HD</option>
            </select>
          </label>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-[#7A8495]">Kualitas Gambar PDF Bawaan</span>
            <span className="font-mono tabular-nums font-semibold text-[#172033]">
              {Math.round(defaultPdfQuality * 100)}%
            </span>
          </div>
          <input
            type="range"
            min={0.6}
            max={1}
            step={0.04}
            value={defaultPdfQuality}
            onChange={(e) => setDefaultPdfQuality(Number(e.target.value))}
            className="w-full accent-[#287FF5]"
          />
        </div>

        <label className="flex items-center justify-between gap-4 py-1 cursor-pointer">
          <div>
            <p className="text-sm font-semibold text-[#172033]">Auto Capture Bawaan</p>
            <p className="text-xs text-[#7A8495]">
              Menangkap halaman otomatis ketika posisi kertas stabil 1,2 detik.
            </p>
          </div>
          <input
            type="checkbox"
            checked={autoCaptureDefault}
            onChange={(e) => setAutoCaptureDefault(e.target.checked)}
            className="w-5 h-5 accent-[#287FF5]"
          />
        </label>

        {/* Custom Categories */}
        <div className="pt-4 border-t border-[#E8EDF4] space-y-3">
          <div className="flex items-center gap-2 text-[#172033]">
            <Tag className="w-4 h-4 text-[#287FF5]" />
            <h3 className="text-sm font-bold">Kategori Dokumen Kustom</h3>
          </div>
          <div className="flex items-center gap-2 max-w-md">
            <input
              type="text"
              value={newCategoryInput}
              onChange={(e) => setNewCategoryInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  handleAddCategory();
                }
              }}
              placeholder="Contoh: Pajak, Medis, Kuliah..."
              maxLength={32}
              className="flex-1 rounded-xl border border-[#E8EDF4] bg-[#F7F9FC] px-3.5 py-2 text-xs text-[#172033] min-h-[42px]"
            />
            <SecondaryButton size="sm" onClick={handleAddCategory}>
              <Plus className="w-3.5 h-3.5 text-[#287FF5]" />
              Tambah
            </SecondaryButton>
          </div>
          {customCategories.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              {customCategories.map((cat) => (
                <span
                  key={cat}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-[#E8EDF4] bg-[#F7F9FC] px-2.5 py-1 text-xs font-medium text-[#172033]"
                >
                  {cat}
                  <button
                    type="button"
                    onClick={() => setCustomCategories((prev) => prev.filter((c) => c !== cat))}
                    aria-label={`Hapus kategori ${cat}`}
                    className="text-[#7A8495] hover:text-[#EB6464] p-0.5"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </span>
              ))}
            </div>
          )}
        </div>

        <PrimaryButton type="submit" loading={saving}>
          <Check className="w-4 h-4" />
          Simpan Pengaturan
        </PrimaryButton>
      </form>

      {/* API / Backend Connection Status & Vision Engine */}
      <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 sm:p-6 space-y-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <HardDrive className="w-5 h-5 text-[#287FF5]" />
            <h2 className="font-display text-base font-bold text-[#172033]">
              {t.backendStatusTitle}
            </h2>
          </div>
          <span
            className={`inline-flex items-center gap-1.5 text-xs font-semibold ${
              isOnline ? 'text-[#38B87C]' : 'text-[#EB6464]'
            }`}
          >
            {isOnline ? <Wifi className="w-3.5 h-3.5" /> : <WifiOff className="w-3.5 h-3.5" />}
            {isOnline ? t.online : t.offline}
          </span>
        </div>

        <div className="rounded-2xl bg-[#F7F9FC] border border-[#E8EDF4] p-4 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
            <div className="space-y-0.5">
              <p className="text-xs font-semibold text-[#172033]">
                Runtime: {getRuntimePlatformLabel()}
              </p>
              <p
                className={`text-xs ${
                  backendStatus.state === 'connected'
                    ? 'text-[#38B87C]'
                    : backendStatus.state === 'unreachable'
                      ? 'text-[#EB6464]'
                      : 'text-[#7A8495]'
                }`}
              >
                {backendStatus.message}
              </p>
            </div>
            <SecondaryButton
              size="sm"
              loading={backendStatus.state === 'checking'}
              onClick={() => void handleCheckBackend()}
            >
              <RefreshCw className="w-3.5 h-3.5 text-[#287FF5]" />
              {t.checkBackend}
            </SecondaryButton>
          </div>

          <div className="flex flex-col sm:flex-row gap-2">
            <input
              type="url"
              value={apiProxyInput}
              onChange={(e) => setApiProxyInput(e.target.value)}
              placeholder="https://backend-anda.run.app (kosongkan untuk origin web bawaan)"
              className="flex-1 rounded-2xl border border-[#E8EDF4] bg-white px-3.5 py-2.5 text-xs text-[#172033] placeholder:text-[#7A8495] focus:border-[#287FF5] focus:outline-none min-h-[44px]"
            />
            <SecondaryButton
              size="sm"
              onClick={() => {
                const res = saveCustomApiBaseUrl(apiProxyInput);
                if (!res.ok) {
                  onToast(res.error || 'URL backend tidak valid.', 'error');
                  return;
                }
                setApiProxyInput(res.normalized);
                onToast(
                  res.normalized
                    ? `Server proxy AI OCR diatur ke ${res.normalized}`
                    : 'Server proxy dikembalikan ke origin bawaan.',
                  'success'
                );
              }}
            >
              <Check className="w-3.5 h-3.5 text-[#287FF5]" />
              Simpan URL
            </SecondaryButton>
          </div>
          <p className="text-[11px] text-[#7A8495] flex items-center gap-1.5">
            <ShieldCheck className="w-3.5 h-3.5 text-[#38B87C] shrink-0" />
            Kunci Gemini API disimpan sepenuhnya di server proxy — tidak pernah ditanam di dalam APK.
          </p>
        </div>

        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 py-2 border-b border-[#E8EDF4]">
          <div>
            <p className="text-sm font-semibold text-[#172033]">Deteksi Sudut & Perspektif</p>
            <p className="text-xs text-[#7A8495]">{cvLabel}</p>
          </div>
          <SecondaryButton
            size="sm"
            disabled={cvStatus === 'ready' || cvStatus === 'loading'}
            onClick={() => void loadOpenCV()}
          >
            <RefreshCw className={`w-3.5 h-3.5 text-[#287FF5] ${cvStatus === 'loading' ? 'animate-spin' : ''}`} />
            {cvStatus === 'ready' ? 'OpenCV Siap' : 'Muat OpenCV.js'}
          </SecondaryButton>
        </div>

        {!isNativePlatform() && (
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 py-2 border-b border-[#E8EDF4]">
            <div>
              <p className="text-sm font-semibold text-[#172033]">Instalasi Aplikasi PWA</p>
              <p className="text-xs text-[#7A8495]">
                Pasang VISCANER ke layar utama ponsel atau desktop untuk akses cepat.
              </p>
            </div>
            <PWAInstallButton variant="card" />
          </div>
        )}

        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1">
          <div>
            <p className="text-sm font-semibold text-[#172033]">Panduan Pengenalan (Onboarding)</p>
            <p className="text-xs text-[#7A8495]">
              Lihat kembali 3 halaman pengantar fitur utama VISCANER.
            </p>
          </div>
          <SecondaryButton size="sm" onClick={onReplayOnboarding}>
            <Sparkles className="w-3.5 h-3.5 text-[#287FF5]" />
            Tampilkan Onboarding
          </SecondaryButton>
        </div>
      </section>

      {/* Honest Runtime QA & Diagnostics Panel */}
      <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 sm:p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <Activity className="w-5 h-5 text-[#287FF5]" />
            <div>
              <h2 className="font-display text-base font-bold text-[#172033]">
                QA & Diagnostik Mesin
              </h2>
              <p className="text-xs text-[#7A8495]">
                Status pengujian nyata runtime (PASS / FAIL / NOT TESTED).
              </p>
            </div>
          </div>

          <PrimaryButton size="sm" loading={qaRunning} onClick={() => void handleRunDiagnostics()}>
            <Activity className="w-3.5 h-3.5" />
            Jalankan Uji Mandiri
          </PrimaryButton>
        </div>

        <div className="divide-y divide-[#E8EDF4] rounded-2xl border border-[#E8EDF4]">
          {qaChecks.map((item) => (
            <div
              key={item.id}
              className="px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
            >
              <div className="space-y-0.5">
                <p className="font-semibold text-[#172033]">{item.label}</p>
                <p className="text-[#7A8495]">{item.detail}</p>
              </div>
              <span
                className={`font-mono text-[11px] font-bold tracking-wide shrink-0 ${
                  item.status === 'PASS'
                    ? 'text-[#38B87C]'
                    : item.status === 'FAIL'
                      ? 'text-[#EB6464]'
                      : 'text-[#7A8495]'
                }`}
              >
                {item.status}
              </span>
            </div>
          ))}
        </div>
      </section>

      {/* About VISCANER Card */}
      <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 sm:p-6 space-y-4">
        <div className="flex items-center gap-3.5">
          <ViscanerLogo size="md" />
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="font-display text-lg font-extrabold tracking-tight text-[#172033]">
                VISCANER
              </h2>
              <span className="font-mono text-xs font-semibold text-[#287FF5]">
                v{APP_VERSION}
              </span>
            </div>
            <p className="text-xs text-[#7A8495]">{t.aboutTitle}</p>
          </div>
        </div>

        <p className="text-xs text-[#7A8495] leading-relaxed">{t.aboutDescription}</p>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <div className="rounded-2xl bg-[#F7F9FC] border border-[#E8EDF4] px-3.5 py-2.5">
            <span className="text-[#7A8495] block">Package ID Android</span>
            <span className="font-mono font-semibold text-[#172033]">{ANDROID_PACKAGE_ID}</span>
          </div>
          <div className="rounded-2xl bg-[#F7F9FC] border border-[#E8EDF4] px-3.5 py-2.5">
            <span className="text-[#7A8495] block">Penyimpanan Lokal</span>
            <span className="font-mono font-semibold text-[#172033]">IndexedDB · Offline-First</span>
          </div>
        </div>

        <p className="text-[11px] text-[#7A8495] flex items-center gap-1.5">
          <Info className="w-3.5 h-3.5 text-[#287FF5] shrink-0" />
          Seluruh pemindaian, crop, filter, dan PDF diproses lokal di perangkat Anda.
        </p>
      </section>
    </div>
  );
};
