import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import type {
  CameraGuidanceStatus,
  CaptureResolutionPreset,
  CornerPoints,
} from '../types/document';
import { loadImageElement, RESOLUTION_PRESETS, type ValidatedImageResult } from './cameraService';

export type CameraXState = 'idle' | 'initializing' | 'running' | 'paused' | 'stopped' | 'error';

export type CameraXErrorCode =
  | 'UNAVAILABLE'
  | 'PERMISSION_DENIED'
  | 'CAMERA_IN_USE'
  | 'INIT_FAILED'
  | 'CAPTURE_FAILED'
  | 'NOT_RUNNING'
  | 'INVALID_ARGUMENT'
  | 'UNKNOWN';

export type VisionEngineSelection = 'camerax-native' | 'canvas-cv';

export interface CameraXPreviewBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CameraXStartOptions {
  facing?: 'environment' | 'user';
  resolution?: CaptureResolutionPreset;
  enableAnalysis?: boolean;
  analysisIntervalMs?: number;
  bounds?: CameraXPreviewBounds;
}

export interface CameraXSessionState {
  active: boolean;
  state: CameraXState;
  facing: 'environment' | 'user';
  hasTorch: boolean;
  torchEnabled: boolean;
  zoomRatio: number;
  minZoomRatio: number;
  maxZoomRatio: number;
  hasExposure: boolean;
  exposureCompensation: number;
  minExposure: number;
  maxExposure: number;
  hasMultipleCameras: boolean;
  engine: 'camerax-native';
  errorCode?: CameraXErrorCode;
  errorMessage?: string;
}

export interface CameraXCaptureResult {
  filePath: string;
  fileUri: string;
  width: number;
  height: number;
  rotation: number;
  corners?: CornerPoints;
  confidence: number;
  processingTimeMs: number;
  engine: 'camerax-native';
}

export interface CameraXFrameAnalysisEvent {
  detected: boolean;
  corners?: CornerPoints;
  confidence: number;
  areaRatio: number;
  meanLuminance: number;
  blurScore: number;
  guidance: CameraGuidanceStatus;
  message: string;
  processingTimeMs: number;
  rotation: number;
  engine: 'camerax-native';
}

export interface CameraXStructuredError {
  code: CameraXErrorCode;
  message: string;
}

export interface CameraXScannerPluginInterface {
  isAvailable(): Promise<{ available: boolean; engine: 'camerax-native' }>;
  getState(): Promise<CameraXSessionState>;
  startPreview(options?: CameraXStartOptions): Promise<CameraXSessionState>;
  updatePreviewBounds(bounds: CameraXPreviewBounds): Promise<{ updated: boolean }>;
  stopPreview(): Promise<CameraXSessionState>;
  switchCamera(options?: { facing?: 'environment' | 'user' }): Promise<CameraXSessionState>;
  setTorch(options: { enabled: boolean }): Promise<{ supported: boolean; torchEnabled: boolean }>;
  setZoom(options: { zoomRatio: number }): Promise<{
    zoomRatio: number;
    minZoomRatio: number;
    maxZoomRatio: number;
  }>;
  setExposure(options: { exposureIndex: number }): Promise<{
    supported: boolean;
    exposureCompensation: number;
    minExposure?: number;
    maxExposure?: number;
  }>;
  focusAtPoint(options: { x: number; y: number }): Promise<{
    focused: boolean;
    x: number;
    y: number;
  }>;
  setAnalysisEnabled(options: {
    enabled: boolean;
    intervalMs?: number;
  }): Promise<{ enabled: boolean; intervalMs: number }>;
  capturePhoto(): Promise<CameraXCaptureResult>;
  addListener(
    eventName: 'frameAnalysis',
    listenerFunc: (event: CameraXFrameAnalysisEvent) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'cameraState',
    listenerFunc: (event: CameraXSessionState) => void
  ): Promise<PluginListenerHandle>;
}

export const CameraXScanner = registerPlugin<CameraXScannerPluginInterface>('CameraXScanner');

/**
 * Returns true only when running inside the Capacitor Android shell with our
 * native Kotlin CameraXScanner plugin registered.
 */
export function isCameraXNativeAvailable(): boolean {
  return (
    Capacitor.isNativePlatform() &&
    Capacitor.getPlatform() === 'android' &&
    Capacitor.isPluginAvailable('CameraXScanner')
  );
}

/**
 * Explicit Vision Engine selection so native CameraX ImageAnalysis and browser
 * Canvas-CV never execute simultaneously on Android.
 */
