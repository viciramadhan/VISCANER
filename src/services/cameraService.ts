import type { CaptureResolutionPreset, ImageQualityReport } from '../types/document';
import { ensureAndroidCameraPermission } from './nativeBridge';

export const ACCEPTED_IMAGE_TYPES = [
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
] as const;

export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024; // 20 MB per image

export const RESOLUTION_PRESETS: Record<
  CaptureResolutionPreset,
  { label: string; maxSide: number; idealW: number; idealH: number }
> = {
  sd: { label: 'Hemat RAM (1280px)', maxSide: 1280, idealW: 1280, idealH: 720 },
  hd: { label: 'Standar HD (1920px)', maxSide: 1920, idealW: 1920, idealH: 1080 },
  full: { label: 'Tinggi (2400px)', maxSide: 2400, idealW: 2560, idealH: 1440 },
};

export interface CameraCapabilitiesInfo {
  hasTorch: boolean;
  zoomMin: number;
  zoomMax: number;
  zoomStep: number;
  hasZoom: boolean;
  hasFocusMode: boolean;
  facingMode: 'environment' | 'user';
  hasMultipleCameras: boolean;
}

export interface ValidatedImageResult {
  dataUrl: string;
  width: number;
  height: number;
  originalFileName?: string;
}

export function isCameraSupported(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    Boolean(navigator.mediaDevices && navigator.mediaDevices.getUserMedia)
  );
}

export async function listVideoDevices(): Promise<MediaDeviceInfo[]> {
  if (!navigator.mediaDevices?.enumerateDevices) return [];
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter((d) => d.kind === 'videoinput');
  } catch {
    return [];
  }
}

export const CAMERA_STREAM_TIMEOUT_MS = 4500;
export const VIDEO_READY_TIMEOUT_MS = 4000;

export class CameraTimeoutError extends Error {
  constructor(message = 'Kamera tidak merespons dalam batas waktu.') {
    super(message);
    this.name = 'CameraTimeoutError';
  }
}

export async function withCameraTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutMessage: string,
  onLateResolve?: (value: T) => void
): Promise<T> {
  let timedOut = false;
  return new Promise<T>((resolve, reject) => {
    const timer = globalThis.setTimeout(() => {
      timedOut = true;
      reject(new CameraTimeoutError(timeoutMessage));
    }, timeoutMs);

    promise.then(
      (value) => {
        globalThis.clearTimeout(timer);
        if (timedOut) {
          onLateResolve?.(value);
          return;
        }
        resolve(value);
      },
      (err) => {
        globalThis.clearTimeout(timer);
        if (!timedOut) {
          reject(err);
        }
      }
    );
  });
}

async function requestMediaStreamWithTimeout(
  constraints: MediaStreamConstraints,
  timeoutMs: number
): Promise<MediaStream> {
  return withCameraTimeout(
    navigator.mediaDevices.getUserMedia(constraints),
    timeoutMs,
    'Kamera melebihi batas waktu saat diinisialisasi.',
    (lateStream) => {
      // Prevent Android Camera HAL lock if getUserMedia resolves after timeout
      stopCameraStream(lateStream);
    }
  );
}

