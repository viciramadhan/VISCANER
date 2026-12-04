import type {
  CameraGuidanceStatus,
  CornerPoints,
  Point2D,
} from '../types/document';
import { getLoadedOpenCV } from './opencvLoader';

export interface DocumentDetectionResult {
  detected: boolean;
  corners: CornerPoints | null;
  confidence: number; // 0..1
  areaRatio: number; // 0..1 fraction of frame area
  meanLuminance: number; // 0..255
  blurScore: number; // Laplacian variance
  guidance: CameraGuidanceStatus;
  engine: 'opencv' | 'canvas-cv';
  message: string;
}

/**
 * Orders 4 arbitrary 2D points into [topLeft, topRight, bottomRight, bottomLeft].
 */
export function orderCorners(points: Point2D[]): CornerPoints {
  if (points.length !== 4) {
    throw new Error('Membutuhkan tepat 4 titik sudut.');
  }
  const bySum = [...points].sort((a, b) => a.x + a.y - (b.x + b.y));
  const byDiff = [...points].sort((a, b) => a.y - a.x - (b.y - b.x));

  const topLeft = bySum[0];
  const bottomRight = bySum[3];
  const topRight = byDiff[0];
  const bottomLeft = byDiff[3];

  return {
    topLeft: clampPoint(topLeft),
    topRight: clampPoint(topRight),
    bottomRight: clampPoint(bottomRight),
    bottomLeft: clampPoint(bottomLeft),
  };
}

function clampPoint(p: Point2D): Point2D {
  return {
    x: Math.max(0, Math.min(1, p.x)),
    y: Math.max(0, Math.min(1, p.y)),
  };
}

export function polygonArea(pts: Point2D[]): number {
  let area = 0;
  for (let i = 0; i < pts.length; i++) {
    const j = (i + 1) % pts.length;
    area += pts[i].x * pts[j].y - pts[j].x * pts[i].y;
  }
  return Math.abs(area) / 2;
}

function segmentsIntersect(a: Point2D, b: Point2D, c: Point2D, d: Point2D): boolean {
  const ccw = (p1: Point2D, p2: Point2D, p3: Point2D) =>
    (p3.y - p1.y) * (p2.x - p1.x) > (p2.y - p1.y) * (p3.x - p1.x);
  return ccw(a, c, d) !== ccw(b, c, d) && ccw(a, b, c) !== ccw(a, b, d);
}

/**
 * Validates that a manual or auto-detected 4-point quad is convex, non-self-intersecting,
 * stays inside [0, 1] bounds, and has non-degenerate area.
 */
export function validateQuadCorners(corners: CornerPoints): { valid: boolean; reason?: string } {
  const pts = [corners.topLeft, corners.topRight, corners.bottomRight, corners.bottomLeft];

  for (const p of pts) {
    if (
      Number.isNaN(p.x) ||
      Number.isNaN(p.y) ||
      p.x < 0 ||
      p.x > 1 ||
      p.y < 0 ||
      p.y > 1
    ) {
      return { valid: false, reason: 'Titik sudut harus berada di dalam batas gambar.' };
    }
  }

  // Prevent intersecting opposite edges (bowtie polygon)
  if (
    segmentsIntersect(pts[0], pts[1], pts[2], pts[3]) ||
    segmentsIntersect(pts[1], pts[2], pts[3], pts[0])
  ) {
    return { valid: false, reason: 'Garis crop saling berpotongan. Posisikan ulang sudut.' };
  }

  // Verify convexity
  let pos = 0;
  let neg = 0;
  for (let i = 0; i < 4; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % 4];
    const c = pts[(i + 2) % 4];
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (cross > 1e-6) pos++;
    else if (cross < -1e-6) neg++;
  }
  if (pos !== 4 && neg !== 4) {
    return { valid: false, reason: 'Bidang 4 sudut harus membentuk poligon cembung.' };
  }

  const area = polygonArea(pts);
  if (area < 0.025) {
    return { valid: false, reason: 'Area crop terlalu kecil.' };
  }

  return { valid: true };
}

/**
 * Validates whether a 4-point quad looks like a genuine document sheet
 * and is NOT just the full camera/photo boundary or a tiny noisy speck.
 */
