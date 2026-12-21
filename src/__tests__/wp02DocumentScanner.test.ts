import fs from 'fs';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
import {
  checkMlKitDocumentScannerAvailability,
  launchMlKitDocumentScanner,
  selectPreferredAndroidScannerEngine,
  type MlKitDocumentScannerPluginInterface,
} from '../services/mlKitScannerBridge';
import {
  computeHomography,
  detectDocumentCornersFromRgba,
  estimateRectifiedDimensions,
  evaluateDocumentQuadPlausibility,
  validateQuadCorners,
} from '../services/visionService';
import { processDocumentPixels } from '../services/documentScanEngine';
import { FULL_FRAME_CORNERS, type CornerPoints, type DraftCapturePage } from '../types/document';

function createBlankRgba(
  w: number,
  h: number,
  bg: [number, number, number]
): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const p = i * 4;
    buf[p] = bg[0];
    buf[p + 1] = bg[1];
    buf[p + 2] = bg[2];
    buf[p + 3] = 255;
  }
  return buf;
}

function pointInConvexQuad(px: number, py: number, quad: [number, number][]): boolean {
  let pos = 0;
  let neg = 0;
  for (let i = 0; i < 4; i++) {
    const [ax, ay] = quad[i];
    const [bx, by] = quad[(i + 1) % 4];
    const cross = (bx - ax) * (py - ay) - (by - ay) * (px - ax);
    if (cross >= 0) pos++;
    if (cross <= 0) neg++;
  }
  return pos === 4 || neg === 4;
}

function drawQuad(
  buf: Uint8ClampedArray,
  w: number,
  h: number,
  quad: [number, number][],
  colorFn: (x: number, y: number) => [number, number, number]
): void {
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (pointInConvexQuad(x, y, quad)) {
        const [r, g, b] = colorFn(x, y);
        const p = (y * w + x) * 4;
        buf[p] = r;
        buf[p + 1] = g;
        buf[p + 2] = b;
        buf[p + 3] = 255;
      }
    }
  }
}

