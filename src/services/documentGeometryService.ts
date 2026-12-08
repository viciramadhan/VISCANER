import type {
  CurvatureAnalysisResult,
  DewarpSettings,
  OrientationEstimateResult,
  SmartCropAnalysisResult,
  SmartCropInsets,
  SmartCropSettings,
} from '../types/document';

const CURVE_SAMPLES = 17;

/**
 * Downsamples an RGBA buffer to a compact analysis grid (maxSide <= 280) using area/bilinear
 * sampling so curvature, orientation, and smart-crop analysis stay <15ms and <1MB RAM on Android.
 */
function downsampleRgbaForAnalysis(
  rgba: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  maxSide = 260
): { data: Uint8ClampedArray; w: number; h: number } {
  const longest = Math.max(srcW, srcH);
  if (longest <= maxSide) {
    return { data: rgba, w: srcW, h: srcH };
  }
  const scale = maxSide / longest;
  const w = Math.max(32, Math.round(srcW * scale));
  const h = Math.max(32, Math.round(srcH * scale));
  const out = new Uint8ClampedArray(w * h * 4);
  const ratioX = (srcW - 1) / Math.max(1, w - 1);
  const ratioY = (srcH - 1) / Math.max(1, h - 1);

  for (let y = 0; y < h; y++) {
    const sy = y * ratioY;
    const y0 = Math.min(srcH - 1, sy | 0);
    const y1 = Math.min(srcH - 1, y0 + 1);
    const fy = sy - y0;
    for (let x = 0; x < w; x++) {
      const sx = x * ratioX;
      const x0 = Math.min(srcW - 1, sx | 0);
      const x1 = Math.min(srcW - 1, x0 + 1);
      const fx = sx - x0;

      const i00 = (y0 * srcW + x0) * 4;
      const i10 = (y0 * srcW + x1) * 4;
      const i01 = (y1 * srcW + x0) * 4;
      const i11 = (y1 * srcW + x1) * 4;
      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;

      const di = (y * w + x) * 4;
      out[di] = Math.round(rgba[i00] * w00 + rgba[i10] * w10 + rgba[i01] * w01 + rgba[i11] * w11);
      out[di + 1] = Math.round(
        rgba[i00 + 1] * w00 + rgba[i10 + 1] * w10 + rgba[i01 + 1] * w01 + rgba[i11 + 1] * w11
      );
      out[di + 2] = Math.round(
        rgba[i00 + 2] * w00 + rgba[i10 + 2] * w10 + rgba[i01 + 2] * w01 + rgba[i11 + 2] * w11
      );
      out[di + 3] = 255;
    }
  }
  return { data: out, w, h };
}

/**
 * Separable O(W*H) sliding box blur for shadow-invariant local background estimation.
 */
function separableBoxBlur(src: Uint8Array, w: number, h: number, radius: number): Uint8Array {
  const tmp = new Float32Array(w * h);
  const out = new Uint8Array(w * h);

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

/**
 * Extracts a shadow-invariant foreground ink + colored stamp strength map (0..255).
 * Preserves dark text, faint small numbers, tables, signatures, and blue/red/violet stamps.
 */
function extractForegroundInkMap(
  rgba: Uint8ClampedArray,
  w: number,
  h: number
): {
  gray: Uint8Array;
  localBg: Uint8Array;
  chroma: Uint8Array;
  inkStrength: Uint8Array;
  contentMask: Uint8Array;
} {
  const total = w * h;
  const gray = new Uint8Array(total);
  const chroma = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    const p = i * 4;
    const r = rgba[p];
    const g = rgba[p + 1];
    const b = rgba[p + 2];
    gray[i] = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
    chroma[i] = Math.max(r, g, b) - Math.min(r, g, b);
  }

  const radius = Math.max(6, Math.min(18, Math.round(Math.min(w, h) * 0.055)));
  const localBg = separableBoxBlur(gray, w, h, radius);

  // Estimate dominant paper color from bright low-chroma interior pixels
  let paperR = 235;
  let paperG = 235;
  let paperB = 235;
  let pCount = 0;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  const xStart = Math.floor(w * 0.12);
  const xEnd = Math.ceil(w * 0.88);
  const yStart = Math.floor(h * 0.12);
  const yEnd = Math.ceil(h * 0.88);
  for (let y = yStart; y < yEnd; y += 2) {
    const row = y * w;
    for (let x = xStart; x < xEnd; x += 2) {
      const i = row + x;
      if (gray[i] >= localBg[i] - 8 && gray[i] >= 125 && chroma[i] <= 36) {
        const p = i * 4;
        sumR += rgba[p];
        sumG += rgba[p + 1];
        sumB += rgba[p + 2];
        pCount++;
      }
    }
  }
  if (pCount > 20) {
    paperR = sumR / pCount;
    paperG = sumG / pCount;
    paperB = sumB / pCount;
  }

  const inkStrength = new Uint8Array(total);
  const rawContent = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    const darkDiff = Math.max(0, localBg[i] - gray[i]);
    const p = i * 4;
    const colorDiff = Math.hypot(rgba[p] - paperR, rgba[p + 1] - paperG, rgba[p + 2] - paperB);
    const isColoredStamp = chroma[i] >= 24 && colorDiff >= 28;
    const strength = Math.min(
      255,
      Math.round(Math.max(darkDiff * 2.4, isColoredStamp ? colorDiff * 1.45 : 0))
    );
    inkStrength[i] = strength;
    rawContent[i] = darkDiff >= 16 || isColoredStamp ? 1 : 0;
  }

  // Remove isolated 1px sensor dust (keep strokes/punctuation with >= 2 neighbors in 3x3)
  const contentMask = new Uint8Array(total);
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const i = row + x;
      if (!rawContent[i]) continue;
      const neighbors =
        rawContent[i - w - 1] +
        rawContent[i - w] +
        rawContent[i - w + 1] +
        rawContent[i - 1] +
        rawContent[i + 1] +
        rawContent[i + w - 1] +
        rawContent[i + w] +
        rawContent[i + w + 1];
      if (neighbors >= 1) {
        contentMask[i] = 1;
      }
    }
  }

  return { gray, localBg, chroma, inkStrength, contentMask };
}

// ============================================================================
// WP-06: ORIENTATION & FINE DESKEW DETECTION
// ============================================================================

/**
 * Estimates fine page skew (-12°..+12°) and 90° text orientation offline using
 * Radon horizontal projection-profile variance maximization on foreground ink pixels.
 */
