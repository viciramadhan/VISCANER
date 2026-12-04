import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkAiOcrServiceStatus } from '../services/apiConfig';
import { DEFAULT_USER_PROFILE, generateDefaultDocName } from '../services/dbService';
import { captureNativeAndroidPhoto } from '../services/nativeBridge';
import { isDeveloperModeEnabled } from '../utils/buildMode';

const originalFetch = globalThis.fetch;
const originalNavigator = globalThis.navigator;

function setOnline(online: boolean) {
  Object.defineProperty(globalThis, 'navigator', {
    value: { onLine: online },
    configurable: true,
    writable: true,
  });
}

beforeEach(() => {
  setOnline(true);
});

afterEach(() => {
  vi.restoreAllMocks();
  globalThis.fetch = originalFetch;
  Object.defineProperty(globalThis, 'navigator', {
    value: originalNavigator,
    configurable: true,
    writable: true,
  });
});

describe('Production vs Debug Build Separation & Settings Cleanup', () => {
  it('gates developer tools strictly behind compile-time DEV build flag', () => {
    expect(isDeveloperModeEnabled(false)).toBe(false);
    expect(isDeveloperModeEnabled(true)).toBe(true);
  });

  it('excludes all developer QA, backend URL, and OpenCV controls from Production SettingsView', () => {
    const root = process.cwd();
    const settingsSrc = fs.readFileSync(
      path.join(root, 'src/components/SettingsView.tsx'),
      'utf8'
    );
    const devPanelSrc = fs.readFileSync(
      path.join(root, 'src/components/DeveloperDiagnosticsPanel.tsx'),
      'utf8'
    );

    // Production SettingsView must NOT contain developer controls
    expect(settingsSrc).not.toContain('QA & Diagnostik Mesin');
    expect(settingsSrc).not.toContain('Jalankan Uji Mandiri');
    expect(settingsSrc).not.toContain('Simpan URL');
    expect(settingsSrc).not.toContain('Muat OpenCV.js');
    expect(settingsSrc).not.toContain('saveCustomApiBaseUrl');

    // SettingsView must gate DeveloperDiagnosticsPanel directly behind literal import.meta.env.DEV
    expect(settingsSrc).toContain('import.meta.env.DEV');
    expect(settingsSrc).toContain('DeveloperDiagnosticsPanel');

    // Debug build retains full diagnostics in DeveloperDiagnosticsPanel
    expect(devPanelSrc).toContain('QA & Diagnostik Mesin');
    expect(devPanelSrc).toContain('Jalankan Uji Mandiri');
    expect(devPanelSrc).toContain('Simpan URL');
    expect(devPanelSrc).toContain('Muat OpenCV.js');
  });

  it('persists new user document preferences and formats custom filename prefix safely', () => {
    expect(DEFAULT_USER_PROFILE.theme).toBe('light');
    expect(DEFAULT_USER_PROFILE.defaultExportFormat).toBe('pdf');
    expect(DEFAULT_USER_PROFILE.defaultPdfCompression).toBe('standard');
    expect(DEFAULT_USER_PROFILE.fileNamePrefix).toBe('VISCANER');

    const custom = generateDefaultDocName('Faktur/Kantor 2026');
    expect(custom).toMatch(/^FakturKantor_2026_\d{8}_\d{4}$/);
  });
});

describe('Honest AI OCR Service Health Checks', () => {
  it('returns offline immediately without calling fetch when navigator.onLine is false', async () => {
    setOnline(false);
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const res = await checkAiOcrServiceStatus();
    expect(res.status).toBe('offline');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('returns unconfigured when backend health reports aiConfigured: false', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, service: 'VISCANER', version: '2.0.0', aiConfigured: false }),
    }) as unknown as typeof fetch;

    const res = await checkAiOcrServiceStatus();
    expect(res.status).toBe('unconfigured');
  });

  it('returns available only when backend health confirms ok: true and aiConfigured: true', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, service: 'VISCANER', version: '2.0.0', aiConfigured: true }),
    }) as unknown as typeof fetch;

    const res = await checkAiOcrServiceStatus();
    expect(res.status).toBe('available');
    expect(res.latencyMs).toBeGreaterThan(0);
  });

  it('returns unavailable when backend health fails or times out', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('Network error')) as unknown as typeof fetch;

    const res = await checkAiOcrServiceStatus();
    expect(res.status).toBe('unavailable');
  });
});

describe('Android Native Camera & Manifest Verification', () => {
  it('declares Android 11+ IMAGE_CAPTURE queries and external-cache-path for @capacitor/camera', () => {
    const root = process.cwd();
    const manifest = fs.readFileSync(
      path.join(root, 'android/app/src/main/AndroidManifest.xml'),
      'utf8'
    );
    const filePaths = fs.readFileSync(
      path.join(root, 'android/app/src/main/res/xml/file_paths.xml'),
      'utf8'
    );

    expect(manifest).toContain('<uses-permission android:name="android.permission.CAMERA" />');
    expect(manifest).toContain('android.media.action.IMAGE_CAPTURE');
    expect(manifest).toContain('<queries>');
    expect(filePaths).toContain('external-cache-path');
  });

  it('fails gracefully without hanging when native camera is invoked on non-native web runtime', async () => {
    const res = await captureNativeAndroidPhoto();
    expect(res.status).toBe('error');
    expect(res.message).toMatch(/Android/i);
  });

  it('provides direct OS camera capture fallback for mobile browsers and preview iframes', () => {
    const root = process.cwd();
    const cameraSrc = fs.readFileSync(
      path.join(root, 'src/components/CameraScannerView.tsx'),
      'utf8'
    );
    expect(cameraSrc).toContain('capture="environment"');
    expect(cameraSrc).toContain('Ambil Foto dengan Kamera HP');
    expect(cameraSrc).toContain('handleOpenDeviceCamera');
  });
});

describe('Mobile Camera File Validation', () => {
  it('accepts standard JPEG, HEIC, and extensionless Android camera captures while rejecting PDFs', async () => {
    const { validateImageFile } = await import('../services/cameraService');
    const jpeg = new File([new Uint8Array([1, 2, 3])], 'IMG_001.jpg', { type: 'image/jpeg' });
    const heic = new File([new Uint8Array([1, 2, 3])], 'IMG_002.heic', { type: 'image/heic' });
    const androidIntent = new File([new Uint8Array([1, 2, 3])], '1000012345', { type: '' });
    const pdf = new File([new Uint8Array([1, 2, 3])], 'doc.pdf', { type: 'application/pdf' });
    const empty = new File([], 'empty.jpg', { type: 'image/jpeg' });

    expect(validateImageFile(jpeg)).toBeNull();
    expect(validateImageFile(heic)).toBeNull();
    expect(validateImageFile(androidIntent)).toBeNull();
    expect(validateImageFile(pdf)).toMatch(/tidak didukung/i);
    expect(validateImageFile(empty)).toMatch(/kosong/i);
  });
});

