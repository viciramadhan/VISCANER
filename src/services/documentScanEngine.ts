import {
  DEFAULT_ADJUSTMENTS,
  type AdaptiveCvParams,
  type CandidateEvaluation,
  type DegradationLevel,
  type DegradationMetrics,
  type DocumentClass,
  type FilterMode,
  type ImageAdjustments,
} from '../types/document';

function clampByte(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
}

/**
 * Computes Rec.601 luminance buffer (0..255) from RGBA pixel data.
 */
export function computeLuminanceBuffer(data: Uint8ClampedArray, w: number, h: number): Uint8Array {
  const pixelCount = w * h;
  const lum = new Uint8Array(pixelCount);
  for (let i = 0; i < pixelCount; i++) {
    const idx = i * 4;
    lum[i] = (0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2]) | 0;
  }
  return lum;
}

/**
 * Stage 1: Fast 3x3 edge-preserving bilateral-style denoising.
 * Smooths paper grain and sensor noise in flat regions while strictly preserving
 * crisp stroke boundaries of small characters, decimals, and thin table borders.
 */
export function denoiseEdgePreserving(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  strength = 0.45,
  rangeSigma = 22
): void {
  if (w < 3 || h < 3 || strength <= 0.01) return;
  const src = new Uint8ClampedArray(data);
  const inv2Sigma2 = 1 / (2 * rangeSigma * rangeSigma);
  const blend = Math.max(0, Math.min(1, strength));

  for (let y = 1; y < h - 1; y++) {
    const rowOff = y * w;
    for (let x = 1; x < w - 1; x++) {
      const centerIdx = (rowOff + x) * 4;
      const cr = src[centerIdx];
      const cg = src[centerIdx + 1];
      const cb = src[centerIdx + 2];
      const cLum = 0.299 * cr + 0.587 * cg + 0.114 * cb;

      let wSum = 1.2;
      let rSum = cr * 1.2;
      let gSum = cg * 1.2;
      let bSum = cb * 1.2;

      for (let dy = -1; dy <= 1; dy++) {
        const nRow = (y + dy) * w;
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nIdx = (nRow + x + dx) * 4;
          const nr = src[nIdx];
          const ng = src[nIdx + 1];
          const nb = src[nIdx + 2];
          const nLum = 0.299 * nr + 0.587 * ng + 0.114 * nb;
          const diff = nLum - cLum;
          // Spatial weight: orthogonal 1.0, diagonal 0.5
          const spatialW = dx === 0 || dy === 0 ? 1.0 : 0.5;
          const rangeW = Math.exp(-(diff * diff) * inv2Sigma2);
          const weight = spatialW * rangeW;
          wSum += weight;
          rSum += nr * weight;
          gSum += ng * weight;
          bSum += nb * weight;
        }
      }

      const fr = rSum / wSum;
      const fg = gSum / wSum;
      const fb = bSum / wSum;

      data[centerIdx] = clampByte(cr + (fr - cr) * blend);
      data[centerIdx + 1] = clampByte(cg + (fg - cg) * blend);
      data[centerIdx + 2] = clampByte(cb + (fb - cb) * blend);
    }
  }
}

/**
 * 1D separable sliding-window maximum (morphological dilation) on a 2D Float32 buffer.
 */
function separableDilate(
  src: Float32Array,
  w: number,
  h: number,
  radius: number
): Float32Array {
  const temp = new Float32Array(w * h);
  const dst = new Float32Array(w * h);

  // Horizontal pass
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(w - 1, x + radius);
      let maxV = 0;
      for (let k = x0; k <= x1; k++) {
        const v = src[row + k];
        if (v > maxV) maxV = v;
      }
      temp[row + x] = maxV;
    }
  }

  // Vertical pass
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) {
      const y0 = Math.max(0, y - radius);
      const y1 = Math.min(h - 1, y + radius);
      let maxV = 0;
      for (let k = y0; k <= y1; k++) {
        const v = temp[k * w + x];
        if (v > maxV) maxV = v;
      }
      dst[y * w + x] = maxV;
    }
  }

  return dst;
}

/**
 * 1D separable sliding-window minimum (morphological erosion) on a 2D Float32 buffer.
 * Paired after dilation to perform true morphological closing, preserving true shadow
 * illumination gradients without bright-bleed while suppressing dark text strokes.
 */
function separableErode(
  src: Float32Array,
  w: number,
  h: number,
  radius: number
): Float32Array {
  const temp = new Float32Array(w * h);
  const dst = new Float32Array(w * h);

  // Horizontal pass
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(w - 1, x + radius);
      let minV = 255;
      for (let k = x0; k <= x1; k++) {
        const v = src[row + k];
        if (v < minV) minV = v;
      }
      temp[row + x] = minV;
    }
  }

  // Vertical pass
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) {
      const y0 = Math.max(0, y - radius);
      const y1 = Math.min(h - 1, y + radius);
      let minV = 255;
      for (let k = y0; k <= y1; k++) {
        const v = temp[k * w + x];
        if (v < minV) minV = v;
      }
      dst[y * w + x] = minV;
    }
  }

  return dst;
}

/**
 * 1D separable box smoothing on a 2D Float32 buffer in O(W*H) via running sum.
 */
function separableBoxBlur(
  src: Float32Array,
  w: number,
  h: number,
  radius: number
): Float32Array {
  if (radius <= 0) return new Float32Array(src);
  const temp = new Float32Array(w * h);
  const dst = new Float32Array(w * h);

  // Horizontal running sum
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let sum = 0;
    let count = 0;
    const initEnd = Math.min(w - 1, radius);
    for (let x = 0; x <= initEnd; x++) {
      sum += src[row + x];
      count++;
    }
    for (let x = 0; x < w; x++) {
      temp[row + x] = sum / count;
      const removeIdx = x - radius;
      if (removeIdx >= 0) {
        sum -= src[row + removeIdx];
        count--;
      }
      const addIdx = x + radius + 1;
      if (addIdx < w) {
        sum += src[row + addIdx];
        count++;
      }
    }
  }

  // Vertical running sum
  for (let x = 0; x < w; x++) {
    let sum = 0;
    let count = 0;
    const initEnd = Math.min(h - 1, radius);
    for (let y = 0; y <= initEnd; y++) {
      sum += temp[y * w + x];
      count++;
    }
    for (let y = 0; y < h; y++) {
      dst[y * w + x] = sum / count;
      const removeIdx = y - radius;
      if (removeIdx >= 0) {
        sum -= temp[removeIdx * w + x];
        count--;
      }
      const addIdx = y + radius + 1;
      if (addIdx < h) {
        sum += temp[addIdx * w + x];
        count++;
      }
    }
  }

  return dst;
}

/**
 * Stage 2: Morphological closing (dilate -> erode -> smooth) paper illumination estimator.
 * Runs at 1/4 pyramid scale (fast & smooth) so dense paragraphs of dark ink
 * do NOT pull down the estimated illumination surface — eliminating dark halos
 * while accurately tracking hand shadows, camera shadows, and steep lighting gradients.
 */