export async function startCameraStream(
  facingMode: 'environment' | 'user' = 'environment',
  resolution: CaptureResolutionPreset = 'hd',
  timeoutMs = CAMERA_STREAM_TIMEOUT_MS
): Promise<{ stream: MediaStream; capabilities: CameraCapabilitiesInfo }> {
  if (!isCameraSupported()) {
    throw new Error(
      'Browser atau perangkat ini tidak mendukung akses kamera live WebView. Gunakan Kamera Native atau Unggah Gambar.'
    );
  }

  const perm = await ensureAndroidCameraPermission();
  if (!perm.granted) {
    throw new Error(perm.message || 'Izin kamera ditolak oleh pengguna.');
  }

  // Fail immediately if the browser has already explicitly denied camera permission
  if (typeof navigator !== 'undefined' && navigator.permissions?.query) {
    try {
      const permStatus = await navigator.permissions.query({
        name: 'camera' as PermissionName,
      });
      if (permStatus.state === 'denied') {
        throw new DOMException(
          'Izin akses kamera ditolak oleh browser.',
          'NotAllowedError'
        );
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'NotAllowedError') {
        throw err;
      }
      // Some browsers/WebViews do not support querying 'camera' permission
    }
  }

  const preset = RESOLUTION_PRESETS[resolution] ?? RESOLUTION_PRESETS.hd;
  const attempts: Array<{ constraints: MediaStreamConstraints; timeout: number }> = [
    {
      constraints: {
        audio: false,
        video: {
          facingMode: { ideal: facingMode },
          width: { ideal: preset.idealW, max: 3840 },
          height: { ideal: preset.idealH, max: 2160 },
        },
      },
      timeout: timeoutMs,
    },
    {
      constraints: {
        audio: false,
        video: { facingMode: { ideal: facingMode } },
      },
      timeout: Math.min(timeoutMs, 3500),
    },
    {
      constraints: { audio: false, video: true },
      timeout: Math.min(timeoutMs, 3000),
    },
  ];

  let stream: MediaStream | null = null;
  let lastError: unknown = null;

  for (let i = 0; i < attempts.length; i++) {
    const attempt = attempts[i];
    try {
      stream = await requestMediaStreamWithTimeout(attempt.constraints, attempt.timeout);
      break;
    } catch (err) {
      lastError = err;
      // Do not stack multiple retries when permission is denied, camera is missing,
      // or getUserMedia itself hung/timed out (common in restricted mobile iframes).
      if (err instanceof CameraTimeoutError) {
        throw err;
      }
      if (
        err instanceof DOMException &&
        (err.name === 'NotAllowedError' ||
          err.name === 'PermissionDeniedError' ||
          err.name === 'NotFoundError' ||
          err.name === 'DevicesNotFoundError' ||
          err.name === 'SecurityError')
      ) {
        throw err;
      }
    }
  }

  if (!stream) {
    throw lastError ?? new CameraTimeoutError('Kamera gagal dibuka dalam batas waktu.');
  }

  const track = stream.getVideoTracks()[0];
  const devices = await listVideoDevices();

  let hasTorch = false;
  let hasZoom = false;
  let hasFocusMode = false;
  let zoomMin = 1;
  let zoomMax = 1;
  let zoomStep = 0.1;

  if (track && typeof track.getCapabilities === 'function') {
    try {
      const caps = track.getCapabilities() as MediaTrackCapabilities & {
        torch?: boolean;
        zoom?: { min: number; max: number; step: number };
        focusMode?: string[];
      };
      if (caps.torch) hasTorch = true;
      if (caps.zoom && caps.zoom.max > caps.zoom.min) {
        hasZoom = true;
        zoomMin = caps.zoom.min;
        zoomMax = Math.min(caps.zoom.max, 6);
        zoomStep = caps.zoom.step || 0.1;
      }
      if (Array.isArray(caps.focusMode) && caps.focusMode.length > 0) {
        hasFocusMode = true;
      }
    } catch {
      // Some browsers restrict getCapabilities
    }
  }

  return {
    stream,
    capabilities: {
      hasTorch,
      hasZoom,
      hasFocusMode,
      zoomMin,
      zoomMax,
      zoomStep,
      facingMode,
      hasMultipleCameras: devices.length > 1,
    },
  };
}

/**
 * Attaches a MediaStream to an HTMLVideoElement and waits with a bounded timeout
 * until frames are actually playable so Android WebView cannot hang silently.
 */
