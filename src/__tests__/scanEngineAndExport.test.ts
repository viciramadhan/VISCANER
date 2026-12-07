import fs from 'fs';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
import {
  denoiseEdgePreserving,
  processDocumentPixels,
} from '../services/documentScanEngine';
import {
  hasValidJpegMagicBytes,
  LONG_IMAGE_SAFE_LIMITS,
  planLongImageChunks,
  validateJpegBlob,
} from '../services/longImageService';
import { validateQuadCorners } from '../services/visionService';
import { FILTER_PRESETS } from '../components/ui/EditorAndCameraParts';

/**
 * Generates a synthetic shadowed document buffer:
 * Left half has a strong hand/camera shadow (paper ~95), right half is brightly lit (paper ~225).
 * Both halves contain crisp dark horizontal text strokes.
 */
function createShadowedDocumentBuffer(w: number, h: number): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const t = x / (w - 1);
      // Smooth shadow ramp from 95 (shadowed left) to 225 (bright right)
      const paperLum = Math.round(95 + t * 130);
      const isTextRow = y >= 18 && y <= h - 18 && y % 14 >= 2 && y % 14 <= 4;
      const isTextCol = x >= 12 && x <= w - 12 && x % 12 < 8;
      const isInk = isTextRow && isTextCol;
      const v = isInk ? Math.round(paperLum * 0.28) : paperLum;
      const idx = (y * w + x) * 4;
      buf[idx] = v;
      buf[idx + 1] = v;
      buf[idx + 2] = v;
      buf[idx + 3] = 255;
    }
  }
  return buf;
}

/**
 * Generates a synthetic colored document with red stamp, blue signature, and black text on off-white paper.
 */
function createColoredStampDocumentBuffer(w: number, h: number): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      // Warm off-white paper
      let r = 216;
      let g = 214;
      let b = 205;

      // Red stamp block in top-right quadrant
      if (x >= 70 && x <= 104 && y >= 18 && y <= 46) {
        r = 195;
        g = 38;
        b = 42;
      }
      // Blue ink signature block in bottom-left quadrant
      if (x >= 18 && x <= 56 && y >= 72 && y <= 96) {
        r = 32;
        g = 72;
        b = 186;
      }
      // Black text bar in center
      if (x >= 20 && x <= 100 && y >= 54 && y <= 58) {
        r = 35;
        g = 35;
        b = 35;
      }

      buf[idx] = r;
      buf[idx + 1] = g;
      buf[idx + 2] = b;
      buf[idx + 3] = 255;
    }
  }
  return buf;
}

/**
 * Generates a synthetic faded low-contrast thermal receipt with small digits/lines.
 */
function createFadedReceiptBuffer(w: number, h: number): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      const paper = Math.round(182 + (y / h) * 26); // slight thermal gradient
      const isFadedStroke = y % 12 === 5 && x >= 14 && x <= w - 14 && x % 6 < 4;
      const v = isFadedStroke ? paper - 42 : paper; // low contrast faded thermal print
      buf[idx] = v;
      buf[idx + 1] = v;
      buf[idx + 2] = Math.max(0, v - 4);
      buf[idx + 3] = 255;
    }
  }
  return buf;
}

function sampleRegionMeanLuma(
  buf: Uint8ClampedArray,
  w: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number
): number {
  let sum = 0;
  let count = 0;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const idx = (y * w + x) * 4;
      sum += 0.299 * buf[idx] + 0.587 * buf[idx + 1] + 0.114 * buf[idx + 2];
      count++;
    }
  }
  return sum / Math.max(1, count);
}