function isConvincingDocumentQuad(
  corners: CornerPoints
): { valid: boolean; score: number; area: number } {
  const pts = [corners.topLeft, corners.topRight, corners.bottomRight, corners.bottomLeft];
  const area = polygonArea(pts);

  if (area < 0.1 || area > 0.95) {
    return { valid: false, score: 0, area };
  }

  const nearEdgeCount = pts.filter(
    (p) => p.x < 0.012 || p.x > 0.988 || p.y < 0.012 || p.y > 0.988
  ).length;
  if (nearEdgeCount === 4 && area > 0.88) {
    return { valid: false, score: 0, area };
  }

  const geom = validateQuadCorners(corners);
  if (!geom.valid) {
    return { valid: false, score: 0, area };
  }

  let anglePenalty = 0;
  for (let i = 0; i < 4; i++) {
    const prev = pts[(i + 3) % 4];
    const curr = pts[i];
    const next = pts[(i + 1) % 4];
    const v1x = prev.x - curr.x;
    const v1y = prev.y - curr.y;
    const v2x = next.x - curr.x;
    const v2y = next.y - curr.y;
    const len1 = Math.hypot(v1x, v1y);
    const len2 = Math.hypot(v2x, v2y);
    if (len1 < 0.1 || len2 < 0.1) return { valid: false, score: 0, area };
    const cos = Math.max(-1, Math.min(1, (v1x * v2x + v1y * v2y) / (len1 * len2)));
    const deg = (Math.acos(cos) * 180) / Math.PI;
    if (deg < 42 || deg > 138) {
      return { valid: false, score: 0, area };
    }
    anglePenalty += Math.abs(90 - deg) / 90;
  }

  const rectangularity = Math.max(0, 1 - anglePenalty / 4);
  const score = Math.min(0.99, area * 0.55 + rectangularity * 0.45);
  return { valid: score >= 0.4, score, area };
}

function measureFrameLightingAndBlur(workCanvas: HTMLCanvasElement): {
  meanLuminance: number;
  blurScore: number;
} {
  const ctx = workCanvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return { meanLuminance: 140, blurScore: 100 };

  const w = workCanvas.width;
  const h = workCanvas.height;
  const data = ctx.getImageData(0, 0, w, h).data;
  const gray = new Float32Array(w * h);
  let sum = 0;

  for (let i = 0; i < w * h; i++) {
    const idx = i * 4;
    const lum = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
    gray[i] = lum;
    sum += lum;
  }

  // Sample every 2nd pixel for fast live-camera Laplacian variance
  let lapSum = 0;
  let lapSq = 0;
  let cnt = 0;
  for (let y = 2; y < h - 2; y += 2) {
    for (let x = 2; x < w - 2; x += 2) {
      const lap =
        gray[(y - 1) * w + x] +
        gray[(y + 1) * w + x] +
        gray[y * w + (x - 1)] +
        gray[y * w + (x + 1)] -
        4 * gray[y * w + x];
      lapSum += lap;
      lapSq += lap * lap;
      cnt++;
    }
  }
  const mean = lapSum / Math.max(1, cnt);
  const variance = lapSq / Math.max(1, cnt) - mean * mean;

  return {
    meanLuminance: sum / (w * h),
    blurScore: Math.max(0, variance),
  };
}

export function deriveGuidanceStatus(params: {
  detected: boolean;
  areaRatio: number;
  meanLuminance: number;
  blurScore: number;
}): { guidance: CameraGuidanceStatus; message: string } {
  if (params.meanLuminance < 52) {
    return {
      guidance: 'IMPROVE LIGHTING',
      message: 'IMPROVE LIGHTING — Pencahayaan terlalu redup, aktifkan flash atau cari tempat terang.',
    };
  }
  if (!params.detected) {
    return {
      guidance: 'SEARCHING',
      message: 'Arahkan kamera agar seluruh sudut kertas terlihat di atas permukaan kontras.',
    };
  }
  if (params.areaRatio < 0.2) {
    return {
      guidance: 'MOVE CLOSER',
      message: 'MOVE CLOSER — Dekatkan kamera agar teks dokumen lebih besar dan tajam.',
    };
  }
  if (params.areaRatio > 0.87) {
    return {
      guidance: 'MOVE AWAY',
      message: 'MOVE AWAY — Sedikit jauhkan kamera agar keempat tepi kertas tidak terpotong.',
    };
  }
  if (params.blurScore < 38) {
    return {
      guidance: 'HOLD STEADY',
      message: 'HOLD STEADY — Tahan perangkat hingga fokus kamera tajam.',
    };
  }
  return {
    guidance: 'DOCUMENT DETECTED',
    message: 'DOCUMENT DETECTED — Tahan posisi sebentar untuk menangkap dokumen.',
  };
}