export async function attachStreamToVideo(
  video: HTMLVideoElement,
  stream: MediaStream,
  timeoutMs = VIDEO_READY_TIMEOUT_MS
): Promise<void> {
  video.muted = true;
  video.playsInline = true;
  if (typeof video.setAttribute === 'function') {
    video.setAttribute('muted', '');
    video.setAttribute('playsinline', '');
    video.setAttribute('autoplay', '');
  }
  video.srcObject = stream;

  // Kick off playback immediately so mobile Chromium starts decoding frames right away
  let initialPlaySucceeded = false;
  if (typeof video.play === 'function') {
    const initialPlay = video.play();
    if (initialPlay && typeof initialPlay.then === 'function') {
      void initialPlay.then(
        () => {
          initialPlaySucceeded = true;
        },
        () => {
          // Final play check runs below once metadata arrives
        }
      );
    }
  }

  let cleanupWait: (() => void) | null = null;
  const waitReady = new Promise<void>((resolve, reject) => {
    if (video.readyState >= 2 && video.videoWidth > 0) {
      resolve();
      return;
    }

    const onReady = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error('Pratinjau video kamera gagal dimuat oleh browser.'));
    };
    const poll = globalThis.setInterval(() => {
      if (video.videoWidth > 0 && video.readyState >= 2) {
        cleanup();
        resolve();
      }
    }, 150);
    const cleanup = () => {
      globalThis.clearInterval(poll);
      video.removeEventListener('loadedmetadata', onReady);
      video.removeEventListener('canplay', onReady);
      video.removeEventListener('playing', onReady);
      video.removeEventListener('error', onError);
    };
    cleanupWait = cleanup;

    video.addEventListener('loadedmetadata', onReady);
    video.addEventListener('canplay', onReady);
    video.addEventListener('playing', onReady);
    video.addEventListener('error', onError, { once: true });
  });

  try {
    await withCameraTimeout(
      waitReady,
      timeoutMs,
      'Pratinjau kamera tidak menerima frame video dalam batas waktu.'
    );
  } finally {
    cleanupWait?.();
  }

  if ((video.paused || !initialPlaySucceeded) && typeof video.play === 'function') {
    const playPromise = video.play();
    if (playPromise && typeof playPromise.then === 'function') {
      await withCameraTimeout(
        playPromise,
        Math.min(timeoutMs, 2500),
        'Pemutaran pratinjau kamera diblokir oleh browser.'
      );
    }
  }
}

export function stopCameraStream(stream: MediaStream | null): void {
  if (!stream) return;
  stream.getTracks().forEach((track) => {
    try {
      track.stop();
    } catch {
      // Ignore already stopped track
    }
  });
}

export async function setCameraTorch(stream: MediaStream | null, enabled: boolean): Promise<boolean> {
  if (!stream) return false;
  const track = stream.getVideoTracks()[0];
  if (!track || typeof track.applyConstraints !== 'function') return false;
  try {
    await track.applyConstraints({
      advanced: [{ torch: enabled } as MediaTrackConstraintSet],
    });
    return true;
  } catch {
    return false;
  }
}

export async function setCameraZoom(stream: MediaStream | null, zoomValue: number): Promise<boolean> {
  if (!stream) return false;
  const track = stream.getVideoTracks()[0];
  if (!track || typeof track.applyConstraints !== 'function') return false;
  try {
    await track.applyConstraints({
      advanced: [{ zoom: zoomValue } as MediaTrackConstraintSet],
    });
    return true;
  } catch {
    return false;
  }
}

export async function triggerCameraFocus(stream: MediaStream | null): Promise<boolean> {
  if (!stream) return false;
  const track = stream.getVideoTracks()[0];
  if (!track || typeof track.applyConstraints !== 'function') return false;
  try {
    await track.applyConstraints({
      advanced: [{ focusMode: 'single-shot' } as MediaTrackConstraintSet],
    });
    return true;
  } catch {
    try {
      await track.applyConstraints({
        advanced: [{ focusMode: 'continuous' } as MediaTrackConstraintSet],
      });
      return true;
    } catch {
      return false;
    }
  }
}