export function estimatePaperIllumination(
  lum: Uint8Array,
  w: number,
  h: number,
  scaleDivisor = 4,
  morphRadiusPx = 28
): Float32Array {
  const div = Math.max(1, Math.min(scaleDivisor, Math.floor(Math.min(w, h) / 12) || 1));
  const sw = Math.max(4, Math.ceil(w / div));
  const sh = Math.max(4, Math.ceil(h / div));

  // Downsample using bright block max-mean blend so thin strokes vanish before morphological closing
  const small = new Float32Array(sw * sh);
  for (let sy = 0; sy < sh; sy++) {
    const y0 = sy * div;
    const y1 = Math.min(h, y0 + div);
    for (let sx = 0; sx < sw; sx++) {
      const x0 = sx * div;
      const x1 = Math.min(w, x0 + div);
      let maxV = 0;
      let sum = 0;
      let cnt = 0;
      for (let y = y0; y < y1; y++) {
        const row = y * w;
        for (let x = x0; x < x1; x++) {
          const v = lum[row + x];
          if (v > maxV) maxV = v;
          sum += v;
          cnt++;
        }
      }
      small[sy * sw + sx] = cnt > 0 ? maxV * 0.72 + (sum / cnt) * 0.28 : 255;
    }
  }

  const rSmall = Math.max(2, Math.min(22, Math.round(morphRadiusPx / div)));
  const dilated = separableDilate(small, sw, sh, rSmall);
  const closed = separableErode(dilated, sw, sh, rSmall);
  const smooth = separableBoxBlur(closed, sw, sh, Math.max(1, Math.round(rSmall * 0.75)));

  // Bilinear upsample back to full resolution
  const bg = new Float32Array(w * h);
  const scaleX = sw / w;
  const scaleY = sh / h;

  for (let y = 0; y < h; y++) {
    const fy = y * scaleY;
    const y0 = Math.min(sh - 1, Math.floor(fy));
    const y1 = Math.min(sh - 1, y0 + 1);
    const ty = fy - y0;
    const row0 = y0 * sw;
    const row1 = y1 * sw;
    const dstRow = y * w;

    for (let x = 0; x < w; x++) {
      const fx = x * scaleX;
      const x0 = Math.min(sw - 1, Math.floor(fx));
      const x1 = Math.min(sw - 1, x0 + 1);
      const tx = fx - x0;

      const top = smooth[row0 + x0] * (1 - tx) + smooth[row0 + x1] * tx;
      const bot = smooth[row1 + x0] * (1 - tx) + smooth[row1 + x1] * tx;
      bg[dstRow + x] = top * (1 - ty) + bot * ty;
    }
  }

  return bg;
}

/**
 * Stage 3 & 4 (CamScanner-Grade): Per-channel RGB morphological paper-illumination division,
 * crumpled-crease flattening, pure-#FFFFFF neutral paper snap, vivid stamp/logo chroma
 * preservation, and crisp dark-ink black-point deepening.
 */
export function normalizeIlluminationAndCleanup(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  options: {
    morphRadiusPx: number;
    targetPaper: number;
    maxGain: number;
    whiteFloor: number;
    chromaProtectLimit: number;
    inkGamma: number;
    inkDarkenOffset: number;
    saturationBoost: number;
    shadowLiftStrength: number;
  }
): void {
  const pixelCount = w * h;
  const rChan = new Uint8Array(pixelCount);
  const gChan = new Uint8Array(pixelCount);
  const bChan = new Uint8Array(pixelCount);
  for (let i = 0; i < pixelCount; i++) {
    const idx = i * 4;
    rChan[i] = data[idx];
    gChan[i] = data[idx + 1];
    bChan[i] = data[idx + 2];
  }

  // Per-channel paper illumination maps remove BOTH shadows/creases AND blue/yellow paper color casts
  const bgR = estimatePaperIllumination(rChan, w, h, 4, options.morphRadiusPx);
  const bgG = estimatePaperIllumination(gChan, w, h, 4, options.morphRadiusPx);
  const bgB = estimatePaperIllumination(bChan, w, h, 4, options.morphRadiusPx);

  for (let i = 0; i < pixelCount; i++) {
    const idx = i * 4;
    const sr = data[idx];
    const sg = data[idx + 1];
    const sb = data[idx + 2];

    const rawGainR = options.targetPaper / Math.max(38, bgR[i]);
    const rawGainG = options.targetPaper / Math.max(38, bgG[i]);
    const rawGainB = options.targetPaper / Math.max(38, bgB[i]);

    const gainR = 1 + (Math.min(options.maxGain, Math.max(0.82, rawGainR)) - 1) * options.shadowLiftStrength;
    const gainG = 1 + (Math.min(options.maxGain, Math.max(0.82, rawGainG)) - 1) * options.shadowLiftStrength;
    const gainB = 1 + (Math.min(options.maxGain, Math.max(0.82, rawGainB)) - 1) * options.shadowLiftStrength;

    let r = Math.min(255, sr * gainR);
    let g = Math.min(255, sg * gainG);
    let b = Math.min(255, sb * gainB);

    const maxC = Math.max(r, g, b);
    const minC = Math.min(r, g, b);
    const chroma = maxC - minC;
    const luma = 0.299 * r + 0.587 * g + 0.114 * b;
    const effectiveWhiteFloor =
      chroma < options.chromaProtectLimit * 0.55
        ? Math.max(176, options.whiteFloor - 18)
        : options.whiteFloor;

    if (luma > effectiveWhiteFloor && chroma < options.chromaProtectLimit) {
      // Smoothstep snap to pure #FFFFFF eliminates crumpled gray paper creases cleanly
      // while leaving colored stamps, logos, and blue/red signatures untouched
      const t = Math.min(
        1,
        (luma - effectiveWhiteFloor) / Math.max(10, 236 - effectiveWhiteFloor)
      );
      const smoothT = t * t * (3 - 2 * t);
      const chromaFactor = 1 - chroma / options.chromaProtectLimit;
      const whiten = Math.min(1, smoothT * (0.4 + 0.6 * chromaFactor) * 1.25);
      r = r + (255 - r) * whiten;
      g = g + (255 - g) * whiten;
      b = b + (255 - b) * whiten;
    } else if (luma < 222) {
      // Adaptive dark-ink & handwriting black-point deepening without losing color identity
      const norm = Math.max(0, Math.min(1, luma / 222));
      const curved = Math.pow(norm, options.inkGamma) * 222;
      const targetLuma = Math.max(0, curved - options.inkDarkenOffset * (1 - norm));
      const ratio = luma > 2 ? targetLuma / luma : 1;
      r *= ratio;
      g *= ratio;
      b *= ratio;

      // Vivid hue-preserving chroma boost for stamps, logos, headers & blue/red ink
      if (options.saturationBoost !== 1 && chroma > 10) {
        const gLuma = 0.299 * r + 0.587 * g + 0.114 * b;
        const boost = chroma > 18 ? options.saturationBoost : 1 + (options.saturationBoost - 1) * 0.6;
        r = gLuma + (r - gLuma) * boost;
        g = gLuma + (g - gLuma) * boost;
        b = gLuma + (b - gLuma) * boost;
      }
    } else if (chroma >= options.chromaProtectLimit * 0.85 && options.saturationBoost > 1) {
      // Faint pale colored stamp on bright paper (e.g. pale blue pharmacy stamp): preserve & gently pop
      const gLuma = 0.299 * r + 0.587 * g + 0.114 * b;
      const pop = Math.min(1.38, options.saturationBoost * 1.08);
      r = gLuma * 0.96 + (r - gLuma) * pop;
      g = gLuma * 0.96 + (g - gLuma) * pop;
      b = gLuma * 0.96 + (b - gLuma) * pop;
    }

    data[idx] = clampByte(r);
    data[idx + 1] = clampByte(g);
    data[idx + 2] = clampByte(b);
  }
}

/**
 * Stage 5: Edge-gated, halo-free unsharp mask.
 * Applies sharpening ONLY where local detail exceeds `edgeThreshold` (ignoring flat
 * paper grain) and clamps maximum delta to `maxOvershoot` (preventing bright rings around letters).
 */
export function enhanceTextSharpness(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  amount: number,
  edgeThreshold = 7,
  maxOvershoot = 42
): void {
  if (amount <= 0 || w < 3 || h < 3) return;
  const strength = (amount / 100) * 1.45;
  const copy = new Uint8ClampedArray(data);

  for (let y = 1; y < h - 1; y++) {
    const rowOff = y * w;
    for (let x = 1; x < w - 1; x++) {
      const idx = (rowOff + x) * 4;
      const top = idx - w * 4;
      const bot = idx + w * 4;
      const left = idx - 4;
      const right = idx + 4;

      for (let c = 0; c < 3; c++) {
        const center = copy[idx + c];
        const blur =
          (copy[top + c] + copy[bot + c] + copy[left + c] + copy[right + c] + center * 4) * 0.125;
        const diff = center - blur;
        if (Math.abs(diff) <= edgeThreshold) continue;
        const delta = Math.max(-maxOvershoot, Math.min(maxOvershoot, diff * strength));
        data[idx + c] = clampByte(center + delta);
      }
    }
  }
}