export function selectScannerVisionEngine(
  cameraXSupported = isCameraXNativeAvailable()
): VisionEngineSelection {
  return cameraXSupported ? 'camerax-native' : 'canvas-cv';
}

export function normalizeCameraXError(err: unknown): CameraXStructuredError {
  const errObj = err as { code?: string; message?: string } | null;
  const rawCode = (errObj?.code || '').toUpperCase();
  const rawMsg = errObj?.message || (err instanceof Error ? err.message : String(err ?? ''));

  if (rawCode === 'PERMISSION_DENIED' || /permission|izin kamera/i.test(rawMsg)) {
    return {
      code: 'PERMISSION_DENIED',
      message:
        'Izin kamera Android ditolak. Aktifkan izin Kamera VISCANER di Pengaturan Aplikasi Android, atau pilih foto dari Galeri.',
    };
  }
  if (rawCode === 'CAMERA_IN_USE' || /in use|busy|sedang digunakan/i.test(rawMsg)) {
    return {
      code: 'CAMERA_IN_USE',
      message:
        'Kamera sedang digunakan aplikasi lain. Tutup aplikasi kamera lain lalu ketuk Coba Lagi.',
    };
  }
  if (rawCode === 'UNAVAILABLE' || /unavailable|not available|tidak tersedia/i.test(rawMsg)) {
    return {
      code: 'UNAVAILABLE',
      message:
        'Kamera perangkat tidak tersedia pada mode ini. Gunakan Kamera Sistem atau pilih dari Galeri.',
    };
  }
  if (rawCode === 'CAPTURE_FAILED') {
    return {
      code: 'CAPTURE_FAILED',
      message: rawMsg || 'Gagal memotret dokumen melalui CameraX. Silakan coba lagi.',
    };
  }
  if (rawCode === 'NOT_RUNNING') {
    return {
      code: 'NOT_RUNNING',
      message: 'Pratinjau CameraX belum aktif. Tunggu sebentar atau ketuk Coba Lagi.',
    };
  }
  if (rawCode === 'INIT_FAILED') {
    return {
      code: 'INIT_FAILED',
      message:
        rawMsg ||
        'Gagal menyalakan pratinjau CameraX. Ketuk Coba Lagi atau gunakan Kamera Sistem.',
    };
  }
  return {
    code: 'UNKNOWN',
    message: rawMsg || 'Terjadi kendala pada kamera native. Ketuk Coba Lagi atau gunakan Galeri.',
  };
}

/**
 * Loads a CameraX captured file URI via Capacitor's native local file server
 * (Capacitor.convertFileSrc) so large multi-megabyte photos never cross the
 * Capacitor JS bridge as Base64 strings, then normalizes to a memory-safe JPEG
 * compatible with DocumentEditorView and IndexedDB.
 */
export async function loadCameraXCaptureAsDraftImage(
  capture: CameraXCaptureResult,
  resolution: CaptureResolutionPreset = 'hd'
): Promise<ValidatedImageResult> {
  const webUrl = Capacitor.convertFileSrc(capture.fileUri || capture.filePath);
  const resp = await fetch(webUrl);
  if (!resp.ok) {
    throw new Error('Gagal membaca file hasil foto CameraX dari cache perangkat.');
  }

  const blob = await resp.blob();
  const maxSide = (RESOLUTION_PRESETS[resolution] ?? RESOLUTION_PRESETS.hd).maxSide;

  let sourceW = capture.width;
  let sourceH = capture.height;
  let bitmap: ImageBitmap | null = null;
  let fallbackImg: HTMLImageElement | null = null;

  if (typeof createImageBitmap === 'function') {
    try {
      bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' });
      sourceW = bitmap.width;
      sourceH = bitmap.height;
    } catch {
      bitmap = null;
    }
  }

  if (!bitmap) {
    const objectUrl = URL.createObjectURL(blob);
    try {
      fallbackImg = await loadImageElement(objectUrl);
      sourceW = fallbackImg.naturalWidth;
      sourceH = fallbackImg.naturalHeight;
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }

  const scale = Math.min(1, maxSide / Math.max(1, sourceW, sourceH));
  const width = Math.max(1, Math.round(sourceW * scale));
  const height = Math.max(1, Math.round(sourceH * scale));

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    bitmap?.close();
    throw new Error('Canvas 2D tidak tersedia untuk memproses hasil foto CameraX.');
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

  return { dataUrl, width, height };
}