export function captureVideoFrame(
  video: HTMLVideoElement,
  resolution: CaptureResolutionPreset = 'hd'
): ValidatedImageResult {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh) {
    throw new Error('Kamera belum siap untuk mengambil gambar.');
  }
  const maxSide = (RESOLUTION_PRESETS[resolution] ?? RESOLUTION_PRESETS.hd).maxSide;
  const scale = Math.min(1, maxSide / Math.max(vw, vh));
  const width = Math.round(vw * scale);
  const height = Math.round(vh * scale);

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Gagal menginisialisasi Canvas 2D.');

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(video, 0, 0, width, height);

  const dataUrl = canvas.toDataURL('image/jpeg', 0.92);
  canvas.width = 0;
  canvas.height = 0;

  return { dataUrl, width, height };
}

export function validateImageFile(file: File): string | null {
  const mime = file.type.toLowerCase();
  const ext = file.name.includes('.') ? file.name.split('.').pop()?.toLowerCase() ?? '' : '';
  const validMime =
    (ACCEPTED_IMAGE_TYPES as readonly string[]).includes(mime) || mime.startsWith('image/');
  const validExt = ['jpg', 'jpeg', 'png', 'webp', 'heic', 'heif', 'bmp', 'avif'].includes(ext);
  // Some Android Chrome camera intents return an empty MIME type and numeric filename without extension
  const isUnlabeledCameraFile = mime === '' && ext === '';

  if (!validMime && !validExt && !isUnlabeledCameraFile) {
    return `Format "${file.name}" tidak didukung. Gunakan foto JPG, JPEG, PNG, atau WebP.`;
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    return `Ukuran "${file.name}" melebihi batas 20 MB.`;
  }
  if (file.size === 0) {
    return `File "${file.name}" kosong atau rusak.`;
  }
  return null;
}

export function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Gagal memuat gambar dokumen.'));
    img.src = src;
  });
}

/**
 * Decodes uploaded image honoring EXIF orientation metadata so portrait smartphone photos
 * never appear sideways or upside-down.
 */
export async function processUploadedImageFile(
  file: File,
  resolution: CaptureResolutionPreset = 'full'
): Promise<ValidatedImageResult> {
  const error = validateImageFile(file);
  if (error) {
    throw new Error(error);
  }

  const maxSide = (RESOLUTION_PRESETS[resolution] ?? RESOLUTION_PRESETS.full).maxSide;
  let sourceW = 0;
  let sourceH = 0;
  let bitmap: ImageBitmap | null = null;
  let fallbackImg: HTMLImageElement | null = null;

  if (typeof createImageBitmap === 'function') {
    try {
      bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
      sourceW = bitmap.width;
      sourceH = bitmap.height;
    } catch {
      bitmap = null;
    }
  }

  if (!bitmap) {
    const rawDataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(new Error(`Gagal membaca file "${file.name}".`));
      reader.readAsDataURL(file);
    });
    fallbackImg = await loadImageElement(rawDataUrl);
    sourceW = fallbackImg.naturalWidth;
    sourceH = fallbackImg.naturalHeight;
  }

  const scale = Math.min(1, maxSide / Math.max(sourceW, sourceH));
  const width = Math.max(1, Math.round(sourceW * scale));
  const height = Math.max(1, Math.round(sourceH * scale));

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    bitmap?.close();
    throw new Error('Canvas tidak tersedia di browser.');
  }

  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, width, height);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  if (bitmap) {
    ctx.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();
  } else if (fallbackImg) {
    ctx.drawImage(fallbackImg, 0, 0, width, height);
  }

  const dataUrl = canvas.toDataURL('image/jpeg', 0.92);
  canvas.width = 0;
  canvas.height = 0;

  return {
    dataUrl,
    width,
    height,
    originalFileName: file.name.replace(/\.[^.]+$/, ''),
  };
}

export async function createThumbnailDataUrl(dataUrl: string, maxSide = 480): Promise<string> {
  const img = await loadImageElement(dataUrl);
  const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
  const width = Math.max(1, Math.round(img.naturalWidth * scale));
  const height = Math.max(1, Math.round(img.naturalHeight * scale));

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return dataUrl;

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, width, height);
  const thumb = canvas.toDataURL('image/jpeg', 0.78);
  canvas.width = 0;
  canvas.height = 0;
  return thumb;
}

