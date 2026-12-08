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

export interface QuadPlausibilityResult {
  valid: boolean;
  score: number;
  area: number;
  reason?: string;
}

/**
 * Validates whether a 4-point quad looks like a genuine document sheet
 * (supports normal A4/Letter sheets, skewed side-angle trapezoids, and narrow receipts)
 * while strictly rejecting full-frame borders, self-intersecting polygons, or implausible
 * wedges that would clip document content.
 */
export function evaluateDocumentQuadPlausibility(corners: CornerPoints): QuadPlausibilityResult {
  const pts = [corners.topLeft, corners.topRight, corners.bottomRight, corners.bottomLeft];
  const area = polygonArea(pts);

  // Support small receipts/notes down to ~4.8% frame area while rejecting full-frame borders
  if (area < 0.048 || area > 0.95) {
    return { valid: false, score: 0, area, reason: 'Area dokumen di luar rentang wajar.' };
  }

  const nearEdgeCount = pts.filter(
    (p) => p.x < 0.012 || p.x > 0.988 || p.y < 0.012 || p.y > 0.988
  ).length;
  if (nearEdgeCount === 4 && area > 0.89) {
    return { valid: false, score: 0, area, reason: 'Sudut menempel pada seluruh tepi kamera.' };
  }

  const geom = validateQuadCorners(corners);
  if (!geom.valid) {
    return { valid: false, score: 0, area, reason: geom.reason };
  }

  const sideLengths: number[] = [];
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
    sideLengths.push(len2);
    if (len1 < 0.075 || len2 < 0.075) {
      return { valid: false, score: 0, area, reason: 'Sisi dokumen terlalu pendek.' };
    }
    const cos = Math.max(-1, Math.min(1, (v1x * v2x + v1y * v2y) / (len1 * len2)));
    const deg = (Math.acos(cos) * 180) / Math.PI;
    // Allow steep side-angle perspective trapezoids (28..152 deg) while blocking acute slivers
    if (deg < 28 || deg > 152) {
      return { valid: false, score: 0, area, reason: 'Sudut terlalu ekstrem dan berisiko memotong isi.' };
    }
    anglePenalty += Math.abs(90 - deg) / 90;
  }

  // Opposite-edge coherence prevents extreme triangle-like distortion
  const topLen = sideLengths[0];
  const rightLen = sideLengths[1];
  const bottomLen = sideLengths[2];
  const leftLen = sideLengths[3];
  const horizRatio = Math.max(topLen, bottomLen) / Math.max(1e-4, Math.min(topLen, bottomLen));
  const vertRatio = Math.max(leftLen, rightLen) / Math.max(1e-4, Math.min(leftLen, rightLen));
  if (horizRatio > 3.0 || vertRatio > 3.0) {
    return { valid: false, score: 0, area, reason: 'Rasio sisi berhadapan tidak proporsional.' };
  }

  const rectangularity = Math.max(0, 1 - anglePenalty / 4);
  const areaTerm = Math.min(1, area / 0.55);
  const score = Math.min(0.99, areaTerm * 0.48 + rectangularity * 0.52);
  return { valid: score >= 0.42, score, area };
}

function isConvincingDocumentQuad(
  corners: CornerPoints
): { valid: boolean; score: number; area: number } {
  const res = evaluateDocumentQuadPlausibility(corners);
  return { valid: res.valid, score: res.score, area: res.area };
}

