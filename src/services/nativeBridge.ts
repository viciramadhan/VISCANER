import { Capacitor, registerPlugin } from '@capacitor/core';
import { App as CapApp } from '@capacitor/app';
import { Camera, CameraResultType, CameraSource } from '@capacitor/camera';
import { Directory, Filesystem } from '@capacitor/filesystem';
import { Keyboard } from '@capacitor/keyboard';
import { Share } from '@capacitor/share';
import { SplashScreen } from '@capacitor/splash-screen';
import { StatusBar, Style } from '@capacitor/status-bar';

interface NativePhotoPickerImage {
  dataUrl?: string;
  fileUri?: string;
  mimeType?: string;
  width?: number;
  height?: number;
  filePath?: string;
}

interface NativePhotoPickerResult {
  status: 'ok' | 'cancelled' | 'error';
  images?: NativePhotoPickerImage[];
  message?: string;
}

interface PhotoPickerPluginInterface {
  isAvailable(): Promise<{ available: boolean; systemPhotoPickerAvailable: boolean }>;
  pickImages(options?: { multiple?: boolean; limit?: number }): Promise<NativePhotoPickerResult>;
}

interface ViscanSharePluginInterface {
  shareFiles(options: {
    files: string[];
    mimeType?: string;
    title?: string;
    text?: string;
    dialogTitle?: string;
  }): Promise<{ status: 'shared' | 'cancelled' }>;
}

const PhotoPickerNative = registerPlugin<PhotoPickerPluginInterface>('PhotoPicker');
const ViscanShareNative = registerPlugin<ViscanSharePluginInterface>('ViscanShare');

export function isNativePlatform(): boolean {
  return Capacitor.isNativePlatform();
}

export function isNativeAndroid(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
}

export function getRuntimePlatformLabel(): string {
  if (isNativeAndroid()) return 'Android Native App (Capacitor)';
  if (Capacitor.isNativePlatform()) return `Native App (${Capacitor.getPlatform()})`;
  return 'Web / PWA Browser';
}

function raceWithTimeout<T>(promise: Promise<T>, ms: number, timeoutMessage: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = globalThis.setTimeout(() => {
      reject(new Error(timeoutMessage));
    }, ms);
    promise.then(
      (val) => {
        globalThis.clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        globalThis.clearTimeout(timer);
        reject(err);
      }
    );
  });
}

/**
 * Requests Android persistent storage permission for IndexedDB and configures
 * StatusBar, SplashScreen, Keyboard behavior, and hardware Back button listener.
 */