/**
 * Pure pixel-metrics Image Quality Analyzer (Blur, Exposure, Lighting Uniformity, Resolution, Noise).
 * Exported as a pure function for unit testing as well as runtime Editor diagnostics.
 */
export function evaluateImageQualityMetrics(params: {
  width: number;
  height: number;
  laplacianVariance: number;
  meanLuminance: number;
  quadrantSpread: number;
  noiseEstimate: number;
}): ImageQualityReport {
  const isLowResolution = Math.min(params.width, params.height) < 500;
  const isBlurry = params.laplacianVariance < 55;
  const isUnderexposed = params.meanLuminance < 68;
  const isOverexposed = params.meanLuminance > 236;
  const hasUnevenLighting = params.quadrantSpread > 52;
  const hasExcessiveNoise = params.noiseEstimate > 22 && params.meanLuminance < 110;

  const warnings: string[] = [];
  if (isLowResolution) {
    warnings.push('Resolusi rendah — teks kecil mungkin sulit terbaca oleh OCR.');
  }
  if (isBlurry) {
    warnings.push('Gambar tampak kurang fokus/buram — coba tingkatkan Sharpness atau pindai ulang.');
  }
  if (isUnderexposed) {
    warnings.push('Pencahayaan terlalu gelap — gunakan Magic Color atau naikkan Brightness/Exposure.');
  }
  if (isOverexposed) {
    warnings.push('Gambar terlalu terang/overexposed — kurangi Exposure atau naikkan Contrast.');
  }
  if (hasUnevenLighting) {
    warnings.push('Terdeteksi bayangan/pencahayaan tidak merata — aktifkan Document Enhance atau Shadow Reduction.');
  }
  if (hasExcessiveNoise) {
    warnings.push('Terdeteksi noise tinggi pada area gelap — gunakan filter Document Enhance.');
  }

  const overallStatus: ImageQualityReport['overallStatus'] =
    warnings.length === 0 ? 'Good' : warnings.length === 1 ? 'Fair' : 'Needs Attention';

  return {
    isBlurry,
    isLowResolution,
    isUnderexposed,
    isOverexposed,
    hasUnevenLighting,
    hasExcessiveNoise,
    blurScore: Math.round(params.laplacianVariance),
    meanLuminance: Math.round(params.meanLuminance),
    warnings,
    overallStatus,
  };
}

export async function assessImageQuality(imageSrc: string): Promise<ImageQualityReport> {
  const img = await loadImageElement(imageSrc);
  const origW = img.naturalWidth;
  const origH = img.naturalHeight;

  const sampleMax = 360;
  const scale = Math.min(1, sampleMax / Math.max(origW, origH));
  const w = Math.max(32, Math.round(origW * scale));
  const h = Math.max(32, Math.round(origH * scale));

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    return evaluateImageQualityMetrics({
      width: origW,
      height: origH,
      laplacianVariance: 100,
      meanLuminance: 160,
      quadrantSpread: 10,
      noiseEstimate: 5,
    });
  }

  ctx.drawImage(img, 0, 0, w, h);
  const data = ctx.getImageData(0, 0, w, h).data;
  const gray = new Float32Array(w * h);

  let sumLum = 0;
  const quadSums = [0, 0, 0, 0];
  const quadCounts = [0, 0, 0, 0];
  const halfW = w >> 1;
  const halfH = h >> 1;

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      const lum = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
      gray[y * w + x] = lum;
      sumLum += lum;
      const qIdx = (y >= halfH ? 2 : 0) + (x >= halfW ? 1 : 0);
      quadSums[qIdx] += lum;
      quadCounts[qIdx]++;
    }
  }

  const meanLuminance = sumLum / (w * h);
  const quadMeans = quadSums.map((s, i) => s / Math.max(1, quadCounts[i]));
  const quadrantSpread = Math.max(...quadMeans) - Math.min(...quadMeans);

  // Laplacian variance (focus/sharpness) & local high-frequency noise estimate
  let lapSum = 0;
  let lapSqSum = 0;
  let noiseDiffSum = 0;
  let count = 0;

  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const c = gray[y * w + x];
      const lap =
        gray[(y - 1) * w + x] +
        gray[(y + 1) * w + x] +
        gray[y * w + (x - 1)] +
        gray[y * w + (x + 1)] -
        4 * c;
      lapSum += lap;
      lapSqSum += lap * lap;

      // Neighbor absolute diff for noise estimation in smooth regions
      const diff = Math.abs(c - gray[y * w + (x + 1)]);
      if (diff < 35) noiseDiffSum += diff;
      count++;
    }
  }

  const lapMean = lapSum / Math.max(1, count);
  const laplacianVariance = lapSqSum / Math.max(1, count) - lapMean * lapMean;
  const noiseEstimate = noiseDiffSum / Math.max(1, count);

  canvas.width = 0;
  canvas.height = 0;

  return evaluateImageQualityMetrics({
    width: origW,
    height: origH,
    laplacianVariance,
    meanLuminance,
    quadrantSpread,
    noiseEstimate,
  });
}