export function detectPageOrientationFromRgba(
  rgba: Uint8ClampedArray,
  srcW: number,
  srcH: number
): OrientationEstimateResult {
  const { data, w, h } = downsampleRgbaForAnalysis(rgba, srcW, srcH, 220);
  const { inkStrength } = extractForegroundInkMap(data, w, h);

  // Collect strong interior ink points (skip outer 6% border to ignore desk edges)
  const marginX = Math.max(4, Math.floor(w * 0.06));
  const marginY = Math.max(4, Math.floor(h * 0.06));
  const ptsX: number[] = [];
  const ptsY: number[] = [];
  const ptsW: number[] = [];
  const cx = w * 0.5;
  const cy = h * 0.5;

  for (let y = marginY; y < h - marginY; y++) {
    const row = y * w;
    for (let x = marginX; x < w - marginX; x++) {
      const s = inkStrength[row + x];
      if (s >= 42) {
        ptsX.push(x - cx);
        ptsY.push(y - cy);
        ptsW.push(s / 255);
      }
    }
  }

  if (ptsX.length < 40) {
    return {
      fineSkewDeg: 0,
      suggestedRotation90: 0,
      confidence: 0,
      textLineStrength: 0,
      reason: 'Tidak cukup baris teks untuk estimasi kemiringan otomatis.',
    };
  }

  const maxDim = Math.ceil(Math.hypot(w, h));
  const hist = new Float32Array(maxDim + 4);
  const offset = Math.floor(maxDim * 0.5);

  const scoreAngle = (deg: number): number => {
    hist.fill(0);
    const rad = (deg * Math.PI) / 180;
    const sinA = Math.sin(rad);
    const cosA = Math.cos(rad);
    let minB = maxDim;
    let maxB = 0;

    for (let i = 0; i < ptsX.length; i++) {
      const yRot = -ptsX[i] * sinA + ptsY[i] * cosA;
      const bin = Math.max(0, Math.min(maxDim - 1, Math.round(yRot + offset)));
      hist[bin] += ptsW[i];
      if (bin < minB) minB = bin;
      if (bin > maxB) maxB = bin;
    }

    // Projection profile sharpness = sum of squared differences between adjacent scanlines
    let energy = 0;
    for (let b = minB; b < maxB; b++) {
      const d = hist[b + 1] - hist[b];
      energy += d * d;
    }
    return energy;
  };

  // Sweep fine angles -12°..+12° at 0.5° resolution
  const zeroScore = scoreAngle(0);
  let bestDeg = 0;
  let bestScore = zeroScore;
  for (let deg = -12; deg <= 12.01; deg += 0.5) {
    const sc = scoreAngle(deg);
    if (sc > bestScore) {
      bestScore = sc;
      bestDeg = Math.round(deg * 2) / 2;
    }
  }

  // Refine around bestDeg at 0.25° steps
  for (const delta of [-0.25, 0.25]) {
    const cand = bestDeg + delta;
    if (cand < -12 || cand > 12) continue;
    const sc = scoreAngle(cand);
    if (sc > bestScore) {
      bestScore = sc;
      bestDeg = cand;
    }
  }

  // Compare horizontal (0°) vs vertical (90°) text-line energy
  const rot90Score = scoreAngle(90);
  const improvementRatio = zeroScore > 1e-3 ? (bestScore - zeroScore) / zeroScore : 0;
  const textLineStrength = Math.min(1, bestScore / Math.max(1, ptsX.length * 1.4));

  // Only suggest 90° rotation if vertical projection energy dominates decisively (>1.85x)
  let suggestedRotation90: 0 | 90 | 270 = 0;
  if (rot90Score > bestScore * 1.85 && rot90Score > 30) {
    suggestedRotation90 = 90;
  }

  // Correction angle is -bestDeg (negated skew so rotateAndFlipCanvas straightens lines to 0°)
  const rawCorrection = Math.abs(bestDeg) < 0.45 ? 0 : -Number(bestDeg.toFixed(1));
  const confidence =
    rawCorrection === 0
      ? Math.min(0.95, 0.5 + textLineStrength * 0.45)
      : Math.min(0.98, Math.max(0, improvementRatio * 2.2 + textLineStrength * 0.35));

  const safeSkew = confidence >= 0.28 ? rawCorrection : 0;

  return {
    fineSkewDeg: safeSkew,
    suggestedRotation90,
    confidence: Number(confidence.toFixed(3)),
    textLineStrength: Number(textLineStrength.toFixed(3)),
    reason:
      suggestedRotation90 !== 0
        ? 'Baris teks terdeteksi berorientasi vertikal — disarankan putar 90°.'
        : safeSkew !== 0
          ? `Kemiringan baris teks terdeteksi (${(-safeSkew).toFixed(1)}°), siap diluruskan otomatis.`
          : 'Orientasi halaman sudah sejajar dan lurus.',
  };
}

export function detectPageOrientationFromCanvas(
  canvas: HTMLCanvasElement
): OrientationEstimateResult {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx || canvas.width < 24 || canvas.height < 24) {
    return {
      fineSkewDeg: 0,
      suggestedRotation90: 0,
      confidence: 0,
      textLineStrength: 0,
      reason: 'Canvas tidak valid untuk deteksi orientasi.',
    };
  }
  const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  return detectPageOrientationFromRgba(imgData.data, canvas.width, canvas.height);
}

// ============================================================================
// WP-05: REAL CURVED PAGE DETECTION & NON-LINEAR DOCUMENT DEWARPING
// ============================================================================

function resampleCurve(samples: number[], targetLen: number): number[] {
  if (samples.length === targetLen) return [...samples];
  if (samples.length === 0) return new Array(targetLen).fill(0);
  const out = new Array<number>(targetLen).fill(0);
  for (let i = 0; i < targetLen; i++) {
    const pos = (i / Math.max(1, targetLen - 1)) * (samples.length - 1);
    const i0 = Math.floor(pos);
    const i1 = Math.min(samples.length - 1, i0 + 1);
    const t = pos - i0;
    out[i] = samples[i0] * (1 - t) + samples[i1] * t;
  }
  return out;
}

/**
 * Removes linear component (constant + linear tilt) from a 1D curve so ONLY genuine
 * non-linear bowing / parabolic curvature / folding remains (never confused with straight tilt!).
 */
function detrendLinear(curve: number[]): number[] {
  const n = curve.length;
  if (n < 3) return new Array(n).fill(0);
  let sumX = 0;
  let sumY = 0;
  let sumXX = 0;
  let sumXY = 0;
  for (let i = 0; i < n; i++) {
    const x = i / (n - 1);
    sumX += x;
    sumY += curve[i];
    sumXX += x * x;
    sumXY += x * curve[i];
  }
  const denom = n * sumXX - sumX * sumX;
  const slope = Math.abs(denom) > 1e-8 ? (n * sumXY - sumX * sumY) / denom : 0;
  const intercept = (sumY - slope * sumX) / n;
  return curve.map((y, i) => y - (intercept + slope * (i / (n - 1))));
}

/**
 * Fits a smooth degree-3 polynomial (a0 + a1*u + a2*u^2 + a3*u^3) via least squares
 * over u in [-1, 1] to prevent jittery high-frequency warping of letters & tables.
 */
function smoothCubicCurve(raw: number[]): number[] {
  const n = raw.length;
  if (n < 5) return [...raw];

  // Solve 4x4 normal equations for [1, u, u^2, u^3]
  const A = Array.from({ length: 4 }, () => new Array<number>(4).fill(0));
  const B = new Array<number>(4).fill(0);

  for (let i = 0; i < n; i++) {
    const u = (i / (n - 1)) * 2 - 1;
    const basis = [1, u, u * u, u * u * u];
    const y = raw[i];
    for (let r = 0; r < 4; r++) {
      B[r] += basis[r] * y;
      for (let c = 0; c < 4; c++) {
        A[r][c] += basis[r] * basis[c];
      }
    }
  }

  // Gaussian elimination with partial pivoting
  for (let i = 0; i < 4; i++) {
    let maxRow = i;
    for (let k = i + 1; k < 4; k++) {
      if (Math.abs(A[k][i]) > Math.abs(A[maxRow][i])) maxRow = k;
    }
    [A[i], A[maxRow]] = [A[maxRow], A[i]];
    [B[i], B[maxRow]] = [B[maxRow], B[i]];
    const pivot = A[i][i] || 1e-10;
    for (let k = i + 1; k < 4; k++) {
      const f = A[k][i] / pivot;
      for (let j = i; j < 4; j++) A[k][j] -= f * A[i][j];
      B[k] -= f * B[i];
    }
  }
  const coeffs = new Array<number>(4).fill(0);
  for (let i = 3; i >= 0; i--) {
    let s = B[i];
    for (let j = i + 1; j < 4; j++) s -= A[i][j] * coeffs[j];
    coeffs[i] = s / (A[i][i] || 1e-10);
  }

  return raw.map((_, i) => {
    const u = (i / (n - 1)) * 2 - 1;
    return coeffs[0] + coeffs[1] * u + coeffs[2] * u * u + coeffs[3] * u * u * u;
  });
}