export function initializeNativeAndroidApp(onBackButton: () => void): () => void {
  // Prioritize IndexedDB persistence across device restarts and low-storage sweeps
  if (typeof navigator !== 'undefined' && navigator.storage?.persist) {
    void navigator.storage.persist().catch(() => {
      // Best-effort persistence hint
    });
  }

  if (!Capacitor.isNativePlatform()) {
    return () => {};
  }

  const cleanups: Array<() => void> = [];

  if (isNativeAndroid()) {
    void StatusBar.setOverlaysWebView({ overlay: false }).catch(() => {});
    void StatusBar.setBackgroundColor({ color: '#FFFFFF' }).catch(() => {});
    void StatusBar.setStyle({ style: Style.Light }).catch(() => {});
  }

  // Ensure SplashScreen hides smoothly once React tree mounts
  void SplashScreen.hide({ fadeOutDuration: 220 }).catch(() => {});

  // Best-effort sweep of expired temporary share/export cache files from previous sessions
  void cleanupStaleNativeShareCache().catch(() => {});

  // Keep focused input visible when Android soft keyboard opens
  const kbShowPromise = Keyboard.addListener('keyboardDidShow', () => {
    const active = document.activeElement;
    if (active instanceof HTMLElement) {
      window.setTimeout(() => {
        active.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, 60);
    }
  });
  cleanups.push(() => {
    void kbShowPromise.then((h) => h.remove()).catch(() => {});
  });

  // Intercept Android hardware back button so the app navigates instead of abruptly exiting
  const backPromise = CapApp.addListener('backButton', () => {
    onBackButton();
  });
  cleanups.push(() => {
    void backPromise.then((h) => h.remove()).catch(() => {});
  });

  return () => {
    cleanups.forEach((fn) => fn());
  };
}

/**
 * Subscribes to app background/foreground transitions across both Android native lifecycle
 * and standard browser document visibility changes.
 */
export function subscribeAppVisibility(onPause: () => void, onResume: () => void): () => void {
  const cleanups: Array<() => void> = [];

  if (typeof document !== 'undefined') {
    const handleVisibility = () => {
      if (document.hidden) {
        onPause();
      } else {
        onResume();
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);
    cleanups.push(() => document.removeEventListener('visibilitychange', handleVisibility));
  }

  if (Capacitor.isNativePlatform()) {
    const statePromise = CapApp.addListener('appStateChange', ({ isActive }) => {
      if (isActive) {
        onResume();
      } else {
        onPause();
      }
    });
    cleanups.push(() => {
      void statePromise.then((h) => h.remove()).catch(() => {});
    });
  }

  return () => {
    cleanups.forEach((fn) => fn());
  };
}

export function exitAndroidApp(): void {
  if (isNativeAndroid()) {
    void CapApp.exitApp().catch(() => {});
  }
}

export interface CameraPermissionResult {
  granted: boolean;
  status: 'granted' | 'denied' | 'timeout' | 'fallback';
  message?: string;
}

/**
 * Ensures runtime Android CAMERA permission is granted before calling
 * MediaDevices.getUserMedia inside Android WebView, with bounded timeout so
 * the camera screen can never hang indefinitely.
 */
export async function ensureAndroidCameraPermission(
  timeoutMs = 15000
): Promise<CameraPermissionResult> {
  if (!isNativeAndroid()) {
    return { granted: true, status: 'granted' };
  }

  try {
    const status = await raceWithTimeout(
      Camera.checkPermissions(),
      5000,
      'Pemeriksaan izin kamera melebihi batas waktu.'
    );
    if (status.camera === 'granted') {
      return { granted: true, status: 'granted' };
    }
    if (status.camera === 'denied') {
      // Request once more in case Android allows re-prompting before permanent denial
      const requested = await raceWithTimeout(
        Camera.requestPermissions({ permissions: ['camera'] }),
        timeoutMs,
        'Dialog izin kamera tidak merespons.'
      );
      if (requested.camera === 'granted') {
        return { granted: true, status: 'granted' };
      }
      return {
        granted: false,
        status: 'denied',
        message:
          'Izin kamera Android ditolak. Aktifkan izin Kamera di Pengaturan Aplikasi Android untuk VISCANER, atau pilih foto dari Galeri.',
      };
    }

    const requested = await raceWithTimeout(
      Camera.requestPermissions({ permissions: ['camera'] }),
      timeoutMs,
      'Dialog izin kamera melebihi batas waktu.'
    );
    if (requested.camera === 'granted') {
      return { granted: true, status: 'granted' };
    }
    return {
      granted: false,
      status: 'denied',
      message:
        'Izin kamera Android belum diberikan. Ketuk "Coba Lagi" lalu pilih "Izinkan saat aplikasi digunakan", atau gunakan Galeri.',
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (/batas waktu|tidak merespons|timeout/i.test(msg)) {
      return {
        granted: false,
        status: 'timeout',
        message:
          'Permintaan izin kamera tidak merespons. Ketuk "Coba Lagi", gunakan "Kamera Native", atau pilih foto dari Galeri.',
      };
    }
    // Fall back to standard WebView getUserMedia permission flow
    return { granted: true, status: 'fallback' };
  }
}

export interface NativeCameraCaptureResult {
  status: 'ok' | 'cancelled' | 'error';
  dataUrl?: string;
  message?: string;
  permissionDenied?: boolean;
}

/**
 * Captures a real photo using the native Android Camera app via @capacitor/camera.
 * 1. Verifies/requests runtime Android CAMERA permission explicitly first.
 * 2. Uses CameraResultType.Uri + fetch(webPath) to avoid multi-megabyte base64 bridge hangs/OOMs
 *    on high-MP Android sensors, with DataUrl fallback.
 * 3. Never reports success unless a non-empty valid image data URL is actually returned.
 */
export async function captureNativeAndroidPhoto(): Promise<NativeCameraCaptureResult> {
  if (!isNativePlatform()) {
    return {
      status: 'error',
      message: 'Kamera native hanya tersedia pada aplikasi Android terinstal.',
    };
  }

  // Step 1: Ensure runtime Android CAMERA permission is explicitly granted
  const perm = await ensureAndroidCameraPermission(15000);
  if (!perm.granted) {
    return {
      status: 'error',
      permissionDenied: perm.status === 'denied',
      message:
        perm.message ||
        'Izin kamera Android belum diberikan. Aktifkan izin Kamera untuk VISCANER di Pengaturan Perangkat.',
    };
  }

  try {
    const photo = await Camera.getPhoto({
      source: CameraSource.Camera,
      resultType: CameraResultType.Uri,
      quality: 92,
      width: 2200,
      correctOrientation: true,
      allowEditing: false,
      saveToGallery: false,
    });

    let resolvedDataUrl = '';
    if (photo.webPath) {
      resolvedDataUrl = await webPathToDataUrl(photo.webPath);
    } else if (photo.dataUrl) {
      resolvedDataUrl = photo.dataUrl;
    }

    if (resolvedDataUrl && resolvedDataUrl.startsWith('data:image/')) {
      return { status: 'ok', dataUrl: resolvedDataUrl };
    }

    return {
      status: 'error',
      message: 'Kamera perangkat tidak mengembalikan gambar yang valid. Silakan coba lagi.',
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err ?? '');
    if (/cancel|dismiss|no image|user cancelled/i.test(msg)) {
      return { status: 'cancelled' };
    }
    if (/permission|denied/i.test(msg)) {
      return {
        status: 'error',
        permissionDenied: true,
        message:
          'Izin kamera ditolak oleh sistem Android. Aktifkan izin Kamera VISCANER di Pengaturan Perangkat.',
      };
    }
    if (/no camera|unable to resolve|activity not found/i.test(msg)) {
      return {
        status: 'error',
        message:
          'Aplikasi kamera perangkat tidak ditemukan atau tidak tersedia. Gunakan pilihan Galeri atau Pratinjau Live.',
      };
    }
    return {
      status: 'error',
      message: msg || 'Gagal membuka kamera native Android. Ketuk Coba Lagi atau pilih dari Galeri.',
    };
  }
}

export interface NativeGalleryPickResult {
  status: 'ok' | 'cancelled' | 'unsupported' | 'error';
  dataUrls: string[];
  message?: string;
}

async function webPathToDataUrl(webPath: string): Promise<string> {
  const resp = await fetch(webPath);
  if (!resp.ok) {
    throw new Error('Gagal membaca gambar dari galeri Android.');
  }
  const blob = await resp.blob();
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      if (typeof reader.result === 'string' && reader.result.startsWith('data:')) {
        resolve(reader.result);
      } else {
        reject(new Error('Format gambar galeri tidak dapat dibaca.'));
      }
    };
    reader.onerror = () => reject(new Error('Gagal membaca file gambar galeri.'));
    reader.readAsDataURL(blob);
  });
}

