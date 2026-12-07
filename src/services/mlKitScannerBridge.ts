import { Capacitor, registerPlugin } from '@capacitor/core';

export type MlKitScannerMode = 'base' | 'base_with_filter' | 'full';

export interface MlKitAvailabilityResult {
  available: boolean;
  googlePlayServicesAvailable: boolean;
  launcherReady: boolean;
  engine: 'mlkit-document-scanner';
  reason: string;
}

export interface MlKitNativePageItem {
  fileUri?: string;
  filePath?: string;
  dataUrl?: string;
  mimeType?: string;
  width?: number;
  height?: number;
  perspectiveCorrected?: boolean;
}

export interface MlKitNativeScanResult {
  status: 'ok' | 'cancelled' | 'unavailable' | 'error';
  fallbackRecommended?: boolean;
  engine?: string;
  pageCount?: number;
  pages?: MlKitNativePageItem[];
  message?: string;
}

export interface MlKitDocumentScannerPluginInterface {
  isAvailable(): Promise<MlKitAvailabilityResult>;
  scanDocument(options?: {
    pageLimit?: number;
    allowGalleryImport?: boolean;
    scannerMode?: MlKitScannerMode;
  }): Promise<MlKitNativeScanResult>;
}

const MlKitDocumentScannerNative = registerPlugin<MlKitDocumentScannerPluginInterface>(
  'MlKitDocumentScanner'
);

export interface MlKitLoadedPage {
  dataUrl: string;
  width: number;
  height: number;
  mimeType: string;
  perspectiveCorrected: boolean;
}

export interface MlKitScanWorkflowResult {
  status: 'ok' | 'cancelled' | 'unavailable' | 'error';
  fallbackRecommended: boolean;
  pages: MlKitLoadedPage[];
  message?: string;
}

export interface MlKitBridgeDependencies {
  isNativeAndroidFn?: () => boolean;
  isPluginAvailableFn?: (name: string) => boolean;
  plugin?: MlKitDocumentScannerPluginInterface;
  convertFileSrcFn?: (filePath: string) => string;
  loadUrlAsDataUrlFn?: (webPath: string) => Promise<string>;
}

function defaultIsNativeAndroid(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
}

function defaultIsPluginAvailable(name: string): boolean {
  return Capacitor.isPluginAvailable(name);
}

async function defaultLoadUrlAsDataUrl(webPath: string): Promise<string> {
  const resp = await fetch(webPath);
  if (!resp.ok) {
    throw new Error('Gagal membaca gambar hasil pindaian ML Kit.');
  }
  const blob = await resp.blob();
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      if (typeof reader.result === 'string' && reader.result.startsWith('data:image/')) {
        resolve(reader.result);
      } else {
        reject(new Error('Format gambar hasil ML Kit tidak valid.'));
      }
    };
    reader.onerror = () => reject(new Error('Gagal membaca data gambar ML Kit.'));
    reader.readAsDataURL(blob);
  });
}

export function isMlKitScannerPluginPresent(deps?: MlKitBridgeDependencies): boolean {
  const isAndroid = deps?.isNativeAndroidFn ?? defaultIsNativeAndroid;
  const isAvailable = deps?.isPluginAvailableFn ?? defaultIsPluginAvailable;
  return isAndroid() && isAvailable('MlKitDocumentScanner');
}

/**
 * Safely checks whether Google ML Kit Document Scanner is available on this Android device.
 * Never throws: returns `available: false` on web, iOS, or non-GMS Android devices so callers
 * cleanly fall back to CameraX VISCANER.
 */
export async function checkMlKitDocumentScannerAvailability(
  deps?: MlKitBridgeDependencies
): Promise<MlKitAvailabilityResult> {
  const isAndroid = deps?.isNativeAndroidFn ?? defaultIsNativeAndroid;
  const isAvailable = deps?.isPluginAvailableFn ?? defaultIsPluginAvailable;
  const plugin = deps?.plugin ?? MlKitDocumentScannerNative;

  if (!isAndroid()) {
    return {
      available: false,
      googlePlayServicesAvailable: false,
      launcherReady: false,
      engine: 'mlkit-document-scanner',
      reason: 'Bukan perangkat Android native.',
    };
  }

  if (!isAvailable('MlKitDocumentScanner')) {
    return {
      available: false,
      googlePlayServicesAvailable: false,
      launcherReady: false,
      engine: 'mlkit-document-scanner',
      reason: 'Plugin native MlKitDocumentScanner belum terdaftar.',
    };
  }

  try {
    const res = await plugin.isAvailable();
    return {
      available: Boolean(res?.available),
      googlePlayServicesAvailable: Boolean(res?.googlePlayServicesAvailable),
      launcherReady: Boolean(res?.launcherReady),
      engine: 'mlkit-document-scanner',
      reason: res?.reason || (res?.available ? 'ready' : 'unavailable'),
    };
  } catch (err) {
    return {
      available: false,
      googlePlayServicesAvailable: false,
      launcherReady: false,
      engine: 'mlkit-document-scanner',
      reason: err instanceof Error ? err.message : 'ML Kit Document Scanner tidak tersedia.',
    };
  }
}