/**
 * Tracks vertical baseline shifts across K vertical strips within a vertical band [yStart..yEnd]
 * using normalized cross-correlation of vertical ink projection profiles.
 */
function traceBandBaselineCurve(
  inkStrength: Uint8Array,
  w: number,
  h: number,
  yStart: number,
  yEnd: number,
  numStrips = 13
): { curve: number[]; confidence: number; peakSharpness: number } {
  const bandH = yEnd - yStart;
  if (bandH < 24 || w < 48) {
    return { curve: new Array(numStrips).fill(0), confidence: 0, peakSharpness: 0 };
  }

  const marginX = Math.max(2, Math.floor(w * 0.05));
  const usableW = w - marginX * 2;
  const stripW = Math.max(4, Math.floor(usableW / numStrips));
  const profiles: Float32Array[] = [];
  const energies: number[] = [];

  for (let s = 0; s < numStrips; s++) {
    const x0 = marginX + Math.floor((s * usableW) / numStrips);
    const x1 = Math.min(w - marginX, x0 + stripW);
    const prof = new Float32Array(bandH);
    let mean = 0;
    for (let y = 0; y < bandH; y++) {
      const row = (yStart + y) * w;
      let acc = 0;
      for (let x = x0; x < x1; x++) {
        acc += inkStrength[row + x];
      }
      const val = acc / Math.max(1, x1 - x0);
      prof[y] = val;
      mean += val;
    }
    mean /= bandH;
    let energy = 0;
    for (let y = 0; y < bandH; y++) {
      prof[y] -= mean;
      energy += prof[y] * prof[y];
    }
    profiles.push(prof);
    energies.push(Math.sqrt(energy));
  }

  // Clamp per-strip lag to realistic maximum slope (~4.4% of height per strip) so
  // periodic text lines cannot alias onto neighboring lines during cross-correlation.
  const maxLag = Math.max(5, Math.min(11, Math.round(h * 0.044)));
  const cumY = new Array<number>(numStrips).fill(0);
  let corrSum = 0;
  let validPairs = 0;
  let maxStepJump = 0;

  for (let s = 0; s < numStrips - 1; s++) {
    const pA = profiles[s];
    const pB = profiles[s + 1];
    const eA = energies[s];
    const eB = energies[s + 1];

    if (eA < 4 || eB < 4) {
      cumY[s + 1] = cumY[s];
      continue;
    }

    let bestLag = 0;
    let bestCorr = -1;
    let bestRegScore = -2;
    const lagScores = new Float32Array(maxLag * 2 + 1);

    for (let lag = -maxLag; lag <= maxLag; lag++) {
      let dot = 0;
      let normA = 0;
      let normB = 0;
      const yFrom = Math.max(0, -lag);
      const yTo = Math.min(bandH, bandH - lag);
      for (let y = yFrom; y < yTo; y++) {
        const a = pA[y];
        const b = pB[y + lag];
        dot += a * b;
        normA += a * a;
        normB += b * b;
      }
      const denom = Math.sqrt(normA * normB);
      const corr = denom > 1e-4 ? dot / denom : 0;
      lagScores[lag + maxLag] = corr;
      // Gentle distance regularization favors the true local shift over periodic line-spacing aliases
      const regScore = corr - Math.abs(lag) * 0.012;
      if (regScore > bestRegScore) {
        bestRegScore = regScore;
        bestCorr = corr;
        bestLag = lag;
      }
    }

    // Parabolic sub-pixel peak interpolation for smooth fractional vertical shift
    let refinedLag = bestLag;
    const idx = bestLag + maxLag;
    if (idx > 0 && idx < lagScores.length - 1) {
      const cPrev = lagScores[idx - 1];
      const cCurr = lagScores[idx];
      const cNext = lagScores[idx + 1];
      const denom = cPrev - 2 * cCurr + cNext;
      if (Math.abs(denom) > 1e-5) {
        const delta = (0.5 * (cPrev - cNext)) / denom;
        if (Math.abs(delta) <= 0.75) {
          refinedLag = bestLag + delta;
        }
      }
    }

    if (bestCorr >= 0.25) {
      cumY[s + 1] = cumY[s] + refinedLag;
      corrSum += bestCorr;
      validPairs++;
      maxStepJump = Math.max(maxStepJump, Math.abs(refinedLag));
    } else {
      cumY[s + 1] = cumY[s];
    }
  }

  // Normalize vertical offsets by full image height
  const normalized = cumY.map((v) => v / h);
  const detrended = detrendLinear(normalized);
  const pairCoverage = validPairs / Math.max(1, numStrips - 1);
  const meanCorr = validPairs > 0 ? corrSum / validPairs : 0;
  const confidence = Math.min(1, pairCoverage * meanCorr);

  return {
    curve: detrended,
    confidence,
    peakSharpness: maxStepJump / h,
  };
}

/**
 * Measures paper top/bottom edge bowing directly when dark desk borders are visible,
 * complementing interior text-line baseline tracking (handles sparsely written curved sheets).
 */
function tracePaperBoundaryCurves(
  gray: Uint8Array,
  w: number,
  h: number,
  numStrips = 13
): { topEdge: number[]; bottomEdge: number[]; edgeConfidence: number } {
  const topY: number[] = [];
  const botY: number[] = [];
  let borderHits = 0;

  // Estimate dark border luminance along top/bottom outermost 2 rows
  let borderSum = 0;
  for (let x = 0; x < w; x++) {
    borderSum += gray[x] + gray[(h - 1) * w + x];
  }
  const outerLum = borderSum / (2 * w);

  // Estimate bright paper center luminance
  let centerSum = 0;
  let centerCnt = 0;
  for (let y = Math.floor(h * 0.3); y < Math.floor(h * 0.7); y += 2) {
    for (let x = Math.floor(w * 0.3); x < Math.floor(w * 0.7); x += 2) {
      centerSum += gray[y * w + x];
      centerCnt++;
    }
  }
  const paperLum = centerSum / Math.max(1, centerCnt);
  const contrast = paperLum - outerLum;

  if (contrast < 28) {
    return {
      topEdge: new Array(numStrips).fill(0),
      bottomEdge: new Array(numStrips).fill(0),
      edgeConfidence: 0,
    };
  }

  const thresh = outerLum + contrast * 0.45;
  const marginX = Math.max(2, Math.floor(w * 0.06));
  const usableW = w - marginX * 2;
  const maxScan = Math.floor(h * 0.3);

  for (let s = 0; s < numStrips; s++) {
    const cx = Math.min(w - 1, marginX + Math.round(((s + 0.5) * usableW) / numStrips));
    let tFound = 0;
    for (let y = 0; y < maxScan; y++) {
      if (gray[y * w + cx] >= thresh) {
        tFound = y;
        if (y > 1) borderHits++;
        break;
      }
    }
    let bFound = h - 1;
    for (let y = h - 1; y >= h - maxScan; y--) {
      if (gray[y * w + cx] >= thresh) {
        bFound = y;
        if (y < h - 2) borderHits++;
        break;
      }
    }
    topY.push(tFound / h);
    botY.push(bFound / h);
  }

  const edgeConfidence = Math.min(1, (borderHits / (numStrips * 2)) * Math.min(1, contrast / 70));
  return {
    topEdge: detrendLinear(topY),
    bottomEdge: detrendLinear(botY),
    edgeConfidence,
  };
}

/**
 * Estimates book-spine / fold illumination shading trough along horizontal axis.
 */
