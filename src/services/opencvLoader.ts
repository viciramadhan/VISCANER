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

let currentStatus: OpenCVStatus = 'idle';
let loadPromise: Promise<OpenCVInstance | null> | null = null;
const listeners = new Set<(status: OpenCVStatus) => void>();

function notify(status: OpenCVStatus) {
  currentStatus = status;
  listeners.forEach((cb) => cb(status));
}

export function getOpenCVStatus(): OpenCVStatus {
  return currentStatus;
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

const OPENCV_CDNS = [
  'https://docs.opencv.org/4.10.0/opencv.js',
  'https://cdn.jsdelivr.net/npm/@techstark/opencv-js@4.10.0-release.1/dist/opencv.js',
];

function injectScript(src: string, timeoutMs = 15000): Promise<OpenCVInstance> {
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

export function loadOpenCV(): Promise<OpenCVInstance | null> {
  if (typeof window === 'undefined') return Promise.resolve(null);
  const ready = getLoadedOpenCV();
  if (ready) {
    notify('ready');
    return Promise.resolve(ready);
  }
  if (loadPromise) return loadPromise;

  notify('loading');
  loadPromise = (async () => {
    for (const url of OPENCV_CDNS) {
      try {
        const cv = await injectScript(url, 15000);
        notify('ready');
        return cv;
      } catch {
        // Try next CDN
      }
    }
    notify('fallback');
    return null;
  })();

  return loadPromise;
}