/**
 * Opens Android's native System Photo Picker (ActivityResultContracts.PickVisualMedia /
 * PickMultipleVisualMedia via PhotoPickerPlugin), requiring ZERO broad gallery permissions
 * (no READ_MEDIA_IMAGES). Returns 'unsupported' on web so callers cleanly use standard file input.
 */
export async function pickNativeAndroidGalleryImages(
  multiple = true,
  limit = 10
): Promise<NativeGalleryPickResult> {
  if (!isNativeAndroid()) {
    return { status: 'unsupported', dataUrls: [] };
  }

  try {
    const pickerResult = await PhotoPickerNative.pickImages({
      multiple,
      limit: Math.max(1, Math.min(20, limit)),
    });

    if (pickerResult.status === 'cancelled') {
      return { status: 'cancelled', dataUrls: [] };
    }

    if (pickerResult.status === 'ok') {
      const dataUrls: string[] = [];
      for (const img of pickerResult.images ?? []) {
        if (typeof img.dataUrl === 'string' && img.dataUrl.startsWith('data:image/')) {
          dataUrls.push(img.dataUrl);
          continue;
        }
        const sourcePath = img.fileUri || img.filePath;
        if (typeof sourcePath === 'string' && sourcePath.trim()) {
          try {
            const webPath = Capacitor.convertFileSrc(sourcePath);
            const loaded = await webPathToDataUrl(webPath);
            if (loaded.startsWith('data:image/')) {
              dataUrls.push(loaded);
            }
          } catch {
            // Skip unreadable item while allowing remaining picked images through
          }
        }
      }
      if (dataUrls.length > 0) {
        return { status: 'ok', dataUrls };
      }
      return {
        status: 'error',
        dataUrls: [],
        message: 'Tidak ada gambar valid yang berhasil dimuat dari Photo Picker.',
      };
    }

    return {
      status: 'error',
      dataUrls: [],
      message: pickerResult.message || 'Gagal membuka Android Photo Picker.',
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err ?? '');
    if (/cancel|dismiss|no image|not selected/i.test(msg)) {
      return { status: 'cancelled', dataUrls: [] };
    }
    if (/not implemented|unimplemented/i.test(msg)) {
      return { status: 'unsupported', dataUrls: [] };
    }
    return {
      status: 'error',
      dataUrls: [],
      message: msg || 'Gagal membuka Android Photo Picker.',
    };
  }
}