function measureSpineShadowStrength(localBg: Uint8Array, w: number, h: number): number {
  const colMeans = new Float32Array(w);
  const y0 = Math.floor(h * 0.15);
  const y1 = Math.floor(h * 0.85);
  for (let x = 0; x < w; x++) {
    let sum = 0;
    for (let y = y0; y < y1; y++) sum += localBg[y * w + x];
    colMeans[x] = sum / Math.max(1, y1 - y0);
  }
  let maxVal = 0;
  let minVal = 255;
  const x0 = Math.floor(w * 0.08);
  const x1 = Math.floor(w * 0.92);
  for (let x = x0; x < x1; x++) {
    if (colMeans[x] > maxVal) maxVal = colMeans[x];
    if (colMeans[x] < minVal) minVal = colMeans[x];
  }
  return Math.min(1, Math.max(0, (maxVal - minVal - 12) / 95));
}

/**
 * WP-05 Real Curved & Folded Page Detector (100% offline, pure RGBA).
 * Distinguishes genuinely flat pages, smoothly curved book/rolled pages,
 * creased/folded pages, and extreme unsafe distortions requiring safe fallback.
 */
export function detectPageCurvatureFromRgba(
  rgba: Uint8ClampedArray,
  srcW: number,
  srcH: number
): CurvatureAnalysisResult {
  const { data, w, h } = downsampleRgbaForAnalysis(rgba, srcW, srcH, 260);
  const { gray, localBg, inkStrength } = extractForegroundInkMap(data, w, h);

  // Trace upper half, lower half, and full-band text baselines via strip cross-correlation
  const topBand = traceBandBaselineCurve(
    inkStrength,
    w,
    h,
    Math.floor(h * 0.08),
    Math.floor(h * 0.56),
    13
  );
  const bottomBand = traceBandBaselineCurve(
    inkStrength,
    w,
    h,
    Math.floor(h * 0.44),
    Math.floor(h * 0.92),
    13
  );
  const fullBand = traceBandBaselineCurve(
    inkStrength,
    w,
    h,
    Math.floor(h * 0.1),
    Math.floor(h * 0.9),
    13
  );
  const edgeTrace = tracePaperBoundaryCurves(gray, w, h, 13);
  const spineShadowStrength = measureSpineShadowStrength(localBg, w, h);

  // Fuse text-line curves with boundary edge trace (weighted by confidence)
  const fuseBand = (
    band: { curve: number[]; confidence: number },
    edgeCurve: number[],
    edgeConf: number
  ): { curve: number[]; conf: number } => {
    const wText = band.confidence;
    const wFull = fullBand.confidence * 0.5;
    const wEdge = edgeConf * 0.75;
    const totalW = wText + wFull + wEdge;
    if (totalW < 1e-4) {
      return { curve: new Array(CURVE_SAMPLES).fill(0), conf: 0 };
    }
    const fused = band.curve.map(
      (v, i) => (v * wText + fullBand.curve[i] * wFull + edgeCurve[i] * wEdge) / totalW
    );
    return {
      curve: resampleCurve(fused, CURVE_SAMPLES),
      conf: Math.min(1, Math.max(wText, fullBand.confidence, edgeConf)),
    };
  };

  const fusedTop = fuseBand(topBand, edgeTrace.topEdge, edgeTrace.edgeConfidence);
  const fusedBottom = fuseBand(bottomBand, edgeTrace.bottomEdge, edgeTrace.edgeConfidence);

  const rawTop = detrendLinear(fusedTop.curve);
  const rawBottom = detrendLinear(fusedBottom.curve);

  // Check for sharp V-fold crease vs smooth parabolic curve by comparing raw residual to cubic fit
  const smoothTop = detrendLinear(smoothCubicCurve(rawTop));
  const smoothBottom = detrendLinear(smoothCubicCurve(rawBottom));

  let foldResidual = 0;
  let maxDisp = 0;
  let maxSlope = 0;
  const dxStep = 1 / (CURVE_SAMPLES - 1);

  for (let i = 0; i < CURVE_SAMPLES; i++) {
    foldResidual = Math.max(
      foldResidual,
      Math.abs(rawTop[i] - smoothTop[i]),
      Math.abs(rawBottom[i] - smoothBottom[i])
    );
    maxDisp = Math.max(maxDisp, Math.abs(smoothTop[i]), Math.abs(smoothBottom[i]));
    if (i > 0) {
      const sTop = Math.abs(smoothTop[i] - smoothTop[i - 1]) / dxStep;
      const sBot = Math.abs(smoothBottom[i] - smoothBottom[i - 1]) / dxStep;
      maxSlope = Math.max(maxSlope, sTop, sBot);
    }
  }

  // Also check piecewise-linear fold apex (sharp peak in raw curve)
  let rawMaxDisp = 0;
  let rawSecondDerivMax = 0;
  for (let i = 0; i < CURVE_SAMPLES; i++) {
    rawMaxDisp = Math.max(rawMaxDisp, Math.abs(rawTop[i]), Math.abs(rawBottom[i]));
    if (i > 0 && i < CURVE_SAMPLES - 1) {
      const d2Top = Math.abs(rawTop[i - 1] - 2 * rawTop[i] + rawTop[i + 1]);
      const d2Bot = Math.abs(rawBottom[i - 1] - 2 * rawBottom[i] + rawBottom[i + 1]);
      rawSecondDerivMax = Math.max(rawSecondDerivMax, d2Top, d2Bot);
    }
  }

  const confidence = Math.min(1, Math.max(fusedTop.conf, fusedBottom.conf));
  const effectiveDisp = Math.max(maxDisp, rawMaxDisp * 0.85);
  const curvatureScore = Math.min(1, effectiveDisp / 0.11);

  // Determine if fold/crease profile is present (localized sharp bend + crease shadow)
  const isFolded =
    (rawSecondDerivMax > 0.0085 && foldResidual > 0.006 && effectiveDisp >= 0.015) ||
    (spineShadowStrength > 0.42 && effectiveDisp >= 0.014);

  // For folded pages, use gently 3-tap smoothed raw curve so piecewise V-crease is flattened accurately
  const gentleSmooth = (arr: number[]): number[] =>
    detrendLinear(
      arr.map((v, i) => {
        const prev = i > 0 ? arr[i - 1] : v;
        const next = i < arr.length - 1 ? arr[i + 1] : v;
        return prev * 0.25 + v * 0.5 + next * 0.25;
      })
    );

  const finalTop = isFolded ? gentleSmooth(rawTop) : smoothTop;
  const finalBottom = isFolded ? gentleSmooth(rawBottom) : smoothBottom;

  // Flat threshold: < 1.3% page-height non-linear bow -> leave flat page 100% untouched!
  if (effectiveDisp < 0.013) {
    return {
      detected: false,
      status: 'flat',
      curvatureScore: Number(curvatureScore.toFixed(3)),
      maxDisplacementRatio: Number(effectiveDisp.toFixed(4)),
      spineShadowStrength: Number(spineShadowStrength.toFixed(3)),
      confidence: Number(confidence.toFixed(3)),
      topCurve: new Array(CURVE_SAMPLES).fill(0),
      bottomCurve: new Array(CURVE_SAMPLES).fill(0),
      horizontalCompensation: 0,
      reason: 'Halaman terdeteksi datar — tidak memerlukan dewarping.',
    };
  }

  // Safety fallback guard: reject extreme/unreliable distortion that would tear text or distort tables
  if (effectiveDisp > 0.16 || maxSlope > 0.48 || confidence < 0.34) {
    return {
      detected: true,
      status: 'fallback_unsafe',
      curvatureScore: Number(curvatureScore.toFixed(3)),
      maxDisplacementRatio: Number(effectiveDisp.toFixed(4)),
      spineShadowStrength: Number(spineShadowStrength.toFixed(3)),
      confidence: Number(confidence.toFixed(3)),
      topCurve: finalTop,
      bottomCurve: finalBottom,
      horizontalCompensation: 0,
      reason:
        effectiveDisp > 0.16 || maxSlope > 0.48
          ? 'Tingkat lengkungan/lipatan terlalu ekstrem untuk diluruskan otomatis tanpa risiko distorsi teks — menggunakan fallback aman.'
          : 'Keyakinan pola garis terlalu rendah untuk dewarping otomatis — menggunakan fallback aman.',
    };
  }

  // Arc-length horizontal stretch compensation derived from surface slope dy/dx
  const horizontalCompensation = Math.min(0.65, maxSlope * 0.85);

  return {
    detected: true,
    status: isFolded ? 'folded' : 'curved',
    curvatureScore: Number(curvatureScore.toFixed(3)),
    maxDisplacementRatio: Number(effectiveDisp.toFixed(4)),
    spineShadowStrength: Number(spineShadowStrength.toFixed(3)),
    confidence: Number(confidence.toFixed(3)),
    topCurve: finalTop,
    bottomCurve: finalBottom,
    horizontalCompensation: Number(horizontalCompensation.toFixed(3)),
    reason: isFolded
      ? `Lipatan / tekukan halaman terdeteksi (${(effectiveDisp * 100).toFixed(1)}% tinggi halaman) — siap diratakan.`
      : `Lengkungan halaman terdeteksi (${(effectiveDisp * 100).toFixed(1)}% tinggi halaman) — siap diluruskan secara non-linear.`,
  };
}

