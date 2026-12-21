import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Check,
  ChevronRight,
  CloudOff,
  Crown,
  Database,
  Download,
  FileText,
  FolderOpen,
  Globe,
  HelpCircle,
  Moon,
  Plus,
  RefreshCw,
  Shield,
  Sliders,
  Sparkles,
  Sun,
  SunMoon,
  Tag,
  Trash2,
  Upload,
  User,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import {
  checkAiOcrServiceStatus,
  type AiServiceStatusResult,
} from '../services/apiConfig';
import { getCachedAdConsentState, openAdPrivacyOptions } from '../services/adMobBridge';
import { dbService, generateDefaultDocName } from '../services/dbService';
import { restoreGooglePlayPurchases } from '../services/entitlementService';
import { isNativePlatform, saveBlobToDevice } from '../services/nativeBridge';
import {
  isGooglePlayBillingSupportedOnPlatform,
  openGooglePlaySubscriptionManagement,
} from '../services/playBillingBridge';
import type { EntitlementSnapshot } from '../types/monetization';
import {
  DEFAULT_CATEGORIES,
  DEFAULT_DISPLAY_NAME,
  getDisplayNameOrDefault,
  getUserAvatarInitials,
  isCustomUserDisplayName,
  type AppLanguage,
  type AppTheme,
  type BackupMetadataRecord,
  type CaptureResolutionPreset,
  type DefaultExportFormat,
  type FilterMode,
  type LocalUserProfile,
  type PdfPageSize,
  type PdfQualityPreset,
} from '../types/document';
import { formatBytes, formatDocumentDate } from '../utils/formatters';
import { APP_VERSION, getTranslations } from '../utils/i18n';
import { PWAInstallButton } from './PWAInstallButton';
import { BottomSheet, PrimaryButton, SecondaryButton } from './ui/DesignPrimitives';
import { ViscanerLogo } from './ui/ViscanerLogo';

const LazyDeveloperDiagnosticsPanel = import.meta.env.DEV
  ? React.lazy(() =>
      import('./DeveloperDiagnosticsPanel').then((mod) => ({
        default: mod.DeveloperDiagnosticsPanel,
      }))
    )
  : null;

interface SettingsViewProps {
  profile: LocalUserProfile;
  entitlement?: EntitlementSnapshot;
  onUpdateProfile: (next: LocalUserProfile) => void;
  onClearAllDocuments: () => Promise<void>;
  onReloadDocuments?: () => Promise<void>;
  onNavigateDocuments?: () => void;
  onReplayOnboarding: () => void;
  onOpenProPaywall?: () => void;
  onToast: (message: string, tone?: 'info' | 'success' | 'error') => void;
}

const COMPRESSION_QUALITY_MAP: Record<PdfQualityPreset, number> = {
  compressed: 0.72,
  standard: 0.88,
  high: 0.96,
};

