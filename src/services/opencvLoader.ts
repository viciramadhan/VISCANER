/* eslint-disable @typescript-eslint/no-explicit-any */

export interface OpenCVInstance {
  Mat: any;
  MatVector: any;
  Size: any;
  Scalar: any;
  CV_32FC2: number;
  COLOR_RGBA2GRAY: number;
  COLOR_GRAY2RGBA: number;
  COLOR_RGBA2RGB: number;
  COLOR_RGB2RGBA: number;
  RETR_EXTERNAL: number;
  RETR_LIST: number;
  CHAIN_APPROX_SIMPLE: number;
  INTER_LINEAR: number;
  INTER_CUBIC: number;
  BORDER_CONSTANT: number;
  BORDER_REPLICATE: number;
  ADAPTIVE_THRESH_GAUSSIAN_C: number;
  THRESH_BINARY: number;
  MORPH_RECT: number;
  MORPH_CLOSE: number;
  imread: (canvas: HTMLCanvasElement) => any;
  imshow: (canvas: HTMLCanvasElement, mat: any) => void;
  cvtColor: (src: any, dst: any, code: number) => void;
  GaussianBlur: (src: any, dst: any, ksize: any, sigmaX: number) => void;
  Canny: (src: any, dst: any, threshold1: number, threshold2: number) => void;
  dilate: (src: any, dst: any, kernel: any) => void;
  morphologyEx: (src: any, dst: any, op: number, kernel: any) => void;
  getStructuringElement: (shape: number, ksize: any) => any;
  findContours: (
    src: any,
    contours: any,
    hierarchy: any,
    mode: number,
    method: number
  ) => void;
  contourArea: (contour: any) => number;
  arcLength: (curve: any, closed: boolean) => number;
  approxPolyDP: (curve: any, approxCurve: any, epsilon: number, closed: boolean) => void;
  isContourConvex: (contour: any) => boolean;
  matFromArray: (rows: number, cols: number, type: number, array: number[]) => any;
  getPerspectiveTransform: (src: any, dst: any) => any;
  warpPerspective: (
    src: any,
    dst: any,
    M: any,
    dsize: any,
    flags?: number,
    borderMode?: number,
    borderValue?: any
  ) => void;
  adaptiveThreshold: (
    src: any,
    dst: any,
    maxValue: number,
    adaptiveMethod: number,
    thresholdType: number,
    blockSize: number,
    C: number
  ) => void;
  onRuntimeInitialized?: () => void;
}

declare global {
  interface Window {
    cv?: OpenCVInstance;
  }
}

export type OpenCVStatus = 'idle' | 'loading' | 'ready' | 'fallback';
export type OpenCVSource = 'none' | 'local' | 'cdn' | 'canvas-fallback';

let currentStatus: OpenCVStatus = 'idle';
let currentSource: OpenCVSource = 'none';
let loadPromise: Promise<OpenCVInstance | null> | null = null;
const listeners = new Set<(status: OpenCVStatus) => void>();

function notify(status: OpenCVStatus) {
  currentStatus = status;
  listeners.forEach((cb) => cb(status));
}

export function getOpenCVStatus(): OpenCVStatus {
  return currentStatus;
}

export function getOpenCVSource(): OpenCVSource {
  return currentSource;
}

export function subscribeOpenCVStatus(cb: (status: OpenCVStatus) => void): () => void {
  listeners.add(cb);
  cb(currentStatus);
  return () => listeners.delete(cb);
}

export function getLoadedOpenCV(): OpenCVInstance | null {
  if (typeof window !== 'undefined' && window.cv && typeof window.cv.Mat === 'function') {
    return window.cv;
  }
  return null;
}

const LOCAL_OPENCV_URL = '/vendor/opencv.js';

const OPENCV_CDNS = [
  'https://docs.opencv.org/4.10.0/opencv.js',
  'https://cdn.jsdelivr.net/npm/@techstark/opencv-js@4.10.0-release.1/dist/opencv.js',
];