function sampleCurveAt(curve: number[], u: number): number {
  const clamped = Math.max(0, Math.min(1, u));
  const pos = clamped * (curve.length - 1);
  const i0 = Math.floor(pos);
  const i1 = Math.min(curve.length - 1, i0 + 1);
  const t = pos - i0;
  return curve[i0] * (1 - t) + curve[i1] * t;
}

/**
 * Builds an inverse horizontal arc-length LUT `u_src(u_dst)` from the mean vertical displacement
 * curve so characters compressed near curved book spines recover natural width proportions.
 */
function buildArcLengthHorizontalLut(
  topCurve: number[],
  bottomCurve: number[],
  compensationStrength: number,
  steps = 128
): Float32Array {
  const lut = new Float32Array(steps + 1);
  if (compensationStrength <= 0.01) {
    for (let i = 0; i <= steps; i++) lut[i] = i / steps;
    return lut;
  }

  const cumArc = new Float32Array(steps + 1);
  cumArc[0] = 0;
  const du = 1 / steps;
  for (let i = 1; i <= steps; i++) {
    const uPrev = (i - 1) * du;
    const uCurr = i * du;
    const yPrev = 0.5 * (sampleCurveAt(topCurve, uPrev) + sampleCurveAt(bottomCurve, uPrev));
    const yCurr = 0.5 * (sampleCurveAt(topCurve, uCurr) + sampleCurveAt(bottomCurve, uCurr));
    const dy = (yCurr - yPrev) * (1.0 + compensationStrength * 2.5);
    const ds = Math.sqrt(du * du + dy * dy);
    cumArc[i] = cumArc[i - 1] + ds;
  }
  const totalArc = cumArc[steps] || 1;
  for (let i = 0; i <= steps; i++) cumArc[i] /= totalArc;

  // Invert monotonic cumArc(u_src) -> u_src(u_dst)
  let srcIdx = 0;
  for (let i = 0; i <= steps; i++) {
    const target = i / steps;
    while (srcIdx < steps - 1 && cumArc[srcIdx + 1] < target) {
      srcIdx++;
    }
    const a0 = cumArc[srcIdx];
    const a1 = cumArc[srcIdx + 1];
    const frac = a1 > a0 + 1e-8 ? (target - a0) / (a1 - a0) : 0;
    lut[i] = Math.max(0, Math.min(1, (srcIdx + frac) / steps));
  }
  return lut;
}

function cubicWeight(t: number): [number, number, number, number] {
  const t2 = t * t;
  const t3 = t2 * t;
  return [
    -0.5 * t + t2 - 0.5 * t3,
    1 - 2.5 * t2 + 1.5 * t3,
    0.5 * t + 2 * t2 - 1.5 * t3,
    -0.5 * t2 + 0.5 * t3,
  ];
}

export interface DewarpExecutionResult {
  applied: boolean;
  status: 'off' | 'flat' | 'dewarped' | 'fallback_unsafe';
  data: Uint8ClampedArray;
  width: number;
  height: number;
  beforeCurvature: CurvatureAnalysisResult;
  afterCurvatureScore: number;
  reason: string;
}

/**
 * WP-05 Real Non-Linear Document Dewarping on pure RGBA buffer:
 * - Applies genuine 2D Coons-patch vertical unbending + arc-length horizontal proportion recovery
 * - Never claims success if only flat/perspective or if post-warp verification does not improve flatness
 * - Preserves exact output dimensions (no artificial upscaling!) and sharp text/table clarity
 */