describe('Professional Document Scan Engine (Pixel-Level Quality)', () => {
  it('keeps Original mode completely non-destructive when adjustments are default', () => {
    const src = createShadowedDocumentBuffer(80, 80);
    const out = new Uint8ClampedArray(src);
    processDocumentPixels(out, 80, 80, 'original');
    expect(out).toEqual(src);
  });

  it('removes uneven hand/camera shadows in Clean Document mode without bleaching out ink', () => {
    const w = 128;
    const h = 128;
    const src = createShadowedDocumentBuffer(w, h);
    const beforeLeftPaper = sampleRegionMeanLuma(src, w, 2, 2, 10, 12);
    const beforeRightPaper = sampleRegionMeanLuma(src, w, w - 12, 2, w - 2, 12);
    const beforeIlluminationGap = Math.abs(beforeRightPaper - beforeLeftPaper);
    expect(beforeIlluminationGap).toBeGreaterThan(100);

    const out = new Uint8ClampedArray(src);
    processDocumentPixels(out, w, h, 'enhance');

    const afterLeftPaper = sampleRegionMeanLuma(out, w, 2, 2, 10, 12);
    const afterRightPaper = sampleRegionMeanLuma(out, w, w - 12, 2, w - 2, 12);
    const afterIlluminationGap = Math.abs(afterRightPaper - afterLeftPaper);

    // Shadow gradient must collapse dramatically while paper becomes bright & even
    expect(afterIlluminationGap).toBeLessThan(22);
    expect(afterLeftPaper).toBeGreaterThan(220);
    expect(afterRightPaper).toBeGreaterThan(235);

    // Ink inside the previously shadowed left half must remain dark & clearly readable
    const shadowedInkPixel = (30 * w + 14) * 4; // y=30 (30%14=2 -> text row), x=14 (14%12=2 -> text col)
    const inkLuma =
      0.299 * out[shadowedInkPixel] +
      0.587 * out[shadowedInkPixel + 1] +
      0.114 * out[shadowedInkPixel + 2];
    expect(inkLuma).toBeLessThan(110);
  });

  it('preserves colored stamps and colored ink while whitening paper in Document Color mode', () => {
    const w = 120;
    const h = 120;
    const out = createColoredStampDocumentBuffer(w, h);
    processDocumentPixels(out, w, h, 'magic');

    // Neutral paper corner should brighten to clean white
    const paperCorner = sampleRegionMeanLuma(out, w, 2, 2, 12, 12);
    expect(paperCorner).toBeGreaterThan(242);

    // Red stamp center (86, 32) must remain strongly red (R >> B)
    const redIdx = (32 * w + 86) * 4;
    expect(out[redIdx] - out[redIdx + 2]).toBeGreaterThan(75);

    // Blue signature center (36, 84) must remain strongly blue (B >> R)
    const blueIdx = (84 * w + 36) * 4;
    expect(out[blueIdx + 2] - out[blueIdx]).toBeGreaterThan(75);
  });

  it('produces crisp Sauvola Black & White text across both bright and shadowed halves', () => {
    const w = 128;
    const h = 128;
    const out = createShadowedDocumentBuffer(w, h);
    processDocumentPixels(out, w, h, 'bw');

    // Blank margins in BOTH shadowed left and bright right stay clean white (no black border artifacts)
    expect(sampleRegionMeanLuma(out, w, 2, 2, 10, 10)).toBeGreaterThan(245);
    expect(sampleRegionMeanLuma(out, w, w - 11, 2, w - 2, 10)).toBeGreaterThan(245);

    // Text pixels in shadowed left & bright right both render dark & monochrome
    const leftInk = (30 * w + 14) * 4;
    const rightInk = (30 * w + 98) * 4;
    expect(out[leftInk]).toBe(out[leftInk + 1]);
    expect(out[leftInk]).toBeLessThan(70);
    expect(out[rightInk]).toBeLessThan(70);
  });

  it('produces normalized high-clarity monochrome output in Grayscale mode', () => {
    const w = 96;
    const h = 96;
    const out = createColoredStampDocumentBuffer(w, h);
    processDocumentPixels(out, w, h, 'grayscale');

    for (let i = 0; i < out.length; i += 4) {
      expect(out[i]).toBe(out[i + 1]);
      expect(out[i + 1]).toBe(out[i + 2]);
    }
    expect(sampleRegionMeanLuma(out, w, 2, 2, 10, 10)).toBeGreaterThan(235);
  });

  it('measurably increases text-vs-paper contrast on faded thermal receipts in Receipt mode', () => {
    const w = 120;
    const h = 120;
    const src = createFadedReceiptBuffer(w, h);

    // Measure contrast before processing (paper row y=2 vs faded ink row y=17, x=20)
    const beforePaper = src[(2 * w + 20) * 4];
    const beforeInk = src[(17 * w + 20) * 4];
    const beforeContrast = beforePaper - beforeInk;

    const out = new Uint8ClampedArray(src);
    processDocumentPixels(out, w, h, 'receipt');

    const afterPaper = out[(2 * w + 20) * 4];
    const afterInk = out[(17 * w + 20) * 4];
    const afterContrast = afterPaper - afterInk;

    expect(beforeContrast).toBeLessThan(50);
    expect(afterPaper).toBeGreaterThan(240);
    expect(afterContrast).toBeGreaterThan(beforeContrast * 2.2);
  });

  it('reduces flat-region noise while preserving sharp edges in denoiseEdgePreserving', () => {
    const w = 48;
    const h = 48;
    const buf = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        // Sharp vertical edge at x = 24 with alternating sensor noise (+/- 10)
        const base = x < 24 ? 220 : 30;
        const noise = (x + y) % 2 === 0 ? 10 : -10;
        const v = Math.max(0, Math.min(255, base + noise));
        buf[idx] = v;
        buf[idx + 1] = v;
        buf[idx + 2] = v;
        buf[idx + 3] = 255;
      }
    }

    denoiseEdgePreserving(buf, w, h, 0.75, 24);

    // Noise in smooth left region drops toward 220
    const leftDiff = Math.abs(buf[(20 * w + 10) * 4] - buf[(20 * w + 11) * 4]);
    expect(leftDiff).toBeLessThan(8);

    // Sharp edge across x=23 -> x=24 stays crisp (> 150 luminance jump)
    const edgeJump = buf[(20 * w + 23) * 4] - buf[(20 * w + 24) * 4];
    expect(edgeJump).toBeGreaterThan(150);
  });

  it('validates tilted 4-corner perspective quads and rejects self-intersecting quads', () => {
    const tiltedValid = validateQuadCorners({
      topLeft: { x: 0.14, y: 0.08 },
      topRight: { x: 0.88, y: 0.12 },
      bottomRight: { x: 0.94, y: 0.92 },
      bottomLeft: { x: 0.06, y: 0.86 },
    });
    expect(tiltedValid.valid).toBe(true);

    const crossedInvalid = validateQuadCorners({
      topLeft: { x: 0.8, y: 0.1 },
      topRight: { x: 0.1, y: 0.1 },
      bottomRight: { x: 0.9, y: 0.9 },
      bottomLeft: { x: 0.1, y: 0.9 },
    });
    expect(crossedInvalid.valid).toBe(false);
  });
});