function detectWithOpenCV(
  workCanvas: HTMLCanvasElement,
  metrics: { meanLuminance: number; blurScore: number }
): DocumentDetectionResult {
  const cv = getLoadedOpenCV();
  if (!cv) {
    return detectWithCanvasCV(workCanvas, metrics);
  }

  const w = workCanvas.width;
  const h = workCanvas.height;

  const src = cv.imread(workCanvas);
  const gray = new cv.Mat();
  const blurred = new cv.Mat();
  const edged = new cv.Mat();
  const closed = new cv.Mat();
  const contours = new cv.MatVector();
  const hierarchy = new cv.Mat();
  const kernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(5, 5));

  try {
    cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
    cv.GaussianBlur(gray, blurred, new cv.Size(5, 5), 0);

    const thresholdPairs: [number, number][] = [
      [50, 150],
      [30, 100],
      [75, 200],
    ];

    let bestCorners: CornerPoints | null = null;
    let bestScore = 0;
    let bestArea = 0;

    for (const [t1, t2] of thresholdPairs) {
      cv.Canny(blurred, edged, t1, t2);
      cv.morphologyEx(edged, closed, cv.MORPH_CLOSE, kernel);
      cv.dilate(closed, closed, kernel);

      const passContours = new cv.MatVector();
      const passHierarchy = new cv.Mat();
      cv.findContours(
        closed,
        passContours,
        passHierarchy,
        cv.RETR_LIST,
        cv.CHAIN_APPROX_SIMPLE
      );

      const totalArea = w * h;
      for (let i = 0; i < passContours.size(); i++) {
        const cnt = passContours.get(i);
        const area = cv.contourArea(cnt);
        if (area < totalArea * 0.1 || area > totalArea * 0.95) {
          cnt.delete();
          continue;
        }

        const peri = cv.arcLength(cnt, true);
        const approx = new cv.Mat();
        cv.approxPolyDP(cnt, approx, 0.02 * peri, true);

        if (approx.rows === 4 && cv.isContourConvex(approx)) {
          const pts: Point2D[] = [];
          for (let j = 0; j < 4; j++) {
            pts.push({
              x: approx.data32S[j * 2] / w,
              y: approx.data32S[j * 2 + 1] / h,
            });
          }
          const ordered = orderCorners(pts);
          const check = isConvincingDocumentQuad(ordered);
          if (check.valid && check.score > bestScore) {
            bestScore = check.score;
            bestCorners = ordered;
            bestArea = check.area;
          }
        }
        approx.delete();
        cnt.delete();
      }
      passContours.delete();
      passHierarchy.delete();

      if (bestScore > 0.72) break;
    }

    const derived = deriveGuidanceStatus({
      detected: Boolean(bestCorners),
      areaRatio: bestArea,
      meanLuminance: metrics.meanLuminance,
      blurScore: metrics.blurScore,
    });

    return {
      detected: Boolean(bestCorners),
      corners: bestCorners,
      confidence: bestScore,
      areaRatio: bestArea,
      meanLuminance: metrics.meanLuminance,
      blurScore: metrics.blurScore,
      guidance: derived.guidance,
      engine: 'opencv',
      message: bestCorners
        ? derived.message
        : 'Tepi kertas tidak cukup kontras. Geser titik sudut secara manual.',
    };
  } finally {
    src.delete();
    gray.delete();
    blurred.delete();
    edged.delete();
    closed.delete();
    contours.delete();
    hierarchy.delete();
    kernel.delete();
  }
}