/**
 * Stage 6: Sauvola adaptive local thresholding using dual integral images (I and I^2)
 * in O(W*H) time regardless of window radius.
 * Includes gentle edge anti-aliasing around the local threshold so tiny characters
 * remain legible and smooth without jagged artifacts.
 */
export function applySauvolaThreshold(
  lum: Uint8Array,
  data: Uint8ClampedArray,
  w: number,
  h: number,
  options: {
    radius: number;
    k: number;
    dynamicRange?: number;
    softBand?: number;
    despeckle?: boolean;
  }
): void {
  const { radius, k, dynamicRange = 128, softBand = 10, despeckle = true } = options;
  const stride = w + 1;
  const intSum = new Float64Array(stride * (h + 1));
  const intSqSum = new Float64Array(stride * (h + 1));

  for (let y = 0; y < h; y++) {
    let rowSum = 0;
    let rowSq = 0;
    const rCurr = (y + 1) * stride;
    const rPrev = y * stride;
    const lRow = y * w;
    for (let x = 0; x < w; x++) {
      const v = lum[lRow + x];
      rowSum += v;
      rowSq += v * v;
      intSum[rCurr + x + 1] = intSum[rPrev + x + 1] + rowSum;
      intSqSum[rCurr + x + 1] = intSqSum[rPrev + x + 1] + rowSq;
    }
  }

  const outGray = new Uint8Array(w * h);

  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(h - 1, y + radius);
    const r0 = y0 * stride;
    const r1 = (y1 + 1) * stride;
    const rowOff = y * w;

    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(w - 1, x + radius);
      const area = (x1 - x0 + 1) * (y1 - y0 + 1);

      const sum =
        intSum[r1 + x1 + 1] - intSum[r0 + x1 + 1] - intSum[r1 + x0] + intSum[r0 + x0];
      const sqSum =
        intSqSum[r1 + x1 + 1] - intSqSum[r0 + x1 + 1] - intSqSum[r1 + x0] + intSqSum[r0 + x0];

      const mean = sum / area;
      const variance = Math.max(0, sqSum / area - mean * mean);
      const stdDev = Math.sqrt(variance);

      // Sauvola formula: low-variance blank paper margins keep threshold well below paper luminance
      const threshold = mean * (1 + k * (stdDev / dynamicRange - 1));
      const v = lum[rowOff + x];

      let outVal: number;
      if (softBand <= 0) {
        outVal = v < threshold ? 14 : 255;
      } else {
        const diff = v - threshold;
        if (diff <= -softBand) {
          outVal = 14;
        } else if (diff >= softBand) {
          outVal = 255;
        } else {
          // Smooth anti-aliased stroke transition
          const t = (diff + softBand) / (2 * softBand);
          outVal = clampByte(14 + t * 241);
        }
      }
      outGray[rowOff + x] = outVal;
    }
  }

  // Optional 1-pixel isolated pepper-noise removal (preserves thin character strokes)
  if (despeckle && w >= 3 && h >= 3) {
    const cleaned = new Uint8Array(outGray);
    for (let y = 1; y < h - 1; y++) {
      const row = y * w;
      for (let x = 1; x < w - 1; x++) {
        const p = row + x;
        if (outGray[p] < 90) {
          let darkNeighbors = 0;
          if (outGray[p - 1] < 160) darkNeighbors++;
          if (outGray[p + 1] < 160) darkNeighbors++;
          if (outGray[p - w] < 160) darkNeighbors++;
          if (outGray[p + w] < 160) darkNeighbors++;
          if (outGray[p - w - 1] < 160) darkNeighbors++;
          if (outGray[p - w + 1] < 160) darkNeighbors++;
          if (outGray[p + w - 1] < 160) darkNeighbors++;
          if (outGray[p + w + 1] < 160) darkNeighbors++;
          if (darkNeighbors === 0) {
            cleaned[p] = 255;
          }
        }
      }
    }
    for (let i = 0; i < w * h; i++) {
      const idx = i * 4;
      const val = cleaned[i];
      data[idx] = val;
      data[idx + 1] = val;
      data[idx + 2] = val;
    }
    return;
  }

  for (let i = 0; i < w * h; i++) {
    const idx = i * 4;
    const val = outGray[i];
    data[idx] = val;
    data[idx + 1] = val;
    data[idx + 2] = val;
  }
}

/**
 * Applies user-driven manual fine adjustments (brightness, contrast, exposure,
 * shadow reduction, saturation, and sharpness).
 */
export function applyManualAdjustments(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  adj: ImageAdjustments
): void {
  const hasColorAdj =
    adj.brightness !== 0 ||
    adj.contrast !== 0 ||
    adj.exposure !== 0 ||
    adj.saturation !== 0 ||
    adj.shadowReduction > 0;

  if (hasColorAdj) {
    const exposureMult = adj.exposure !== 0 ? Math.pow(2, adj.exposure / 55) : 1;
    const bOffset = adj.brightness * 1.35;
    const cVal = adj.contrast * 2.1;
    const cFactor = (259 * (cVal + 255)) / (255 * (259 - cVal));
    const satMult = 1 + adj.saturation / 100;

    let bgMap: Float32Array | null = null;
    if (adj.shadowReduction > 0) {
      const lum = computeLuminanceBuffer(data, w, h);
      const radius = Math.max(16, Math.min(54, Math.round(Math.min(w, h) / 16)));
      bgMap = estimatePaperIllumination(lum, w, h, 4, radius);
    }

    const shadowWeight = adj.shadowReduction / 100;

    for (let i = 0, p = 0; i < data.length; i += 4, p++) {
      let r = data[i];
      let g = data[i + 1];
      let b = data[i + 2];

      if (bgMap && shadowWeight > 0) {
        const bg = Math.max(46, bgMap[p]);
        const lift = Math.min(2.6, 1 + (244 / bg - 1) * shadowWeight * 0.85);
        r *= lift;
        g *= lift;
        b *= lift;
      }

      if (exposureMult !== 1) {
        r *= exposureMult;
        g *= exposureMult;
        b *= exposureMult;
      }

      if (adj.contrast !== 0 || adj.brightness !== 0) {
        r = cFactor * (r - 128) + 128 + bOffset;
        g = cFactor * (g - 128) + 128 + bOffset;
        b = cFactor * (b - 128) + 128 + bOffset;
      }

      if (adj.saturation !== 0) {
        const gray = 0.299 * r + 0.587 * g + 0.114 * b;
        r = gray + (r - gray) * satMult;
        g = gray + (g - gray) * satMult;
        b = gray + (b - gray) * satMult;
      }

      data[i] = clampByte(r);
      data[i + 1] = clampByte(g);
      data[i + 2] = clampByte(b);
    }
  }

  if (adj.sharpness > 0) {
    enhanceTextSharpness(data, w, h, adj.sharpness, 8, 38);
  }
}

/**
 * Full professional pixel-level scan pipeline supporting all 6 scan modes
 * plus legacy 'photo' mode:
 * - original: Raw source (applies manual sliders only if non-default)
 * - magic (Document Color): Preserves document colors/stamps with balanced shadow removal
 * - enhance (Clean Document): Clean bright white paper, strong shadow removal, crisp text
 * - bw (Black & White): Illumination-normalized Sauvola adaptive thresholding
 * - grayscale (Grayscale): High-clarity illumination-normalized grayscale
 * - receipt (Receipt): Thermal-receipt pipeline for tiny faint digits, dates, and narrow columns
 * - photo: Natural color white-balance (legacy compatibility)
 */