async function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      if (commaIdx === -1) {
        reject(new Error('Gagal mengonversi file untuk penyimpanan Android.'));
        return;
      }
      resolve(result.slice(commaIdx + 1));
    };
    reader.onerror = () => reject(new Error('Gagal membaca data file.'));
    reader.readAsDataURL(blob);
  });
}

function sanitizeNativeRelativeFileName(fileName: string): string {
  return fileName.replace(/[\\/]+/g, '_').replace(/\.\./g, '_').trim() || `document_${Date.now()}`;
}

const NATIVE_SHARE_CACHE_DIRS = ['share', 'exports'] as const;
const DEFAULT_SHARE_CACHE_MAX_AGE_MS = 15 * 60 * 1000;
const MAX_SHARE_CACHE_FILES_PER_DIR = 40;

async function deleteNativeCachePaths(paths: string[]): Promise<void> {
  if (!Capacitor.isNativePlatform() || !paths.length) return;
  await Promise.all(
    paths.map((path) =>
      Filesystem.deleteFile({
        path,
        directory: Directory.Cache,
      }).catch(() => {
        // Ignore already-deleted or inaccessible temp files
      })
    )
  );
}

/**
 * Prunes expired temporary share/export files inside Android `Directory.Cache`
 * (`share/` and `exports/`) so repeated multi-page sharing never bloats storage,
 * while keeping recently shared files alive long enough for target apps (WhatsApp,
 * Gmail, Drive) to finish reading their FileProvider URIs.
 */
export async function cleanupStaleNativeShareCache(
  maxAgeMs = DEFAULT_SHARE_CACHE_MAX_AGE_MS
): Promise<number> {
  if (!Capacitor.isNativePlatform() || typeof Filesystem.readdir !== 'function') {
    return 0;
  }

  const now = Date.now();
  let deletedCount = 0;

  for (const dir of NATIVE_SHARE_CACHE_DIRS) {
    try {
      const listing = await Filesystem.readdir({
        path: dir,
        directory: Directory.Cache,
      });
      const files = (listing.files ?? []).filter((entry) => entry.type !== 'directory');
      if (!files.length) continue;

      const sorted = [...files].sort((a, b) => (a.mtime ?? 0) - (b.mtime ?? 0));
      const overflowCount = Math.max(0, sorted.length - MAX_SHARE_CACHE_FILES_PER_DIR);

      const toDelete: string[] = [];
      for (let i = 0; i < sorted.length; i++) {
        const entry = sorted[i];
        const mtime = typeof entry.mtime === 'number' ? entry.mtime : 0;
        const isExpired = maxAgeMs <= 0 || (mtime > 0 && now - mtime >= maxAgeMs);
        if (isExpired || i < overflowCount) {
          toDelete.push(`${dir}/${entry.name}`);
        }
      }

      if (toDelete.length > 0) {
        await deleteNativeCachePaths(toDelete);
        deletedCount += toDelete.length;
      }
    } catch {
      // Directory may not exist yet — safe to ignore
    }
  }

  return deletedCount;
}