function detectWithCanvasCV(
  workCanvas: HTMLCanvasElement,
  metrics: { meanLuminance: number; blurScore: number }
): DocumentDetectionResult {
  const ctx = workCanvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    return {
      detected: false,
      corners: null,
      confidence: 0,
      areaRatio: 0,
      meanLuminance: metrics.meanLuminance,
      blurScore: metrics.blurScore,
      guidance: 'SEARCHING',
      engine: 'canvas-cv',
      message: 'Gagal mengakses data piksel gambar.',
    };
  }

  const w = workCanvas.width;
  const h = workCanvas.height;
  const data = ctx.getImageData(0, 0, w, h).data;

  const gray = new Float32Array(w * h);
  let meanLum = 0;
  for (let i = 0; i < w * h; i++) {
    const idx = i * 4;
    const lum = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
    gray[i] = lum;
    meanLum += lum;
  }
  meanLum /= w * h;

  const grad = new Float32Array(w * h);
  let maxGrad = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const gx =
        -gray[(y - 1) * w + (x - 1)] +
        gray[(y - 1) * w + (x + 1)] -
        2 * gray[y * w + (x - 1)] +
        2 * gray[y * w + (x + 1)] -
        gray[(y + 1) * w + (x - 1)] +
        gray[(y + 1) * w + (x + 1)];
      const gy =
        -gray[(y - 1) * w + (x - 1)] -
        2 * gray[(y - 1) * w + x] -
        gray[(y - 1) * w + (x + 1)] +
        gray[(y + 1) * w + (x - 1)] +
        2 * gray[(y + 1) * w + x] +
        gray[(y + 1) * w + (x + 1)];
      const mag = Math.hypot(gx, gy);
      grad[y * w + x] = mag;
      if (mag > maxGrad) maxGrad = mag;
    }
  }

  if (maxGrad < 35) {
    const derived = deriveGuidanceStatus({
      detected: false,
      areaRatio: 0,
      meanLuminance: metrics.meanLuminance,
      blurScore: metrics.blurScore,
    });
    return {
      detected: false,
      corners: null,
      confidence: 0,
      areaRatio: 0,
      meanLuminance: metrics.meanLuminance,
      blurScore: metrics.blurScore,
      guidance: derived.guidance,
      engine: 'canvas-cv',
      message: 'Kontras tepi dokumen terlalu rendah. Atur sudut secara manual.',
    };
  }

  const edgeThreshold = Math.max(45, maxGrad * 0.24);
  const marginX = Math.max(4, Math.floor(w * 0.02));
  const marginY = Math.max(4, Math.floor(h * 0.02));

  let minSum = Infinity,
    maxSum = -Infinity,
    minDiff = Infinity,
    maxDiff = -Infinity;
  let tl: Point2D | null = null;
  let br: Point2D | null = null;
  let tr: Point2D | null = null;
  let bl: Point2D | null = null;
  let strongEdgeCount = 0;

  for (let y = marginY; y < h - marginY; y++) {
    for (let x = marginX; x < w - marginX; x++) {
      const g = grad[y * w + x];
      if (g < edgeThreshold) continue;
      const lum = gray[y * w + x];
      if (lum < meanLum * 0.65) continue;

      strongEdgeCount++;
      const sum = x + y;
      const diff = y - x;
      if (sum < minSum) {
        minSum = sum;
        tl = { x: x / w, y: y / h };
      }
      if (sum > maxSum) {
        maxSum = sum;
        br = { x: x / w, y: y / h };
      }
      if (diff < minDiff) {
        minDiff = diff;
        tr = { x: x / w, y: y / h };
      }
      if (diff > maxDiff) {
        maxDiff = diff;
        bl = { x: x / w, y: y / h };
      }
    }
  }

  if (!tl || !tr || !br || !bl || strongEdgeCount < 80) {
    const derived = deriveGuidanceStatus({
      detected: false,
      areaRatio: 0,
      meanLuminance: metrics.meanLuminance,
      blurScore: metrics.blurScore,
    });
    return {
      detected: false,
      corners: null,
      confidence: 0,
      areaRatio: 0,
      meanLuminance: metrics.meanLuminance,
      blurScore: metrics.blurScore,
      guidance: derived.guidance,
      engine: 'canvas-cv',
      message: 'Bentuk kertas 4 sisi belum terdeteksi dengan yakin. Gunakan crop manual.',
    };
  }

  const ordered = orderCorners([tl, tr, br, bl]);
  const check = isConvincingDocumentQuad(ordered);
  const derived = deriveGuidanceStatus({
    detected: check.valid,
    areaRatio: check.area,
    meanLuminance: metrics.meanLuminance,
    blurScore: metrics.blurScore,
  });

  if (!check.valid) {
    return {
      detected: false,
      corners: null,
      confidence: 0,
      areaRatio: check.area,
      meanLuminance: metrics.meanLuminance,
      blurScore: metrics.blurScore,
      guidance: derived.guidance,
      engine: 'canvas-cv',
      message: 'Tidak ditemukan bidang kertas yang meyakinkan. Sesuaikan sudut manual.',
    };
  }

  return {
    detected: true,
    corners: ordered,
    confidence: check.score,
    areaRatio: check.area,
    meanLuminance: metrics.meanLuminance,
    blurScore: metrics.blurScore,
    guidance: derived.guidance,
    engine: 'canvas-cv',
    message: derived.message,
  };
}

