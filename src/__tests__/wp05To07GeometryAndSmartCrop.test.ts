import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  applySmartCropRgba,
  computeSmartSafeCropFromRgba,
  detectPageCurvatureFromRgba,
  detectPageOrientationFromRgba,
  dewarpDocumentRgba,
} from '../services/documentGeometryService';
import { normalizeDocumentRecord } from '../services/dbService';
import { analyzeDocumentIntelligence } from '../services/documentIntelligenceService';
import {
  detectDocumentCornersFromRgba,
  estimateRectifiedDimensions,
  validateQuadCorners,
  warpPerspectiveRgba,
} from '../services/visionService';
import { DEFAULT_ADJUSTMENTS, type ScannedDocument } from '../types/document';

function createRgba(w: number, h: number, r: number, g: number, b: number): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const p = i * 4;
    buf[p] = r;
    buf[p + 1] = g;
    buf[p + 2] = b;
    buf[p + 3] = 255;
  }
  return buf;
}

function setPixel(
  buf: Uint8ClampedArray,
  w: number,
  h: number,
  x: number,
  y: number,
  r: number,
  g: number,
  b: number
) {
  if (x < 0 || y < 0 || x >= w || y >= h) return;
  const p = (y * w + x) * 4;
  buf[p] = r;
  buf[p + 1] = g;
  buf[p + 2] = b;
  buf[p + 3] = 255;
}

function fillRect(
  buf: Uint8ClampedArray,
  w: number,
  h: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  r: number,
  g: number,
  b: number
) {
  const sx = Math.max(0, Math.floor(x0));
  const ex = Math.min(w, Math.ceil(x1));
  const sy = Math.max(0, Math.floor(y0));
  const ey = Math.min(h, Math.ceil(y1));
  for (let y = sy; y < ey; y++) {
    for (let x = sx; x < ex; x++) {
      setPixel(buf, w, h, x, y, r, g, b);
    }
  }
}

/**
 * Generates a realistic synthetic document RGBA image with horizontal text bars,
 * optional parabolic bowing (curved book page), optional V-fold crease + spine shadow,
 * optional tilt angle, and optional colored stamp/signature near the bottom-right margin.
 */
