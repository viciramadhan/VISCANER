import type { AppLanguage, NavTab } from '../types/document';

export const APP_VERSION = '2.0.0';
export const ANDROID_PACKAGE_ID = 'com.aidocumentscanner.app';

const DICTIONARY = {
  id: {
    nav: {
      home: 'Beranda',
      documents: 'Dokumen',
      tools: 'Alat',
      favorites: 'Favorit',
      settings: 'Pengaturan',
    } as Record<NavTab, string>,
    smartScan: 'Smart Scan',
    searchPlaceholder: 'Cari nama file, kategori, atau teks OCR...',
    recentDocs: 'Dokumen Terbaru',
    viewAll: 'Lihat Semua',
    hello: 'Halo',
    localDocsReady: 'dokumen tersimpan lokal · siap dipindai kapan saja',
    savingLocal: 'Menyimpan lokal...',
    savedOnDevice: 'Tersimpan di perangkat',
    saveFailed: 'Gagal menyimpan',
    settingsTitle: 'Pengaturan',
    settingsSubtitle:
      'Bahasa, profil lokal, preferensi pemindaian, backup, penyimpanan, koneksi backend, dan informasi VISCANER.',
    languageLabel: 'Bahasa Aplikasi',
    languageHint: 'Pilih bahasa antarmuka utama VISCANER.',
    aboutTitle: 'Tentang VISCANER',
    aboutDescription:
      'Aplikasi pemindai dokumen local-first dengan kamera langsung, deteksi tepi, koreksi perspektif, filter kualitas, PDF toolkit offline, serta ekstraksi AI OCR opsional melalui server proxy.',
    backupTitle: 'Backup & Pulihkan Arsip',
    backupDescription:
      'Ekspor seluruh dokumen, folder, dan pengaturan ke file JSON lokal atau pulihkan kembali kapan saja.',
    exportBackup: 'Ekspor Backup JSON',
    importBackup: 'Pulihkan Backup JSON',
    backendStatusTitle: 'Status Koneksi API & Server Proxy AI OCR',
    checkBackend: 'Periksa Koneksi',
    online: 'Online',
    offline: 'Offline',
  },
  en: {
    nav: {
      home: 'Home',
      documents: 'Documents',
      tools: 'Tools',
      favorites: 'Favorites',
      settings: 'Settings',
    } as Record<NavTab, string>,
    smartScan: 'Smart Scan',
    searchPlaceholder: 'Search filename, category, or OCR text...',
    recentDocs: 'Recent Docs',
    viewAll: 'View All',
    hello: 'Hello',
    localDocsReady: 'documents stored locally · ready to scan anytime',
    savingLocal: 'Saving locally...',
    savedOnDevice: 'Saved on device',
    saveFailed: 'Save failed',
    settingsTitle: 'Settings',
    settingsSubtitle:
      'Language, local profile, scanning preferences, backup, storage, backend connection, and about VISCANER.',
    languageLabel: 'Application Language',
    languageHint: 'Choose the primary interface language for VISCANER.',
    aboutTitle: 'About VISCANER',
    aboutDescription:
      'Local-first document scanner featuring live camera capture, edge detection, perspective correction, enhancement filters, offline PDF tools, and optional AI OCR via a secure backend proxy.',
    backupTitle: 'Backup & Restore Archive',
    backupDescription:
      'Export all local documents, folders, and preferences as JSON or restore them anytime.',
    exportBackup: 'Export JSON Backup',
    importBackup: 'Restore JSON Backup',
    backendStatusTitle: 'API / Backend Connection Status',
    checkBackend: 'Check Connection',
    online: 'Online',
    offline: 'Offline',
  },
} as const;

export function getTranslations(lang?: AppLanguage) {
  return lang === 'en' ? DICTIONARY.en : DICTIONARY.id;
}