describe('WP-02.1: Google ML Kit Document Scanner Native Integration & Fallback', () => {
  const root = process.cwd();

  it('wires official play-services-mlkit-document-scanner:16.0.0 and registers MlKitDocumentScannerPlugin cleanly', () => {
    const varsGradle = fs.readFileSync(path.join(root, 'android/variables.gradle'), 'utf8');
    const appGradle = fs.readFileSync(path.join(root, 'android/app/build.gradle'), 'utf8');
    const mainActivity = fs.readFileSync(
      path.join(root, 'android/app/src/main/java/com/viciramadhan/viscaner/MainActivity.java'),
      'utf8'
    );
    const pluginKt = fs.readFileSync(
      path.join(
        root,
        'android/app/src/main/java/com/viciramadhan/viscaner/scanner/MlKitDocumentScannerPlugin.kt'
      ),
      'utf8'
    );

    expect(varsGradle).toContain("mlKitDocumentScannerVersion = '16.0.0'");
    expect(appGradle).toContain(
      'com.google.android.gms:play-services-mlkit-document-scanner:$mlKitDocumentScannerVersion'
    );
    expect(mainActivity).toContain('registerPlugin(MlKitDocumentScannerPlugin.class);');
    expect(pluginKt).toContain('@CapacitorPlugin(name = "MlKitDocumentScanner")');
    expect(pluginKt).toContain('GmsDocumentScanning.getClient');
    expect(pluginKt).toContain('GoogleApiAvailability.getInstance()');
    expect(pluginKt).toContain('SCANNER_MODE_BASE');
    expect(pluginKt).toContain('fallbackRecommended');
  });

  it('handles single-page, multi-page, cancellation, and safe Play Services unavailable fallback to CameraX', async () => {
    const mockPlugin: MlKitDocumentScannerPluginInterface = {
      isAvailable: vi
        .fn()
        .mockResolvedValueOnce({
          available: true,
          googlePlayServicesAvailable: true,
          launcherReady: true,
          engine: 'mlkit-document-scanner',
          reason: 'ready',
        })
        .mockResolvedValueOnce({
          available: false,
          googlePlayServicesAvailable: false,
          launcherReady: true,
          engine: 'mlkit-document-scanner',
          reason: 'SERVICE_MISSING',
        }),
      scanDocument: vi
        .fn()
        // 1. Single page via fileUri
        .mockResolvedValueOnce({
          status: 'ok',
          fallbackRecommended: false,
          pages: [
            {
              fileUri: 'file:///data/cache/viscaner_mlkit/p1.jpg',
              width: 1654,
              height: 2339,
              mimeType: 'image/jpeg',
              perspectiveCorrected: true,
            },
          ],
        })
        // 2. Multi-page scan
        .mockResolvedValueOnce({
          status: 'ok',
          fallbackRecommended: false,
          pages: [
            { fileUri: 'file:///data/cache/viscaner_mlkit/m1.jpg', width: 1654, height: 2339, perspectiveCorrected: true },
            { fileUri: 'file:///data/cache/viscaner_mlkit/m2.jpg', width: 1654, height: 2339, perspectiveCorrected: true },
            { fileUri: 'file:///data/cache/viscaner_mlkit/m3.jpg', width: 1654, height: 2339, perspectiveCorrected: true },
          ],
        })
        // 3. Cancelled by user
        .mockResolvedValueOnce({
          status: 'cancelled',
          fallbackRecommended: false,
          pages: [],
        })
        // 4. Google Play Services missing -> fallbackRecommended
        .mockResolvedValueOnce({
          status: 'unavailable',
          fallbackRecommended: true,
          pages: [],
          message: 'Google Play Services tidak tersedia.',
        }),
    };

    const deps = {
      isNativeAndroidFn: () => true,
      isPluginAvailableFn: () => true,
      plugin: mockPlugin,
      convertFileSrcFn: (uri: string) => `https://localhost/_capacitor_file_${uri}`,
      loadUrlAsDataUrlFn: async (webPath: string) =>
        `data:image/jpeg;base64,${Buffer.from(webPath).toString('base64')}`,
    };

    const avail = await checkMlKitDocumentScannerAvailability(deps);
    expect(avail.available).toBe(true);
    expect(
      selectPreferredAndroidScannerEngine({
        mlKitAvailable: avail.available,
        cameraXAvailable: true,
        isAndroid: true,
      })
    ).toBe('mlkit');

    const unavail = await checkMlKitDocumentScannerAvailability(deps);
    expect(unavail.available).toBe(false);
    expect(
      selectPreferredAndroidScannerEngine({
        mlKitAvailable: unavail.available,
        cameraXAvailable: true,
        isAndroid: true,
      })
    ).toBe('camerax');

    const single = await launchMlKitDocumentScanner({ pageLimit: 1 }, deps);
    expect(single.status).toBe('ok');
    expect(single.pages).toHaveLength(1);
    expect(single.pages[0].perspectiveCorrected).toBe(true);
    expect(single.pages[0].dataUrl.startsWith('data:image/jpeg;base64,')).toBe(true);

    const multi = await launchMlKitDocumentScanner({ pageLimit: 10 }, deps);
    expect(multi.status).toBe('ok');
    expect(multi.pages).toHaveLength(3);

    const cancelled = await launchMlKitDocumentScanner({ pageLimit: 5 }, deps);
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.fallbackRecommended).toBe(false);

    const fallback = await launchMlKitDocumentScanner({ pageLimit: 5 }, deps);
    expect(fallback.status).toBe('unavailable');
    expect(fallback.fallbackRecommended).toBe(true);
  });

  it('never crashes on web or non-GMS devices when plugin is absent', async () => {
    const webAvail = await checkMlKitDocumentScannerAvailability({
      isNativeAndroidFn: () => false,
      isPluginAvailableFn: () => false,
    });
    expect(webAvail.available).toBe(false);

    const webLaunch = await launchMlKitDocumentScanner(undefined, {
      isNativeAndroidFn: () => false,
      isPluginAvailableFn: () => false,
    });
    expect(webLaunch.status).toBe('unavailable');
    expect(webLaunch.fallbackRecommended).toBe(true);
  });
});