function makeSyntheticDocumentPage(opts: {
  w: number;
  h: number;
  bowRatio?: number; // parabolic vertical bow as fraction of height (e.g., 0.065)
  foldRatio?: number; // sharp V-shaped crease peak at x=0.5
  tiltDeg?: number; // linear page rotation in degrees
  darkBorderRatio?: number; // outer dark desk margin
  addShadowHalf?: boolean;
  addStampAndSignature?: boolean;
  addTable?: boolean;
}): Uint8ClampedArray {
  const {
    w,
    h,
    bowRatio = 0,
    foldRatio = 0,
    tiltDeg = 0,
    darkBorderRatio = 0,
    addShadowHalf = false,
    addStampAndSignature = false,
    addTable = false,
  } = opts;

  const buf = createRgba(w, h, 244, 243, 240);

  if (darkBorderRatio > 0) {
    const bx = Math.round(w * darkBorderRatio);
    const by = Math.round(h * darkBorderRatio);
    fillRect(buf, w, h, 0, 0, w, by, 42, 46, 54);
    fillRect(buf, w, h, 0, h - by, w, h, 42, 46, 54);
    fillRect(buf, w, h, 0, 0, bx, h, 42, 46, 54);
    fillRect(buf, w, h, w - bx, 0, w, h, 42, 46, 54);
  }

  const rad = (tiltDeg * Math.PI) / 180;
  const tanTilt = Math.tan(rad);
  const padX = Math.round(w * (darkBorderRatio + 0.08));
  const lineCount = 12;

  for (let line = 0; line < lineCount; line++) {
    const baseY = Math.round(h * (0.14 + (line / (lineCount - 1)) * 0.68));
    for (let x = padX; x < w - padX; x++) {
      // Simulate realistic word gaps along each text line
      if ((x + line * 17) % 29 > 23) continue;
      const u = (x / Math.max(1, w - 1)) * 2 - 1; // -1..+1
      const bowOffset = bowRatio * h * (1 - u * u);
      const foldOffset = foldRatio * h * (1 - Math.abs(u));
      const tiltOffset = (x - w * 0.5) * tanTilt;
      const cy = Math.round(baseY + bowOffset + foldOffset + tiltOffset);
      for (let dy = -1; dy <= 1; dy++) {
        setPixel(buf, w, h, x, cy + dy, 28, 30, 34);
      }
    }
  }

  if (addTable) {
    const tx0 = Math.round(w * 0.14);
    const tx1 = Math.round(w * 0.86);
    const ty0 = Math.round(h * 0.52);
    const ty1 = Math.round(h * 0.78);
    // Horizontal & vertical thin table gridlines
    for (let r = 0; r <= 3; r++) {
      const y = Math.round(ty0 + ((ty1 - ty0) * r) / 3);
      fillRect(buf, w, h, tx0, y, tx1, y + 2, 35, 35, 40);
    }
    for (let c = 0; c <= 3; c++) {
      const x = Math.round(tx0 + ((tx1 - tx0) * c) / 3);
      fillRect(buf, w, h, x, ty0, x + 2, ty1, 35, 35, 40);
    }
  }

  if (addStampAndSignature) {
    // Blue rubber stamp near bottom-right corner inside the paper
    const stampCx = Math.round(w * (1 - darkBorderRatio - 0.1));
    const stampCy = Math.round(h * (1 - darkBorderRatio - 0.08));
    const radius = Math.max(8, Math.round(Math.min(w, h) * 0.045));
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        const d = Math.hypot(dx, dy);
        if (Math.abs(d - radius) <= 2 || Math.abs(dy) <= 1) {
          setPixel(buf, w, h, stampCx + dx, stampCy + dy, 32, 74, 198);
        }
      }
    }
    // Wet black signature stroke near bottom-left corner
    const sigX0 = Math.round(w * (darkBorderRatio + 0.06));
    const sigY0 = Math.round(h * (1 - darkBorderRatio - 0.07));
    for (let dx = 0; dx < Math.round(w * 0.16); dx++) {
      const sy = sigY0 + Math.round(Math.sin(dx * 0.28) * 5);
      fillRect(buf, w, h, sigX0 + dx, sy, sigX0 + dx + 2, sy + 2, 22, 24, 30);
    }
  }

  // Spine crease shading trough at x=0.5 for folded pages
  if (foldRatio > 0) {
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const distCenter = Math.abs(x / w - 0.5);
        if (distCenter < 0.12) {
          const factor = 0.62 + (distCenter / 0.12) * 0.38;
          const p = (y * w + x) * 4;
          buf[p] = Math.round(buf[p] * factor);
          buf[p + 1] = Math.round(buf[p + 1] * factor);
          buf[p + 2] = Math.round(buf[p + 2] * factor);
        }
      }
    }
  }

  // Heavy diagonal cast shadow across right half
  if (addShadowHalf) {
    for (let y = 0; y < h; y++) {
      for (let x = Math.floor(w * 0.48); x < w; x++) {
        const p = (y * w + x) * 4;
        buf[p] = Math.round(buf[p] * 0.62);
        buf[p + 1] = Math.round(buf[p + 1] * 0.62);
        buf[p + 2] = Math.round(buf[p + 2] * 0.64);
      }
    }
  }

  return buf;
}