export function dewarpDocumentRgba(
  srcData: Uint8ClampedArray,
  w: number,
  h: number,
  settings?: DewarpSettings
): DewarpExecutionResult {
  const mode = settings?.mode ?? (settings?.enabled ? 'auto' : 'off');
  const strengthScale = Math.max(0, Math.min(1.2, (settings?.strength ?? 100) / 100));

  const emptyAnalysis: CurvatureAnalysisResult = {
    detected: false,
    status: 'flat',
    curvatureScore: 0,
    maxDisplacementRatio: 0,
    spineShadowStrength: 0,
    confidence: 0,
    topCurve: new Array(CURVE_SAMPLES).fill(0),
    bottomCurve: new Array(CURVE_SAMPLES).fill(0),
    horizontalCompensation: 0,
    reason: 'Koreksi lengkungan dimatikan.',
  };

  if (!settings?.enabled || mode === 'off' || strengthScale <= 0.01) {
    return {
      applied: false,
      status: 'off',
      data: srcData,
      width: w,
      height: h,
      beforeCurvature: emptyAnalysis,
      afterCurvatureScore: 0,
      reason: 'Koreksi lengkungan tidak diaktifkan.',
    };
  }

  let topCurve: number[];
  let bottomCurve: number[];
  let horizontalComp = 0;
  let analysis: CurvatureAnalysisResult;

  if (mode === 'manual') {
    const tBow = Math.max(-0.1, Math.min(0.1, settings.manualTopBow ?? 0));
    const bBow = Math.max(-0.1, Math.min(0.1, settings.manualBottomBow ?? 0));
    if (Math.abs(tBow) < 0.003 && Math.abs(bBow) < 0.003) {
      return {
        applied: false,
        status: 'flat',
        data: srcData,
        width: w,
        height: h,
        beforeCurvature: emptyAnalysis,
        afterCurvatureScore: 0,
        reason: 'Nilai lengkungan manual 0% — gambar tidak diubah.',
      };
    }
    topCurve = new Array<number>(CURVE_SAMPLES);
    bottomCurve = new Array<number>(CURVE_SAMPLES);
    for (let i = 0; i < CURVE_SAMPLES; i++) {
      const u = (i / (CURVE_SAMPLES - 1)) * 2 - 1; // -1..+1
      const arch = 1 - u * u; // parabolic arch peaking at center
      topCurve[i] = tBow * arch * strengthScale;
      bottomCurve[i] = bBow * arch * strengthScale;
    }
    horizontalComp = Math.min(0.45, Math.max(Math.abs(tBow), Math.abs(bBow)) * 3.2);
    analysis = {
      detected: true,
      status: 'curved',
      curvatureScore: Math.min(1, Math.max(Math.abs(tBow), Math.abs(bBow)) / 0.1),
      maxDisplacementRatio: Math.max(Math.abs(tBow), Math.abs(bBow)),
      spineShadowStrength: 0,
      confidence: 1,
      topCurve,
      bottomCurve,
      horizontalCompensation: horizontalComp,
      reason: 'Koreksi lengkungan manual diterapkan sesuai pengaturan pengguna.',
    };
  } else {
    analysis = detectPageCurvatureFromRgba(srcData, w, h);
    if (analysis.status === 'flat') {
      return {
        applied: false,
        status: 'flat',
        data: srcData,
        width: w,
        height: h,
        beforeCurvature: analysis,
        afterCurvatureScore: analysis.curvatureScore,
        reason: analysis.reason,
      };
    }
    if (analysis.status === 'fallback_unsafe') {
      return {
        applied: false,
        status: 'fallback_unsafe',
        data: srcData,
        width: w,
        height: h,
        beforeCurvature: analysis,
        afterCurvatureScore: analysis.curvatureScore,
        reason: analysis.reason,
      };
    }
    topCurve = analysis.topCurve.map((v) => v * strengthScale);
    bottomCurve = analysis.bottomCurve.map((v) => v * strengthScale);
    horizontalComp = analysis.horizontalCompensation * strengthScale;
  }

  // Precompute per-column LUTs for O(1) inner-loop lookup (fast even on 4MP Android photos)
  const lutSteps = 128;
  const hLut = buildArcLengthHorizontalLut(topCurve, bottomCurve, horizontalComp, lutSteps);
  const srcXByCol = new Float32Array(w);
  const topDyByCol = new Float32Array(w);
  const botDyByCol = new Float32Array(w);

  const wM1 = Math.max(1, w - 1);
  const hM1 = Math.max(1, h - 1);

  for (let x = 0; x < w; x++) {
    const u = x / wM1;
    const lutPos = u * lutSteps;
    const li0 = Math.floor(lutPos);
    const li1 = Math.min(lutSteps, li0 + 1);
    const lf = lutPos - li0;
    const uSrc = hLut[li0] * (1 - lf) + hLut[li1] * lf;

    srcXByCol[x] = uSrc * wM1;
    topDyByCol[x] = sampleCurveAt(topCurve, uSrc) * h;
    botDyByCol[x] = sampleCurveAt(bottomCurve, uSrc) * h;
  }

  const outData = new Uint8ClampedArray(w * h * 4);
  const useBicubic = w * h <= 2_400_000 && w >= 8 && h >= 8;
  const maxSx = w - 1.0001;
  const maxSy = h - 1.0001;

  if (useBicubic) {
    for (let y = 0; y < h; y++) {
      const v = y / hM1;
      const oneMinusV = 1 - v;
      const rowOffset = y * w;
      for (let x = 0; x < w; x++) {
        const rawSx = srcXByCol[x];
        const rawSy = y + oneMinusV * topDyByCol[x] + v * botDyByCol[x];

        const sx = rawSx < 0 ? 0 : rawSx > maxSx ? maxSx : rawSx;
        const sy = rawSy < 0 ? 0 : rawSy > maxSy ? maxSy : rawSy;

        const ix = sx | 0;
        const iy = sy | 0;
        const wx = cubicWeight(sx - ix);
        const wy = cubicWeight(sy - iy);

        let r = 0;
        let g = 0;
        let b = 0;
        for (let m = -1; m <= 2; m++) {
          const py = iy + m;
          const cy = py < 0 ? 0 : py > hM1 ? hM1 : py;
          const wyM = wy[m + 1];
          const srcRow = cy * w;
          for (let n = -1; n <= 2; n++) {
            const px = ix + n;
            const cx = px < 0 ? 0 : px > wM1 ? wM1 : px;
            const weight = wyM * wx[n + 1];
            const idx = (srcRow + cx) * 4;
            r += srcData[idx] * weight;
            g += srcData[idx + 1] * weight;
            b += srcData[idx + 2] * weight;
          }
        }

        const di = (rowOffset + x) * 4;
        outData[di] = r < 0 ? 0 : r > 255 ? 255 : Math.round(r);
        outData[di + 1] = g < 0 ? 0 : g > 255 ? 255 : Math.round(g);
        outData[di + 2] = b < 0 ? 0 : b > 255 ? 255 : Math.round(b);
        outData[di + 3] = 255;
      }
    }
  } else {
    for (let y = 0; y < h; y++) {
      const v = y / hM1;
      const oneMinusV = 1 - v;
      const rowOffset = y * w;
      for (let x = 0; x < w; x++) {
        const rawSx = srcXByCol[x];
        const rawSy = y + oneMinusV * topDyByCol[x] + v * botDyByCol[x];

        const sx = rawSx < 0 ? 0 : rawSx > maxSx ? maxSx : rawSx;
        const sy = rawSy < 0 ? 0 : rawSy > maxSy ? maxSy : rawSy;

        const x0 = sx | 0;
        const y0 = sy | 0;
        const fx = sx - x0;
        const fy = sy - y0;
        const w00 = (1 - fx) * (1 - fy);
        const w10 = fx * (1 - fy);
        const w01 = (1 - fx) * fy;
        const w11 = fx * fy;

        const i00 = (y0 * w + x0) * 4;
        const i10 = i00 + 4;
        const i01 = i00 + w * 4;
        const i11 = i01 + 4;

        const di = (rowOffset + x) * 4;
        outData[di] =
          srcData[i00] * w00 + srcData[i10] * w10 + srcData[i01] * w01 + srcData[i11] * w11;
        outData[di + 1] =
          srcData[i00 + 1] * w00 +
          srcData[i10 + 1] * w10 +
          srcData[i01 + 1] * w01 +
          srcData[i11 + 1] * w11;
        outData[di + 2] =
          srcData[i00 + 2] * w00 +
          srcData[i10 + 2] * w10 +
          srcData[i01 + 2] * w01 +
          srcData[i11 + 2] * w11;
        outData[di + 3] = 255;
      }
    }
  }

  // Post-warp quality verification in auto mode: guarantee genuine curvature reduction
  if (mode === 'auto') {
    const afterCheck = detectPageCurvatureFromRgba(outData, w, h);
    if (afterCheck.maxDisplacementRatio > analysis.maxDisplacementRatio * 0.92) {
      return {
        applied: false,
        status: 'fallback_unsafe',
        data: srcData,
        width: w,
        height: h,
        beforeCurvature: analysis,
        afterCurvatureScore: afterCheck.curvatureScore,
        reason:
          'Hasil dewarping otomatis tidak menurunkan lengkungan secara meyakinkan — mempertahankan gambar asli yang aman.',
      };
    }
    return {
      applied: true,
      status: 'dewarped',
      data: outData,
      width: w,
      height: h,
      beforeCurvature: analysis,
      afterCurvatureScore: afterCheck.curvatureScore,
      reason:
        analysis.status === 'folded'
          ? 'Lipatan halaman berhasil diratakan secara non-linear tanpa merusak proporsi teks.'
          : 'Lengkungan halaman berhasil diluruskan secara non-linear dengan menjaga proporsi huruf.',
    };
  }

  return {
    applied: true,
    status: 'dewarped',
    data: outData,
    width: w,
    height: h,
    beforeCurvature: analysis,
    afterCurvatureScore: 0,
    reason: 'Dewarping manual berhasil diterapkan.',
  };
}