/**
 * Safely decodes and normalizes a captured/picked data URL (e.g. from native Android Camera)
 * down to a memory-safe resolution for Android WebView Canvas processing.
 */
export async function decodeDataUrlImage(
  rawDataUrl: string,
  resolution: CaptureResolutionPreset = 'full'
): Promise<ValidatedImageResult> {
  const img = await loadImageElement(rawDataUrl);
  const sourceW = img.naturalWidth;
  const sourceH = img.naturalHeight;
  if (!sourceW || !sourceH) {
    throw new Error('Gambar tidak memiliki dimensi yang valid.');
  }

  const maxSide = (RESOLUTION_PRESETS[resolution] ?? RESOLUTION_PRESETS.full).maxSide;
  const scale = Math.min(1, maxSide / Math.max(sourceW, sourceH));
  const width = Math.max(1, Math.round(sourceW * scale));
  const height = Math.max(1, Math.round(sourceH * scale));

  if (scale >= 0.999 && rawDataUrl.startsWith('data:image/jpeg')) {
    return { dataUrl: rawDataUrl, width, height };
  }

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    return { dataUrl: rawDataUrl, width: sourceW, height: sourceH };
  }

  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, width, height);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, width, height);

  const dataUrl = canvas.toDataURL('image/jpeg', 0.92);
  canvas.width = 0;
  canvas.height = 0;

  return { dataUrl, width, height };
}

export function formatCameraErrorMessage(err: unknown): string {
  if (err instanceof CameraTimeoutError) {
    return 'Pratinjau kamera live tidak merespons dalam batas waktu. Ketuk "Coba Lagi", gunakan "Kamera Native", atau pilih foto dari Galeri.';
  }
  if (err instanceof DOMException) {
    switch (err.name) {
      case 'NotAllowedError':
      case 'PermissionDeniedError':
        return 'Izin akses kamera ditolak. Aktifkan izin kamera pada pengaturan perangkat/browser Anda, atau pilih foto dari Galeri.';
      case 'NotFoundError':
      case 'DevicesNotFoundError':
        return 'Perangkat kamera tidak ditemukan. Anda tetap dapat mengunggah foto dokumen dari galeri atau penyimpanan.';
      case 'NotReadableError':
      case 'TrackStartError':
        return 'Kamera sedang digunakan oleh aplikasi lain atau sibuk. Tutup aplikasi kamera lain lalu ketuk Coba Lagi.';
      case 'SecurityError':
        return 'Akses kamera memerlukan koneksi HTTPS atau konteks aman yang kompatibel.';
      default:
        return `Tidak dapat membuka kamera live (${err.name}). Gunakan Kamera Native atau pilih foto dari Galeri.`;
    }
  }
  if (err instanceof Error) return err.message;
  return 'Terjadi kendala saat membuka kamera. Gunakan Kamera Native atau pilih foto dari Galeri.';
}