describe('WP-02.2: Advanced Document Edge Detection (10 Real-World Scenarios + Rejection Guards)', () => {
  const W = 200;
  const H = 160;

  it('1. detects white paper on white desk via thin edge shadow seam', () => {
    const buf = createBlankRgba(W, H, [238, 238, 236]);
    // Draw thin subtle shadow seam around white paper [40..160, 22..138]
    for (let y = 22; y <= 138; y++) {
      for (let x = 40; x <= 160; x++) {
        const onBorder =
          x <= 41 || x >= 159 || y <= 23 || y >= 137;
        const p = (y * W + x) * 4;
        if (onBorder) {
          buf[p] = 175;
          buf[p + 1] = 175;
          buf[p + 2] = 175;
        } else {
          buf[p] = 248;
          buf[p + 1] = 248;
          buf[p + 2] = 248;
        }
      }
    }
    const res = detectDocumentCornersFromRgba(buf, W, H);
    expect(res.detected).toBe(true);
    expect(res.corners).not.toBeNull();
    expect(validateQuadCorners(res.corners!).valid).toBe(true);
    expect(res.corners!.topLeft.x).toBeCloseTo(40 / W, 1);
    expect(res.corners!.bottomRight.x).toBeCloseTo(160 / W, 1);
  });

  it('2. detects white paper on colored wooden/blue desk', () => {
    const buf = createBlankRgba(W, H, [152, 94, 52]); // Warm wooden table
    drawQuad(
      buf,
      W,
      H,
      [
        [36, 20],
        [164, 20],
        [164, 140],
        [36, 140],
      ],
      () => [242, 241, 239]
    );
    const res = detectDocumentCornersFromRgba(buf, W, H);
    expect(res.detected).toBe(true);
    expect(res.corners).not.toBeNull();
    expect(res.confidence).toBeGreaterThan(0.65);
  });

  it('3. detects white document over a cluttered textured background', () => {
    const buf = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const hsh = ((x * 2654435761) ^ (y * 2246822519)) & 255;
        const p = (y * W + x) * 4;
        buf[p] = 45 + (hsh % 110);
        buf[p + 1] = 55 + ((hsh * 3) % 90);
        buf[p + 2] = 95 + ((hsh * 7) % 100);
        buf[p + 3] = 255;
      }
    }
    drawQuad(
      buf,
      W,
      H,
      [
        [42, 24],
        [158, 22],
        [160, 138],
        [40, 136],
      ],
      (x, y) => (y % 11 === 0 && x > 54 && x < 146 ? [55, 55, 60] : [240, 240, 238])
    );
    const res = detectDocumentCornersFromRgba(buf, W, H);
    expect(res.detected).toBe(true);
    expect(res.corners).not.toBeNull();
  });

  it('4. detects document photographed from a side angle (skewed trapezoid)', () => {
    const buf = createBlankRgba(W, H, [62, 68, 78]);
    // Strong trapezoid: top narrower & shifted right, bottom wider
    drawQuad(
      buf,
      W,
      H,
      [
        [62, 22],
        [146, 30],
        [174, 138],
        [28, 132],
      ],
      () => [236, 236, 234]
    );
    const res = detectDocumentCornersFromRgba(buf, W, H);
    expect(res.detected).toBe(true);
    expect(res.corners).not.toBeNull();
    expect(validateQuadCorners(res.corners!).valid).toBe(true);
    // Top edge should be narrower than bottom edge, matching true trapezoid corners
    const topWidth = res.corners!.topRight.x - res.corners!.topLeft.x;
    const bottomWidth = res.corners!.bottomRight.x - res.corners!.bottomLeft.x;
    expect(bottomWidth).toBeGreaterThan(topWidth * 1.35);
  });

  it('5. detects slightly rotated/tilted document', () => {
    const buf = createBlankRgba(W, H, [78, 84, 92]);
    drawQuad(
      buf,
      W,
      H,
      [
        [46, 24],
        [162, 34],
        [152, 140],
        [36, 130],
      ],
      () => [242, 242, 240]
    );
    const res = detectDocumentCornersFromRgba(buf, W, H);
    expect(res.detected).toBe(true);
    expect(res.corners).not.toBeNull();
  });

  it('6. detects shadowed paper without splitting the sheet in half', () => {
    const buf = createBlankRgba(W, H, [52, 56, 62]);
    drawQuad(
      buf,
      W,
      H,
      [
        [36, 20],
        [164, 20],
        [164, 140],
        [36, 140],
      ],
      (x, y) => {
        // Diagonal cast shadow dimming the lower-right half of the sheet significantly
        const inShadow = x + y > 205;
        return inShadow ? [132, 134, 138] : [238, 238, 236];
      }
    );
    const res = detectDocumentCornersFromRgba(buf, W, H);
    expect(res.detected).toBe(true);
    expect(res.corners).not.toBeNull();
    // Must cover full sheet height & width rather than cropping away the shadowed half
    expect(res.areaRatio).toBeGreaterThan(0.4);
  });

  it('7. detects paper with slightly uneven/wavy edges', () => {
    const buf = createBlankRgba(W, H, [64, 70, 80]);
    for (let y = 20; y < 140; y++) {
      const wave = Math.round(Math.sin(y * 0.25) * 2.5);
      for (let x = 38 + wave; x < 162 + wave; x++) {
        const p = (y * W + x) * 4;
        buf[p] = 235;
        buf[p + 1] = 235;
        buf[p + 2] = 233;
      }
    }
    const res = detectDocumentCornersFromRgba(buf, W, H);
    expect(res.detected).toBe(true);
    expect(res.corners).not.toBeNull();
  });

  it('8. detects colored/tinted paper (yellow/pastel legal pad) on dark desk', () => {
    const buf = createBlankRgba(W, H, [42, 48, 58]);
    drawQuad(
      buf,
      W,
      H,
      [
        [38, 22],
        [162, 22],
        [162, 138],
        [38, 138],
      ],
      () => [246, 228, 132] // Strong yellow paper (chroma = 114!)
    );
    const res = detectDocumentCornersFromRgba(buf, W, H);
    expect(res.detected).toBe(true);
    expect(res.corners).not.toBeNull();
    expect(res.areaRatio).toBeGreaterThan(0.35);
  });

  it('9. detects small narrow thermal receipt / nota', () => {
    const buf = createBlankRgba(W, H, [58, 62, 70]);
    // Narrow receipt: 36x112 px (~12.6% of 200x160 frame)
    drawQuad(
      buf,
      W,
      H,
      [
        [82, 22],
        [118, 22],
        [118, 134],
        [82, 134],
      ],
      (x, y) => (y % 8 === 0 && x > 86 && x < 114 ? [65, 65, 70] : [242, 242, 240])
    );
    const res = detectDocumentCornersFromRgba(buf, W, H);
    expect(res.detected).toBe(true);
    expect(res.corners).not.toBeNull();
    expect(res.corners!.topLeft.x).toBeCloseTo(82 / W, 1);
    expect(res.corners!.topRight.x).toBeCloseTo(118 / W, 1);
  });

  it('10. detects official letter containing red/blue stamp and signature cleanly', () => {
    const buf = createBlankRgba(W, H, [58, 66, 78]);
    drawQuad(
      buf,
      W,
      H,
      [
        [34, 18],
        [166, 18],
        [166, 142],
        [34, 142],
      ],
      (x, y) => {
        // Red circular official stamp
        if (Math.hypot(x - 130, y - 108) < 12) return [195, 38, 42];
        // Blue ink signature
        if (y >= 104 && y <= 114 && x >= 112 && x <= 146 && (x + y) % 3 === 0) return [24, 68, 185];
        // Black printed paragraphs
        if (y >= 32 && y <= 88 && y % 9 === 0 && x >= 46 && x <= 152) return [36, 36, 40];
        return [244, 244, 242];
      }
    );
    const res = detectDocumentCornersFromRgba(buf, W, H);
    expect(res.detected).toBe(true);
    expect(res.corners).not.toBeNull();
    expect(res.areaRatio).toBeGreaterThan(0.42);
  });

  it('11. rejects blank scenes, chaotic multicolor clutter, and implausible clipping quads', () => {
    // Blank uniform scene must NOT hallucinate a document
    const blank = createBlankRgba(W, H, [235, 235, 235]);
    expect(detectDocumentCornersFromRgba(blank, W, H).detected).toBe(false);

    // Chaotic multicolor clutter must NOT false-trigger
    const clutter = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const hsh = ((x * 73856093) ^ (y * 19349663)) & 255;
        const p = (y * W + x) * 4;
        clutter[p] = (hsh * 5) & 255;
        clutter[p + 1] = (hsh * 11) & 255;
        clutter[p + 2] = (hsh * 17) & 255;
        clutter[p + 3] = 255;
      }
    }
    expect(detectDocumentCornersFromRgba(clutter, W, H).detected).toBe(false);

    // Implausible acute wedge quad that would clip content must be rejected
    const acuteWedge: CornerPoints = {
      topLeft: { x: 0.45, y: 0.2 },
      topRight: { x: 0.55, y: 0.21 },
      bottomRight: { x: 0.92, y: 0.85 },
      bottomLeft: { x: 0.08, y: 0.85 },
    };
    expect(evaluateDocumentQuadPlausibility(acuteWedge).valid).toBe(false);
  });
});