function inferMimeTypeForShareItem(item: ShareableBlobItem): string {
  const blobType = (item.blob.type || '').trim().toLowerCase();
  if (blobType && blobType !== 'application/octet-stream') {
    return blobType;
  }
  const lower = item.fileName.toLowerCase();
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.pdf')) return 'application/pdf';
  return '*/*';
}

export function resolveCommonShareMimeType(items: ShareableBlobItem[]): string {
  if (!items.length) return '*/*';
  const unique = Array.from(new Set(items.map(inferMimeTypeForShareItem)));
  if (unique.length === 1) return unique[0];
  const topTypes = Array.from(new Set(unique.map((m) => m.split('/')[0])));
  if (topTypes.length === 1 && topTypes[0] !== '*') {
    return `${topTypes[0]}/*`;
  }
  return '*/*';
}

async function shareNative(
  options: Parameters<typeof Share.share>[0]
): Promise<'shared' | 'cancelled'> {
  try {
    await Share.share(options);
    return 'shared';
  } catch (err) {
    if (err instanceof Error && /share canceled/i.test(err.message)) {
      return 'cancelled';
    }
    throw err;
  }
}

/**
 * Saves a Blob on Android using Scoped Storage (Directory.Documents) via Capacitor Filesystem,
 * or triggers a standard browser download on Web/PWA.
 */
export async function saveBlobToDevice(
  blob: Blob,
  fileName: string
): Promise<{ mode: 'native-documents' | 'native-share' | 'web-download'; path?: string }> {
  const safeName = sanitizeNativeRelativeFileName(fileName);

  if (!Capacitor.isNativePlatform()) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = safeName;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    window.setTimeout(() => URL.revokeObjectURL(url), 4000);
    return { mode: 'web-download' };
  }

  const base64Data = await blobToBase64(blob);
  const relativePath = `VISCANER/${safeName}`;

  try {
    const writeRes = await Filesystem.writeFile({
      path: relativePath,
      data: base64Data,
      directory: Directory.Documents,
      recursive: true,
    });
    return { mode: 'native-documents', path: writeRes.uri };
  } catch {
    // Fallback to Cache + Native Share Sheet if Documents directory is restricted on an OEM ROM
    void cleanupStaleNativeShareCache().catch(() => {});
    const cachePath = `exports/${Date.now()}_${safeName}`;
    await Filesystem.writeFile({
      path: cachePath,
      data: base64Data,
      directory: Directory.Cache,
      recursive: true,
    });
    const uriRes = await Filesystem.getUri({
      path: cachePath,
      directory: Directory.Cache,
    });
    const shareOutcome = await shareNative({
      title: safeName,
      url: uriRes.uri,
      dialogTitle: 'Simpan atau Bagikan Dokumen VISCANER',
    });
    if (shareOutcome === 'cancelled') {
      await deleteNativeCachePaths([cachePath]);
    }
    return { mode: 'native-share', path: uriRes.uri };
  }
}

/**
 * Shares a Blob natively on Android via FileProvider URI + Share Sheet,
 * or via Web Share API / download fallback on Web/PWA.
 */
export async function shareBlobViaNativeSheet(
  blob: Blob,
  fileName: string,
  title: string,
  text: string
): Promise<'shared' | 'downloaded'> {
  const safeName = sanitizeNativeRelativeFileName(fileName);

  if (Capacitor.isNativePlatform()) {
    void cleanupStaleNativeShareCache().catch(() => {});
    const base64Data = await blobToBase64(blob);
    const cachePath = `share/${Date.now()}_${safeName}`;
    await Filesystem.writeFile({
      path: cachePath,
      data: base64Data,
      directory: Directory.Cache,
      recursive: true,
    });
    const uriRes = await Filesystem.getUri({
      path: cachePath,
      directory: Directory.Cache,
    });
    const shareOutcome = await shareNative({
      title,
      text,
      url: uriRes.uri,
      dialogTitle: 'Bagikan Dokumen VISCANER',
    });
    if (shareOutcome === 'cancelled') {
      await deleteNativeCachePaths([cachePath]);
    }
    return 'shared';
  }

  const file = new File([blob], safeName, { type: blob.type || 'application/octet-stream' });
  if (
    typeof navigator !== 'undefined' &&
    typeof navigator.share === 'function' &&
    (!navigator.canShare || navigator.canShare({ files: [file] }))
  ) {
    try {
      await navigator.share({ title, text, files: [file] });
      return 'shared';
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return 'shared';
      }
    }
  }

  await saveBlobToDevice(blob, safeName);
  return 'downloaded';
}