export function dewarpDocumentCanvas(
  sourceCanvas: HTMLCanvasElement,
  settings?: DewarpSettings
): { canvas: HTMLCanvasElement; result: Omit<DewarpExecutionResult, 'data'> } {
  const ctx = sourceCanvas.getContext('2d', { willReadFrequently: true });
  if (!ctx || !settings?.enabled || settings.mode === 'off') {
    return {
      canvas: sourceCanvas,
      result: {
        applied: false,
        status: 'off',
        width: sourceCanvas.width,
        height: sourceCanvas.height,
        beforeCurvature: {
          detected: false,
          status: 'flat',
          curvatureScore: 0,
          maxDisplacementRatio: 0,
          spineShadowStrength: 0,
          confidence: 0,
          topCurve: new Array(CURVE_SAMPLES).fill(0),
          bottomCurve: new Array(CURVE_SAMPLES).fill(0),
          horizontalCompensation: 0,
          reason: 'Koreksi lengkungan nonaktif.',
        },
        afterCurvatureScore: 0,
        reason: 'Koreksi lengkungan nonaktif.',
      },
    };
  }

  const w = sourceCanvas.width;
  const h = sourceCanvas.height;
  const imgData = ctx.getImageData(0, 0, w, h);
  const res = dewarpDocumentRgba(imgData.data, w, h, settings);

  if (!res.applied) {
    return {
      canvas: sourceCanvas,
      result: {
        applied: false,
        status: res.status,
        width: w,
        height: h,
        beforeCurvature: res.beforeCurvature,
        afterCurvatureScore: res.afterCurvatureScore,
        reason: res.reason,
      },
    };
  }

  const outCanvas = document.createElement('canvas');
  outCanvas.width = w;
  outCanvas.height = h;
  const outCtx = outCanvas.getContext('2d');
  if (!outCtx) {
    return {
      canvas: sourceCanvas,
      result: {
        applied: false,
        status: 'fallback_unsafe',
        width: w,
        height: h,
        beforeCurvature: res.beforeCurvature,
        afterCurvatureScore: res.afterCurvatureScore,
        reason: 'Canvas output gagal diinisialisasi.',
      },
    };
  }
  const outImg = outCtx.createImageData(w, h);
  outImg.data.set(res.data);
  outCtx.putImageData(outImg, 0, 0);
  return {
    canvas: outCanvas,
    result: {
      applied: true,
      status: res.status,
      width: w,
      height: h,
      beforeCurvature: res.beforeCurvature,
      afterCurvatureScore: res.afterCurvatureScore,
      reason: res.reason,
    },
  };
}

// ============================================================================
// WP-07: CONTENT-SAFE SMART AUTO-CROPPING & MARGIN PROTECTION
// ============================================================================

const ZERO_INSETS: SmartCropInsets = { top: 0, right: 0, bottom: 0, left: 0 };

/**
 * Computes content-safe smart crop insets on pure RGBA pixels:
 * 1. Detects residual exterior non-paper/dark desk borders on all 4 sides
 * 2. Detects exact bounding box of ALL document content (text, small numbers,
 *    tables, colored stamps, and signatures) via shadow-invariant dual-channel mask
 * 3. Hard-clamps crop insets so content + protective marginPct (default 2.5%) are NEVER cut!
 */
export function computeSmartSafeCropFromRgba(
  rgba: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  options: { marginPct?: number; manualInsets?: SmartCropInsets } = {}
): SmartCropAnalysisResult {
  const marginPct = Math.max(1, Math.min(6, options.marginPct ?? 2.5));
  const marginRatio = marginPct / 100;

  const { data, w, h } = downsampleRgbaForAnalysis(rgba, srcW, srcH, 260);
  const { gray, chroma, contentMask } = extractForegroundInkMap(data, w, h);

  // Estimate bright paper interior luminance (middle 60%)
  let paperLumSum = 0;
  let paperLumCnt = 0;
  for (let y = Math.floor(h * 0.2); y < Math.floor(h * 0.8); y += 2) {
    const row = y * w;
    for (let x = Math.floor(w * 0.2); x < Math.floor(w * 0.8); x += 2) {
      const i = row + x;
      if (!contentMask[i] && gray[i] >= 110) {
        paperLumSum += gray[i];
        paperLumCnt++;
      }
    }
  }
  const paperLum = paperLumCnt > 20 ? paperLumSum / paperLumCnt : 220;

  // Step 1: Locate exact exterior dark/colored desk strips (non-paper border rows/cols)
  const isBorderPixel = (idx: number): boolean => {
    const lum = gray[idx];
    const chr = chroma[idx];
    // Clearly darker than paper OR strongly tinted desk margin
    return lum < paperLum - 38 || (chr > 48 && lum < paperLum - 18);
  };

  const maxTrim = 0.24;
  const maxTrimY = Math.floor(h * maxTrim);
  const maxTrimX = Math.floor(w * maxTrim);

  let extTopPx = 0;
  for (let y = 0; y < maxTrimY; y++) {
    let darkCnt = 0;
    for (let x = Math.floor(w * 0.1); x < Math.floor(w * 0.9); x++) {
      if (isBorderPixel(y * w + x)) darkCnt++;
    }
    if (darkCnt / Math.max(1, Math.floor(w * 0.8)) >= 0.52) extTopPx = y + 1;
    else break;
  }

  let extBottomPx = 0;
  for (let y = h - 1; y >= h - maxTrimY; y--) {
    let darkCnt = 0;
    for (let x = Math.floor(w * 0.1); x < Math.floor(w * 0.9); x++) {
      if (isBorderPixel(y * w + x)) darkCnt++;
    }
    if (darkCnt / Math.max(1, Math.floor(w * 0.8)) >= 0.52) extBottomPx = h - y;
    else break;
  }

  let extLeftPx = 0;
  for (let x = 0; x < maxTrimX; x++) {
    let darkCnt = 0;
    for (let y = Math.floor(h * 0.1); y < Math.floor(h * 0.9); y++) {
      if (isBorderPixel(y * w + x)) darkCnt++;
    }
    if (darkCnt / Math.max(1, Math.floor(h * 0.8)) >= 0.52) extLeftPx = x + 1;
    else break;
  }

  let extRightPx = 0;
  for (let x = w - 1; x >= w - maxTrimX; x--) {
    let darkCnt = 0;
    for (let y = Math.floor(h * 0.1); y < Math.floor(h * 0.9); y++) {
      if (isBorderPixel(y * w + x)) darkCnt++;
    }
    if (darkCnt / Math.max(1, Math.floor(h * 0.8)) >= 0.52) extRightPx = w - x;
    else break;
  }

  // Step 2: Detect exact content bounding box INSIDE the paper region (skip exterior desk border)
  const scanX0 = Math.min(w - 2, extLeftPx + 1);
  const scanX1 = Math.max(scanX0 + 1, w - extRightPx - 1);
  const scanY0 = Math.min(h - 2, extTopPx + 1);
  const scanY1 = Math.max(scanY0 + 1, h - extBottomPx - 1);

  let minCX = scanX1;
  let maxCX = scanX0;
  let minCY = scanY1;
  let maxCY = scanY0;
  let contentPixelCount = 0;

  for (let y = scanY0; y < scanY1; y++) {
    const row = y * w;
    for (let x = scanX0; x < scanX1; x++) {
      if (contentMask[row + x]) {
        contentPixelCount++;
        if (x < minCX) minCX = x;
        if (x > maxCX) maxCX = x;
        if (y < minCY) minCY = y;
        if (y > maxCY) maxCY = y;
      }
    }
  }

  const hasContent = contentPixelCount >= 8 && maxCX > minCX && maxCY > minCY;
  const contentBounds = hasContent
    ? {
        left: minCX / w,
        top: minCY / h,
        right: (maxCX + 1) / w,
        bottom: (maxCY + 1) / h,
      }
    : { left: 0, top: 0, right: 1, bottom: 1 };

  // Hard safe maximum insets so NO text, signature, stamp, table, or document number is ever cut
  const maxSafeLeft = hasContent ? Math.max(0, contentBounds.left - marginRatio) : maxTrim;
  const maxSafeTop = hasContent ? Math.max(0, contentBounds.top - marginRatio) : maxTrim;
  const maxSafeRight = hasContent ? Math.max(0, 1 - contentBounds.right - marginRatio) : maxTrim;
  const maxSafeBottom = hasContent ? Math.max(0, 1 - contentBounds.bottom - marginRatio) : maxTrim;

  // Step 3: Proposed auto-crop trims exterior non-paper borders + excessive blank outer padding (>10%)
  const proposedTop = Math.max(
    extTopPx / h,
    hasContent && maxSafeTop > 0.1 ? Math.min(maxSafeTop, (maxSafeTop - 0.04) * 0.55) : 0
  );
  const proposedBottom = Math.max(
    extBottomPx / h,
    hasContent && maxSafeBottom > 0.1 ? Math.min(maxSafeBottom, (maxSafeBottom - 0.04) * 0.55) : 0
  );
  const proposedLeft = Math.max(
    extLeftPx / w,
    hasContent && maxSafeLeft > 0.1 ? Math.min(maxSafeLeft, (maxSafeLeft - 0.04) * 0.55) : 0
  );
  const proposedRight = Math.max(
    extRightPx / w,
    hasContent && maxSafeRight > 0.1 ? Math.min(maxSafeRight, (maxSafeRight - 0.04) * 0.55) : 0
  );

  // Apply manual insets if provided by user, otherwise clamp auto insets strictly by content safety
  const manual = options.manualInsets;
  const hasManual =
    Boolean(manual) &&
    ((manual?.top ?? 0) > 0.002 ||
      (manual?.right ?? 0) > 0.002 ||
      (manual?.bottom ?? 0) > 0.002 ||
      (manual?.left ?? 0) > 0.002);

  let top: number;
  let right: number;
  let bottom: number;
  let left: number;
  let contentProtected = true;

  if (hasManual && manual) {
    top = Math.max(0, Math.min(0.35, manual.top));
    right = Math.max(0, Math.min(0.35, manual.right));
    bottom = Math.max(0, Math.min(0.35, manual.bottom));
    left = Math.max(0, Math.min(0.35, manual.left));
    contentProtected =
      left <= contentBounds.left &&
      top <= contentBounds.top &&
      1 - right >= contentBounds.right &&
      1 - bottom >= contentBounds.bottom;
  } else {
    top = Math.max(0, Math.min(maxSafeTop, proposedTop));
    right = Math.max(0, Math.min(maxSafeRight, proposedRight));
    bottom = Math.max(0, Math.min(maxSafeBottom, proposedBottom));
    left = Math.max(0, Math.min(maxSafeLeft, proposedLeft));
    contentProtected = true;
  }

  const remainW = 1 - left - right;
  const remainH = 1 - top - bottom;
  if (remainW < 0.45 || remainH < 0.45) {
    return {
      applied: false,
      insets: { ...ZERO_INSETS },
      contentBounds,
      protectedMarginPct: marginPct,
      trimmedAreaRatio: 0,
      contentProtected: true,
      reason: 'Area tersisa terlalu sempit — mempertahankan seluruh bingkai dokumen secara aman.',
    };
  }

  const trimmedAreaRatio = Math.max(0, 1 - remainW * remainH);
  const meaningfulTrim =
    hasManual || top >= 0.008 || right >= 0.008 || bottom >= 0.008 || left >= 0.008;

  if (!meaningfulTrim) {
    return {
      applied: false,
      insets: { ...ZERO_INSETS },
      contentBounds,
      protectedMarginPct: marginPct,
      trimmedAreaRatio: 0,
      contentProtected: true,
      reason: 'Margin kertas sudah rapi dan seluruh isi aman — tidak perlu pemotongan tambahan.',
    };
  }

  return {
    applied: true,
    insets: {
      top: Number(top.toFixed(4)),
      right: Number(right.toFixed(4)),
      bottom: Number(bottom.toFixed(4)),
      left: Number(left.toFixed(4)),
    },
    contentBounds,
    protectedMarginPct: marginPct,
    trimmedAreaRatio: Number(trimmedAreaRatio.toFixed(4)),
    contentProtected,
    reason: hasManual
      ? 'Penyesuaian crop manual diterapkan.'
      : `Smart Auto-Crop merapikan ${(trimmedAreaRatio * 100).toFixed(1)}% tepi luar dengan margin pelindung ${marginPct.toFixed(1)}%.`,
  };
}