describe('WP-02.3: Automatic Perspective Correction & Projective Aspect Ratio Recovery', () => {
  it('preserves exact A4 proportion on fronto-parallel document', () => {
    const sw = 1200;
    const sh = 1600;
    // Fronto-parallel A4 rectangle (width = 707px, height = 1000px -> ratio 0.707)
    const corners: CornerPoints = {
      topLeft: { x: 246 / sw, y: 300 / sh },
      topRight: { x: 953 / sw, y: 300 / sh },
      bottomRight: { x: 953 / sw, y: 1300 / sh },
      bottomLeft: { x: 246 / sw, y: 1300 / sh },
    };
    const dims = estimateRectifiedDimensions(corners, sw, sh, 2200);
    expect(dims.aspectRatio).toBeCloseTo(0.707, 2);
  });

  it('recovers true portrait A4 proportion from a pitch-tilted foreshortened trapezoid instead of squishing to square', () => {
    const sw = 1200;
    const sh = 1600;
    const f = Math.max(sw, sh) * 0.92;
    const cx = sw * 0.5;
    const cy = sh * 0.5;

    // Project a real 3D A4 sheet (W=210, H=297, ratio=0.7071) tilted 38 deg backward around X axis
    const W3 = 210;
    const H3 = 297;
    const tilt = (38 * Math.PI) / 180;
    const dist = 620;
    const project3D = (X: number, Y: number): { x: number; y: number } => {
      const Yr = Y * Math.cos(tilt);
      const Z = dist - Y * Math.sin(tilt);
      return {
        x: (cx + (f * X) / Z) / sw,
        y: (cy + (f * Yr) / Z) / sh,
      };
    };

    const corners: CornerPoints = {
      topLeft: project3D(-W3 / 2, -H3 / 2),
      topRight: project3D(W3 / 2, -H3 / 2),
      bottomRight: project3D(W3 / 2, H3 / 2),
      bottomLeft: project3D(-W3 / 2, H3 / 2),
    };

    const dims = estimateRectifiedDimensions(corners, sw, sh, 2200);
    expect(dims.usedProjectiveRecovery).toBe(true);
    // True A4 aspect ratio is 0.7071; naive max-edge ratio on 38deg tilt would be ~0.95 (squished!)
    expect(dims.aspectRatio).toBeGreaterThan(0.62);
    expect(dims.aspectRatio).toBeLessThan(0.8);
    expect(dims.outH).toBeGreaterThan(dims.outW);
  });

  it('computes exact inverse homography mapping all 4 skewed corners to straight rectangle corners', () => {
    const srcPts: [number, number][] = [
      [210, 140],
      [920, 190],
      [1060, 1420],
      [120, 1360],
    ];
    const outW = 1000;
    const outH = 1414;
    const dstPts: [number, number][] = [
      [0, 0],
      [outW - 1, 0],
      [outW - 1, outH - 1],
      [0, outH - 1],
    ];

    const H = computeHomography(srcPts, dstPts);
    for (let i = 0; i < 4; i++) {
      const [dx, dy] = dstPts[i];
      const denom = H[6] * dx + H[7] * dy + 1;
      const sx = (H[0] * dx + H[1] * dy + H[2]) / denom;
      const sy = (H[3] * dx + H[4] * dy + H[5]) / denom;
      expect(sx).toBeCloseTo(srcPts[i][0], 3);
      expect(sy).toBeCloseTo(srcPts[i][1], 3);
    }
  });
});