export function processDocumentPixels(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  filter: FilterMode,
  rawAdjustments?: Partial<ImageAdjustments>
): Uint8ClampedArray {
  const adj: ImageAdjustments = { ...DEFAULT_ADJUSTMENTS, ...(rawAdjustments ?? {}) };
  const minSide = Math.min(w, h);
  const pixelCount = w * h;

  if (filter === 'original') {
    const manualChanged =
      adj.brightness !== 0 ||
      adj.contrast !== 0 ||
      adj.exposure !== 0 ||
      adj.saturation !== 0 ||
      adj.shadowReduction > 0 ||
      adj.sharpness !== DEFAULT_ADJUSTMENTS.sharpness;
    if (manualChanged) {
      applyManualAdjustments(data, w, h, adj);
    }
    return data;
  }

  if (filter === 'magic') {
    // Document Color (CamScanner Magic Color grade): pure white paper + vivid stamps/logos/handwriting
    denoiseEdgePreserving(data, w, h, 0.28, 18);
    normalizeIlluminationAndCleanup(data, w, h, {
      morphRadiusPx: Math.max(8, Math.min(44, Math.round(minSide / 20))),
      targetPaper: 254,
      maxGain: 2.85,
      whiteFloor: 200,
      chromaProtectLimit: 20,
      inkGamma: 1.24,
      inkDarkenOffset: 16,
      saturationBoost: 1.24,
      shadowLiftStrength: 0.96,
    });
    applyManualAdjustments(data, w, h, {
      ...adj,
      sharpness: Math.max(adj.sharpness, 32),
    });
    return data;
  }

  if (filter === 'enhance') {
    // Clean Document (CamScanner Lighten/Clean grade): spotless #FFFFFF paper, deep crisp ink, stamps preserved
    denoiseEdgePreserving(data, w, h, 0.34, 20);
    normalizeIlluminationAndCleanup(data, w, h, {
      morphRadiusPx: Math.max(8, Math.min(38, Math.round(minSide / 22))),
      targetPaper: 255,
      maxGain: 3.1,
      whiteFloor: 192,
      chromaProtectLimit: 22,
      inkGamma: 1.32,
      inkDarkenOffset: 22,
      saturationBoost: 1.18,
      shadowLiftStrength: 0.98,
    });
    applyManualAdjustments(data, w, h, {
      ...adj,
      sharpness: Math.max(adj.sharpness, 40),
    });
    return data;
  }

  if (filter === 'bw') {
    // Black & White: Denoise -> Illumination normalize -> Sauvola adaptive threshold
    applyManualAdjustments(data, w, h, { ...adj, sharpness: 0 });
    denoiseEdgePreserving(data, w, h, 0.45, 22);
    normalizeIlluminationAndCleanup(data, w, h, {
      morphRadiusPx: Math.max(14, Math.min(48, Math.round(minSide / 18))),
      targetPaper: 250,
      maxGain: 2.6,
      whiteFloor: 224,
      chromaProtectLimit: 32,
      inkGamma: 1.14,
      inkDarkenOffset: 8,
      saturationBoost: 1,
      shadowLiftStrength: 0.9,
    });
    const lum = computeLuminanceBuffer(data, w, h);
    const sauvolaRadius = Math.max(9, Math.min(28, Math.round(minSide / 32)));
    const sauvolaK = Math.max(0.12, Math.min(0.32, 0.21 - adj.contrast * 0.0012));
    applySauvolaThreshold(lum, data, w, h, {
      radius: sauvolaRadius,
      k: sauvolaK,
      dynamicRange: 128,
      softBand: 10,
      despeckle: true,
    });
    return data;
  }

  if (filter === 'grayscale') {
    // High-clarity Grayscale: Illumination normalization + robust percentile contrast stretch
    denoiseEdgePreserving(data, w, h, 0.38, 22);
    const rawLum = computeLuminanceBuffer(data, w, h);
    const bgMap = estimatePaperIllumination(
      rawLum,
      w,
      h,
      4,
      Math.max(14, Math.min(50, Math.round(minSide / 16)))
    );

    const normalized = new Uint8Array(pixelCount);
    const hist = new Uint32Array(256);
    for (let i = 0; i < pixelCount; i++) {
      const bg = Math.max(46, bgMap[i]);
      const gain = Math.min(2.6, 246 / bg);
      const v = clampByte(rawLum[i] * gain);
      normalized[i] = v;
      hist[v]++;
    }

    let low = 0;
    let high = 255;
    let acc = 0;
    const lowCut = pixelCount * 0.015;
    const highCut = pixelCount * 0.96;
    for (let v = 0; v < 256; v++) {
      acc += hist[v];
      if (acc >= lowCut && low === 0) low = v;
      if (acc >= highCut) {
        high = v;
        break;
      }
    }
    const range = Math.max(40, high - low);

    for (let i = 0; i < pixelCount; i++) {
      const stretched = clampByte(((normalized[i] - low) / range) * 255);
      const idx = i * 4;
      data[idx] = stretched;
      data[idx + 1] = stretched;
      data[idx + 2] = stretched;
    }

    applyManualAdjustments(data, w, h, {
      ...adj,
      saturation: 0,
      sharpness: Math.max(adj.sharpness, 28),
    });
    return data;
  }

  if (filter === 'receipt') {
    // Receipt Mode: specifically tuned for faded thermal receipts, tiny digits, narrow columns
    // Light edge-preserving denoise with low rangeSigma so thin 1px digits stay intact
    denoiseEdgePreserving(data, w, h, 0.25, 14);
    // Fine-scale paper illumination envelope for curled/narrow thermal paper
    normalizeIlluminationAndCleanup(data, w, h, {
      morphRadiusPx: Math.max(10, Math.min(34, Math.round(minSide / 22))),
      targetPaper: 254,
      maxGain: 3.1,
      whiteFloor: 196,
      chromaProtectLimit: 36,
      inkGamma: 1.42,
      inkDarkenOffset: 24,
      saturationBoost: 0.35, // near-monochrome crisp receipt readability
      shadowLiftStrength: 0.98,
    });

    // Local Sauvola-guided ink darkening (blended rather than hard binary so tiny faded digits never break)
    const lum = computeLuminanceBuffer(data, w, h);
    const sauvolaBuf = new Uint8ClampedArray(data);
    const receiptRadius = Math.max(7, Math.min(20, Math.round(minSide / 38)));
    applySauvolaThreshold(lum, sauvolaBuf, w, h, {
      radius: receiptRadius,
      k: Math.max(0.1, Math.min(0.24, 0.16 - adj.contrast * 0.001)),
      dynamicRange: 128,
      softBand: 16,
      despeckle: true,
    });

    // Blend 60% Sauvola readability + 40% normalized luminance for crisp tiny numbers & symbols
    for (let i = 0; i < pixelCount; i++) {
      const idx = i * 4;
      const l = lum[i];
      const s = sauvolaBuf[idx];
      const combined = clampByte(s * 0.62 + l * 0.38);
      data[idx] = combined;
      data[idx + 1] = combined;
      data[idx + 2] = combined;
    }

    applyManualAdjustments(data, w, h, {
      ...adj,
      saturation: 0,
      sharpness: Math.max(adj.sharpness, 44),
    });
    return data;
  }

  // Legacy 'photo' mode: gentle gray-world white balance preserving natural color
  let avgR = 0;
  let avgG = 0;
  let avgB = 0;
  for (let i = 0; i < data.length; i += 4) {
    avgR += data[i];
    avgG += data[i + 1];
    avgB += data[i + 2];
  }
  avgR /= Math.max(1, pixelCount);
  avgG /= Math.max(1, pixelCount);
  avgB /= Math.max(1, pixelCount);
  const avgAll = (avgR + avgG + avgB) / 3;
  const wbR = 1 + (avgAll / Math.max(1, avgR) - 1) * 0.32;
  const wbG = 1 + (avgAll / Math.max(1, avgG) - 1) * 0.32;
  const wbB = 1 + (avgAll / Math.max(1, avgB) - 1) * 0.32;

  for (let i = 0; i < data.length; i += 4) {
    data[i] = clampByte((data[i] * wbR - 128) * 1.06 + 130);
    data[i + 1] = clampByte((data[i + 1] * wbG - 128) * 1.06 + 130);
    data[i + 2] = clampByte((data[i + 2] * wbB - 128) * 1.06 + 130);
  }
  applyManualAdjustments(data, w, h, adj);
  return data;
}