export const SettingsView: React.FC<SettingsViewProps> = ({
  profile,
  entitlement,
  onUpdateProfile,
  onClearAllDocuments,
  onReloadDocuments,
  onNavigateDocuments,
  onReplayOnboarding,
  onOpenProPaywall,
  onToast,
}) => {
  const t = getTranslations(profile.language);
  const isEn = profile.language === 'en';
  const backupInputRef = useRef<HTMLInputElement | null>(null);

  // 0. Local Nickname (saved strictly on this device)
  const [nicknameInput, setNicknameInput] = useState<string>(() =>
    isCustomUserDisplayName(profile.displayName) ? profile.displayName.trim() : ''
  );
  const [savingNickname, setSavingNickname] = useState(false);

  // 1. App Preferences
  const [language, setLanguage] = useState<AppLanguage>(profile.language ?? 'id');
  const [theme, setTheme] = useState<AppTheme>(profile.theme ?? 'light');
  const [defaultResolution, setDefaultResolution] = useState<CaptureResolutionPreset>(
    profile.defaultResolution ?? 'hd'
  );
  const [defaultFilter, setDefaultFilter] = useState<FilterMode>(profile.defaultFilter);
  const [autoCaptureDefault, setAutoCaptureDefault] = useState(profile.autoCaptureDefault);

  // 2. Document Settings
  const [defaultExportFormat, setDefaultExportFormat] = useState<DefaultExportFormat>(
    profile.defaultExportFormat ?? 'pdf'
  );
  const [defaultPdfSize, setDefaultPdfSize] = useState<PdfPageSize>(profile.defaultPdfSize);
  const [defaultPdfCompression, setDefaultPdfCompression] = useState<PdfQualityPreset>(
    profile.defaultPdfCompression ?? 'standard'
  );
  const [defaultPdfQuality, setDefaultPdfQuality] = useState(profile.defaultPdfQuality);
  const [fileNamePrefix, setFileNamePrefix] = useState(profile.fileNamePrefix ?? 'VISCANER');
  const [customCategories, setCustomCategories] = useState<string[]>(
    profile.customCategories ?? []
  );
  const [newCategoryInput, setNewCategoryInput] = useState('');

  // State
  const [saving, setSaving] = useState(false);
  const [backupBusy, setBackupBusy] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [backupMeta, setBackupMeta] = useState<BackupMetadataRecord | undefined>(undefined);
  const [showGuideSheet, setShowGuideSheet] = useState(false);
  const [showPrivacySheet, setShowPrivacySheet] = useState(false);
  const [restoringBilling, setRestoringBilling] = useState(false);
  const isAndroidBilling = isGooglePlayBillingSupportedOnPlatform();
  const adConsentState = getCachedAdConsentState();

  // 4. Service Status (read-only, honest)
  const [checkingService, setCheckingService] = useState(false);
  const [serviceStatus, setServiceStatus] = useState<AiServiceStatusResult | null>(null);

  // 3. Storage Stats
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

  const mountedRef = useRef(true);

  const refreshStats = async () => {
    try {
      const [s, meta] = await Promise.all([
        dbService.getStorageStats(),
        dbService.getBackupMetadata(),
      ]);
      if (!mountedRef.current) return;
      setStats(s);
      setBackupMeta(meta);
    } catch {
      // Ignore transient storage stat read errors
    }
  };

  const refreshServiceStatus = async () => {
    setCheckingService(true);
    try {
      const result = await checkAiOcrServiceStatus();
      if (mountedRef.current) {
        setServiceStatus(result);
      }
    } finally {
      if (mountedRef.current) {
        setCheckingService(false);
      }
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    void refreshStats();
    void refreshServiceStatus();
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setNicknameInput(
      isCustomUserDisplayName(profile.displayName) ? profile.displayName.trim() : ''
    );
  }, [profile.displayName]);

  const handleSaveNickname = async (e?: React.FormEvent, resetToDefault = false) => {
    e?.preventDefault();
    setSavingNickname(true);
    try {
      const nextName = resetToDefault
        ? DEFAULT_DISPLAY_NAME
        : getDisplayNameOrDefault(nicknameInput);
      const updated = await dbService.saveUserProfile({ displayName: nextName });
      onUpdateProfile(updated);
      setNicknameInput(isCustomUserDisplayName(updated.displayName) ? updated.displayName : '');
      onToast(
        isCustomUserDisplayName(updated.displayName)
          ? isEn
            ? `Display name updated to ${updated.displayName}.`
            : `Nama panggilan disimpan: Halo, ${updated.displayName} 👋`
          : isEn
            ? `Display name reset to ${DEFAULT_DISPLAY_NAME}.`
            : `Nama panggilan dikembalikan ke ${DEFAULT_DISPLAY_NAME}.`,
        'success'
      );
    } catch {
      onToast(
        isEn ? 'Failed to save display name.' : 'Gagal menyimpan nama panggilan.',
        'error'
      );
    } finally {
      setSavingNickname(false);
    }
  };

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

  const handleThemeChange = async (nextTheme: AppTheme) => {
    setTheme(nextTheme);
    try {
      const updated = await dbService.saveUserProfile({ theme: nextTheme });
      onUpdateProfile(updated);
      onToast(
        isEn
          ? `Theme changed to ${nextTheme}.`
          : `Tema tampilan diubah ke ${
              nextTheme === 'light' ? 'Terang' : nextTheme === 'dark' ? 'Gelap' : 'Otomatis Sistem'
            }.`,
        'success'
      );
    } catch {
      onToast('Gagal menyimpan tema tampilan.', 'error');
    }
  };

  const handleCompressionChange = (preset: PdfQualityPreset) => {
    setDefaultPdfCompression(preset);
    setDefaultPdfQuality(COMPRESSION_QUALITY_MAP[preset]);
  };

  const handleAddCategory = () => {
    const trimmed = newCategoryInput.trim();
    if (!trimmed) return;
    const exists =
      DEFAULT_CATEGORIES.some((c) => c.toLowerCase() === trimmed.toLowerCase()) ||
      customCategories.some((c) => c.toLowerCase() === trimmed.toLowerCase());
    if (exists) {
      onToast(isEn ? 'Category already exists.' : 'Kategori tersebut sudah tersedia.', 'info');
      return;
    }
    setCustomCategories((prev) => [...prev, trimmed]);
    setNewCategoryInput('');
  };

  const handleSavePreferences = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const cleanPrefix =
        fileNamePrefix
          .trim()
          .replace(/[\\/:*?"<>|]+/g, '')
          .slice(0, 32) || 'VISCANER';

      const updated = await dbService.saveUserProfile({
        language,
        theme,
        defaultResolution,
        defaultFilter,
        autoCaptureDefault,
        defaultExportFormat,
        defaultPdfSize,
        defaultPdfCompression,
        defaultPdfQuality,
        fileNamePrefix: cleanPrefix,
        customCategories,
      });
      setFileNamePrefix(cleanPrefix);
      onUpdateProfile(updated);
      onToast(
        isEn ? 'Settings saved successfully.' : 'Pengaturan berhasil disimpan.',
        'success'
      );
    } catch {
      onToast(isEn ? 'Failed to save settings.' : 'Gagal menyimpan pengaturan.', 'error');
    } finally {
      setSaving(false);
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
          ? 'Backup disimpan ke folder Documents/VISCANER.'
          : isEn
            ? 'Backup file exported successfully.'
            : 'File backup VISCANER berhasil diekspor.',
        'success'
      );
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : 'Gagal mengekspor file backup.',
        'error'
      );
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
        isEn
          ? `Restored ${result.imported} documents and ${result.foldersImported} folders.`
          : `Pemulihan selesai: ${result.imported} dokumen dan ${result.foldersImported} folder dipulihkan.`,
        'success'
      );
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : 'File backup tidak valid.',
        'error'
      );
    } finally {
      setBackupBusy(false);
    }
  };

  const handleClear = async () => {
    await onClearAllDocuments();
    await refreshStats();
    setConfirmClear(false);
  };

  const serviceBadge = (() => {
    if (checkingService || !serviceStatus) {
      return {
        label: isEn ? 'Checking...' : 'Memeriksa...',
        color: 'text-[#7A8495] bg-[#F2F5FA]',
        Icon: RefreshCw,
      };
    }
    if (serviceStatus.status === 'available') {
      return {
        label: isEn ? 'Available' : 'Tersedia',
        color: 'text-[#38B87C] bg-[#EAF9F1]',
        Icon: Wifi,
      };
    }
    if (serviceStatus.status === 'offline') {
      return {
        label: isEn ? 'Offline' : 'Offline',
        color: 'text-[#7A8495] bg-[#F2F5FA]',
        Icon: WifiOff,
      };
    }
    return {
      label:
        serviceStatus.status === 'unconfigured'
          ? isEn
            ? 'Not Configured'
            : 'Belum Dikonfigurasi'
          : isEn
            ? 'Unavailable'
            : 'Tidak Tersedia',
      color: 'text-[#E6A024] bg-[#FFF6E4]',
      Icon: CloudOff,
    };
  })();

  const sampleFileName = `${generateDefaultDocName(fileNamePrefix)}.${defaultExportFormat}`;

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
        <p className="text-sm text-[#7A8495] mt-0.5">
          {isEn
            ? 'Manage app preferences, document defaults, local storage, OCR service, and help.'
            : 'Atur preferensi aplikasi, standar dokumen, penyimpanan, layanan AI OCR, dan bantuan.'}
        </p>
      </div>

      {/* PROFIL LOKAL / NAMA PANGGILAN */}
      <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 sm:p-6 space-y-4">
        <div className="flex items-center gap-3.5">
          <div className="w-12 h-12 rounded-full bg-[#EAF3FF] border border-[#C8E0FF] text-[#287FF5] font-display text-sm font-bold flex items-center justify-center shrink-0">
            {getUserAvatarInitials(nicknameInput || profile.displayName) ?? (
              <User className="w-5 h-5" />
            )}
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="font-display text-base font-bold text-[#172033] truncate">
              {isEn ? 'Nickname' : 'Nama Panggilan'}
            </h2>
            <p className="text-xs text-[#7A8495]">
              {isEn
                ? 'Saved only on this device. Leave blank to use Sobat VISCANER.'
                : 'Nama ini hanya disimpan di HP kamu. Kosongkan untuk memakai Sobat VISCANER.'}
            </p>
          </div>
        </div>

        <form onSubmit={(e) => void handleSaveNickname(e)} className="flex flex-col sm:flex-row gap-2.5">
          <input
            type="text"
            value={nicknameInput}
            onChange={(e) => setNicknameInput(e.target.value)}
            placeholder={DEFAULT_DISPLAY_NAME}
            maxLength={40}
            aria-label={isEn ? 'Nickname' : 'Nama panggilan'}
            className="flex-1 rounded-2xl border border-[#DCE5F2] bg-[#F7F9FC] focus:bg-white focus:border-[#287FF5] focus:ring-2 focus:ring-[#287FF5]/15 px-3.5 py-2.5 text-sm font-medium text-[#172033] placeholder:text-[#9AA5B8] outline-none"
          />
          <div className="flex items-center gap-2">
            <PrimaryButton type="submit" size="sm" loading={savingNickname}>
              <Check className="w-4 h-4" />
              {isEn ? 'Save' : 'Simpan'}
            </PrimaryButton>
            {isCustomUserDisplayName(profile.displayName) && (
              <SecondaryButton
                type="button"
                size="sm"
                disabled={savingNickname}
                onClick={() => void handleSaveNickname(undefined, true)}
              >
                {isEn ? 'Reset' : 'Reset'}
              </SecondaryButton>
            )}
          </div>
        </form>
      </section>

      {/* LANGGANAN VISCANER PRO & PRIVASI IKLAN */}
      <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 sm:p-6 space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div
              className={`w-10 h-10 rounded-2xl flex items-center justify-center shrink-0 ${
                entitlement?.isProActive
                  ? 'bg-[#EAF9F1] text-[#1B7A4A]'
                  : 'bg-[#EAF3FF] text-[#287FF5]'
              }`}
            >
              <Crown className="w-5 h-5" />
            </div>
            <div>
              <h2 className="font-display text-base font-bold text-[#172033]">
                {isEn ? 'VISCANER Pro Subscription' : 'Langganan VISCANER Pro'}
              </h2>
              <p className="text-xs text-[#7A8495]">
                {entitlement?.status === 'PRO_ACTIVE' &&
                  (isEn ? 'Active — Ad-free & unlimited AI tools' : 'Aktif — Bebas iklan & fitur AI tanpa batas')}
                {entitlement?.status === 'PRO_IN_GRACE_PERIOD' &&
                  (isEn ? 'Payment grace period — update payment in Google Play' : 'Masa tenggang pembayaran — perbarui di Google Play')}
                {entitlement?.status === 'PRO_CANCELLED' &&
                  (isEn ? 'Cancelled — active until billing period ends' : 'Dibatalkan — tetap aktif hingga akhir periode')}
                {entitlement?.status === 'PRO_ON_HOLD' &&
                  (isEn ? 'Account hold — update payment in Google Play' : 'Ditangguhkan — perbarui metode pembayaran Google Play')}
                {entitlement?.status === 'PRO_EXPIRED' &&
                  (isEn ? 'Subscription expired — your documents remain safe' : 'Langganan berakhir — dokumen lama Anda tetap aman')}
                {(!entitlement || entitlement.status === 'FREE') &&
                  (isEn ? 'Free Plan — upgrade anytime via Google Play' : 'Paket Gratis — bebas iklan & akses AI penuh dengan Pro')}
              </p>
            </div>
          </div>
          <span
            className={`px-2.5 py-1 rounded-xl text-[11px] font-bold shrink-0 ${
              entitlement?.isProActive
                ? 'bg-[#EAF9F1] text-[#1B7A4A]'
                : 'bg-[#F2F5FA] text-[#5A6577]'
            }`}
          >
            {entitlement?.isProActive ? 'PRO' : 'FREE'}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {onOpenProPaywall && (
            <PrimaryButton type="button" size="sm" onClick={onOpenProPaywall}>
              <Crown className="w-4 h-4" />
              {entitlement?.isProActive
                ? isEn
                  ? 'View Pro Benefits'
                  : 'Detail VISCANER Pro'
                : isEn
                  ? 'Upgrade to Pro'
                  : 'Upgrade ke VISCANER Pro'}
            </PrimaryButton>
          )}

          {isAndroidBilling && (
            <SecondaryButton
              type="button"
              size="sm"
              loading={restoringBilling}
              onClick={async () => {
                setRestoringBilling(true);
                try {
                  const res = await restoreGooglePlayPurchases();
                  onToast(res.message, res.restored ? 'success' : res.ok ? 'info' : 'error');
                } finally {
                  setRestoringBilling(false);
                }
              }}
            >
              <RefreshCw className="w-4 h-4" />
              {isEn ? 'Restore Purchases' : 'Pulihkan Pembelian'}
            </SecondaryButton>
          )}

          <SecondaryButton
            type="button"
            size="sm"
            onClick={async () => {
              const opened = await openGooglePlaySubscriptionManagement();
              if (!opened) {
                onToast(
                  isEn
                    ? 'Open Google Play Store → Subscriptions to manage your VISCANER Pro plan.'
                    : 'Buka Google Play Store → Langganan untuk mengelola langganan VISCANER Pro Anda.',
                  'info'
                );
              }
            }}
          >
            {isEn ? 'Manage Subscription' : 'Kelola Langganan'}
          </SecondaryButton>

          {isAndroidBilling && adConsentState.privacyOptionsRequired && !entitlement?.adsDisabled && (
            <SecondaryButton
              type="button"
              size="sm"
              onClick={async () => {
                const res = await openAdPrivacyOptions();
                onToast(
                  res.shown
                    ? 'Preferensi privasi iklan diperbarui.'
                    : 'Opsi privasi iklan tidak diperlukan di wilayah Anda saat ini.',
                  'info'
                );
              }}
            >
              <Shield className="w-4 h-4" />
              {isEn ? 'Ad Privacy Options' : 'Opsi Privasi Iklan'}
            </SecondaryButton>
          )}
        </div>
      </section>

      {/* SECTION 1 & 2: Preferensi Aplikasi & Pengaturan Dokumen */}
      <form onSubmit={(e) => void handleSavePreferences(e)} className="space-y-6">
        {/* 1. PREFERENSI APLIKASI */}
        <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 sm:p-6 space-y-5">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl bg-[#EAF3FF] text-[#287FF5] flex items-center justify-center shrink-0">
              <Sliders className="w-5 h-5" />
            </div>
            <div>
              <h2 className="font-display text-base font-bold text-[#172033]">
                {isEn ? 'App Preferences' : 'Preferensi Aplikasi'}
              </h2>
              <p className="text-xs text-[#7A8495]">
                {isEn
                  ? 'Language, appearance theme, and scanning quality.'
                  : 'Bahasa, tema tampilan, dan kualitas hasil pemindaian.'}
              </p>
            </div>
          </div>

          {/* Bahasa */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 py-2 border-b border-[#E8EDF4]">
            <div className="flex items-center gap-2.5">
              <Globe className="w-4 h-4 text-[#287FF5] shrink-0" />
              <div>
                <p className="text-sm font-semibold text-[#172033]">{t.languageLabel}</p>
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
                  className={`btn-press px-3.5 py-2 rounded-xl text-xs font-semibold min-h-[38px] transition-colors ${
                    language === code
                      ? 'bg-white text-[#287FF5] shadow-xs'
                      : 'text-[#7A8495] hover:text-[#172033]'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {/* Tema */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 py-2 border-b border-[#E8EDF4]">
            <div className="flex items-center gap-2.5">
              <SunMoon className="w-4 h-4 text-[#287FF5] shrink-0" />
              <div>
                <p className="text-sm font-semibold text-[#172033]">
                  {isEn ? 'Appearance Theme' : 'Tema Tampilan'}
                </p>
                <p className="text-xs text-[#7A8495]">
                  {isEn
                    ? 'Choose light, dark, or match your device setting.'
                    : 'Pilih mode terang, gelap, atau ikuti tema sistem perangkat.'}
                </p>
              </div>
            </div>
            <div className="inline-flex items-center gap-1 p-1 rounded-2xl bg-[#F2F5FA] self-start sm:self-auto">
              {(
                [
                  ['light', isEn ? 'Light' : 'Terang', Sun],
                  ['system', isEn ? 'System' : 'Sistem', SunMoon],
                  ['dark', isEn ? 'Dark' : 'Gelap', Moon],
                ] as const
              ).map(([mode, label, Icon]) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => void handleThemeChange(mode)}
                  className={`btn-press inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-semibold min-h-[38px] transition-colors ${
                    theme === mode
                      ? 'bg-white text-[#287FF5] shadow-xs'
                      : 'text-[#7A8495] hover:text-[#172033]'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  {label}
                </button>
              ))}
            </div>
          </div>

          {/* Kualitas Hasil Pemindaian */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <label className="block space-y-1.5">
              <span className="text-xs font-semibold text-[#7A8495]">
                {isEn ? 'Scan Quality / Resolution' : 'Kualitas Hasil Pemindaian'}
              </span>
              <select
                value={defaultResolution}
                onChange={(e) => setDefaultResolution(e.target.value as CaptureResolutionPreset)}
                className="w-full rounded-xl border border-[#E8EDF4] bg-white px-3.5 py-2.5 text-sm text-[#172033] min-h-[44px]"
              >
                <option value="sd">Hemat Memori (1280px)</option>
                <option value="hd">Standar HD (1920px)</option>
                <option value="full">Kualitas Tinggi (2400px)</option>
              </select>
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs font-semibold text-[#7A8495]">
                {isEn ? 'Default Scan Filter' : 'Filter Pemindaian Bawaan'}
              </span>
              <select
                value={defaultFilter}
                onChange={(e) => setDefaultFilter(e.target.value as FilterMode)}
                className="w-full rounded-xl border border-[#E8EDF4] bg-white px-3.5 py-2.5 text-sm text-[#172033] min-h-[44px]"
              >
                <option value="magic">Document Color</option>
                <option value="enhance">Clean Document</option>
                <option value="bw">Black &amp; White</option>
                <option value="grayscale">Grayscale</option>
                <option value="receipt">Receipt (Struk)</option>
                <option value="original">Original</option>
              </select>
            </label>
          </div>

          <label className="flex items-center justify-between gap-4 py-1 cursor-pointer">
            <div>
              <p className="text-sm font-semibold text-[#172033]">
                {isEn ? 'Auto Capture' : 'Tangkap Otomatis (Auto Capture)'}
              </p>
              <p className="text-xs text-[#7A8495]">
                {isEn
                  ? 'Automatically capture when the document edges stay steady.'
                  : 'Menangkap halaman otomatis saat posisi dokumen stabil di kamera.'}
              </p>
            </div>
            <input
              type="checkbox"
              checked={autoCaptureDefault}
              onChange={(e) => setAutoCaptureDefault(e.target.checked)}
              className="w-5 h-5 accent-[#287FF5]"
            />
          </label>
        </section>

        {/* 2. PENGATURAN DOKUMEN */}
        <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 sm:p-6 space-y-5">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl bg-[#EAF3FF] text-[#287FF5] flex items-center justify-center shrink-0">
              <FileText className="w-5 h-5" />
            </div>
            <div>
              <h2 className="font-display text-base font-bold text-[#172033]">
                {isEn ? 'Document Settings' : 'Pengaturan Dokumen'}
              </h2>
              <p className="text-xs text-[#7A8495]">
                {isEn
                  ? 'Default export format, PDF quality, compression, and filename pattern.'
                  : 'Format penyimpanan default, kualitas PDF, kompresi, dan preferensi nama file.'}
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <label className="block space-y-1.5">
              <span className="text-xs font-semibold text-[#7A8495]">
                {isEn ? 'Default Export Format' : 'Format Penyimpanan Default'}
              </span>
              <select
                value={defaultExportFormat}
                onChange={(e) => setDefaultExportFormat(e.target.value as DefaultExportFormat)}
                className="w-full rounded-xl border border-[#E8EDF4] bg-white px-3.5 py-2.5 text-sm text-[#172033] min-h-[44px]"
              >
                <option value="pdf">PDF (Multi-halaman)</option>
                <option value="jpg">JPG (Gambar)</option>
                <option value="png">PNG (Kualitas Penuh)</option>
              </select>
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs font-semibold text-[#7A8495]">
                {isEn ? 'Default PDF Size' : 'Ukuran Halaman PDF'}
              </span>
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
              <span className="text-xs font-semibold text-[#7A8495]">
                {isEn ? 'PDF Compression' : 'Kompresi PDF'}
              </span>
              <select
                value={defaultPdfCompression}
                onChange={(e) => handleCompressionChange(e.target.value as PdfQualityPreset)}
                className="w-full rounded-xl border border-[#E8EDF4] bg-white px-3.5 py-2.5 text-sm text-[#172033] min-h-[44px]"
              >
                <option value="compressed">Hemat Ukuran (Kompresi Tinggi)</option>
                <option value="standard">Seimbang (Standar)</option>
                <option value="high">Kualitas Maksimal (Minim Kompresi)</option>
              </select>
            </label>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-[#7A8495]">
                {isEn ? 'PDF Image Quality' : 'Kualitas PDF'}
              </span>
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

          <div className="space-y-1.5">
            <label className="block space-y-1.5">
              <span className="text-xs font-semibold text-[#7A8495]">
                {isEn ? 'Filename Prefix Preference' : 'Preferensi Nama File'}
              </span>
              <input
                type="text"
                value={fileNamePrefix}
                onChange={(e) => setFileNamePrefix(e.target.value)}
                maxLength={32}
                placeholder="VISCANER"
                className="w-full rounded-xl border border-[#E8EDF4] bg-[#F7F9FC] focus:bg-white focus:border-[#287FF5] px-3.5 py-2.5 text-sm text-[#172033] min-h-[44px]"
              />
            </label>
            <p className="text-[11px] text-[#7A8495]">
              {isEn ? 'Example:' : 'Contoh hasil:'}{' '}
              <span className="font-mono text-[#172033]">{sampleFileName}</span>
            </p>
          </div>

          {/* Kategori Dokumen Kustom */}
          <div className="pt-3 border-t border-[#E8EDF4] space-y-3">
            <div className="flex items-center gap-2 text-[#172033]">
              <Tag className="w-4 h-4 text-[#287FF5]" />
              <h3 className="text-sm font-bold">
                {isEn ? 'Custom Document Categories' : 'Kategori Dokumen Kustom'}
              </h3>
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
                placeholder={isEn ? 'e.g. Tax, Medical, Study...' : 'Contoh: Pajak, Medis, Kuliah...'}
                maxLength={32}
                className="flex-1 rounded-xl border border-[#E8EDF4] bg-[#F7F9FC] px-3.5 py-2 text-xs text-[#172033] min-h-[42px]"
              />
              <SecondaryButton size="sm" onClick={handleAddCategory}>
                <Plus className="w-3.5 h-3.5 text-[#287FF5]" />
                {isEn ? 'Add' : 'Tambah'}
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
            {isEn ? 'Save Settings' : 'Simpan Pengaturan'}
          </PrimaryButton>
        </section>
      </form>

      {/* 3. PENYIMPANAN */}
      {stats && (
        <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 sm:p-6 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-2xl bg-[#EAF3FF] text-[#287FF5] flex items-center justify-center shrink-0">
                <Database className="w-5 h-5" />
              </div>
              <div>
                <h2 className="font-display text-base font-bold text-[#172033]">
                  {isEn ? 'Storage' : 'Penyimpanan'}
                </h2>
                <p className="text-xs text-[#7A8495]">
                  {isEn
                    ? 'Documents are stored securely on this device.'
                    : 'Dokumen tersimpan aman secara lokal di perangkat ini.'}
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
              <p className="text-xs text-[#7A8495]">{isEn ? 'Documents' : 'Dokumen Aktif'}</p>
              <p className="font-mono text-xl font-bold tabular-nums text-[#172033]">
                {stats.documentCount}
              </p>
            </div>
            <div>
              <p className="text-xs text-[#7A8495]">{isEn ? 'Trash' : 'Di Sampah'}</p>
              <p className="font-mono text-xl font-bold tabular-nums text-[#172033]">
                {stats.trashedCount}
              </p>
            </div>
            <div>
              <p className="text-xs text-[#7A8495]">{isEn ? 'Total Pages' : 'Total Halaman'}</p>
              <p className="font-mono text-xl font-bold tabular-nums text-[#172033]">
                {stats.pageCount}
              </p>
            </div>
            <div>
              <p className="text-xs text-[#7A8495]">{isEn ? 'Used Space' : 'Ukuran Arsip'}</p>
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
                    Kapasitas penyimpanan mendekati batas kuota. Buat backup lalu kosongkan Sampah.
                  </span>
                </div>
              )}
            </div>
          )}

          {/* Kelola Dokumen & Backup/Restore */}
          <div className="pt-3 border-t border-[#E8EDF4] flex flex-wrap items-center gap-2.5">
            {onNavigateDocuments && (
              <SecondaryButton size="sm" onClick={onNavigateDocuments}>
                <FolderOpen className="w-3.5 h-3.5 text-[#287FF5]" />
                {isEn ? 'Manage Documents' : 'Kelola Dokumen'}
              </SecondaryButton>
            )}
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

          <div className="pt-3 border-t border-[#E8EDF4]">
            {!confirmClear ? (
              <button
                type="button"
                onClick={() => setConfirmClear(true)}
                disabled={stats.documentCount === 0 && stats.trashedCount === 0}
                className="btn-press inline-flex items-center gap-2 rounded-xl border border-[#EB6464]/30 bg-[#FDEFEF] hover:bg-[#fbdcdc] disabled:opacity-45 px-4 py-2.5 text-xs font-semibold text-[#EB6464] min-h-[42px]"
              >
                <Trash2 className="w-4 h-4" />
                {isEn ? 'Delete All Local Documents' : 'Hapus Seluruh Dokumen Lokal'}
              </button>
            ) : (
              <div className="flex flex-wrap items-center gap-2.5">
                <span className="text-xs font-semibold text-[#EB6464]">
                  {isEn
                    ? 'Permanently delete all documents and folders?'
                    : 'Hapus permanen semua dokumen dan folder?'}
                </span>
                <button
                  type="button"
                  onClick={() => void handleClear()}
                  className="rounded-xl bg-[#EB6464] hover:bg-[#D95151] px-3.5 py-2 text-xs font-semibold text-white min-h-[40px]"
                >
                  {isEn ? 'Yes, Delete All' : 'Ya, Hapus Semua'}
                </button>
                <SecondaryButton size="sm" onClick={() => setConfirmClear(false)}>
                  {isEn ? 'Cancel' : 'Batal'}
                </SecondaryButton>
              </div>
            )}
          </div>
        </section>
      )}

      {/* 4. LAYANAN (Clean End-User AI OCR Service Status) */}
      <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 sm:p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl bg-[#EAF3FF] text-[#287FF5] flex items-center justify-center shrink-0">
              <Sparkles className="w-5 h-5" />
            </div>
            <div>
              <h2 className="font-display text-base font-bold text-[#172033]">
                {isEn ? 'Services' : 'Layanan'}
              </h2>
              <p className="text-xs text-[#7A8495]">
                {isEn ? 'AI OCR & Document Summary Service' : 'Status Layanan AI OCR & Ringkasan'}
              </p>
            </div>
          </div>

          <span
            className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-semibold ${serviceBadge.color}`}
          >
            <serviceBadge.Icon
              className={`w-3.5 h-3.5 ${checkingService ? 'animate-spin' : ''}`}
            />
            {serviceBadge.label}
          </span>
        </div>

        <div className="rounded-2xl bg-[#F7F9FC] border border-[#E8EDF4] p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <p className="text-xs text-[#7A8495] leading-relaxed">
            {serviceStatus?.message ||
              (isEn
                ? 'Checking AI OCR service availability...'
                : 'Memeriksa ketersediaan layanan AI OCR...')}
          </p>
          <SecondaryButton
            size="sm"
            loading={checkingService}
            onClick={() => void refreshServiceStatus()}
            className="shrink-0 self-start sm:self-auto"
          >
            <RefreshCw className="w-3.5 h-3.5 text-[#287FF5]" />
            {isEn ? 'Refresh Status' : 'Periksa Status'}
          </SecondaryButton>
        </div>

        {!isNativePlatform() && (
          <div className="pt-2 border-t border-[#E8EDF4] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <p className="text-sm font-semibold text-[#172033]">
                {isEn ? 'Install Web App (PWA)' : 'Pasang Aplikasi ke Layar Utama'}
              </p>
              <p className="text-xs text-[#7A8495]">
                {isEn
                  ? 'Add VISCANER to your home screen for quick offline access.'
                  : 'Tambahkan VISCANER ke layar utama untuk akses cepat tanpa browser.'}
              </p>
            </div>
            <PWAInstallButton variant="card" />
          </div>
        )}
      </section>

      {/* 5. BANTUAN */}
      <section className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-5 sm:p-6 space-y-4">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-2xl bg-[#EAF3FF] text-[#287FF5] flex items-center justify-center shrink-0">
            <HelpCircle className="w-5 h-5" />
          </div>
          <div>
            <h2 className="font-display text-base font-bold text-[#172033]">
              {isEn ? 'Help & About' : 'Bantuan'}
            </h2>
            <p className="text-xs text-[#7A8495]">
              {isEn
                ? 'Usage guide, privacy policy, and app information.'
                : 'Panduan penggunaan, kebijakan privasi, dan informasi VISCANER.'}
            </p>
          </div>
        </div>

        <div className="divide-y divide-[#E8EDF4] rounded-2xl border border-[#E8EDF4] overflow-hidden">
          <button
            type="button"
            onClick={() => setShowGuideSheet(true)}
            className="w-full px-4 py-3.5 bg-white hover:bg-[#F7F9FC] flex items-center justify-between gap-3 text-left transition-colors min-h-[52px]"
          >
            <div className="flex items-center gap-3">
              <BookOpen className="w-4 h-4 text-[#287FF5] shrink-0" />
              <div>
                <p className="text-sm font-semibold text-[#172033]">
                  {isEn ? 'User Guide' : 'Panduan Penggunaan'}
                </p>
                <p className="text-xs text-[#7A8495]">
                  {isEn
                    ? 'Learn how to scan, crop, enhance, and export PDFs.'
                    : 'Langkah memindai, merapikan sudut, mengatur filter, dan ekspor PDF.'}
                </p>
              </div>
            </div>
            <ChevronRight className="w-4 h-4 text-[#7A8495] shrink-0" />
          </button>

          <button
            type="button"
            onClick={() => setShowPrivacySheet(true)}
            className="w-full px-4 py-3.5 bg-white hover:bg-[#F7F9FC] flex items-center justify-between gap-3 text-left transition-colors min-h-[52px]"
          >
            <div className="flex items-center gap-3">
              <Shield className="w-4 h-4 text-[#38B87C] shrink-0" />
              <div>
                <p className="text-sm font-semibold text-[#172033]">
                  {isEn ? 'Privacy Policy' : 'Kebijakan Privasi'}
                </p>
                <p className="text-xs text-[#7A8495]">
                  {isEn
                    ? 'How your scanned documents are stored and protected.'
                    : 'Cara dokumen pindaian disimpan dan dilindungi di perangkat Anda.'}
                </p>
              </div>
            </div>
            <ChevronRight className="w-4 h-4 text-[#7A8495] shrink-0" />
          </button>
        </div>

        {/* Tentang VISCANER */}
        <div className="rounded-2xl bg-[#F7F9FC] border border-[#E8EDF4] p-4 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3.5 min-w-0">
            <ViscanerLogo size="md" />
            <div className="min-w-0">
              <p className="font-display text-base font-extrabold tracking-tight text-[#172033]">
                VISCANER
              </p>
              <p className="text-xs text-[#7A8495]">
                {isEn
                  ? 'Professional Document Scanner & PDF Toolkit'
                  : 'Pemindai Dokumen & Pengelola PDF Profesional'}
              </p>
            </div>
          </div>
          <div className="text-right shrink-0">
            <p className="text-[11px] text-[#7A8495]">{isEn ? 'Version' : 'Versi'}</p>
            <p className="font-mono text-xs font-bold text-[#287FF5]">v{APP_VERSION}</p>
          </div>
        </div>
      </section>

      {/* Strictly Debug-Build-Only Diagnostics Panel (Tree-shaken out of Production builds) */}
      {import.meta.env.DEV && LazyDeveloperDiagnosticsPanel && (
        <React.Suspense fallback={null}>
          <LazyDeveloperDiagnosticsPanel onToast={onToast} />
        </React.Suspense>
      )}

      {/* Panduan Penggunaan Bottom Sheet */}
      <BottomSheet
        open={showGuideSheet}
        onClose={() => setShowGuideSheet(false)}
        title={isEn ? 'VISCANER User Guide' : 'Panduan Penggunaan VISCANER'}
      >
        <div className="space-y-4 text-sm text-[#172033]">
          <ol className="space-y-3 text-xs leading-relaxed text-[#7A8495]">
            <li className="rounded-2xl bg-[#F7F9FC] p-3.5 border border-[#E8EDF4]">
              <p className="font-semibold text-[#172033] mb-1">1. Pindai atau Impor Dokumen</p>
              Ketuk tombol biru kamera di tengah bawah untuk memotret dokumen menggunakan Kamera
              Native atau pratinjau langsung, atau pilih foto dari Galeri.
            </li>
            <li className="rounded-2xl bg-[#F7F9FC] p-3.5 border border-[#E8EDF4]">
              <p className="font-semibold text-[#172033] mb-1">2. Rapikan Sudut & Filter</p>
              Geser 4 titik biru ke setiap sudut kertas untuk meluruskan perspektif, lalu pilih
              filter Magic Color, Enhance, atau B&W agar teks tajam.
            </li>
            <li className="rounded-2xl bg-[#F7F9FC] p-3.5 border border-[#E8EDF4]">
              <p className="font-semibold text-[#172033] mb-1">3. Simpan & Ekspor PDF</p>
              Ketuk Apply untuk menyimpan ke arsip lokal. Dari pratinjau dokumen Anda dapat
              mengekspor PDF, gambar, atau membagikannya langsung.
            </li>
            <li className="rounded-2xl bg-[#F7F9FC] p-3.5 border border-[#E8EDF4]">
              <p className="font-semibold text-[#172033] mb-1">4. Ekstraksi Teks AI OCR</p>
              Buka tab Teks OCR pada dokumen untuk mengekstrak teks saat layanan AI OCR aktif dan
              perangkat terhubung ke internet.
            </li>
          </ol>

          <SecondaryButton
            className="w-full"
            onClick={() => {
              setShowGuideSheet(false);
              onReplayOnboarding();
            }}
          >
            <Sparkles className="w-4 h-4 text-[#287FF5]" />
            {isEn ? 'Replay Welcome Tour' : 'Lihat Ulang Pengenalan Aplikasi'}
          </SecondaryButton>
        </div>
      </BottomSheet>

      {/* Kebijakan Privasi Bottom Sheet */}
      <BottomSheet
        open={showPrivacySheet}
        onClose={() => setShowPrivacySheet(false)}
        title={isEn ? 'Privacy Policy' : 'Kebijakan Privasi VISCANER'}
      >
        <div className="space-y-3 text-xs leading-relaxed text-[#7A8495]">
          <div className="rounded-2xl bg-[#F7F9FC] p-3.5 border border-[#E8EDF4] space-y-1">
            <p className="font-semibold text-[#172033]">
              {isEn ? 'Local-First Storage & Full User Control' : 'Penyimpanan Lokal & Kendali Penuh'}
            </p>
            <p>
              {isEn
                ? 'Scanned documents, folders, edits, and local ML Kit OCR results are stored directly on your device (IndexedDB). VISCANER never uploads your archive automatically. You can delete individual files, empty Trash, or export/restore JSON backups anytime.'
                : 'Seluruh hasil pindaian, folder, suntingan, dan hasil OCR lokal ML Kit disimpan langsung di perangkat Anda (IndexedDB). VISCANER tidak mengunggah arsip secara otomatis. Anda dapat menghapus dokumen, mengosongkan Sampah, atau mencadangkan/memulihkan arsip JSON kapan saja.'}
            </p>
          </div>
          <div className="rounded-2xl bg-[#F7F9FC] p-3.5 border border-[#E8EDF4] space-y-1">
            <p className="font-semibold text-[#172033]">
              {isEn ? 'Camera & System Photo Picker Only' : 'Izin Kamera & Android Photo Picker'}
            </p>
            <p>
              {isEn
                ? 'Camera access is used solely when you scan documents or QR codes. Gallery imports use the Android System Photo Picker without requesting broad media or storage permissions.'
                : 'Izin kamera hanya digunakan saat Anda memindai dokumen atau kode QR. Impor foto menggunakan Android System Photo Picker tanpa meminta izin akses penuh galeri maupun penyimpanan.'}
            </p>
          </div>
          <div className="rounded-2xl bg-[#F7F9FC] p-3.5 border border-[#E8EDF4] space-y-1">
            <p className="font-semibold text-[#172033]">
              {isEn ? 'Optional Cloud AI Processing (User-Initiated)' : 'Pemrosesan AI Cloud Opsional (Atas Persetujuan Anda)'}
            </p>
            <p>
              {isEn
                ? 'Offline ML Kit OCR runs strictly on-device. When you explicitly confirm and run cloud AI features (Gemini OCR, Summary, Cleanup, Translate, or Table Extraction), only the selected page image or text is sent over encrypted HTTPS to the VISCANER backend proxy and forwarded to Google Gemini API for immediate processing without permanent server document storage.'
                : 'OCR ML Kit berjalan 100% di perangkat tanpa internet. Ketika Anda secara eksplisit menyetujui dan menjalankan fitur AI cloud (Gemini OCR, Ringkasan, Perapian Teks, Terjemahan, atau Ekstraksi Tabel), hanya gambar/teks halaman yang dipilih yang dikirim melalui HTTPS terenkripsi ke server proxy VISCANER dan diteruskan ke Google Gemini API untuk diproses seketika tanpa penyimpanan dokumen permanen di server.'}
            </p>
          </div>
          <div className="rounded-2xl bg-[#F7F9FC] p-3.5 border border-[#E8EDF4] space-y-1">
            <p className="font-semibold text-[#172033]">
              {isEn ? 'Security, Anti-Abuse & Quotas' : 'Keamanan, Anti-Penyalahgunaan & Kuota'}
            </p>
            <p>
              {isEn
                ? 'Cloud AI requests include an anonymous random installation identifier and Google Play Integrity verification token to prevent abuse and enforce fair daily quotas. No advertising SDKs or cross-app tracking are included.'
                : 'Permintaan AI cloud menyertakan pengenal instalasi acak anonim dan token verifikasi Google Play Integrity untuk mencegah penyalahgunaan serta menjaga batas kuota harian. VISCANER tidak memuat SDK iklan maupun pelacakan lintas aplikasi.'}
            </p>
          </div>
        </div>
      </BottomSheet>
    </div>
  );
};