function measureLightingAndBlurFromRgba(
  data: Uint8ClampedArray,
  w: number,
  h: number
): { meanLuminance: number; blurScore: number } {
  const total = w * h;
  if (total === 0) return { meanLuminance: 140, blurScore: 100 };

  const gray = new Float32Array(total);
  let sum = 0;

  for (let i = 0; i < total; i++) {
    const idx = i * 4;
    const lum = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
    gray[i] = lum;
    sum += lum;
  }

  let lapSum = 0;
  let lapSq = 0;
  let cnt = 0;
  for (let y = 2; y < h - 2; y += 2) {
    const row = y * w;
    for (let x = 2; x < w - 2; x += 2) {
      const i = row + x;
      const lap = gray[i - w] + gray[i + w] + gray[i - 1] + gray[i + 1] - 4 * gray[i];
      lapSum += lap;
      lapSq += lap * lap;
      cnt++;
    }
  }
  const mean = lapSum / Math.max(1, cnt);
  const variance = lapSq / Math.max(1, cnt) - mean * mean;

  return {
    meanLuminance: sum / total,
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
        cv.RETR_EXTERNAL,
        cv.CHAIN_APPROX_SIMPLE
      );

      const totalArea = w * h;
      const contourLimit = Math.min(passContours.size(), 120);
      for (let i = 0; i < contourLimit; i++) {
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

function cross2D(o: Point2D, a: Point2D, b: Point2D): number {
  return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
}

/**
 * Andrew's monotone chain 2D convex hull in O(n log n).
 */
function computeConvexHull(points: Point2D[]): Point2D[] {
  if (points.length <= 3) return points;
  const sorted = [...points].sort((a, b) => (a.x !== b.x ? a.x - b.x : a.y - b.y));
  const lower: Point2D[] = [];
  for (const p of sorted) {
    while (lower.length >= 2 && cross2D(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
      lower.pop();
    }
    lower.push(p);
  }
  const upper: Point2D[] = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i];
    while (upper.length >= 2 && cross2D(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
      upper.pop();
    }
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

/**
 * Reduces a convex hull polygon down to 4 vertices by iteratively dropping
 * the vertex whose removal causes the smallest triangular area loss.
 */
function simplifyHullToQuad(hull: Point2D[]): Point2D[] | null {
  if (hull.length < 4) return null;
  const poly = [...hull];
  while (poly.length > 4) {
    let minLoss = Infinity;
    let removeIdx = 0;
    const n = poly.length;
    for (let i = 0; i < n; i++) {
      const prev = poly[(i + n - 1) % n];
      const curr = poly[i];
      const next = poly[(i + 1) % n];
      const triArea = Math.abs(cross2D(prev, curr, next)) * 0.5;
      if (triArea < minLoss) {
        minLoss = triArea;
        removeIdx = i;
      }
    }
    poly.splice(removeIdx, 1);
  }
  return poly;
}

function computeOtsuThreshold(values: Uint8Array): number {
  const hist = new Uint32Array(256);
  for (let i = 0; i < values.length; i++) {
    hist[values[i]]++;
  }
  const total = values.length;
  let sumTotal = 0;
  for (let i = 0; i < 256; i++) sumTotal += i * hist[i];

  let sumBg = 0;
  let weightBg = 0;
  let maxBetween = -1;
  let bestThresh = 140;

  for (let t = 0; t < 256; t++) {
    weightBg += hist[t];
    if (weightBg === 0) continue;
    const weightFg = total - weightBg;
    if (weightFg === 0) break;

    sumBg += t * hist[t];
    const meanBg = sumBg / weightBg;
    const meanFg = (sumTotal - sumBg) / weightFg;
    const diff = meanBg - meanFg;
    const between = weightBg * weightFg * diff * diff;
    if (between > maxBetween) {
      maxBetween = between;
      bestThresh = t;
    }
  }
  return bestThresh;
}

interface MaskEvalOptions {
  allowColoredPaper?: boolean;
  minMeanInside?: number;
  minContrastDelta?: number;
  minRgbContrast?: number;
  maxInteriorColorStd?: number;
  maxMeanChroma?: number;
  minAreaRatio?: number;
  minEdgeSupport?: number;
}

/**
 * Evaluates a candidate binary paper mask by finding contiguous regions via BFS,
 * computing each region's convex hull -> 4-corner quad, and verifying fill ratio,
 * interior uniformity, and interior-vs-exterior luminance or RGB color contrast.
 */
function findBestDocumentQuadFromMask(
  mask: Uint8Array,
  gray: Uint8Array,
  chromaBuf: Uint8Array,
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  opts: MaskEvalOptions = {}
): { corners: CornerPoints; score: number; area: number } | null {
  const totalPixels = w * h;
  const visited = new Uint8Array(totalPixels);
  const queue = new Int32Array(totalPixels);
  const boundaryIdxBuf = new Int32Array(totalPixels);

  const allowColoredPaper = Boolean(opts.allowColoredPaper);
  const minMeanInside = opts.minMeanInside ?? 112;
  const minContrastDelta = opts.minContrastDelta ?? 18;
  const minRgbContrast = opts.minRgbContrast ?? 26;
  const maxInteriorColorStd = opts.maxInteriorColorStd ?? 48;
  const maxMeanChroma = opts.maxMeanChroma ?? (allowColoredPaper ? 135 : 62);
  const minAreaRatio = opts.minAreaRatio ?? 0.045;
  const invW = 1 / w;
  const invH = 1 / h;

  let best: { corners: CornerPoints; score: number; area: number } | null = null;

  for (let start = 0; start < totalPixels; start++) {
    if (!mask[start] || visited[start]) continue;

    let head = 0;
    let tail = 0;
    queue[tail++] = start;
    visited[start] = 1;

    let count = 0;
    let lumSum = 0;
    let lumSqSum = 0;
    let chromaSum = 0;
    let rSum = 0;
    let gSum = 0;
    let bSum = 0;
    let rSqSum = 0;
    let gSqSum = 0;
    let bSqSum = 0;
    let touchTop = false;
    let touchBottom = false;
    let touchLeft = false;
    let touchRight = false;
    let boundaryLen = 0;

    while (head < tail) {
      const idx = queue[head++];
      const x = idx % w;
      const y = (idx - x) / w;
      count++;
      const lum = gray[idx];
      lumSum += lum;
      lumSqSum += lum * lum;
      chromaSum += chromaBuf[idx];

      const p4 = idx * 4;
      const r = rgba[p4];
      const g = rgba[p4 + 1];
      const b = rgba[p4 + 2];
      rSum += r;
      gSum += g;
      bSum += b;
      rSqSum += r * r;
      gSqSum += g * g;
      bSqSum += b * b;

      if (x <= 2) touchLeft = true;
      if (x >= w - 3) touchRight = true;
      if (y <= 2) touchTop = true;
      if (y >= h - 3) touchBottom = true;

      let isBoundary = x === 0 || y === 0 || x === w - 1 || y === h - 1;

      if (x > 0) {
        const nIdx = idx - 1;
        if (mask[nIdx]) {
          if (!visited[nIdx]) {
            visited[nIdx] = 1;
            queue[tail++] = nIdx;
          }
        } else {
          isBoundary = true;
        }
      }
      if (x < w - 1) {
        const nIdx = idx + 1;
        if (mask[nIdx]) {
          if (!visited[nIdx]) {
            visited[nIdx] = 1;
            queue[tail++] = nIdx;
          }
        } else {
          isBoundary = true;
        }
      }
      if (y > 0) {
        const nIdx = idx - w;
        if (mask[nIdx]) {
          if (!visited[nIdx]) {
            visited[nIdx] = 1;
            queue[tail++] = nIdx;
          }
        } else {
          isBoundary = true;
        }
      }
      if (y < h - 1) {
        const nIdx = idx + w;
        if (mask[nIdx]) {
          if (!visited[nIdx]) {
            visited[nIdx] = 1;
            queue[tail++] = nIdx;
          }
        } else {
          isBoundary = true;
        }
      }

      if (isBoundary) {
        boundaryIdxBuf[boundaryLen++] = idx;
      }
    }

    const compAreaRatio = count / totalPixels;
    // Allow smaller receipts/notes down to minAreaRatio (default 4.5% of frame)
    if (compAreaRatio < minAreaRatio || compAreaRatio > 0.92) continue;
    // Reject background regions that touch all 4 outer borders of the photo
    if (touchTop && touchBottom && touchLeft && touchRight && compAreaRatio > 0.48) continue;
    // Reject porous Swiss-cheese noise meshes (real solid paper has compact perimeter-to-area ratio)
    if (boundaryLen < 16 || boundaryLen > count * 0.52) continue;

    const boundaryPts: Point2D[] = new Array(boundaryLen);
    for (let bi = 0; bi < boundaryLen; bi++) {
      const bIdx = boundaryIdxBuf[bi];
      const bx = bIdx % w;
      const by = (bIdx - bx) / w;
      boundaryPts[bi] = { x: bx * invW, y: by * invH };
    }

    const hull = computeConvexHull(boundaryPts);
    const quadPts = simplifyHullToQuad(hull);
    if (!quadPts) continue;

    const ordered = orderCorners(quadPts);
    const check = isConvincingDocumentQuad(ordered);
    if (!check.valid) continue;

    // Reject full-frame Swiss-cheese blobs whose hull spans all 4 borders of the viewport
    if (touchTop && touchBottom && touchLeft && touchRight && check.area > 0.72) continue;

    // A genuine sheet of paper fills most of its 4-corner bounding quad (rejects porous noise meshes)
    const fillRatio = compAreaRatio / Math.max(0.001, check.area);
    if (fillRatio < 0.74 || fillRatio > 1.08) continue;

    const meanInside = lumSum / count;
    const meanChroma = chromaSum / count;
    const meanR = rSum / count;
    const meanG = gSum / count;
    const meanB = bSum / count;

    const varR = Math.max(0, rSqSum / count - meanR * meanR);
    const varG = Math.max(0, gSqSum / count - meanG * meanG);
    const varB = Math.max(0, bSqSum / count - meanB * meanB);
    const interiorColorStd = Math.sqrt((varR + varG + varB) / 3);
    const interiorLumStd = Math.sqrt(Math.max(0, lumSqSum / count - meanInside * meanInside));

    if (!allowColoredPaper) {
      if (meanInside < minMeanInside || meanChroma > maxMeanChroma) continue;
    } else {
      // Colored paper must still be reasonably bright, moderate in saturation (not neon toys), and internally coherent
      if (meanInside < 82) continue;
      if (meanChroma > maxMeanChroma) continue;
      if (interiorColorStd > maxInteriorColorStd) continue;
    }

    let outsideLumSum = 0;
    let outsideRSum = 0;
    let outsideGSum = 0;
    let outsideBSum = 0;
    let outsideCount = 0;
    const step = Math.max(2, Math.floor(Math.min(w, h) / 48));
    for (let y = 0; y < h; y += step) {
      for (let x = 0; x < w; x += step) {
        const idx = y * w + x;
        if (!mask[idx]) {
          outsideLumSum += gray[idx];
          const p4 = idx * 4;
          outsideRSum += rgba[p4];
          outsideGSum += rgba[p4 + 1];
          outsideBSum += rgba[p4 + 2];
          outsideCount++;
        }
      }
    }
    const meanOutside = outsideCount > 0 ? outsideLumSum / outsideCount : meanInside;
    const contrastDelta = meanInside - meanOutside;

    const outR = outsideCount > 0 ? outsideRSum / outsideCount : meanR;
    const outG = outsideCount > 0 ? outsideGSum / outsideCount : meanG;
    const outB = outsideCount > 0 ? outsideBSum / outsideCount : meanB;
    const rgbContrast = Math.hypot(meanR - outR, meanG - outG, meanB - outB);

    if (!allowColoredPaper) {
      if (contrastDelta < minContrastDelta && rgbContrast < minRgbContrast) continue;
    } else {
      if (rgbContrast < minRgbContrast && Math.abs(contrastDelta) < minContrastDelta) continue;
    }

    const effectiveContrast = Math.max(
      Math.max(0, contrastDelta) / 65,
      rgbContrast / 85
    );
    const contrastScore = Math.min(1, effectiveContrast);
    const fillScore = Math.min(1, fillRatio);
    const uniformityBonus = interiorLumStd < 58 ? 0.04 : 0;
    const combinedScore = Math.min(
      0.99,
      check.score * 0.44 + fillScore * 0.34 + contrastScore * 0.22 + uniformityBonus
    );

    if (!best || combinedScore > best.score) {
      best = { corners: ordered, score: combinedScore, area: check.area };
    }
  }

  return best;
}

function boxBlur3x3(src: Uint8Array, w: number, h: number): Uint8Array {
  const dst = new Uint8Array(w * h);
  if (w < 3 || h < 3) {
    dst.set(src);
    return dst;
  }
  // Fast unrolled interior pass
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    const prev = row - w;
    const next = row + w;
    for (let x = 1; x < w - 1; x++) {
      dst[row + x] =
        (src[prev + x - 1] +
          src[prev + x] +
          src[prev + x + 1] +
          src[row + x - 1] +
          src[row + x] +
          src[row + x + 1] +
          src[next + x - 1] +
          src[next + x] +
          src[next + x + 1] +
          4) /
          9 |
        0;
    }
  }
  // Copy 1px border
  for (let x = 0; x < w; x++) {
    dst[x] = src[x];
    dst[(h - 1) * w + x] = src[(h - 1) * w + x];
  }
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    dst[row] = src[row];
    dst[row + w - 1] = src[row + w - 1];
  }
  return dst;
}

function separableWideBlur(src: Uint8Array, w: number, h: number, radius: number): Uint8Array {
  const tmp = new Float32Array(w * h);
  const out = new Uint8Array(w * h);

  // Horizontal prefix sum pass
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let sum = 0;
    let count = 0;
    for (let x = 0; x <= Math.min(w - 1, radius); x++) {
      sum += src[row + x];
      count++;
    }
    for (let x = 0; x < w; x++) {
      tmp[row + x] = sum / Math.max(1, count);
      const addX = x + radius + 1;
      if (addX < w) {
        sum += src[row + addX];
        count++;
      }
      const remX = x - radius;
      if (remX >= 0) {
        sum -= src[row + remX];
        count--;
      }
    }
  }

  // Vertical prefix sum pass
  for (let x = 0; x < w; x++) {
    let sum = 0;
    let count = 0;
    for (let y = 0; y <= Math.min(h - 1, radius); y++) {
      sum += tmp[y * w + x];
      count++;
    }
    for (let y = 0; y < h; y++) {
      out[y * w + x] = Math.round(sum / Math.max(1, count));
      const addY = y + radius + 1;
      if (addY < h) {
        sum += tmp[addY * w + x];
        count++;
      }
      const remY = y - radius;
      if (remY >= 0) {
        sum -= tmp[remY * w + x];
        count--;
      }
    }
  }
  return out;
}

function morphClose3x3(mask: Uint8Array, scratch: Uint8Array, w: number, h: number): void {
  scratch.fill(0);
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const i = row + x;
      scratch[i] =
        mask[i] || mask[i - 1] || mask[i + 1] || mask[i - w] || mask[i + w] ? 1 : 0;
    }
  }
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const i = row + x;
      mask[i] =
        scratch[i] &&
        scratch[i - 1] &&
        scratch[i + 1] &&
        scratch[i - w] &&
        scratch[i + w]
          ? 1
          : 0;
    }
  }
}