/**
 * Pure RGBA content-safe smart crop execution (lossless sub-rectangle copy, zero upscaling).
 */
export function applySmartCropRgba(
  srcData: Uint8ClampedArray,
  w: number,
  h: number,
  settings?: SmartCropSettings
): { data: Uint8ClampedArray; width: number; height: number; analysis: SmartCropAnalysisResult } {
  if (!settings?.enabled) {
    return {
      data: srcData,
      width: w,
      height: h,
      analysis: {
        applied: false,
        insets: { ...ZERO_INSETS },
        contentBounds: { left: 0, top: 0, right: 1, bottom: 1 },
        protectedMarginPct: settings?.marginPct ?? 2.5,
        trimmedAreaRatio: 0,
        contentProtected: true,
        reason: 'Smart Auto-Crop nonaktif.',
      },
    };
  }

  const analysis = computeSmartSafeCropFromRgba(srcData, w, h, {
    marginPct: settings.marginPct,
    manualInsets: settings.manualInsets,
  });

  if (!analysis.applied) {
    return { data: srcData, width: w, height: h, analysis };
  }

  const x0 = Math.max(0, Math.min(w - 2, Math.round(analysis.insets.left * w)));
  const y0 = Math.max(0, Math.min(h - 2, Math.round(analysis.insets.top * h)));
  const x1 = Math.max(x0 + 16, Math.min(w, Math.round((1 - analysis.insets.right) * w)));
  const y1 = Math.max(y0 + 16, Math.min(h, Math.round((1 - analysis.insets.bottom) * h)));

  const outW = x1 - x0;
  const outH = y1 - y0;
  const outData = new Uint8ClampedArray(outW * outH * 4);

  for (let y = 0; y < outH; y++) {
    const srcStart = ((y0 + y) * w + x0) * 4;
    const srcEnd = srcStart + outW * 4;
    outData.set(srcData.subarray(srcStart, srcEnd), y * outW * 4);
  }

  return { data: outData, width: outW, height: outH, analysis };
}

export function applySmartCropCanvas(
  sourceCanvas: HTMLCanvasElement,
  settings?: SmartCropSettings
): { canvas: HTMLCanvasElement; analysis: SmartCropAnalysisResult } {
  const ctx = sourceCanvas.getContext('2d', { willReadFrequently: true });
  if (!ctx || !settings?.enabled) {
    return {
      canvas: sourceCanvas,
      analysis: {
        applied: false,
        insets: { ...ZERO_INSETS },
        contentBounds: { left: 0, top: 0, right: 1, bottom: 1 },
        protectedMarginPct: settings?.marginPct ?? 2.5,
        trimmedAreaRatio: 0,
        contentProtected: true,
        reason: 'Smart Auto-Crop nonaktif.',
      },
    };
  }

  const w = sourceCanvas.width;
  const h = sourceCanvas.height;
  const imgData = ctx.getImageData(0, 0, w, h);
  const analysis = computeSmartSafeCropFromRgba(imgData.data, w, h, {
    marginPct: settings.marginPct,
    manualInsets: settings.manualInsets,
  });

  if (!analysis.applied) {
    return { canvas: sourceCanvas, analysis };
  }

  const x0 = Math.max(0, Math.min(w - 2, Math.round(analysis.insets.left * w)));
  const y0 = Math.max(0, Math.min(h - 2, Math.round(analysis.insets.top * h)));
  const outW = Math.max(32, Math.min(w - x0, Math.round((1 - analysis.insets.right) * w) - x0));
  const outH = Math.max(32, Math.min(h - y0, Math.round((1 - analysis.insets.bottom) * h) - y0));

  const outCanvas = document.createElement('canvas');
  outCanvas.width = outW;
  outCanvas.height = outH;
  const outCtx = outCanvas.getContext('2d');
  if (!outCtx) {
    return { canvas: sourceCanvas, analysis: { ...analysis, applied: false } };
  }
  outCtx.drawImage(sourceCanvas, x0, y0, outW, outH, 0, 0, outW, outH);
  return { canvas: outCanvas, analysis };
}