/**
 * Launches Google ML Kit Document Scanner (single or multi-page) and loads returned
 * perspective-corrected pages into VISCANER's standard dataUrl format so they enter
 * the existing CamScanner RGB Cleanup, 6 scan modes, DocumentEditor, IndexedDB, and PDF/JPG pipeline.
 *
 * Defaults to `scannerMode: 'base'` so ML Kit handles precision boundary detection +
 * perspective straightening while VISCANER's own CamScanner RGB Cleanup preserves
 * originalImage, Before/After, Reprocess, thin text, signatures, and colored stamps.
 */
export async function launchMlKitDocumentScanner(
  options?: {
    pageLimit?: number;
    allowGalleryImport?: boolean;
    scannerMode?: MlKitScannerMode;
  },
  deps?: MlKitBridgeDependencies
): Promise<MlKitScanWorkflowResult> {
  const isAndroid = deps?.isNativeAndroidFn ?? defaultIsNativeAndroid;
  const isAvailable = deps?.isPluginAvailableFn ?? defaultIsPluginAvailable;
  const plugin = deps?.plugin ?? MlKitDocumentScannerNative;
  const convertFileSrc = deps?.convertFileSrcFn ?? ((p: string) => Capacitor.convertFileSrc(p));
  const loadUrlAsDataUrl = deps?.loadUrlAsDataUrlFn ?? defaultLoadUrlAsDataUrl;

  if (!isAndroid() || !isAvailable('MlKitDocumentScanner')) {
    return {
      status: 'unavailable',
      fallbackRecommended: true,
      pages: [],
      message: 'ML Kit Document Scanner hanya tersedia di perangkat Android dengan Google Play Services.',
    };
  }

  try {
    const pageLimit = Math.max(1, Math.min(20, Math.floor(options?.pageLimit ?? 10)));
    const raw = await plugin.scanDocument({
      pageLimit,
      allowGalleryImport: options?.allowGalleryImport ?? true,
      scannerMode: options?.scannerMode ?? 'base',
    });

    if (raw.status === 'cancelled') {
      return {
        status: 'cancelled',
        fallbackRecommended: false,
        pages: [],
      };
    }

    if (raw.status === 'unavailable') {
      return {
        status: 'unavailable',
        fallbackRecommended: true,
        pages: [],
        message:
          raw.message ||
          'Google Play Services atau modul ML Kit Document Scanner tidak tersedia. Beralih ke CameraX.',
      };
    }

    if (raw.status !== 'ok') {
      return {
        status: 'error',
        fallbackRecommended: Boolean(raw.fallbackRecommended ?? true),
        pages: [],
        message: raw.message || 'Gagal menjalankan ML Kit Document Scanner.',
      };
    }

    const loadedPages: MlKitLoadedPage[] = [];
    for (const item of raw.pages ?? []) {
      let dataUrl = '';
      if (typeof item.dataUrl === 'string' && item.dataUrl.startsWith('data:image/')) {
        dataUrl = item.dataUrl;
      } else {
        const sourcePath = item.fileUri || item.filePath;
        if (typeof sourcePath === 'string' && sourcePath.trim()) {
          try {
            const webPath = convertFileSrc(sourcePath);
            dataUrl = await loadUrlAsDataUrl(webPath);
          } catch {
            dataUrl = '';
          }
        }
      }

      if (dataUrl.startsWith('data:image/')) {
        loadedPages.push({
          dataUrl,
          width: typeof item.width === 'number' && item.width > 0 ? item.width : 0,
          height: typeof item.height === 'number' && item.height > 0 ? item.height : 0,
          mimeType: item.mimeType || 'image/jpeg',
          perspectiveCorrected: item.perspectiveCorrected !== false,
        });
      }
    }

    if (loadedPages.length === 0) {
      return {
        status: 'error',
        fallbackRecommended: true,
        pages: [],
        message: 'Tidak ada halaman valid yang berhasil dimuat dari ML Kit Document Scanner.',
      };
    }

    return {
      status: 'ok',
      fallbackRecommended: false,
      pages: loadedPages,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err ?? '');
    if (/cancel|dismiss/i.test(msg)) {
      return {
        status: 'cancelled',
        fallbackRecommended: false,
        pages: [],
      };
    }
    return {
      status: 'unavailable',
      fallbackRecommended: true,
      pages: [],
      message: msg || 'ML Kit Document Scanner gagal dijalankan. Beralih ke CameraX.',
    };
  }
}

/**
 * Picks the optimal Android capture engine:
 * - ML Kit Document Scanner when Play Services + plugin are available
 * - Automatic fallback to VISCANER CameraX native live scanner
 * - Automatic fallback to WebRTC / System Camera when neither is available
 */
export function selectPreferredAndroidScannerEngine(availability: {
  mlKitAvailable: boolean;
  cameraXAvailable: boolean;
  isAndroid: boolean;
}): 'mlkit' | 'camerax' | 'live' {
  if (!availability.isAndroid) return 'live';
  if (availability.mlKitAvailable) return 'mlkit';
  if (availability.cameraXAvailable) return 'camerax';
  return 'live';
}
