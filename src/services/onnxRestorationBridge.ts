import { Capacitor, registerPlugin } from '@capacitor/core';

export const MIN_VALID_ONNX_MODEL_BYTES = 1024;

export interface OnnxRestorationCapabilities {
  supported: boolean;
  modelAvailable: boolean;
  modelSizeBytes?: number;
  modelAsset: string;
  sessionLoaded: boolean;
  nnapiSupported: boolean;
  activeExecutionProvider: string;
  cpuCores: number;
  sdkInt: number;
}

export interface OnnxRestoreRequest {
  imageBase64: string;
  modelAsset?: string;
  tileSize?: number;
  overlap?: number;
  useNnapi?: boolean;
}

export interface OnnxRestoreResponse {
  ok: boolean;
  modelAvailable?: boolean;
  cancelled?: boolean;
  imageBase64?: string;
  mimeType?: string;
  width?: number;
  height?: number;
  elapsedMs?: number;
  executionProvider?: string;
  estimatedMemoryMB?: number;
  reason?: string;
}

interface OnnxDocumentRestorationPluginInterface {
  checkCapabilities(options?: { modelAsset?: string }): Promise<OnnxRestorationCapabilities>;
  restoreImage(options: OnnxRestoreRequest): Promise<OnnxRestoreResponse>;
  cancelRestoration(): Promise<{ cancelled: boolean }>;
  releaseSession(): Promise<{ released: boolean }>;
}

const OnnxDocumentRestoration = registerPlugin<OnnxDocumentRestorationPluginInterface>(
  'OnnxDocumentRestoration'
);

export function isNativeOnnxPluginPlatform(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
}

/**
 * Strict readiness gate (WP-01.6):
 * Returns true ONLY when the native ONNX plugin is supported AND a real, non-empty
 * .onnx model file (>= 1024 bytes) is genuinely bundled in APK assets.
 * UI components and orchestrators must hide/skip ONNX completely whenever this is false.
 */
export function isOnDeviceOnnxModelReady(
  capabilities: OnnxRestorationCapabilities | null | undefined
): boolean {
  if (!capabilities) return false;
  if (!capabilities.supported || !capabilities.modelAvailable) return false;
  if (typeof capabilities.modelSizeBytes === 'number') {
    return capabilities.modelSizeBytes >= MIN_VALID_ONNX_MODEL_BYTES;
  }
  return Boolean(capabilities.modelAsset && capabilities.modelAsset.toLowerCase().endsWith('.onnx'));
}

export async function checkOnDeviceOnnxCapabilities(
  modelAsset = 'models/nafnet_doc_int8.onnx'
): Promise<OnnxRestorationCapabilities> {
  if (!isNativeOnnxPluginPlatform()) {
    return {
      supported: false,
      modelAvailable: false,
      modelSizeBytes: 0,
      modelAsset,
      sessionLoaded: false,
      nnapiSupported: false,
      activeExecutionProvider: 'Unavailable',
      cpuCores: typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 4 : 4,
      sdkInt: 0,
    };
  }
  try {
    const cap = await OnnxDocumentRestoration.checkCapabilities({ modelAsset });
    const ready = isOnDeviceOnnxModelReady(cap);
    return {
      ...cap,
      modelAvailable: ready,
      modelSizeBytes: typeof cap.modelSizeBytes === 'number' ? cap.modelSizeBytes : 0,
    };
  } catch {
    return {
      supported: false,
      modelAvailable: false,
      modelSizeBytes: 0,
      modelAsset,
      sessionLoaded: false,
      nnapiSupported: false,
      activeExecutionProvider: 'Unavailable',
      cpuCores: 4,
      sdkInt: 0,
    };
  }
}

export async function runOnDeviceOnnxRestoration(
  request: OnnxRestoreRequest
): Promise<OnnxRestoreResponse> {
  if (!isNativeOnnxPluginPlatform()) {
    return {
      ok: false,
      modelAvailable: false,
      reason: 'Native ONNX Runtime Mobile hanya berjalan pada build Android.',
    };
  }
  const caps = await checkOnDeviceOnnxCapabilities(request.modelAsset);
  if (!isOnDeviceOnnxModelReady(caps)) {
    return {
      ok: false,
      modelAvailable: false,
      reason: 'File model ONNX belum tersedia pada build aplikasi ini.',
    };
  }
  try {
    return await OnnxDocumentRestoration.restoreImage(request);
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : 'Gagal menjalankan inferensi ONNX native.',
    };
  }
}

export async function cancelOnDeviceOnnxRestoration(): Promise<void> {
  if (!isNativeOnnxPluginPlatform()) return;
  try {
    await OnnxDocumentRestoration.cancelRestoration();
  } catch {
    // Ignore cancellation race
  }
}

export async function releaseOnDeviceOnnxSession(): Promise<void> {
  if (!isNativeOnnxPluginPlatform()) return;
  try {
    await OnnxDocumentRestoration.releaseSession();
  } catch {
    // Ignore cleanup race
  }
}