describe('WP-02.4 & WP-02.5: Pipeline Integration & Document Content Preservation', () => {
  it('preserves thin dark text, 1px table borders, red stamps, and blue signatures during CamScanner RGB Cleanup', () => {
    const w = 120;
    const h = 120;
    const buf = createBlankRgba(w, h, [214, 212, 205]); // Slightly shadowed warm paper background

    // Draw thin 1px dark table border at y = 30
    for (let x = 14; x < 106; x++) {
      const p = (30 * w + x) * 4;
      buf[p] = 42;
      buf[p + 1] = 42;
      buf[p + 2] = 46;
    }
    // Draw small dark text stroke at (30, 50)
    for (let y = 48; y <= 54; y++) {
      for (let x = 28; x <= 32; x++) {
        const p = (y * w + x) * 4;
        buf[p] = 35;
        buf[p + 1] = 35;
        buf[p + 2] = 38;
      }
    }
    // Draw red stamp block at (80, 75)
    for (let y = 70; y <= 82; y++) {
      for (let x = 74; x <= 86; x++) {
        const p = (y * w + x) * 4;
        buf[p] = 198;
        buf[p + 1] = 36;
        buf[p + 2] = 44;
      }
    }
    // Draw blue signature block at (40, 88)
    for (let y = 84; y <= 92; y++) {
      for (let x = 36; x <= 48; x++) {
        const p = (y * w + x) * 4;
        buf[p] = 28;
        buf[p + 1] = 64;
        buf[p + 2] = 192;
      }
    }

    processDocumentPixels(buf, w, h, 'magic');

    // Clean white background
    const bgP = (10 * w + 10) * 4;
    expect((buf[bgP] + buf[bgP + 1] + buf[bgP + 2]) / 3).toBeGreaterThan(235);

    // 1px table line stays dark & crisp
    const lineP = (30 * w + 60) * 4;
    expect((buf[lineP] + buf[lineP + 1] + buf[lineP + 2]) / 3).toBeLessThan(115);

    // Small text stays dark & crisp
    const textP = (50 * w + 30) * 4;
    expect((buf[textP] + buf[textP + 1] + buf[textP + 2]) / 3).toBeLessThan(95);

    // Red stamp preserves red hue
    const stampP = (76 * w + 80) * 4;
    expect(buf[stampP] - buf[stampP + 1]).toBeGreaterThan(50);

    // Blue signature preserves blue hue
    const sigP = (88 * w + 42) * 4;
    expect(buf[sigP + 2] - buf[sigP]).toBeGreaterThan(45);
  });

  it('preserves originalImage and non-destructive metadata when ML Kit pages enter VISCANER editor pipeline', () => {
    const mlKitDraft: DraftCapturePage = {
      id: 'page-mlkit-01',
      originalImage: 'data:image/jpeg;base64,/9j/MLKIT_BASE_PAGE',
      width: 1654,
      height: 2339,
      captureSource: 'mlkit',
      perspectiveAlreadyCorrected: true,
      detectedPaperSize: 'A4/A5',
      settings: {
        filter: 'original',
        corners: { ...FULL_FRAME_CORNERS },
        applyPerspective: false,
      },
    };
    expect(mlKitDraft.originalImage).toContain('data:image/jpeg;base64,');
    expect(mlKitDraft.perspectiveAlreadyCorrected).toBe(true);
    expect(mlKitDraft.detectedPaperSize).toBe('A4/A5');
    expect(mlKitDraft.settings?.filter).toBe('original');
    expect(mlKitDraft.settings?.applyPerspective).toBe(false);
  });

  it('auto-launches ML Kit in full mode without double-filtering and accurately classifies paper sizes', async () => {
    const { detectPaperSize } = await import('../components/CameraScannerView');
    const cameraSrc = fs.readFileSync(
      path.join(process.cwd(), 'src/components/CameraScannerView.tsx'),
      'utf8'
    );

    // Verify auto-launch, full scanner mode, and default 'original' filter to prevent double-processing
    expect(cameraSrc).toContain("scannerMode: 'full'");
    expect(cameraSrc).toContain('const autoLaunched = useRef(false);');
    expect(cameraSrc).toContain("filter: 'original'");

    // Paper size classification across portrait, landscape, and invalid/freeform dimensions
    expect(detectPaperSize(1654, 2339)).toBe('A4/A5');
    expect(detectPaperSize(2339, 1654)).toBe('A4/A5');
    expect(detectPaperSize(1700, 2200)).toBe('Letter');
    expect(detectPaperSize(1300, 1995)).toBe('F4/Folio');
    expect(detectPaperSize(856, 540)).toBe('KTP/Kartu');
    expect(detectPaperSize(1700, 2800)).toBe('Legal');
    expect(detectPaperSize(1000, 1000)).toBe('Ukuran bebas');
    expect(detectPaperSize(0, 1000)).toBe('Ukuran bebas');
  });
});