/**
 * White-on-white & low-contrast boundary detector:
 * Uses Sobel edge magnitude to detect thin sheet border shadow/seams,
 * flood-fills the exterior from the image perimeter, and recovers the enclosed sheet interior.
 */
function detectBySobelEnclosedBoundary(
  gray: Uint8Array,
  chromaBuf: Uint8Array,
  rgba: Uint8ClampedArray,
  w: number,
  h: number
): { corners: CornerPoints; score: number; area: number } | null {
  const total = w * h;
  const smoothGray = boxBlur3x3(gray, w, h);
  const grad = new Uint16Array(total);
  let gradSum = 0;
  let gradSqSum = 0;

  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const i = row + x;
      const gx =
        -smoothGray[i - w - 1] +
        smoothGray[i - w + 1] -
        2 * smoothGray[i - 1] +
        2 * smoothGray[i + 1] -
        smoothGray[i + w - 1] +
        smoothGray[i + w + 1];
      const gy =
        -smoothGray[i - w - 1] -
        2 * smoothGray[i - w] -
        smoothGray[i - w + 1] +
        smoothGray[i + w - 1] +
        2 * smoothGray[i + w] +
        smoothGray[i + w + 1];
      const mag = Math.min(1020, Math.abs(gx) + Math.abs(gy));
      grad[i] = mag;
      gradSum += mag;
      gradSqSum += mag * mag;
    }
  }

  const meanGrad = gradSum / total;
  const stdGrad = Math.sqrt(Math.max(0, gradSqSum / total - meanGrad * meanGrad));
  // Pure blank / flat images have near-zero gradient everywhere; dense random noise has huge meanGrad everywhere -> reject both immediately
  if (stdGrad < 4 || meanGrad > 32) return null;

  const edgeThresholds = [
    Math.max(18, Math.round(meanGrad + stdGrad * 1.15)),
    Math.max(28, Math.round(meanGrad + stdGrad * 1.75)),
  ];

  const edgeMask = new Uint8Array(total);
  const dilated = new Uint8Array(total);
  const exterior = new Uint8Array(total);
  const interior = new Uint8Array(total);
  const queue = new Int32Array(total);

  let best: { corners: CornerPoints; score: number; area: number } | null = null;

  for (const eThresh of edgeThresholds) {
    edgeMask.fill(0);
    let edgeCount = 0;
    for (let i = 0; i < total; i++) {
      if (grad[i] >= eThresh) {
        edgeMask[i] = 1;
        edgeCount++;
      }
    }
    // Too sparse or too noisy
    const edgeRatio = edgeCount / total;
    if (edgeRatio < 0.008 || edgeRatio > 0.32) continue;

    // 3x3 dilation closes small gaps in thin sheet shadow seams
    dilated.fill(0);
    for (let y = 1; y < h - 1; y++) {
      const row = y * w;
      for (let x = 1; x < w - 1; x++) {
        const i = row + x;
        if (
          edgeMask[i] ||
          edgeMask[i - 1] ||
          edgeMask[i + 1] ||
          edgeMask[i - w] ||
          edgeMask[i + w] ||
          edgeMask[i - w - 1] ||
          edgeMask[i - w + 1] ||
          edgeMask[i + w - 1] ||
          edgeMask[i + w + 1]
        ) {
          dilated[i] = 1;
        }
      }
    }

    // Flood-fill exterior from frame perimeter through non-edge pixels
    exterior.fill(0);
    let head = 0;
    let tail = 0;
    for (let x = 0; x < w; x++) {
      if (!dilated[x]) {
        exterior[x] = 1;
        queue[tail++] = x;
      }
      const bIdx = (h - 1) * w + x;
      if (!dilated[bIdx] && !exterior[bIdx]) {
        exterior[bIdx] = 1;
        queue[tail++] = bIdx;
      }
    }
    for (let y = 1; y < h - 1; y++) {
      const lIdx = y * w;
      if (!dilated[lIdx] && !exterior[lIdx]) {
        exterior[lIdx] = 1;
        queue[tail++] = lIdx;
      }
      const rIdx = lIdx + w - 1;
      if (!dilated[rIdx] && !exterior[rIdx]) {
        exterior[rIdx] = 1;
        queue[tail++] = rIdx;
      }
    }

    while (head < tail) {
      const idx = queue[head++];
      const x = idx % w;
      const y = (idx - x) / w;
      if (x > 0 && !exterior[idx - 1] && !dilated[idx - 1]) {
        exterior[idx - 1] = 1;
        queue[tail++] = idx - 1;
      }
      if (x < w - 1 && !exterior[idx + 1] && !dilated[idx + 1]) {
        exterior[idx + 1] = 1;
        queue[tail++] = idx + 1;
      }
      if (y > 0 && !exterior[idx - w] && !dilated[idx - w]) {
        exterior[idx - w] = 1;
        queue[tail++] = idx - w;
      }
      if (y < h - 1 && !exterior[idx + w] && !dilated[idx + w]) {
        exterior[idx + w] = 1;
        queue[tail++] = idx + w;
      }
    }

    let enclosedCount = 0;
    let interiorEdgeCount = 0;
    for (let i = 0; i < total; i++) {
      if (!exterior[i]) {
        interior[i] = 1;
        enclosedCount++;
        if (edgeMask[i]) interiorEdgeCount++;
      } else {
        interior[i] = 0;
      }
    }
    const enclosedRatio = enclosedCount / total;
    if (enclosedRatio < 0.08 || enclosedRatio > 0.9) continue;
    // Reject noisy textures where Sobel edges fill the interior rather than outlining a clean sheet seam
    if (interiorEdgeCount / Math.max(1, enclosedCount) > 0.18) continue;

    // Evaluate enclosed interior region (white-on-white sheet is bright, low-chroma, and smooth inside)
    const found = findBestDocumentQuadFromMask(interior, gray, chromaBuf, rgba, w, h, {
      allowColoredPaper: false,
      minMeanInside: 120,
      minContrastDelta: 0,
      minRgbContrast: 0,
      maxMeanChroma: 42,
      maxInteriorColorStd: 30,
      minAreaRatio: 0.08,
    });
    if (!found) continue;

    // Verify strong Sobel edge support along all 4 sides of the recovered quad
    const pts = [
      found.corners.topLeft,
      found.corners.topRight,
      found.corners.bottomRight,
      found.corners.bottomLeft,
    ];
    let edgeHits = 0;
    let totalSamples = 0;
    let sidesWithStrongEdge = 0;
    for (let s = 0; s < 4; s++) {
      const a = pts[s];
      const b = pts[(s + 1) % 4];
      let sideHits = 0;
      const samples = 24;
      for (let k = 1; k < samples; k++) {
        const t = k / samples;
        const sx = Math.max(1, Math.min(w - 2, Math.round((a.x + (b.x - a.x) * t) * (w - 1))));
        const sy = Math.max(1, Math.min(h - 2, Math.round((a.y + (b.y - a.y) * t) * (h - 1))));
        let hit = false;
        for (let dy = -2; dy <= 2 && !hit; dy++) {
          for (let dx = -2; dx <= 2 && !hit; dx++) {
            const nx = Math.max(0, Math.min(w - 1, sx + dx));
            const ny = Math.max(0, Math.min(h - 1, sy + dy));
            if (dilated[ny * w + nx]) hit = true;
          }
        }
        if (hit) {
          sideHits++;
          edgeHits++;
        }
        totalSamples++;
      }
      if (sideHits / (samples - 1) >= 0.55) {
        sidesWithStrongEdge++;
      }
    }
    const edgeSupport = edgeHits / Math.max(1, totalSamples);
    if (sidesWithStrongEdge < 4 || edgeSupport < 0.68) continue;

    const calibratedScore = Math.min(0.95, found.score * 0.65 + edgeSupport * 0.35);
    if (!best || calibratedScore > best.score) {
      best = { corners: found.corners, score: calibratedScore, area: found.area };
    }
  }

  return best;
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

  // Work on a compact grid (~220px max side) so multi-channel segmentation & BFS stay snappy
  const segScale = Math.min(1, 220 / Math.max(workCanvas.width, workCanvas.height));
  const w = Math.max(32, Math.round(workCanvas.width * segScale));
  const h = Math.max(32, Math.round(workCanvas.height * segScale));

  const segCanvas = document.createElement('canvas');
  segCanvas.width = w;
  segCanvas.height = h;
  const segCtx = segCanvas.getContext('2d', { willReadFrequently: true });
  if (!segCtx) {
    return {
      detected: false,
      corners: null,
      confidence: 0,
      areaRatio: 0,
      meanLuminance: metrics.meanLuminance,
      blurScore: metrics.blurScore,
      guidance: 'SEARCHING',
      engine: 'canvas-cv',
      message: 'Canvas 2D tidak tersedia.',
    };
  }
  segCtx.drawImage(workCanvas, 0, 0, w, h);
  const data = segCtx.getImageData(0, 0, w, h).data;
  segCanvas.width = 0;
  segCanvas.height = 0;

  return detectDocumentCornersFromRgba(data, w, h, metrics);
}

