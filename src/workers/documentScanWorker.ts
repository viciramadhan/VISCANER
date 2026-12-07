import type { AdaptiveCvParams, FilterMode, ImageAdjustments } from '../types/document';
import {
  applyAdaptiveRestorationPipeline,
  processDocumentPixels,
} from '../services/documentScanEngine';

export interface ScanWorkerRequest {
  id: number;
  action?: 'process' | 'adaptive_restore';
  width: number;
  height: number;
  filter: FilterMode;
  adjustments: ImageAdjustments;
  adaptiveParams?: AdaptiveCvParams;
  buffer: ArrayBuffer;
}

export interface ScanWorkerResponse {
  id: number;
  ok: boolean;
  buffer?: ArrayBuffer;
  error?: string;
}

const workerScope = self as unknown as {
  onmessage: ((ev: MessageEvent<ScanWorkerRequest>) => void) | null;
  postMessage: (message: ScanWorkerResponse, transfer?: Transferable[]) => void;
};

workerScope.onmessage = (ev: MessageEvent<ScanWorkerRequest>) => {
  const { id, action, width, height, filter, adjustments, adaptiveParams, buffer } = ev.data;
  try {
    const pixels = new Uint8ClampedArray(buffer);
    if (action === 'adaptive_restore' && adaptiveParams) {
      applyAdaptiveRestorationPipeline(pixels, width, height, adaptiveParams, adjustments);
    } else {
      processDocumentPixels(pixels, width, height, filter, adjustments);
    }
    workerScope.postMessage({ id, ok: true, buffer: pixels.buffer }, [pixels.buffer]);
  } catch (err) {
    workerScope.postMessage({
      id,
      ok: false,
      error: err instanceof Error ? err.message : 'Gagal memproses gambar pada worker.',
    });
  }
};
