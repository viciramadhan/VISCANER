import { Capacitor } from '@capacitor/core';
import { App as CapApp } from '@capacitor/app';
import { Camera } from '@capacitor/camera';
import { Directory, Filesystem } from '@capacitor/filesystem';
import { Keyboard } from '@capacitor/keyboard';
import { Share } from '@capacitor/share';
import { SplashScreen } from '@capacitor/splash-screen';
import { StatusBar, Style } from '@capacitor/status-bar';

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

export function exitAndroidApp(): void {
  if (isNativeAndroid()) {
    void CapApp.exitApp().catch(() => {});
  }
}

/**
 * Ensures runtime Android CAMERA permission is granted before calling
 * MediaDevices.getUserMedia inside Android WebView.
 */
export async function ensureAndroidCameraPermission(): Promise<{
  granted: boolean;
  message?: string;
}> {
  if (!isNativeAndroid()) {
    return { granted: true };
  }

  try {
    const status = await Camera.checkPermissions();
    if (status.camera === 'granted') {
      return { granted: true };
    }
    const requested = await Camera.requestPermissions({ permissions: ['camera'] });
    if (requested.camera === 'granted') {
      return { granted: true };
    }
    return {
      granted: false,
      message:
        'Izin kamera Android ditolak. Aktifkan izin Kamera di Pengaturan Aplikasi Android, atau gunakan Unggah Gambar dari Galeri.',
    };
  } catch {
    // Fall back to standard WebView getUserMedia permission flow
    return { granted: true };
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
  const relativePath = `AI Document Scanner/${safeName}`;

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
    const cachePath = `exports/${safeName}`;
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
    await Share.share({
      title: safeName,
      url: uriRes.uri,
      dialogTitle: 'Simpan atau Bagikan Dokumen',
    });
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
    const base64Data = await blobToBase64(blob);
    const cachePath = `share/${safeName}`;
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
    await Share.share({
      title,
      text,
      url: uriRes.uri,
      dialogTitle: 'Bagikan Dokumen',
    });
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