async function hasLocalOpenCVBundle(): Promise<boolean> {
  try {
    const resp = await fetch(LOCAL_OPENCV_URL, { method: 'HEAD' });
    if (!resp.ok) return false;
    const contentType = (resp.headers.get('content-type') || '').toLowerCase();
    // Guard against SPA fallback returning index.html with 200 OK
    if (contentType.includes('text/html')) return false;
    return true;
  } catch {
    return false;
  }
}

function injectScript(src: string, timeoutMs = 12000): Promise<OpenCVInstance> {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[data-opencv-src="${src}"]`);
    if (existing) existing.remove();

    const script = document.createElement('script');
    script.async = true;
    script.defer = true;
    script.src = src;
    script.dataset.opencvSrc = src;

    const timer = window.setTimeout(() => {
      reject(new Error('OpenCV.js load timed out'));
    }, timeoutMs);

    const finalize = () => {
      if (window.cv && typeof window.cv.Mat === 'function') {
        window.clearTimeout(timer);
        resolve(window.cv);
      } else if (window.cv) {
        const prevInit = window.cv.onRuntimeInitialized;
        window.cv.onRuntimeInitialized = () => {
          prevInit?.();
          window.clearTimeout(timer);
          if (window.cv && typeof window.cv.Mat === 'function') {
            resolve(window.cv);
          } else {
            reject(new Error('OpenCV.js runtime failed to expose Mat'));
          }
        };
      } else {
        window.clearTimeout(timer);
        reject(new Error('OpenCV.js did not initialize window.cv'));
      }
    };

    script.onload = finalize;
    script.onerror = () => {
      window.clearTimeout(timer);
      reject(new Error(`Failed to fetch OpenCV.js from ${src}`));
    };

    document.head.appendChild(script);
  });
}

/**
 * Loads OpenCV.js using a Local-First strategy:
 * 1. Tries local bundled `/vendor/opencv.js` first (works 100% offline in Android APK & PWA).
 * 2. If not bundled and offline, switches immediately to the built-in Canvas-CV fallback
 *    without blocking on network timeouts.
 * 3. When online, attempts CDN mirrors (cached via Service Worker on PWA) and allows
 *    retrying if an earlier load fell back while offline.
 */
export function loadOpenCV(options?: {
  allowRemoteCdn?: boolean;
}): Promise<OpenCVInstance | null> {
  if (typeof window === 'undefined') return Promise.resolve(null);
  const ready = getLoadedOpenCV();
  if (ready) {
    if (currentSource === 'none') currentSource = 'local';
    notify('ready');
    return Promise.resolve(ready);
  }
  if (loadPromise && currentStatus === 'loading') {
    return loadPromise;
  }

  const allowRemoteCdn = options?.allowRemoteCdn === true;

  notify('loading');
  loadPromise = (async () => {
    // 1. Local bundled OpenCV.js (100% offline capable if explicitly bundled)
    if (await hasLocalOpenCVBundle()) {
      try {
        const cv = await injectScript(LOCAL_OPENCV_URL, 15000);
        currentSource = 'local';
        notify('ready');
        return cv;
      } catch {
        // Proceed to fast built-in Canvas-CV fallback
      }
    }

    // 2. Skip heavy (~11MB) remote OpenCV CDN downloads by default to prevent
    // synchronous WASM parse/init main-thread freezes ("Page Unresponsive").
    if (!allowRemoteCdn || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
      currentSource = 'canvas-fallback';
      notify('fallback');
      loadPromise = null;
      return null;
    }

    // 3. Explicit developer-triggered CDN load only
    for (const url of OPENCV_CDNS) {
      try {
        const cv = await injectScript(url, 12000);
        currentSource = 'cdn';
        notify('ready');
        return cv;
      } catch {
        // Try next CDN
      }
    }

    currentSource = 'canvas-fallback';
    notify('fallback');
    loadPromise = null;
    return null;
  })();

  return loadPromise;
}