export interface ShareableBlobItem {
  blob: Blob;
  fileName: string;
}

/**
 * Shares one or multiple files natively on Android via Capacitor Share Sheet (`files: string[]`
 * backed by FileProvider cache URIs), or via Web Share API / sequential downloads on Web/PWA.
 */
export async function shareMultipleBlobsViaNativeSheet(
  items: ShareableBlobItem[],
  title: string,
  text: string
): Promise<'shared' | 'downloaded'> {
  if (!items.length) {
    throw new Error('Tidak ada file untuk dibagikan.');
  }

  if (items.length === 1) {
    return shareBlobViaNativeSheet(items[0].blob, items[0].fileName, title, text);
  }

  if (Capacitor.isNativePlatform()) {
    void cleanupStaleNativeShareCache().catch(() => {});
    const batchId = Date.now();
    const cachePaths: string[] = [];
    const uris: string[] = [];

    for (let i = 0; i < items.length; i++) {
      const safeName = sanitizeNativeRelativeFileName(items[i].fileName);
      const base64Data = await blobToBase64(items[i].blob);
      const cachePath = `share/batch_${batchId}_${String(i + 1).padStart(2, '0')}_${safeName}`;
      await Filesystem.writeFile({
        path: cachePath,
        data: base64Data,
        directory: Directory.Cache,
        recursive: true,
      });
      const uriRes = await Filesystem.getUri({
        path: cachePath,
        directory: Directory.Cache,
      });
      cachePaths.push(cachePath);
      uris.push(uriRes.uri);
    }

    const commonMime = resolveCommonShareMimeType(items);
    let shareOutcome: 'shared' | 'cancelled' = 'shared';

    if (
      isNativeAndroid() &&
      typeof Capacitor.isPluginAvailable === 'function' &&
      Capacitor.isPluginAvailable('ViscanShare')
    ) {
      const nativeRes = await ViscanShareNative.shareFiles({
        files: uris,
        mimeType: commonMime,
        title,
        text,
        dialogTitle: 'Bagikan Gambar VISCANER',
      });
      shareOutcome = nativeRes?.status === 'cancelled' ? 'cancelled' : 'shared';
    } else {
      shareOutcome = await shareNative({
        title,
        text,
        files: uris,
        dialogTitle: 'Bagikan Gambar VISCANER',
      });
    }

    if (shareOutcome === 'cancelled') {
      await deleteNativeCachePaths(cachePaths);
    }
    return 'shared';
  }

  const files = items.map(
    (item) =>
      new File([item.blob], sanitizeNativeRelativeFileName(item.fileName), {
        type: item.blob.type || 'image/jpeg',
      })
  );

  if (
    typeof navigator !== 'undefined' &&
    typeof navigator.share === 'function' &&
    (!navigator.canShare || navigator.canShare({ files }))
  ) {
    try {
      await navigator.share({ title, text, files });
      return 'shared';
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return 'shared';
      }
    }
  }

  for (const item of items) {
    await saveBlobToDevice(item.blob, item.fileName);
    await new Promise((r) => globalThis.setTimeout(r, 140));
  }
  return 'downloaded';
}

/**
 * Saves multiple Blobs sequentially to Android Documents/VISCANER or browser downloads.
 */
export async function saveMultipleBlobsToDevice(
  items: ShareableBlobItem[]
): Promise<{ savedCount: number; mode: 'native-documents' | 'native-share' | 'web-download' }> {
  if (!items.length) {
    throw new Error('Tidak ada file untuk disimpan.');
  }
  let lastMode: 'native-documents' | 'native-share' | 'web-download' = 'web-download';
  for (const item of items) {
    const res = await saveBlobToDevice(item.blob, item.fileName);
    lastMode = res.mode;
    if (!Capacitor.isNativePlatform() && items.length > 1) {
      await new Promise((r) => globalThis.setTimeout(r, 140));
    }
  }
  return { savedCount: items.length, mode: lastMode };
}