export function detectDocumentCorners(
  source: HTMLImageElement | HTMLCanvasElement | HTMLVideoElement
): DocumentDetectionResult {
  const srcW =
    source instanceof HTMLVideoElement
      ? source.videoWidth
      : source instanceof HTMLImageElement
        ? source.naturalWidth
        : source.width;
  const srcH =
    source instanceof HTMLVideoElement
      ? source.videoHeight
      : source instanceof HTMLImageElement
        ? source.naturalHeight
        : source.height;

  if (!srcW || !srcH) {
    return {
      detected: false,
      corners: null,
      confidence: 0,
      areaRatio: 0,
      meanLuminance: 0,
      blurScore: 0,
      guidance: 'SEARCHING',
      engine: 'canvas-cv',
      message: 'Sumber gambar tidak valid.',
    };
  }

  const targetMax = 480;
  const scale = Math.min(1, targetMax / Math.max(srcW, srcH));
  const workCanvas = document.createElement('canvas');
  workCanvas.width = Math.max(32, Math.round(srcW * scale));
  workCanvas.height = Math.max(32, Math.round(srcH * scale));
  const ctx = workCanvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    return {
      detected: false,
      corners: null,
      confidence: 0,
      areaRatio: 0,
      meanLuminance: 0,
      blurScore: 0,
      guidance: 'SEARCHING',
      engine: 'canvas-cv',
      message: 'Canvas 2D tidak tersedia.',
    };
  }

  ctx.drawImage(source, 0, 0, workCanvas.width, workCanvas.height);

  try {
    const metrics = measureFrameLightingAndBlur(workCanvas);
    return getLoadedOpenCV()
      ? detectWithOpenCV(workCanvas, metrics)
      : detectWithCanvasCV(workCanvas, metrics);
  } finally {
    workCanvas.width = 0;
    workCanvas.height = 0;
  }
}