/**
 * Multi-channel pure RGBA document boundary detection engine (WP-02.2):
 * 1. Classic paper-likeness channel (white paper on dark/colored/cluttered desks, stamps, signatures)
 * 2. Shadow-compensated local illumination channel (documents with cast shadows)
 * 3. Border-relative RGB distance channel (colored/tinted paper & thermal receipts)
 * 4. Sobel enclosed-boundary channel (white paper on white desk with thin edge shadow seam)
 *
 * Directly callable in unit tests without DOM canvas dependencies.
 */
export function detectDocumentCornersFromRgba(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  metrics: { meanLuminance: number; blurScore: number } = { meanLuminance: 140, blurScore: 100 }
): DocumentDetectionResult {
  const total = w * h;
  const rawScore = new Uint8Array(total);
  const gray = new Uint8Array(total);
  const chromaBuf = new Uint8Array(total);

  let sumScore = 0;
  let borderR = 0;
  let borderG = 0;
  let borderB = 0;
  let borderCount = 0;
  const borderPadX = Math.max(2, Math.floor(w * 0.05));
  const borderPadY = Math.max(2, Math.floor(h * 0.05));

  for (let y = 0; y < h; y++) {
    const row = y * w;
    const isYBorder = y < borderPadY || y >= h - borderPadY;
    for (let x = 0; x < w; x++) {
      const i = row + x;
      const idx = i * 4;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const maxC = Math.max(r, g, b);
      const minC = Math.min(r, g, b);
      const chroma = maxC - minC;
      const paperScore = Math.max(0, Math.min(255, Math.round(lum - chroma * 0.85)));
      gray[i] = Math.round(lum);
      chromaBuf[i] = chroma;
      rawScore[i] = paperScore;
      sumScore += paperScore;

      if (isYBorder || x < borderPadX || x >= w - borderPadX) {
        borderR += r;
        borderG += g;
        borderB += b;
        borderCount++;
      }
    }
  }

  const smooth = boxBlur3x3(rawScore, w, h);
  const meanScore = sumScore / total;
  let varAcc = 0;
  for (let i = 0; i < total; i++) {
    const d = smooth[i] - meanScore;
    varAcc += d * d;
  }
  const stdScore = Math.sqrt(varAcc / total);

  let best: { corners: CornerPoints; score: number; area: number } | null = null;
  const mask = new Uint8Array(total);
  const scratchMask = new Uint8Array(total);

  const runThresholdPass = (
    channel: Uint8Array,
    thresholds: number[],
    evalOpts: MaskEvalOptions
  ) => {
    for (const thresh of thresholds) {
      for (let i = 0; i < total; i++) {
        mask[i] = channel[i] >= thresh ? 1 : 0;
      }
      morphClose3x3(mask, scratchMask, w, h);
      const found = findBestDocumentQuadFromMask(mask, gray, chromaBuf, data, w, h, evalOpts);
      if (found && (!best || found.score > best.score)) {
        best = found;
      }
    }
  };

  const bgR = borderCount > 0 ? borderR / borderCount : 0;
  const bgG = borderCount > 0 ? borderG / borderCount : 0;
  const bgB = borderCount > 0 ? borderB / borderCount : 0;
  const borderLum = 0.299 * bgR + 0.587 * bgG + 0.114 * bgB;
  const borderChroma = Math.max(bgR, bgG, bgB) - Math.min(bgR, bgG, bgB);
  const borderPaperScore = Math.max(0, borderLum - borderChroma * 0.85);

  // Channel 1: Classic white/bright paper-likeness segmentation (includes border-relative threshold for shadowed paper halves)
  if (stdScore >= 10) {
    const otsu = computeOtsuThreshold(smooth);
    const thresholds = [
      otsu,
      Math.min(242, Math.round(otsu + stdScore * 0.32)),
      Math.min(242, Math.round(meanScore + stdScore * 0.45)),
    ];
    if (borderPaperScore < 130) {
      thresholds.push(Math.max(45, Math.min(215, Math.round(borderPaperScore + 34))));
    }
    const candidateThresholds = Array.from(new Set(thresholds));
    runThresholdPass(smooth, candidateThresholds, {
      allowColoredPaper: false,
      minMeanInside: 115,
      minContrastDelta: 18,
    });
  }

  // Channel 2: Shadow-compensated local illumination channel (handles shadowed paper halves)
  if (!best || best.score < 0.78) {
    const wideRadius = Math.max(8, Math.min(28, Math.floor(Math.min(w, h) / 7)));
    const illum = separableWideBlur(gray, w, h, wideRadius);
    const shadowMap = new Uint8Array(total);
    let shadowSum = 0;
    for (let i = 0; i < total; i++) {
      const localBoost = 128 + (gray[i] - illum[i]) * 1.45;
      const globalAnchor = gray[i] * 0.45;
      const combined = Math.round(
        Math.max(0, Math.min(255, localBoost * 0.62 + globalAnchor - chromaBuf[i] * 0.55))
      );
      shadowMap[i] = combined;
      shadowSum += combined;
    }
    const smoothShadow = boxBlur3x3(shadowMap, w, h);
    const meanSh = shadowSum / total;
    let varSh = 0;
    for (let i = 0; i < total; i++) {
      const d = smoothShadow[i] - meanSh;
      varSh += d * d;
    }
    const stdSh = Math.sqrt(varSh / total);
    if (stdSh >= 9) {
      const otsuSh = computeOtsuThreshold(smoothShadow);
      runThresholdPass(
        smoothShadow,
        Array.from(new Set([otsuSh, Math.min(238, Math.round(otsuSh + stdSh * 0.25))])),
        {
          allowColoredPaper: false,
          minMeanInside: 96,
          minContrastDelta: 15,
        }
      );
    }
  }

  // Channel 3: Border-relative RGB distance channel (colored/tinted paper on contrasting desk)
  if (!best || best.score < 0.74) {
    const distMap = new Uint8Array(total);
    let distSum = 0;
    for (let i = 0; i < total; i++) {
      const p4 = i * 4;
      const dist = Math.hypot(data[p4] - bgR, data[p4 + 1] - bgG, data[p4 + 2] - bgB);
      const scaled = Math.min(255, Math.round(dist * 0.9));
      distMap[i] = scaled;
      distSum += scaled;
    }
    const smoothDist = boxBlur3x3(distMap, w, h);
    const meanDist = distSum / total;
    let varDist = 0;
    for (let i = 0; i < total; i++) {
      const d = smoothDist[i] - meanDist;
      varDist += d * d;
    }
    const stdDist = Math.sqrt(varDist / total);
    if (stdDist >= 12) {
      const otsuDist = computeOtsuThreshold(smoothDist);
      runThresholdPass(
        smoothDist,
        Array.from(
          new Set([
            Math.max(24, otsuDist),
            Math.min(230, Math.round(meanDist + stdDist * 0.55)),
          ])
        ),
        {
          allowColoredPaper: true,
          minMeanInside: 85,
          minContrastDelta: 12,
          minRgbContrast: 28,
          maxInteriorColorStd: 44,
          maxMeanChroma: 135,
          minAreaRatio: 0.16,
        }
      );
    }
  }

  // Channel 4: Sobel enclosed-boundary detector (low-contrast scenes like white paper on white desk)
  if ((!best || best.score < 0.62) && stdScore < 34) {
    const edgeFound = detectBySobelEnclosedBoundary(gray, chromaBuf, data, w, h);
    if (edgeFound && (!best || edgeFound.score > best.score)) {
      best = edgeFound;
    }
  }

  if (!best || best.score < 0.55) {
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

  const derived = deriveGuidanceStatus({
    detected: true,
    areaRatio: best.area,
    meanLuminance: metrics.meanLuminance,
    blurScore: metrics.blurScore,
  });

  return {
    detected: true,
    corners: best.corners,
    confidence: best.score,
    areaRatio: best.area,
    meanLuminance: metrics.meanLuminance,
    blurScore: metrics.blurScore,
    guidance: derived.guidance,
    engine: 'canvas-cv',
    message: derived.message,
  };
}

let reusableLiveCanvas: HTMLCanvasElement | null = null;

function getReusableLiveCanvas(w: number, h: number): HTMLCanvasElement {
  if (!reusableLiveCanvas) {
    reusableLiveCanvas = document.createElement('canvas');
  }
  if (reusableLiveCanvas.width !== w) reusableLiveCanvas.width = w;
  if (reusableLiveCanvas.height !== h) reusableLiveCanvas.height = h;
  return reusableLiveCanvas;
}

export function detectDocumentCorners(
  source: HTMLImageElement | HTMLCanvasElement | HTMLVideoElement
): DocumentDetectionResult {
  const isVideo = typeof HTMLVideoElement !== 'undefined' && source instanceof HTMLVideoElement;
  const isImage = typeof HTMLImageElement !== 'undefined' && source instanceof HTMLImageElement;

  const srcW = isVideo ? source.videoWidth : isImage ? source.naturalWidth : source.width;
  const srcH = isVideo ? source.videoHeight : isImage ? source.naturalHeight : source.height;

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

  // Single compact draw + single getImageData readback (160px for live video, 220px for static photos)
  // eliminates repeated GPU->CPU stalls and keeps main-thread execution under ~3ms per frame.
  const targetMax = isVideo ? 160 : 220;
  const scale = Math.min(1, targetMax / Math.max(srcW, srcH));
  const w = Math.max(32, Math.round(srcW * scale));
  const h = Math.max(32, Math.round(srcH * scale));

  const workCanvas = isVideo ? getReusableLiveCanvas(w, h) : document.createElement('canvas');
  if (!isVideo) {
    workCanvas.width = w;
    workCanvas.height = h;
  }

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

  ctx.drawImage(source, 0, 0, w, h);

  try {
    const rgba = ctx.getImageData(0, 0, w, h).data;
    const metrics = measureLightingAndBlurFromRgba(rgba, w, h);
    // Live camera ALWAYS uses our fast pure-JS paper segmentation engine to guarantee smooth UI
    if (!isVideo && getLoadedOpenCV()) {
      return detectWithOpenCV(workCanvas, metrics);
    }
    return detectDocumentCornersFromRgba(rgba, w, h, metrics);
  } finally {
    if (!isVideo) {
      workCanvas.width = 0;
      workCanvas.height = 0;
    }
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

function cross3D(
  a: [number, number, number],
  b: [number, number, number]
): [number, number, number] {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function dot3D(a: [number, number, number], b: [number, number, number]): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

/**
 * Estimates true physical paper width & height (WP-02.3) from a 4-corner perspective quad
 * using Zhang-He (2007) projective rectangle aspect-ratio recovery relative to the camera
 * principal point `(sw/2, sh/2)`.
 *
 * Unlike naive `max(top, bottom) x max(left, right)`, this prevents text stretching and
 * vertical squishing when a document is photographed from a tilted angle or from the side.
 */
export function estimateRectifiedDimensions(
  corners: CornerPoints,
  sw: number,
  sh: number,
  maxOutputSide = 2200
): { outW: number; outH: number; aspectRatio: number; usedProjectiveRecovery: boolean } {
  const tl: [number, number] = [corners.topLeft.x * sw, corners.topLeft.y * sh];
  const tr: [number, number] = [corners.topRight.x * sw, corners.topRight.y * sh];
  const br: [number, number] = [corners.bottomRight.x * sw, corners.bottomRight.y * sh];
  const bl: [number, number] = [corners.bottomLeft.x * sw, corners.bottomLeft.y * sh];

  const widthTop = Math.hypot(tr[0] - tl[0], tr[1] - tl[1]);
  const widthBottom = Math.hypot(br[0] - bl[0], br[1] - bl[1]);
  const heightLeft = Math.hypot(bl[0] - tl[0], bl[1] - tl[1]);
  const heightRight = Math.hypot(br[0] - tr[0], br[1] - tr[1]);

  const maxEdgeW = Math.max(widthTop, widthBottom, 32);
  const maxEdgeH = Math.max(heightLeft, heightRight, 32);
  const apparentRatio = maxEdgeW / Math.max(1, maxEdgeH);

  // Perspective skew indicator: how much opposite edges differ due to foreshortening
  const horizSkew = Math.abs(widthTop - widthBottom) / Math.max(1, maxEdgeW);
  const vertSkew = Math.abs(heightLeft - heightRight) / Math.max(1, maxEdgeH);
  const hasSignificantPerspective = horizSkew > 0.035 || vertSkew > 0.035;

  let recoveredRatio = apparentRatio;
  let usedProjectiveRecovery = false;

  if (hasSignificantPerspective) {
    const cx = sw * 0.5;
    const cy = sh * 0.5;
    const m1: [number, number, number] = [tl[0] - cx, tl[1] - cy, 1];
    const m2: [number, number, number] = [tr[0] - cx, tr[1] - cy, 1];
    const m3: [number, number, number] = [bl[0] - cx, bl[1] - cy, 1];
    const m4: [number, number, number] = [br[0] - cx, br[1] - cy, 1];

    const m3xm4 = cross3D(m3, m4);
    const m2xm4 = cross3D(m2, m4);
    const denom2 = dot3D(m2, m3xm4);
    const denom3 = dot3D(m3, m2xm4);

    if (Math.abs(denom2) > 1e-6 && Math.abs(denom3) > 1e-6) {
      const k2 = dot3D(m1, m3xm4) / denom2;
      const k3 = dot3D(m1, m2xm4) / denom3;

      if (Number.isFinite(k2) && Number.isFinite(k3) && k2 > 0.25 && k2 < 4 && k3 > 0.25 && k3 < 4) {
        const ux = k2 * m2[0] - m1[0];
        const uy = k2 * m2[1] - m1[1];
        const vx = k3 * m3[0] - m1[0];
        const vy = k3 * m3[1] - m1[1];
        const uz = k2 - 1;
        const vz = k3 - 1;

        // Default smartphone wide-camera focal length (~27mm eq) when single-axis tilt makes uz*vz ~ 0
        const defaultF = Math.max(sw, sh) * 0.92;
        let fSq = defaultF * defaultF;

        const denomF = uz * vz;
        if (Math.abs(denomF) > 1e-4) {
          const estFSq = -(ux * vx + uy * vy) / denomF;
          const minFSq = Math.pow(Math.max(sw, sh) * 0.45, 2);
          const maxFSq = Math.pow(Math.max(sw, sh) * 2.5, 2);
          if (Number.isFinite(estFSq) && estFSq >= minFSq && estFSq <= maxFSq) {
            fSq = estFSq;
          }
        }

        const normU = Math.sqrt(ux * ux + uy * uy + uz * uz * fSq);
        const normV = Math.sqrt(vx * vx + vy * vy + vz * vz * fSq);
        if (normU > 1e-3 && normV > 1e-3) {
          const rawRatio = normU / normV;
          // Bound safely around apparent ratio and valid paper proportions [0.25..4.0]
          const minSafe = Math.max(0.25, apparentRatio * 0.55);
          const maxSafe = Math.min(4.0, apparentRatio * 1.85);
          recoveredRatio = Math.max(minSafe, Math.min(maxSafe, rawRatio));
          usedProjectiveRecovery = true;
        }
      }
    }
  }

  // Preserve full sharpness along the longest document edge without upscaling noise
  const targetLongest = Math.min(maxOutputSide, Math.max(maxEdgeW, maxEdgeH));
  let outW: number;
  let outH: number;
  if (recoveredRatio >= 1) {
    outW = Math.max(64, Math.round(targetLongest));
    outH = Math.max(64, Math.round(targetLongest / recoveredRatio));
  } else {
    outH = Math.max(64, Math.round(targetLongest));
    outW = Math.max(64, Math.round(targetLongest * recoveredRatio));
  }

  return {
    outW,
    outH,
    aspectRatio: outW / outH,
    usedProjectiveRecovery,
  };
}

function cubicCatmullRomWeights(t: number): [number, number, number, number] {
  const t2 = t * t;
  const t3 = t2 * t;
  return [
    -0.5 * t + t2 - 0.5 * t3,
    1 - 2.5 * t2 + 1.5 * t3,
    0.5 * t + 2 * t2 - 1.5 * t3,
    -0.5 * t2 + 0.5 * t3,
  ];
}

/**
 * Pure RGBA homography perspective rectification (WP-06):
 * - Preserves true document aspect ratio via Zhang-He (2007) projective recovery
 * - Uses clamped Catmull-Rom bicubic sampling for sharp small text/tables (<= 2.6MP)
 *   and fast bilinear sampling on ultra-high-resolution captures to keep Android RAM/CPU bounded
 * - Never artificially upscales resolution beyond native source edge pixel density
 */
export function warpPerspectiveRgba(
  srcData: Uint8ClampedArray,
  sw: number,
  sh: number,
  corners: CornerPoints,
  maxOutputSide = 2200
): {
  data: Uint8ClampedArray;
  width: number;
  height: number;
  aspectRatio: number;
  usedProjectiveRecovery: boolean;
  interpolation: 'bicubic' | 'bilinear';
} {
  const check = validateQuadCorners(corners);
  if (!check.valid) {
    throw new Error(check.reason || 'Koordinat sudut tidak valid untuk koreksi perspektif.');
  }

  const tl: [number, number] = [corners.topLeft.x * sw, corners.topLeft.y * sh];
  const tr: [number, number] = [corners.topRight.x * sw, corners.topRight.y * sh];
  const br: [number, number] = [corners.bottomRight.x * sw, corners.bottomRight.y * sh];
  const bl: [number, number] = [corners.bottomLeft.x * sw, corners.bottomLeft.y * sh];

  const dims = estimateRectifiedDimensions(corners, sw, sh, maxOutputSide);
  const { outW, outH } = dims;
  const dstData = new Uint8ClampedArray(outW * outH * 4);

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

  const maxSx = sw - 1.0001;
  const maxSy = sh - 1.0001;
  const useBicubic = outW * outH <= 2_600_000 && sw >= 8 && sh >= 8;

  if (useBicubic) {
    const swM1 = sw - 1;
    const shM1 = sh - 1;
    for (let y = 0; y < outH; y++) {
      const rowOffset = y * outW;
      for (let x = 0; x < outW; x++) {
        const denom = h6 * x + h7 * y + 1;
        const rawSx = (h0 * x + h1 * y + h2) / denom;
        const rawSy = (h3 * x + h4 * y + h5) / denom;

        const sx = rawSx < 0 ? 0 : rawSx > maxSx ? maxSx : rawSx;
        const sy = rawSy < 0 ? 0 : rawSy > maxSy ? maxSy : rawSy;

        const ix = sx | 0;
        const iy = sy | 0;
        const wx = cubicCatmullRomWeights(sx - ix);
        const wy = cubicCatmullRomWeights(sy - iy);

        let r = 0;
        let g = 0;
        let b = 0;
        for (let m = -1; m <= 2; m++) {
          const py = iy + m;
          const cy = py < 0 ? 0 : py > shM1 ? shM1 : py;
          const wyM = wy[m + 1];
          const srcRow = cy * sw;
          for (let n = -1; n <= 2; n++) {
            const px = ix + n;
            const cx = px < 0 ? 0 : px > swM1 ? swM1 : px;
            const w = wyM * wx[n + 1];
            const idx = (srcRow + cx) * 4;
            r += srcData[idx] * w;
            g += srcData[idx + 1] * w;
            b += srcData[idx + 2] * w;
          }
        }

        const dstIdx = (rowOffset + x) * 4;
        dstData[dstIdx] = r < 0 ? 0 : r > 255 ? 255 : Math.round(r);
        dstData[dstIdx + 1] = g < 0 ? 0 : g > 255 ? 255 : Math.round(g);
        dstData[dstIdx + 2] = b < 0 ? 0 : b > 255 ? 255 : Math.round(b);
        dstData[dstIdx + 3] = 255;
      }
    }
  } else {
    for (let y = 0; y < outH; y++) {
      for (let x = 0; x < outW; x++) {
        const denom = h6 * x + h7 * y + 1;
        const rawSx = (h0 * x + h1 * y + h2) / denom;
        const rawSy = (h3 * x + h4 * y + h5) / denom;

        // BORDER_REPLICATE clamping avoids thin artificial white halo seams at paper edges
        const sx = rawSx < 0 ? 0 : rawSx > maxSx ? maxSx : rawSx;
        const sy = rawSy < 0 ? 0 : rawSy > maxSy ? maxSy : rawSy;

        const dstIdx = (y * outW + x) * 4;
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
  }

  return {
    data: dstData,
    width: outW,
    height: outH,
    aspectRatio: dims.aspectRatio,
    usedProjectiveRecovery: dims.usedProjectiveRecovery,
    interpolation: useBicubic ? 'bicubic' : 'bilinear',
  };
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

  const { outW, outH } = estimateRectifiedDimensions(corners, sw, sh, maxOutputSide);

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
  const warped = warpPerspectiveRgba(srcData, sw, sh, corners, maxOutputSide);
  const dstImg = dstCtx.createImageData(warped.width, warped.height);
  dstImg.data.set(warped.data);
  dstCtx.putImageData(dstImg, 0, 0);
  return outCanvas;
}
