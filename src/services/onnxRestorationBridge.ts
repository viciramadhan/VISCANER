import { Capacitor, registerPlugin } from '@capacitor/core';

export interface OnnxRestorationCapabilities {
  supported: boolean;
  modelAvailable: boolean;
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

export async function checkOnDeviceOnnxCapabilities(
  modelAsset = 'models/nafnet_doc_int8.onnx'
): Promise<OnnxRestorationCapabilities> {
  if (!isNativeOnnxPluginPlatform()) {
    return {
      supported: false,
      modelAvailable: false,
      modelAsset,
      sessionLoaded: false,
      nnapiSupported: false,
      activeExecutionProvider: 'WebWorker-CV',
      cpuCores: typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 4 : 4,
      sdkInt: 0,
    };
  }
  try {
    return await OnnxDocumentRestoration.checkCapabilities({ modelAsset });
  } catch {
    return {
      supported: false,
      modelAvailable: false,
      modelAsset,
      sessionLoaded: false,
      nnapiSupported: false,
      activeExecutionProvider: 'WebWorker-CV',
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