export function computeHomography(
  srcPts: [number, number][],
  dstPts: [number, number][]
): number[] {
  const A: number[][] = [];
  const b: number[] = [];

  for (let i = 0; i < 4; i++) {
    const [x, y] = dstPts[i];
    const [u, v] = srcPts[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
    b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
    b.push(v);
  }

  const n = 8;
  for (let i = 0; i < n; i++) {
    let maxRow = i;
    for (let k = i + 1; k < n; k++) {
      if (Math.abs(A[k][i]) > Math.abs(A[maxRow][i])) maxRow = k;
    }
    [A[i], A[maxRow]] = [A[maxRow], A[i]];
    [b[i], b[maxRow]] = [b[maxRow], b[i]];

    const pivot = A[i][i] || 1e-12;
    for (let k = i + 1; k < n; k++) {
      const factor = A[k][i] / pivot;
      for (let j = i; j < n; j++) {
        A[k][j] -= factor * A[i][j];
      }
      b[k] -= factor * b[i];
    }
  }

  const h = new Array<number>(9).fill(1);
  for (let i = n - 1; i >= 0; i--) {
    let sum = b[i];
    for (let j = i + 1; j < n; j++) {
      sum -= A[i][j] * h[j];
    }
    h[i] = sum / (A[i][i] || 1e-12);
  }
  return h;
}

export function warpPerspectiveDocument(
  sourceCanvas: HTMLCanvasElement,
  corners: CornerPoints,
  maxOutputSide = 2200
): HTMLCanvasElement {
  const check = validateQuadCorners(corners);
  if (!check.valid) {
    throw new Error(check.reason || 'Koordinat sudut tidak valid untuk koreksi perspektif.');
  }

  const sw = sourceCanvas.width;
  const sh = sourceCanvas.height;

  const tl: [number, number] = [corners.topLeft.x * sw, corners.topLeft.y * sh];
  const tr: [number, number] = [corners.topRight.x * sw, corners.topRight.y * sh];
  const br: [number, number] = [corners.bottomRight.x * sw, corners.bottomRight.y * sh];
  const bl: [number, number] = [corners.bottomLeft.x * sw, corners.bottomLeft.y * sh];

  const widthTop = Math.hypot(tr[0] - tl[0], tr[1] - tl[1]);
  const widthBottom = Math.hypot(br[0] - bl[0], br[1] - bl[1]);
  const heightLeft = Math.hypot(bl[0] - tl[0], bl[1] - tl[1]);
  const heightRight = Math.hypot(br[0] - tr[0], br[1] - tr[1]);

  let outW = Math.max(64, Math.round(Math.max(widthTop, widthBottom)));
  let outH = Math.max(64, Math.round(Math.max(heightLeft, heightRight)));

  const scale = Math.min(1, maxOutputSide / Math.max(outW, outH));
  outW = Math.max(64, Math.round(outW * scale));
  outH = Math.max(64, Math.round(outH * scale));

  const outCanvas = document.createElement('canvas');
  outCanvas.width = outW;
  outCanvas.height = outH;

  const cv = getLoadedOpenCV();
  if (cv) {
    const srcMat = cv.imread(sourceCanvas);
    const dstMat = new cv.Mat();
    const srcTri = cv.matFromArray(4, 1, cv.CV_32FC2, [
      tl[0],
      tl[1],
      tr[0],
      tr[1],
      br[0],
      br[1],
      bl[0],
      bl[1],
    ]);
    const dstTri = cv.matFromArray(4, 1, cv.CV_32FC2, [
      0,
      0,
      outW - 1,
      0,
      outW - 1,
      outH - 1,
      0,
      outH - 1,
    ]);
    const M = cv.getPerspectiveTransform(srcTri, dstTri);
    try {
      cv.warpPerspective(
        srcMat,
        dstMat,
        M,
        new cv.Size(outW, outH),
        cv.INTER_CUBIC,
        cv.BORDER_REPLICATE
      );
      cv.imshow(outCanvas, dstMat);
      return outCanvas;
    } finally {
      srcMat.delete();
      dstMat.delete();
      srcTri.delete();
      dstTri.delete();
      M.delete();
    }
  }

  const srcCtx = sourceCanvas.getContext('2d', { willReadFrequently: true });
  const dstCtx = outCanvas.getContext('2d');
  if (!srcCtx || !dstCtx) return outCanvas;

  const srcData = srcCtx.getImageData(0, 0, sw, sh).data;
  const dstImg = dstCtx.createImageData(outW, outH);
  const dstData = dstImg.data;

  const H = computeHomography(
    [tl, tr, br, bl],
    [
      [0, 0],
      [outW - 1, 0],
      [outW - 1, outH - 1],
      [0, outH - 1],
    ]
  );

  const h0 = H[0],
    h1 = H[1],
    h2 = H[2];
  const h3 = H[3],
    h4 = H[4],
    h5 = H[5];
  const h6 = H[6],
    h7 = H[7];

  for (let y = 0; y < outH; y++) {
    for (let x = 0; x < outW; x++) {
      const denom = h6 * x + h7 * y + 1;
      const sx = (h0 * x + h1 * y + h2) / denom;
      const sy = (h3 * x + h4 * y + h5) / denom;

      const dstIdx = (y * outW + x) * 4;
      if (sx < 0 || sx >= sw - 1 || sy < 0 || sy >= sh - 1) {
        dstData[dstIdx] = 255;
        dstData[dstIdx + 1] = 255;
        dstData[dstIdx + 2] = 255;
        dstData[dstIdx + 3] = 255;
        continue;
      }

      const x0 = sx | 0;
      const y0 = sy | 0;
      const fx = sx - x0;
      const fy = sy - y0;
      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;

      const i00 = (y0 * sw + x0) * 4;
      const i10 = i00 + 4;
      const i01 = i00 + sw * 4;
      const i11 = i01 + 4;

      dstData[dstIdx] =
        srcData[i00] * w00 + srcData[i10] * w10 + srcData[i01] * w01 + srcData[i11] * w11;
      dstData[dstIdx + 1] =
        srcData[i00 + 1] * w00 +
        srcData[i10 + 1] * w10 +
        srcData[i01 + 1] * w01 +
        srcData[i11 + 1] * w11;
      dstData[dstIdx + 2] =
        srcData[i00 + 2] * w00 +
        srcData[i10 + 2] * w10 +
        srcData[i01 + 2] * w01 +
        srcData[i11 + 2] * w11;
      dstData[dstIdx + 3] = 255;
    }
  }

  dstCtx.putImageData(dstImg, 0, 0);
  return outCanvas;
}