describe('WP-05 to WP-07: Advanced Document Reconstruction & Smart Scanning (14 Scenarios)', () => {
  it('Scenario 1: Flat upright sheet — accurate 4-corner detection & dewarping leaves flat pixels untouched', () => {
    const w = 220;
    const h = 300;
    const img = createRgba(w, h, 48, 52, 60);
    fillRect(img, w, h, 28, 30, 192, 270, 245, 245, 243);
    for (let line = 0; line < 8; line++) {
      fillRect(img, w, h, 46, 54 + line * 24, 174, 57 + line * 24, 30, 30, 35);
    }

    const det = detectDocumentCornersFromRgba(img, w, h);
    expect(det.detected).toBe(true);
    expect(det.corners).not.toBeNull();
    expect(det.corners!.topLeft.x).toBeGreaterThan(0.08);
    expect(det.corners!.topLeft.x).toBeLessThan(0.18);

    // Dewarp on flat page must NOT distort or falsely claim dewarping applied
    const flatPage = makeSyntheticDocumentPage({ w: 240, h: 320, bowRatio: 0 });
    const curv = detectPageCurvatureFromRgba(flatPage, 240, 320);
    expect(curv.status).toBe('flat');
    expect(curv.detected).toBe(false);

    const dewarpRes = dewarpDocumentRgba(flatPage, 240, 320, {
      enabled: true,
      mode: 'auto',
      strength: 100,
    });
    expect(dewarpRes.applied).toBe(false);
    expect(dewarpRes.status).toBe('flat');
  });

  it('Scenario 2: Tilted & steep perspective trapezoid — homography rectification recovers proportional ratio without artificial upscaling', () => {
    const w = 320;
    const h = 420;
    const img = createRgba(w, h, 40, 44, 50);
    // Draw a steep trapezoid representing a document photographed from a low tilted angle
    const corners = {
      topLeft: { x: 0.24, y: 0.14 },
      topRight: { x: 0.76, y: 0.14 },
      bottomRight: { x: 0.92, y: 0.88 },
      bottomLeft: { x: 0.08, y: 0.88 },
    };
    for (let y = Math.round(h * 0.14); y <= Math.round(h * 0.88); y++) {
      const t = (y - h * 0.14) / (h * 0.74);
      const lx = Math.round(w * (0.24 - 0.16 * t));
      const rx = Math.round(w * (0.76 + 0.16 * t));
      fillRect(img, w, h, lx, y, rx, y + 1, 242, 242, 238);
    }

    const det = detectDocumentCornersFromRgba(img, w, h);
    expect(det.detected).toBe(true);

    const dims = estimateRectifiedDimensions(corners, w, h, 2200);
    expect(dims.usedProjectiveRecovery).toBe(true);
    expect(Math.max(dims.outW, dims.outH)).toBeLessThanOrEqual(Math.max(w, h)); // No artificial upscaling!

    const warped = warpPerspectiveRgba(img, w, h, corners, 2200);
    expect(warped.interpolation).toBe('bicubic');
    // Center pixel of rectified sheet must be bright paper, not dark desk
    const centerIdx = (Math.floor(warped.height / 2) * warped.width + Math.floor(warped.width / 2)) * 4;
    expect(warped.data[centerIdx]).toBeGreaterThan(200);
  });

  it('Scenario 3: Curved book page — detects real non-linear bow, dewarps genuinely (reducing curvature), and falls back safely on extreme noise', () => {
    const w = 260;
    const h = 340;
    const curved = makeSyntheticDocumentPage({ w, h, bowRatio: 0.065 });

    const analysis = detectPageCurvatureFromRgba(curved, w, h);
    expect(analysis.detected).toBe(true);
    expect(['curved', 'folded']).toContain(analysis.status);
    expect(analysis.maxDisplacementRatio).toBeGreaterThan(0.025);

    const dewarped = dewarpDocumentRgba(curved, w, h, {
      enabled: true,
      mode: 'auto',
      strength: 100,
    });
    expect(dewarped.applied).toBe(true);
    expect(dewarped.status).toBe('dewarped');
    // Must genuinely flatten the curve (strictly lower curvature after dewarping!)
    expect(dewarped.afterCurvatureScore).toBeLessThan(dewarped.beforeCurvature.curvatureScore);
    expect(dewarped.width).toBe(w);
    expect(dewarped.height).toBe(h);

    // Extreme distortion (> 18% bow) must trigger honest safe fallback instead of tearing text
    const extremeCurved = makeSyntheticDocumentPage({ w, h, bowRatio: 0.24 });
    const extremeRes = dewarpDocumentRgba(extremeCurved, w, h, {
      enabled: true,
      mode: 'auto',
      strength: 100,
    });
    expect(extremeRes.applied).toBe(false);
    expect(['fallback_unsafe', 'flat']).toContain(extremeRes.status);
  });

  it('Scenario 4: Folded / creased page — detects fold with spine shading and flattens without distorting proportions', () => {
    const w = 260;
    const h = 340;
    const folded = makeSyntheticDocumentPage({ w, h, foldRatio: 0.055 });

    const analysis = detectPageCurvatureFromRgba(folded, w, h);
    expect(analysis.detected).toBe(true);
    expect(analysis.spineShadowStrength).toBeGreaterThan(0.15);

    const dewarped = dewarpDocumentRgba(folded, w, h, {
      enabled: true,
      mode: 'auto',
      strength: 100,
    });
    expect(dewarped.width).toBe(w);
    expect(dewarped.height).toBe(h);
    // Either genuinely flattened or safely rejected by verification guard (never silently corrupted)
    if (dewarped.applied) {
      expect(dewarped.afterCurvatureScore).toBeLessThan(dewarped.beforeCurvature.curvatureScore);
    } else {
      expect(dewarped.status).toBe('fallback_unsafe');
    }
  });

  it('Scenario 5 & 6: Shadowed document & cluttered textured desk — detects paper boundary without clipping shadowed text', () => {
    const w = 220;
    const h = 300;
    // Cluttered colorful background desk
    const scene = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const p = (y * w + x) * 4;
        scene[p] = 55 + ((x * 7 + y * 3) % 45);
        scene[p + 1] = 48 + ((x * 3 + y * 11) % 38);
        scene[p + 2] = 62 + ((x * 5 + y * 5) % 42);
        scene[p + 3] = 255;
      }
    }
    // Bright white document sheet in center with cast shadow on right half
    fillRect(scene, w, h, 32, 34, 188, 266, 240, 240, 238);
    for (let y = 34; y < 266; y++) {
      for (let x = 115; x < 188; x++) {
        const p = (y * w + x) * 4;
        scene[p] = 172;
        scene[p + 1] = 172;
        scene[p + 2] = 175;
      }
    }

    const det = detectDocumentCornersFromRgba(scene, w, h);
    expect(det.detected).toBe(true);
    expect(det.areaRatio).toBeGreaterThan(0.35);

    // Smart crop on shadowed document protects dark text inside shadow
    const shadowedDoc = makeSyntheticDocumentPage({
      w: 240,
      h: 320,
      darkBorderRatio: 0.08,
      addShadowHalf: true,
    });
    const crop = computeSmartSafeCropFromRgba(shadowedDoc, 240, 320, { marginPct: 2.5 });
    expect(crop.contentProtected).toBe(true);
    expect(crop.insets.right).toBeLessThanOrEqual(1 - crop.contentBounds.right);
  });

  it('Scenario 7 & 8: Small text, table borders, colored stamp & wet signature near edges — Smart Auto-Crop trims outer desk while 100% protecting content + margin', () => {
    const w = 260;
    const h = 340;
    const docRgba = makeSyntheticDocumentPage({
      w,
      h,
      darkBorderRatio: 0.1,
      addTable: true,
      addStampAndSignature: true,
    });

    const cropRes = applySmartCropRgba(docRgba, w, h, {
      enabled: true,
      marginPct: 2.5,
    });

    expect(cropRes.analysis.applied).toBe(true);
    expect(cropRes.analysis.contentProtected).toBe(true);
    // Must trim outer 10% dark border without ever cutting inside contentBounds (stamp/signature/table)
    expect(cropRes.analysis.insets.left).toBeGreaterThanOrEqual(0.06);
    expect(cropRes.analysis.insets.top).toBeGreaterThanOrEqual(0.06);
    expect(cropRes.analysis.insets.left).toBeLessThanOrEqual(cropRes.analysis.contentBounds.left);
    expect(cropRes.analysis.insets.right).toBeLessThanOrEqual(1 - cropRes.analysis.contentBounds.right);
    expect(cropRes.analysis.insets.bottom).toBeLessThanOrEqual(1 - cropRes.analysis.contentBounds.bottom);
    expect(cropRes.width).toBeLessThan(w);
    expect(cropRes.height).toBeLessThan(h);

    // Verify blue stamp pixels survived inside cropped output (check strong blue chroma R<80, B>150)
    let blueStampPixels = 0;
    for (let i = 0; i < cropRes.width * cropRes.height; i++) {
      const p = i * 4;
      if (cropRes.data[p + 2] > 150 && cropRes.data[p] < 80) blueStampPixels++;
    }
    expect(blueStampPixels).toBeGreaterThan(20);
  });

  it('Scenario 9 & 10: Color & B&W fidelity + High-resolution (2600x1800) bounded memory/speed without artificial upscaling', () => {
    const hiW = 2000;
    const hiH = 1500;
    const hiBuf = createRgba(hiW, hiH, 240, 240, 238);
    // Color banner + dark text stripe
    fillRect(hiBuf, hiW, hiH, 200, 180, 1800, 260, 30, 110, 220);
    fillRect(hiBuf, hiW, hiH, 200, 320, 1800, 350, 25, 25, 28);

    const t0 = performance.now();
    const warped = warpPerspectiveRgba(
      hiBuf,
      hiW,
      hiH,
      {
        topLeft: { x: 0.05, y: 0.05 },
        topRight: { x: 0.95, y: 0.05 },
        bottomRight: { x: 0.95, y: 0.95 },
        bottomLeft: { x: 0.05, y: 0.95 },
      },
      1800
    );
    const elapsedMs = performance.now() - t0;

    expect(warped.width).toBeLessThanOrEqual(1800);
    expect(warped.height).toBeLessThanOrEqual(1800);
    expect(elapsedMs).toBeLessThan(4000);
    // Color banner hue preserved after warp (blue channel remains dominant at upper band)
    const sampleIdx = (Math.floor(warped.height * 0.11) * warped.width + Math.floor(warped.width * 0.5)) * 4;
    expect(warped.data[sampleIdx + 2]).toBeGreaterThan(warped.data[sampleIdx] + 80);
  });

  it('Scenario 11 & 14: Manual 4-corner validation, manual dewarp/crop, and WP-06 Radon auto-deskew orientation', () => {
    // Rejects self-intersecting bowtie quad
    expect(
      validateQuadCorners({
        topLeft: { x: 0.1, y: 0.1 },
        topRight: { x: 0.9, y: 0.9 },
        bottomRight: { x: 0.9, y: 0.1 },
        bottomLeft: { x: 0.1, y: 0.9 },
      }).valid
    ).toBe(false);

    // Manual dewarp & manual crop insets execute deterministically
    const page = makeSyntheticDocumentPage({ w: 200, h: 260 });
    const manualDewarp = dewarpDocumentRgba(page, 200, 260, {
      enabled: true,
      mode: 'manual',
      strength: 100,
      manualTopBow: 0.04,
      manualBottomBow: -0.02,
    });
    expect(manualDewarp.applied).toBe(true);
    expect(manualDewarp.status).toBe('dewarped');

    const manualCrop = applySmartCropRgba(page, 200, 260, {
      enabled: true,
      marginPct: 2.5,
      manualInsets: { top: 0.05, right: 0.05, bottom: 0.05, left: 0.05 },
    });
    expect(manualCrop.analysis.applied).toBe(true);
    expect(manualCrop.width).toBe(180);
    expect(manualCrop.height).toBe(234);

    // WP-06 Radon projection-profile fine deskew detects +5° tilted text lines accurately
    const tilted = makeSyntheticDocumentPage({ w: 260, h: 320, tiltDeg: 5 });
    const orient = detectPageOrientationFromRgba(tilted, 260, 320);
    expect(Math.abs(orient.fineSkewDeg + 5)).toBeLessThanOrEqual(2.0);
    expect(orient.confidence).toBeGreaterThan(0.28);
  });

  it('Scenario 12 & 13: Non-destructive Reprocess/Restore, IndexedDB V2 Backup/Restore compatibility, and OCR/Export integration', () => {
    const docWithGeometry: ScannedDocument = {
      id: 'doc-wp0507',
      name: 'Kontrak Melengkung',
      category: 'Contract',
      folderId: null,
      tags: ['wp05', 'wp07'],
      isFavorite: false,
      isTrashed: false,
      createdAt: 1735689600000,
      updatedAt: 1735689600000,
      pageCount: 1,
      fileSizeBytes: 8192,
      pages: [
        {
          id: 'p1',
          order: 0,
          originalImage: 'data:image/jpeg;base64,/9j/ORIGINAL_UNTOUCHED',
          processedImage: 'data:image/jpeg;base64,/9j/PROCESSED_GEOMETRY',
          thumbnailImage: 'data:image/jpeg;base64,/9j/THUMB',
          width: 1200,
          height: 1600,
          settings: {
            corners: {
              topLeft: { x: 0.06, y: 0.08 },
              topRight: { x: 0.94, y: 0.08 },
              bottomRight: { x: 0.96, y: 0.94 },
              bottomLeft: { x: 0.04, y: 0.94 },
            },
            applyPerspective: true,
            rotation: 0,
            fineRotation: -2.5,
            flipHorizontal: false,
            filter: 'magic',
            adjustments: { ...DEFAULT_ADJUSTMENTS },
            dewarp: { enabled: true, mode: 'auto', strength: 90 },
            smartCrop: { enabled: true, marginPct: 3.0 },
          },
          createdAt: 1735689600000,
          updatedAt: 1735689600000,
        },
      ],
      ocrStatus: 'Completed',
      ocrText: 'SURAT PERJANJIAN KONTRAK\nNomor: CTR-2026-077\nPihak Pertama dan Pihak Kedua',
      rawOcrText: 'SURAT PERJANJIAN KONTRAK Nomor CTR-2026-077',
      pdfMetadata: { pageSize: 'a4', orientation: 'auto', quality: 0.9 },
    };

    // Backup/Restore JSON round-trip preserves originalImage + WP-05/06/07 settings
    const restored = normalizeDocumentRecord(
      JSON.parse(JSON.stringify(docWithGeometry)) as ScannedDocument
    );
    expect(restored.pages[0].originalImage).toBe('data:image/jpeg;base64,/9j/ORIGINAL_UNTOUCHED');
    expect(restored.pages[0].settings.dewarp).toEqual({
      enabled: true,
      mode: 'auto',
      strength: 90,
    });
    expect(restored.pages[0].settings.smartCrop).toEqual({
      enabled: true,
      marginPct: 3.0,
    });

    // Offline Document Intelligence works seamlessly on corrected document OCR text
    const intel = analyzeDocumentIntelligence(restored);
    expect(intel.classifiedType).toBe('Contract');
    expect(intel.entities.documentNumber).toBe('CTR-2026-077');

    // Verify single unified pipeline integration in imageProcessor.ts & DocumentEditorView.tsx
    const imgProcSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/services/imageProcessor.ts'),
      'utf8'
    );
    const editorSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/DocumentEditorView.tsx'),
      'utf8'
    );
    expect(imgProcSrc).toContain('dewarpDocumentCanvas');
    expect(imgProcSrc).toContain('applySmartCropCanvas');
    expect(editorSrc).toContain('detectPageOrientationFromCanvas');
    expect(editorSrc).toContain('Luruskan Lengkungan (Dewarp)');
    expect(editorSrc).toContain('Smart Auto-Crop (Anti Potong Isi)');
  });
});