const DOCUMENT_CLASS_LABELS: Record<DocumentClass, string> = {
  official_letter: 'Surat Resmi / Dokumen Cetak',
  receipt: 'Struk / Kuitansi Thermal',
  invoice: 'Faktur / Invoice & Tabel',
  photocopy: 'Fotokopi / Dokumen Redup',
  book_page: 'Halaman Buku',
  colored_document: 'Dokumen Berwarna / Brosur',
  handwritten: 'Tulisan Tangan / Catatan',
  stamped_signed: 'Dokumen Berstempel / Tanda Tangan',
};

export function getDocumentClassLabel(docClass: DocumentClass): string {
  return DOCUMENT_CLASS_LABELS[docClass] ?? 'Dokumen Cetak';
}

function classifySeverity(
  value: number,
  mildThreshold: number,
  moderateThreshold: number,
  severeThreshold: number
): DegradationLevel {
  if (value >= severeThreshold) return 'severe';
  if (value >= moderateThreshold) return 'moderate';
  if (value >= mildThreshold) return 'mild';
  return 'none';
}

/**
 * Computes exact OCR Character Error Rate (CER) using Wagner-Fischer Levenshtein distance.
 * Used strictly as a secondary quality evaluation metric — never to alter document content.
 */
export function computeCharacterErrorRate(referenceText: string, hypothesisText: string): number {
  const ref = referenceText.trim().replace(/\s+/g, ' ');
  const hyp = hypothesisText.trim().replace(/\s+/g, ' ');
  if (ref.length === 0) return hyp.length === 0 ? 0 : 1;

  const n = ref.length;
  const m = hyp.length;
  let prev = new Uint32Array(m + 1);
  let curr = new Uint32Array(m + 1);
  for (let j = 0; j <= m; j++) prev[j] = j;

  for (let i = 1; i <= n; i++) {
    curr[0] = i;
    const rc = ref.charCodeAt(i - 1);
    for (let j = 1; j <= m; j++) {
      const cost = rc === hyp.charCodeAt(j - 1) ? 0 : 1;
      const del = prev[j] + 1;
      const ins = curr[j - 1] + 1;
      const sub = prev[j - 1] + cost;
      curr[j] = del < ins ? (del < sub ? del : sub) : ins < sub ? ins : sub;
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  return Math.min(1, Number((prev[m] / n).toFixed(4)));
}

/**
 * Pure pixel-level document degradation & classification analyzer (WP-AI-01 Stages 2, 4, 5).
 * Measures blur (Laplacian variance), noise (flat-region MAD), shadow & uneven lighting (4x4
 * background percentile map), specular glare hotspots, text-region contrast, chroma/stamp ratio,
 * and classifies the document type to drive adaptive restoration without unnecessary AI calls.
 */
export function analyzeDocumentPixels(
  data: Uint8ClampedArray,
  w: number,
  h: number
): DegradationMetrics {
  const pixelCount = Math.max(1, w * h);
  const lum = computeLuminanceBuffer(data, w, h);

  let lumSum = 0;
  let chromaPixels = 0;
  let strongChromaPixels = 0;
  let nearWhiteNeutralCount = 0;

  for (let i = 0; i < pixelCount; i++) {
    const idx = i * 4;
    const r = data[idx];
    const g = data[idx + 1];
    const b = data[idx + 2];
    const l = lum[i];
    lumSum += l;
    const chroma = Math.max(r, g, b) - Math.min(r, g, b);
    if (chroma >= 28 && l < 228 && l > 18) {
      chromaPixels++;
      if (chroma >= 52) strongChromaPixels++;
    }
    if (l >= 242 && chroma <= 12) {
      nearWhiteNeutralCount++;
    }
  }

  const meanLuminance = lumSum / pixelCount;
  const chromaRatio = chromaPixels / pixelCount;
  const strongChromaRatio = strongChromaPixels / pixelCount;

  // 1. Laplacian variance (sharpness/blur) + gradient edge density + flat-region noise MAD
  let lapSum = 0;
  let lapSqSum = 0;
  let lapCount = 0;
  let strongEdgeCount = 0;
  let flatNoiseSum = 0;
  let flatNoiseCount = 0;
  const step = w * h > 360_000 ? 2 : 1;

  for (let y = 1; y < h - 1; y += step) {
    const row = y * w;
    for (let x = 1; x < w - 1; x += step) {
      const p = row + x;
      const c = lum[p];
      const top = lum[p - w];
      const bot = lum[p + w];
      const left = lum[p - 1];
      const right = lum[p + 1];

      const gx = Math.abs(right - left);
      const gy = Math.abs(bot - top);
      const grad = gx + gy;
      if (grad >= 32) {
        strongEdgeCount++;
      } else if (grad <= 16) {
        // Flat paper region: residual from 4-neighbor average isolates sensor/compression noise
        const avgN = (top + bot + left + right) * 0.25;
        flatNoiseSum += Math.abs(c - avgN);
        flatNoiseCount++;
      }

      const lap = top + bot + left + right - 4 * c;
      lapSum += lap;
      lapSqSum += lap * lap;
      lapCount++;
    }
  }

  const lapMean = lapCount > 0 ? lapSum / lapCount : 0;
  const blurScore =
    lapCount > 0 ? Math.max(0, lapSqSum / lapCount - lapMean * lapMean) : 0;
  const textEdgeDensity = lapCount > 0 ? strongEdgeCount / lapCount : 0;
  const flatMad = flatNoiseCount > 0 ? flatNoiseSum / flatNoiseCount : 0;
  const noiseScore = Math.min(100, Math.round(flatMad * 8.5));

  // 2. 4x4 Spatial Background Grid (85th-percentile local paper brightness) for shadow & lighting
  const gridN = 4;
  const cellW = Math.max(1, Math.floor(w / gridN));
  const cellH = Math.max(1, Math.floor(h / gridN));
  const cellBg: number[] = [];
  let textContrastSum = 0;
  let textContrastCells = 0;
  const cellHist = new Uint32Array(256);

  for (let gy = 0; gy < gridN; gy++) {
    const y0 = gy * cellH;
    const y1 = gy === gridN - 1 ? h : Math.min(h, y0 + cellH);
    for (let gx = 0; gx < gridN; gx++) {
      const x0 = gx * cellW;
      const x1 = gx === gridN - 1 ? w : Math.min(w, x0 + cellW);
      cellHist.fill(0);
      let count = 0;
      for (let y = y0; y < y1; y++) {
        const row = y * w;
        for (let x = x0; x < x1; x++) {
          cellHist[lum[row + x]]++;
          count++;
        }
      }
      if (count === 0) continue;

      let p05 = 0;
      let p85 = 255;
      let p95 = 255;
      let acc = 0;
      const t05 = count * 0.05;
      const t85 = count * 0.85;
      const t95 = count * 0.95;
      let found05 = false;
      let found85 = false;
      for (let v = 0; v < 256; v++) {
        acc += cellHist[v];
        if (!found05 && acc >= t05) {
          p05 = v;
          found05 = true;
        }
        if (!found85 && acc >= t85) {
          p85 = v;
          found85 = true;
        }
        if (acc >= t95) {
          p95 = v;
          break;
        }
      }

      cellBg.push(p85);
      const cellSpan = p95 - p05;
      if (cellSpan >= 24) {
        textContrastSum += cellSpan;
        textContrastCells++;
      }
    }
  }

  const maxBg = cellBg.length > 0 ? Math.max(...cellBg) : meanLuminance;
  const minBg = cellBg.length > 0 ? Math.min(...cellBg) : meanLuminance;
  const sortedBg = [...cellBg].sort((a, b) => a - b);
  const medianBg = sortedBg.length > 0 ? sortedBg[Math.floor(sortedBg.length / 2)] : meanLuminance;
  const bgRange = Math.max(0, maxBg - minBg);
  const darkDropCells = cellBg.filter((v) => maxBg - v >= 26).length;

  const unevenLightingScore = Math.min(100, Math.round((bgRange / 135) * 100));
  const shadowSeverity = Math.min(
    100,
    Math.round(
      Math.max(
        unevenLightingScore * 0.9,
        (Math.max(0, maxBg - minBg) / 120) * 75 + (darkDropCells / Math.max(1, cellBg.length)) * 35
      )
    )
  );

  // Global fallback contrast when document has sparse text
  let textRegionContrast =
    textContrastCells > 0 ? textContrastSum / textContrastCells : 0;
  if (textContrastCells === 0) {
    const gHist = new Uint32Array(256);
    for (let i = 0; i < pixelCount; i++) gHist[lum[i]]++;
    let acc = 0;
    let p05 = 0;
    let p95 = 255;
    let got05 = false;
    for (let v = 0; v < 256; v++) {
      acc += gHist[v];
      if (!got05 && acc >= pixelCount * 0.05) {
        p05 = v;
        got05 = true;
      }
      if (acc >= pixelCount * 0.95) {
        p95 = v;
        break;
      }
    }
    textRegionContrast = p95 - p05;
  }

  // 3. Localized specular glare detection (distinguishes flash hotspots from uniform white paper)
  let glareRatio = 0;
  const rawClipRatio = nearWhiteNeutralCount / pixelCount;
  if (rawClipRatio > 0.015 && medianBg < 234 && bgRange >= 24) {
    // True specular hotspot: clipped patch sitting on visibly non-clipped paper
    let hotspotPixels = 0;
    for (let gy = 0; gy < gridN; gy++) {
      const y0 = gy * cellH;
      const y1 = gy === gridN - 1 ? h : Math.min(h, y0 + cellH);
      for (let gx = 0; gx < gridN; gx++) {
        const cellIdx = gy * gridN + gx;
        const cBg = cellBg[cellIdx] ?? medianBg;
        if (cBg < 232 || cBg - medianBg < 12) continue;
        const x0 = gx * cellW;
        const x1 = gx === gridN - 1 ? w : Math.min(w, x0 + cellW);
        for (let y = y0; y < y1; y++) {
          const row = y * w;
          for (let x = x0; x < x1; x++) {
            const p = row + x;
            const idx = p * 4;
            const chroma =
              Math.max(data[idx], data[idx + 1], data[idx + 2]) -
              Math.min(data[idx], data[idx + 1], data[idx + 2]);
            if (lum[p] >= 238 && chroma <= 14) {
              hotspotPixels++;
            }
          }
        }
      }
    }
    glareRatio = hotspotPixels / pixelCount;
  }

  // Severity levels
  // Sharp document text typically has blurScore > 260; mild blur 110..260; moderate 48..110; severe < 48
  let blurSeverity: DegradationLevel = 'none';
  if (blurScore < 48) blurSeverity = 'severe';
  else if (blurScore < 110) blurSeverity = 'moderate';
  else if (blurScore < 220) blurSeverity = 'mild';

  const noiseSeverity = classifySeverity(noiseScore, 18, 36, 58);
  const shadowLevel = classifySeverity(shadowSeverity, 22, 42, 65);
  const glareSeverity = classifySeverity(glareRatio * 100, 3, 8, 16);

  let exposureQuality: 'good' | 'underexposed' | 'overexposed' | 'uneven' = 'good';
  if (meanLuminance < 85) exposureQuality = 'underexposed';
  else if (meanLuminance > 246 && textRegionContrast < 45) exposureQuality = 'overexposed';
  else if (unevenLightingScore >= 34) exposureQuality = 'uneven';

  // 4. Spine-shadow check for book pages (middle vertical columns darker than outer columns)
  let hasBookSpineShadow = false;
  if (cellBg.length === 16) {
    const outerAvg =
      (cellBg[0] + cellBg[3] + cellBg[4] + cellBg[7] + cellBg[8] + cellBg[11] + cellBg[12] + cellBg[15]) / 8;
    const innerAvg =
      (cellBg[1] + cellBg[2] + cellBg[5] + cellBg[6] + cellBg[9] + cellBg[10] + cellBg[13] + cellBg[14]) / 8;
    const leftEdgeAvg = (cellBg[0] + cellBg[4] + cellBg[8] + cellBg[12]) / 4;
    const rightEdgeAvg = (cellBg[3] + cellBg[7] + cellBg[11] + cellBg[15]) / 4;
    if (
      outerAvg - innerAvg >= 22 ||
      (Math.abs(leftEdgeAvg - rightEdgeAvg) >= 28 && textEdgeDensity >= 0.045)
    ) {
      hasBookSpineShadow = true;
    }
  }

  // 5. Document Classification (E. Document-Specific Restoration)
  const aspectRatio = Math.max(w, h) / Math.max(1, Math.min(w, h));
  let documentClass: DocumentClass = 'official_letter';

  if (aspectRatio >= 1.85 && chromaRatio < 0.03) {
    documentClass = 'receipt';
  } else if (chromaRatio >= 0.075) {
    documentClass = 'colored_document';
  } else if (strongChromaRatio >= 0.004 || (chromaRatio >= 0.01 && chromaRatio < 0.075)) {
    documentClass = 'stamped_signed';
  } else if (hasBookSpineShadow && textEdgeDensity >= 0.04) {
    documentClass = 'book_page';
  } else if (textRegionContrast < 92 && chromaRatio < 0.015 && aspectRatio >= 1.45) {
    documentClass = 'receipt';
  } else if (chromaRatio < 0.006 && (noiseSeverity === 'moderate' || noiseSeverity === 'severe' || medianBg < 195)) {
    documentClass = 'photocopy';
  } else if (textEdgeDensity >= 0.07 && chromaRatio < 0.025) {
    documentClass = 'invoice';
  } else if (textEdgeDensity >= 0.012 && textEdgeDensity < 0.042 && medianBg < 228) {
    documentClass = 'handwritten';
  } else {
    documentClass = 'official_letter';
  }

  // 6. Selective AI Justification Gate (Avoid unnecessary AI inference on clean scans!)
  const aiJustificationReasons: string[] = [];
  if (blurSeverity === 'severe') {
    aiJustificationReasons.push('Blur parah terdeteksi pada area teks');
  } else if (blurSeverity === 'moderate' && textRegionContrast < 125) {
    aiJustificationReasons.push('Teks agak buram dengan kontras rendah');
  }
  if (glareSeverity === 'moderate' || glareSeverity === 'severe') {
    aiJustificationReasons.push('Pantulan cahaya (glare) menutupi sebagian area kertas');
  }
  if (
    shadowLevel === 'severe' ||
    (shadowLevel === 'moderate' && (noiseSeverity !== 'none' || textRegionContrast < 115))
  ) {
    aiJustificationReasons.push('Bayangan berat & pencahayaan tidak merata');
  }
  if (textRegionContrast < 86) {
    aiJustificationReasons.push('Kontras tulisan sangat pudar (memerlukan restorasi adaptif)');
  }
  if (exposureQuality === 'underexposed') {
    aiJustificationReasons.push('Pencahayaan terlalu gelap (underexposed)');
  }
  if (noiseSeverity === 'severe') {
    aiJustificationReasons.push('Noise sensor tinggi pada latar dokumen');
  }

  const needsAiRestoration = aiJustificationReasons.length > 0;

  const warnings: string[] = [];
  if (blurSeverity === 'moderate' || blurSeverity === 'severe') {
    warnings.push('Gambar terlihat kurang tajam/buram — restorasi ketajaman diterapkan.');
  }
  if (shadowLevel === 'moderate' || shadowLevel === 'severe') {
    warnings.push('Bayangan atau pencahayaan tidak merata terdeteksi — koreksi iluminasi aktif.');
  }
  if (glareSeverity === 'moderate' || glareSeverity === 'severe') {
    warnings.push('Pantulan lampu (glare) terdeteksi pada kertas.');
  }
  if (exposureQuality === 'underexposed') {
    warnings.push('Foto terlalu gelap — pencahayaan akan diangkat secara adaptif.');
  } else if (exposureQuality === 'overexposed') {
    warnings.push('Foto terlalu terang (overexposed) — sebagian detail tipis mungkin memudar.');
  }
  if (noiseSeverity === 'moderate' || noiseSeverity === 'severe') {
    warnings.push('Noise latar tinggi — peredaman noise pelindung tepi huruf aktif.');
  }

  return {
    width: w,
    height: h,
    blurScore: Math.round(blurScore * 10) / 10,
    blurSeverity,
    noiseScore,
    noiseSeverity,
    shadowSeverity,
    shadowLevel,
    glareRatio: Math.round(glareRatio * 10000) / 10000,
    glareSeverity,
    unevenLightingScore,
    exposureQuality,
    meanLuminance: Math.round(meanLuminance),
    textRegionContrast: Math.round(textRegionContrast),
    chromaRatio: Math.round(chromaRatio * 10000) / 10000,
    textEdgeDensity: Math.round(textEdgeDensity * 10000) / 10000,
    documentClass,
    documentClassLabel: getDocumentClassLabel(documentClass),
    needsAiRestoration,
    aiJustificationReasons,
    warnings,
  };
}

/**
 * Targeted specular glare suppression.
 * Compresses clipped bright neutral flash hotspots back toward surrounding local paper tone
 * and gently deepens nearby faint ink transitions without altering clean white paper margins.
 */
export function suppressSpecularGlare(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  strength = 0.6
): void {
  const s = Math.max(0, Math.min(1, strength));
  if (s <= 0.02 || w < 8 || h < 8) return;

  const pixelCount = w * h;
  const lum = computeLuminanceBuffer(data, w, h);
  const lumFloat = new Float32Array(pixelCount);
  let meanLum = 0;
  for (let i = 0; i < pixelCount; i++) {
    lumFloat[i] = lum[i];
    meanLum += lum[i];
  }
  meanLum /= pixelCount;

  // Estimate smooth broad background envelope to separate localized glare from uniform white paper
  const radius = Math.max(6, Math.min(24, Math.round(Math.min(w, h) / 18)));
  const localEnv = separableBoxBlur(lumFloat, w, h, radius);

  for (let i = 0; i < pixelCount; i++) {
    const idx = i * 4;
    const r = data[idx];
    const g = data[idx + 1];
    const b = data[idx + 2];
    const l = lum[i];
    const chroma = Math.max(r, g, b) - Math.min(r, g, b);

    // Only touch bright low-chroma pixels that exceed broader paper brightness (true glare hotspots)
    if (l > 232 && chroma < 18 && localEnv[i] > meanLum + 10) {
      const excess = (l - 226) / 29; // 0..1
      const localSurround = Math.min(238, Math.max(meanLum + 16, localEnv[i] - 10));
      const targetLuma = l - (l - localSurround) * excess * s * 0.72;
      const ratio = l > 1 ? targetLuma / l : 1;
      data[idx] = clampByte(r * ratio);
      data[idx + 1] = clampByte(g * ratio);
      data[idx + 2] = clampByte(b * ratio);
    }
  }
}

/**
 * Constrained edge-preserving iterative blur recovery (1-2 passes).
 * Recovers mild-to-moderate defocus/motion blur on character edges using a Gaussian-weighted
 * residual with flat-region dead-zone (zero paper-noise amplification) and tight overshoot
 * clamping (zero white ringing halos around small characters, decimals, or thin strokes).
 */
export function recoverDocumentBlur(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  iterations = 1,
  amount = 45
): void {
  const passes = Math.max(0, Math.min(2, Math.round(iterations)));
  if (passes === 0 || amount <= 2 || w < 3 || h < 3) return;

  const gain = (Math.min(80, amount) / 100) * 1.15;
  const deadZone = 5;
  const maxOvershoot = 34;

  for (let pass = 0; pass < passes; pass++) {
    const copy = new Uint8ClampedArray(data);
    const passGain = pass === 0 ? gain : gain * 0.65;

    for (let y = 1; y < h - 1; y++) {
      const row = y * w;
      for (let x = 1; x < w - 1; x++) {
        const idx = (row + x) * 4;
        const tl = idx - w * 4 - 4;
        const t = idx - w * 4;
        const tr = idx - w * 4 + 4;
        const l = idx - 4;
        const r = idx + 4;
        const bl = idx + w * 4 - 4;
        const b = idx + w * 4;
        const br = idx + w * 4 + 4;

        for (let c = 0; c < 3; c++) {
          const center = copy[idx + c];
          // 3x3 Gaussian kernel [1 2 1; 2 4 2; 1 2 1] / 16
          const blur =
            (copy[tl + c] +
              copy[tr + c] +
              copy[bl + c] +
              copy[br + c] +
              (copy[t + c] + copy[b + c] + copy[l + c] + copy[r + c]) * 2 +
              center * 4) *
            0.0625;
          const residual = center - blur;
          if (Math.abs(residual) <= deadZone) continue;

          // Asymmetric boost: slightly stronger darkening on dark ink strokes, gentler brightening on paper
          const directional = residual < 0 ? 1.12 : 0.85;
          const delta = Math.max(
            -maxOvershoot,
            Math.min(maxOvershoot, residual * passGain * directional)
          );
          data[idx + c] = clampByte(center + delta);
        }
      }
    }
  }
}

/**
 * Adaptive deterministic restoration pipeline driven by AdaptiveCvParams.
 * Executes ONLY the necessary operations for the detected document class and degradations,
 * strictly protecting colored stamps, signatures, logos, thin strokes, and decimal points.
 */
export function applyAdaptiveRestorationPipeline(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  params: AdaptiveCvParams,
  manualAdjustments?: Partial<ImageAdjustments>
): Uint8ClampedArray {
  const pixelCount = w * h;

  // Step A: Targeted specular glare suppression (only when glare is detected)
  if (params.glareSuppressionStrength > 0.04) {
    suppressSpecularGlare(data, w, h, params.glareSuppressionStrength);
  }

  // Step B: Edge-preserving bilateral denoise (low rangeSigma preserves thin strokes & decimals)
  if (params.denoiseStrength > 0.02) {
    denoiseEdgePreserving(data, w, h, params.denoiseStrength, params.denoiseRangeSigma);
  }

  // Step C: Morphological shadow removal, illumination normalization & chroma-protected paper cleanup
  if (params.shadowLiftStrength > 0.02 || params.inkDarkenOffset > 0 || params.inkGamma > 1.01) {
    normalizeIlluminationAndCleanup(data, w, h, {
      morphRadiusPx: Math.max(10, Math.min(64, Math.round(params.morphRadiusPx))),
      targetPaper: params.targetPaper,
      maxGain: params.maxGain,
      whiteFloor: params.whiteFloor,
      chromaProtectLimit: params.preserveColorStamps
        ? Math.min(params.chromaProtectLimit, 20)
        : params.chromaProtectLimit,
      inkGamma: params.inkGamma,
      inkDarkenOffset: params.inkDarkenOffset,
      saturationBoost: params.saturationBoost,
      shadowLiftStrength: params.shadowLiftStrength,
    });
  }

  // Step D: Selective Sauvola local readability blend (only when requested for receipts/photocopies/B&W)
  // When preserveColorStamps is true, strongly colored pixels (stamps, signatures, logos) bypass binarization!
  if (params.sauvolaBlend > 0.02) {
    const blend = Math.max(0, Math.min(1, params.sauvolaBlend));
    const lum = computeLuminanceBuffer(data, w, h);
    const sauvolaBuf = new Uint8ClampedArray(data);
    const radius = Math.max(7, Math.min(26, Math.round(Math.min(w, h) / 34)));
    applySauvolaThreshold(lum, sauvolaBuf, w, h, {
      radius,
      k: Math.max(0.1, Math.min(0.3, params.sauvolaK)),
      dynamicRange: 128,
      softBand: blend >= 0.9 ? 10 : 16,
      despeckle: true,
    });

    for (let i = 0; i < pixelCount; i++) {
      const idx = i * 4;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      const chroma = Math.max(r, g, b) - Math.min(r, g, b);

      if (params.preserveColorStamps && chroma >= 26) {
        // Keep colored stamps, signatures, and logos intact in full color
        continue;
      }

      const sv = sauvolaBuf[idx];
      if (params.targetMode === 'bw' || params.targetMode === 'receipt' || params.targetMode === 'grayscale') {
        const l = lum[i];
        const v = clampByte(sv * blend + l * (1 - blend));
        data[idx] = v;
        data[idx + 1] = v;
        data[idx + 2] = v;
      } else {
        // Subtle local contrast reinforcement in luminance channel while keeping natural color balance
        const l = Math.max(1, lum[i]);
        const targetL = sv * blend + l * (1 - blend);
        const ratio = Math.max(0.35, Math.min(1.45, targetL / l));
        data[idx] = clampByte(r * ratio);
        data[idx + 1] = clampByte(g * ratio);
        data[idx + 2] = clampByte(b * ratio);
      }
    }
  }

  // Step E: Constrained iterative blur recovery (only when blur was detected)
  if (params.deblurIterations > 0 && params.deblurAmount > 2) {
    recoverDocumentBlur(data, w, h, params.deblurIterations, params.deblurAmount);
  }

  // Step F: Optional manual user fine adjustments
  if (manualAdjustments) {
    const adj: ImageAdjustments = { ...DEFAULT_ADJUSTMENTS, ...manualAdjustments };
    const changed =
      adj.brightness !== 0 ||
      adj.contrast !== 0 ||
      adj.exposure !== 0 ||
      adj.saturation !== 0 ||
      adj.shadowReduction > 0 ||
      adj.sharpness !== DEFAULT_ADJUSTMENTS.sharpness;
    if (changed) {
      applyManualAdjustments(data, w, h, adj);
    }
  }

  return data;
}

/**
 * Evaluates a candidate image quantitatively against the original source pixels (WP-AI-01 Stages 9-11).
 * Measures readability, sharpness, illumination uniformity, glare control, and STRICT
 * structural/ink/color content preservation so corrupted, blanked, inverted, or over-processed
 * candidates are automatically rejected.
 */
export function evaluateRestoredCandidatePixels(
  originalData: Uint8ClampedArray,
  candidateData: Uint8ClampedArray,
  w: number,
  h: number,
  meta: {
    id: 'original' | 'fast_cv' | 'ai_restored';
    label: string;
    elapsedMs: number;
    estimatedMemoryMB: number;
    expectColorPreservation?: boolean;
  }
): CandidateEvaluation {
  const pixelCount = Math.max(1, w * h);
  const origLum = computeLuminanceBuffer(originalData, w, h);
  const candLum = computeLuminanceBuffer(candidateData, w, h);
  const candMetrics = analyzeDocumentPixels(candidateData, w, h);

  // Subsampled structural correlation, ink-stroke retention & color-stamp retention
  const stride = pixelCount > 240_000 ? 4 : pixelCount > 60_000 ? 2 : 1;
  let n = 0;
  let sumO = 0;
  let sumC = 0;
  for (let i = 0; i < pixelCount; i += stride) {
    sumO += origLum[i];
    sumC += candLum[i];
    n++;
  }
  const meanO = n > 0 ? sumO / n : 128;
  const meanC = n > 0 ? sumC / n : 128;

  let cov = 0;
  let varO = 0;
  let varC = 0;
  let origDarkStrokes = 0;
  let retainedDarkStrokes = 0;
  let origColored = 0;
  let retainedColored = 0;

  const origDarkCutoff = Math.max(40, meanO - 22);
  const candDarkCutoff = Math.min(220, meanC - 10);

  for (let i = 0; i < pixelCount; i += stride) {
    const o = origLum[i];
    const c = candLum[i];
    const dO = o - meanO;
    const dC = c - meanC;
    cov += dO * dC;
    varO += dO * dO;
    varC += dC * dC;

    if (o < origDarkCutoff) {
      origDarkStrokes++;
      if (c < candDarkCutoff || c < 185) {
        retainedDarkStrokes++;
      }
    }

    if (meta.expectColorPreservation) {
      const idx = i * 4;
      const oChroma =
        Math.max(originalData[idx], originalData[idx + 1], originalData[idx + 2]) -
        Math.min(originalData[idx], originalData[idx + 1], originalData[idx + 2]);
      if (oChroma >= 34 && o < 225) {
        origColored++;
        const cChroma =
          Math.max(candidateData[idx], candidateData[idx + 1], candidateData[idx + 2]) -
          Math.min(candidateData[idx], candidateData[idx + 1], candidateData[idx + 2]);
        if (cChroma >= 18) {
          retainedColored++;
        }
      }
    }
  }

  const stdO = Math.sqrt(varO / Math.max(1, n));
  const stdC = Math.sqrt(varC / Math.max(1, n));
  const correlation =
    stdO > 1 && stdC > 1 ? cov / (Math.sqrt(varO * varC) + 1e-6) : stdO <= 1 && stdC <= 1 ? 1 : 0;

  const inkRetention =
    origDarkStrokes > 12 ? retainedDarkStrokes / origDarkStrokes : 1;
  const colorRetention =
    meta.expectColorPreservation && origColored > 20 ? retainedColored / origColored : 1;

  // Component scores (0..100)
  const sharpnessScore = Math.min(100, Math.round((Math.log1p(candMetrics.blurScore) / Math.log1p(1400)) * 100));
  const readabilityScore = Math.min(100, Math.round((candMetrics.textRegionContrast / 215) * 100));
  const uniformityScore = Math.max(0, Math.min(100, 100 - Math.round(candMetrics.shadowSeverity * 0.85)));
  const glareControlScore = Math.max(0, Math.min(100, 100 - Math.round(candMetrics.glareRatio * 420)));
  const corrScore = Math.max(0, Math.min(100, Math.round(((correlation + 0.1) / 1.1) * 100)));
  const contentPreservationScore = Math.max(
    0,
    Math.min(
      100,
      Math.round(corrScore * 0.5 + inkRetention * 100 * 0.38 + colorRetention * 100 * 0.12)
    )
  );

  // Strict safety validation against blanked, inverted, hallucinated, or over-thresholded outputs
  let valid = true;
  let rejectionReason: string | undefined;

  if (meta.id !== 'original') {
    if (stdO >= 10 && stdC < 4) {
      valid = false;
      rejectionReason = 'Kandidat menghapus isi teks (gambar hampir polos).';
    } else if (correlation < 0.18) {
      valid = false;
      rejectionReason = 'Struktur gambar menyimpang terlalu jauh dari dokumen asli.';
    } else if (origDarkStrokes > 25 && inkRetention < 0.3) {
      valid = false;
      rejectionReason = 'Sebagian besar goresan teks hilang/memudar berlebihan.';
    } else if (contentPreservationScore < 42) {
      valid = false;
      rejectionReason = 'Skor pelestarian konten asli di bawah batas aman.';
    }
  }

  const noisePenalty = Math.min(14, candMetrics.noiseScore * 0.16);
  const rawOverall =
    readabilityScore * 0.34 +
    uniformityScore * 0.24 +
    sharpnessScore * 0.2 +
    contentPreservationScore * 0.14 +
    glareControlScore * 0.08 -
    noisePenalty;
  const overallScore = Math.max(0, Math.min(100, Math.round(rawOverall)));

  return {
    id: meta.id,
    label: meta.label,
    overallScore,
    readabilityScore,
    sharpnessScore,
    uniformityScore,
    glareControlScore,
    contentPreservationScore,
    valid,
    rejectionReason,
    elapsedMs: Math.max(0, Math.round(meta.elapsedMs)),
    estimatedMemoryMB: Number(meta.estimatedMemoryMB.toFixed(1)),
  };
}