describe('JPG Validation & Long Image Vertical Stitching Planner', () => {
  it('validates real JPEG magic bytes and rejects fake PDF bytes renamed to JPG', async () => {
    const validJpegBytes = new Uint8Array([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00,
      0x01, 0xff, 0xd9,
    ]);
    const fakePdfBytes = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF');

    expect(hasValidJpegMagicBytes(validJpegBytes)).toBe(true);
    expect(hasValidJpegMagicBytes(fakePdfBytes)).toBe(false);

    const validBlob = new Blob([validJpegBytes], { type: 'image/jpeg' });
    const fakeBlob = new Blob([fakePdfBytes], { type: 'image/jpeg' });
    const wrongMimeBlob = new Blob([validJpegBytes], { type: 'application/pdf' });

    expect(await validateJpegBlob(validBlob)).toBe(true);
    expect(await validateJpegBlob(fakeBlob)).toBe(false);
    expect(await validateJpegBlob(wrongMimeBlob)).toBe(false);
  });

  it('plans 2-page and 5-page Long Images with exact aspect ratios and spacing', () => {
    const twoPages = [
      { id: 'p1', width: 1200, height: 1600 },
      { id: 'p2', width: 1200, height: 900 },
    ];
    const plan2 = planLongImageChunks(twoPages, { targetWidth: 1200, gapPx: 20, paddingPx: 16 });
    expect(plan2.exceedsSafeLimit).toBe(false);
    expect(plan2.chunks).toHaveLength(1);
    expect(plan2.chunks[0].width).toBe(1232);
    expect(plan2.chunks[0].height).toBe(16 + 1600 + 20 + 900 + 16);
    expect(plan2.chunks[0].items[0].drawHeight).toBe(1600);
    expect(plan2.chunks[0].items[1].drawHeight).toBe(900);

    const fivePages = Array.from({ length: 5 }, (_, i) => ({
      id: `p${i + 1}`,
      width: 1200,
      height: 1600,
    }));
    const plan5 = planLongImageChunks(fivePages, { targetWidth: 1200, gapPx: 20, paddingPx: 16 });
    expect(plan5.chunks).toHaveLength(1);
    expect(plan5.chunks[0].items).toHaveLength(5);
    expect(plan5.chunks[0].height).toBeLessThanOrEqual(LONG_IMAGE_SAFE_LIMITS.maxCanvasHeight);
  });

  it('auto-splits 10+ high-resolution pages into memory-safe chunks without dropping any page', () => {
    const tenPages = Array.from({ length: 10 }, (_, i) => ({
      id: `p${i + 1}`,
      width: 1600,
      height: 2260,
    }));
    const plan10 = planLongImageChunks(tenPages, { targetWidth: 1600, gapPx: 24, paddingPx: 16 });

    expect(plan10.exceedsSafeLimit).toBe(true);
    expect(plan10.warningMessage).toBeTruthy();
    expect(plan10.chunks.length).toBeGreaterThan(1);

    const flattenedIds: string[] = [];
    for (const chunk of plan10.chunks) {
      expect(chunk.height).toBeLessThanOrEqual(LONG_IMAGE_SAFE_LIMITS.maxCanvasHeight);
      expect(chunk.totalPixels).toBeLessThanOrEqual(LONG_IMAGE_SAFE_LIMITS.maxTotalPixels);
      for (const item of chunk.items) {
        flattenedIds.push(item.pageId);
      }
    }
    expect(flattenedIds).toEqual(tenPages.map((p) => p.id));
  });

  it('exposes all 6 professional scan modes and preserves CameraX + Share/Long Image UX wiring', () => {
    expect(FILTER_PRESETS.map((f) => f.id)).toEqual([
      'original',
      'magic',
      'enhance',
      'bw',
      'grayscale',
      'receipt',
    ]);

    const root = process.cwd();
    const editorSrc = fs.readFileSync(path.join(root, 'src/components/DocumentEditorView.tsx'), 'utf8');
    const previewSrc = fs.readFileSync(path.join(root, 'src/components/DocumentPreviewView.tsx'), 'utf8');
    const workerSrc = fs.readFileSync(path.join(root, 'src/workers/documentScanWorker.ts'), 'utf8');

    expect(editorSrc).toContain('Bandingkan');
    expect(editorSrc).toContain('Proses Ulang');
    expect(previewSrc).toContain('LongImageModal');
    expect(previewSrc).toContain('Bagikan Halaman Ini sebagai JPG');
    expect(previewSrc).toContain('Gabungkan Menjadi Long Image');
    expect(workerSrc).toContain('processDocumentPixels');
  });

  it('shares multiple JPG files via Capacitor Share Sheet files[] array on native Android', async () => {
    vi.resetModules();
    const shareSpy = vi.fn().mockResolvedValue({});
    const writeFileSpy = vi.fn().mockResolvedValue({ uri: 'file:///cache/share/img.jpg' });
    const getUriSpy = vi.fn().mockImplementation(async ({ path: p }: { path: string }) => ({
      uri: `content://com.viciramadhan.viscaner.fileprovider/cache/${p}`,
    }));

    vi.doMock('@capacitor/core', () => ({
      Capacitor: { isNativePlatform: () => true, getPlatform: () => 'android' },
      registerPlugin: () => ({}),
    }));
    vi.doMock('@capacitor/share', () => ({
      Share: { share: shareSpy },
    }));
    vi.doMock('@capacitor/filesystem', () => ({
      Directory: { Cache: 'CACHE', Documents: 'DOCUMENTS' },
      Filesystem: { writeFile: writeFileSpy, getUri: getUriSpy },
    }));

    // Mock FileReader for Node/Vitest environment
    const OrigFileReader = globalThis.FileReader;
    class MockFileReader {
      result: string | null = null;
      onloadend: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsDataURL() {
        this.result = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
        this.onloadend?.();
      }
    }
    Object.defineProperty(globalThis, 'FileReader', {
      value: MockFileReader,
      configurable: true,
      writable: true,
    });

    try {
      const { shareMultipleBlobsViaNativeSheet } = await import('../services/nativeBridge');
      const jpegBlob1 = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], { type: 'image/jpeg' });
      const jpegBlob2 = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], { type: 'image/jpeg' });

      const result = await shareMultipleBlobsViaNativeSheet(
        [
          { blob: jpegBlob1, fileName: 'scan_hal1.jpg' },
          { blob: jpegBlob2, fileName: 'scan_hal2.jpg' },
        ],
        'Dokumen Scan',
        '2 halaman JPG'
      );

      expect(result).toBe('shared');
      expect(writeFileSpy).toHaveBeenCalledTimes(2);
      expect(shareSpy).toHaveBeenCalledTimes(1);
      const callArg = shareSpy.mock.calls[0][0];
      expect(Array.isArray(callArg.files)).toBe(true);
      expect(callArg.files).toHaveLength(2);
      expect(callArg.files[0]).toContain('scan_hal1.jpg');
      expect(callArg.files[1]).toContain('scan_hal2.jpg');
    } finally {
      Object.defineProperty(globalThis, 'FileReader', {
        value: OrigFileReader,
        configurable: true,
        writable: true,
      });
      vi.doUnmock('@capacitor/core');
      vi.doUnmock('@capacitor/share');
      vi.doUnmock('@capacitor/filesystem');
    }
  });
});
