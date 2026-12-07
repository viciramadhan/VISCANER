import fs from 'fs';
import path from 'path';
import { PDFDocument } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { resolveSuggestedDocumentName } from '../services/dbService';
import {
  extractPdfPages,
  mergePdfBuffers,
  optimizePdfBytes,
  parsePageRangeExpression,
  rotatePdfBytes,
  sanitizeFileName,
  validatePdfBytes,
} from '../services/pdfService';
import { detectDocumentCornersFromRgba, validateQuadCorners } from '../services/visionService';

function createBlankFrame(w: number, h: number, r: number, g: number, b: number): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const idx = i * 4;
    buf[idx] = r;
    buf[idx + 1] = g;
    buf[idx + 2] = b;
    buf[idx + 3] = 255;
  }
  return buf;
}

function setPixel(buf: Uint8ClampedArray, w: number, x: number, y: number, r: number, g: number, b: number) {
  const idx = (y * w + x) * 4;
  buf[idx] = r;
  buf[idx + 1] = g;
  buf[idx + 2] = b;
  buf[idx + 3] = 255;
}

describe('VISCANER Full Audit — Vision Engine Paper Segmentation', () => {
  it('accurately snaps 4 corners to a white notebook sheet on a grey desk with dark handwriting inside', () => {
    const w = 160;
    const h = 220;
    // Medium-grey desk surface (similar to real mobile photo)
    const buf = createBlankFrame(w, h, 118, 120, 115);

    // Draw slightly perspective-tilted white notebook sheet:
    // Top-left ~(24, 52), Top-right ~(138, 56), Bottom-right ~(132, 186), Bottom-left ~(28, 184)
    const leftX = 26;
    const rightX = 136;
    const topY = 54;
    const bottomY = 185;
    for (let y = topY; y <= bottomY; y++) {
      for (let x = leftX; x <= rightX; x++) {
        setPixel(buf, w, x, y, 228, 232, 236);
      }
    }

    // Add simulated dark handwriting lines inside the sheet (must NOT pull corners inward)
    for (let line = 0; line < 8; line++) {
      const ly = topY + 14 + line * 14;
      for (let x = leftX + 12; x <= rightX - 14; x++) {
        if ((x + line) % 3 !== 0) {
          setPixel(buf, w, x, ly, 40, 45, 55);
        }
      }
    }

    // Add desk corner shadows/noise at (0..10, 0..10) to verify detector ignores outer clutter
    for (let y = 0; y < 10; y++) {
      for (let x = 0; x < 10; x++) {
        setPixel(buf, w, x, y, 165, 165, 160);
      }
    }

    const result = detectDocumentCornersFromRgba(buf, w, h, {
      meanLuminance: 155,
      blurScore: 140,
    });

    expect(result.detected).toBe(true);
    expect(result.corners).not.toBeNull();
    expect(result.guidance).toBe('DOCUMENT DETECTED');

    const c = result.corners!;
    expect(validateQuadCorners(c).valid).toBe(true);

    // Must snap near actual paper boundaries (within ~4% tolerance), NOT (0,0) desk corner
    expect(c.topLeft.x).toBeGreaterThan(0.11);
    expect(c.topLeft.x).toBeLessThan(0.22);
    expect(c.topLeft.y).toBeGreaterThan(0.2);
    expect(c.topLeft.y).toBeLessThan(0.3);

    expect(c.topRight.x).toBeGreaterThan(0.79);
    expect(c.topRight.x).toBeLessThan(0.91);

    expect(c.bottomRight.y).toBeGreaterThan(0.78);
    expect(c.bottomRight.y).toBeLessThan(0.9);
  });

  it('rejects a cluttered colorful room floor with NO document (no false positive)', () => {
    const w = 160;
    const h = 220;
    const buf = new Uint8ClampedArray(w * h * 4);

    // Deterministic cluttered scene: wooden stripes, colored toys, dark shadows — no white sheet
    let seed = 42;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0xffffffff;
    };

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const stripe = ((x >> 3) % 2) * 18;
        let r = 95 + stripe + Math.round(rand() * 25);
        let g = 75 + stripe + Math.round(rand() * 20);
        let b = 62 + Math.round(rand() * 20);

        // Colorful yellow/pink blocks (high chroma -> suppressed by paper-likeness channel)
        if (x > 90 && x < 145 && y > 60 && y < 140) {
          r = 235;
          g = 215;
          b = 45;
        }
        // Dark grey blob in center
        if (x > 30 && x < 95 && y > 80 && y < 180) {
          r = 68;
          g = 76;
          b = 88;
        }

        setPixel(buf, w, x, y, r, g, b);
      }
    }

    const result = detectDocumentCornersFromRgba(buf, w, h, {
      meanLuminance: 115,
      blurScore: 95,
    });

    expect(result.detected).toBe(false);
    expect(result.corners).toBeNull();
    expect(result.guidance).toBe('SEARCHING');
  });

  it('rejects a flat low-contrast grey image cleanly without crashing', () => {
    const buf = createBlankFrame(120, 160, 130, 130, 130);
    const result = detectDocumentCornersFromRgba(buf, 120, 160, {
      meanLuminance: 130,
      blurScore: 10,
    });
    expect(result.detected).toBe(false);
    expect(result.corners).toBeNull();
  });
});

describe('VISCANER Full Audit — Filename Sanitization (BUG-08)', () => {
  it('replaces raw Android numeric MediaStore IDs like 1002624536 with a clean VISCANER default name', () => {
    const resolved = resolveSuggestedDocumentName('1002624536.jpg', 'VISCANER');
    expect(resolved).toMatch(/^VISCANER_\d{8}_\d{4}$/);
  });

  it('replaces generic camera dump names and screenshots with clean default names', () => {
    expect(resolveSuggestedDocumentName('IMG_20261204_183200.jpg', 'Arsip')).toMatch(
      /^Arsip_\d{8}_\d{4}$/
    );
    expect(resolveSuggestedDocumentName('Screenshot_20261204_182801_Chrome.png')).toMatch(
      /^VISCANER_\d{8}_\d{4}$/
    );
    expect(resolveSuggestedDocumentName('WhatsApp Image 2026-12-04.jpeg')).toMatch(
      /^VISCANER_\d{8}_\d{4}$/
    );
    expect(resolveSuggestedDocumentName('a1.jpg')).toMatch(/^VISCANER_\d{8}_\d{4}$/);
  });

  it('preserves meaningful human filenames while stripping extension and unsafe characters', () => {
    expect(resolveSuggestedDocumentName('Kontrak_Sewa_2026.jpg')).toBe('Kontrak_Sewa_2026');
    expect(resolveSuggestedDocumentName('Faktur Pajak: PT Maju?.png')).toBe(
      'Faktur Pajak PT Maju'
    );
  });
});

describe('VISCANER Full Audit — Real PDF Engine Functional Roundtrip', () => {
  async function createSamplePdf(pageCount: number): Promise<Uint8Array> {
    const doc = await PDFDocument.create();
    for (let i = 0; i < pageCount; i++) {
      doc.addPage([595, 842]);
    }
    return doc.save();
  }

  it('merges, splits, rotates, optimizes, and validates real PDFs end-to-end', async () => {
    const pdfA = await createSamplePdf(2);
    const pdfB = await createSamplePdf(3);

    const merged = await mergePdfBuffers([pdfA, pdfB]);
    expect(merged.pageCount).toBe(5);
    const mergedValidation = await validatePdfBytes(merged.bytes, 5);
    expect(mergedValidation.valid).toBe(true);
    expect(mergedValidation.headerValid).toBe(true);

    const indices = parsePageRangeExpression('1-2, 5', merged.pageCount);
    expect(indices).toEqual([0, 1, 4]);
    const extracted = await extractPdfPages(merged.bytes, indices);
    expect(extracted.pageCount).toBe(3);

    const rotated = await rotatePdfBytes(extracted.bytes, 90, [0, 2]);
    const parsedRotated = await PDFDocument.load(rotated.bytes);
    expect(parsedRotated.getPage(0).getRotation().angle).toBe(90);
    expect(parsedRotated.getPage(1).getRotation().angle).toBe(0);
    expect(parsedRotated.getPage(2).getRotation().angle).toBe(90);

    const optimized = await optimizePdfBytes(rotated.bytes);
    expect(optimized.pageCount).toBe(3);
    expect((await validatePdfBytes(optimized.bytes, 3)).valid).toBe(true);
    expect(sanitizeFileName('Laporan/2026*Final', 'pdf')).toBe('Laporan_2026_Final.pdf');
  });
});

describe('VISCANER Full Audit — Camera, Crop Editor & Error Handling Guards', () => {
  const root = process.cwd();

  it('keeps live detection loop stable with refs and suppresses Auto OFF fake progress bar', () => {
    const src = fs.readFileSync(path.join(root, 'src/components/CameraScannerView.tsx'), 'utf8');
    expect(src).toContain('detectedCornersRef');
    expect(src).toContain('handleLiveCaptureRef');
    expect(src).toContain('SIAP DIPINDAI');
    expect(src).toContain('videoAspect');
    expect(src).toContain('Kamera HP');
    // Live detection useEffect must not re-subscribe on handleLiveCapture changes
    expect(src).not.toContain(
      '[autoCapture, cameraError, captureMode, engineMode, handleLiveCapture, initializing, nativeBusy]'
    );
  });

  it('prevents Crop Editor toolbar clipping on mobile and removes internal Canvas CV jargon', () => {
    const editorSrc = fs.readFileSync(
      path.join(root, 'src/components/DocumentEditorView.tsx'),
      'utf8'
    );
    const partsSrc = fs.readFileSync(
      path.join(root, 'src/components/ui/EditorAndCameraParts.tsx'),
      'utf8'
    );
    expect(editorSrc).toContain('justify-start lg:justify-center');
    expect(editorSrc).not.toContain('Canvas CV');
    expect(partsSrc).toContain('max-h-[44vh]');
  });

  it('guards ToolWorkspaceView against >50MB PDFs and avoids broken PDF preview iframe on Native Android', () => {
    const workspaceSrc = fs.readFileSync(
      path.join(root, 'src/components/ToolWorkspaceView.tsx'),
      'utf8'
    );
    const previewSrc = fs.readFileSync(
      path.join(root, 'src/components/DocumentPreviewView.tsx'),
      'utf8'
    );
    expect(workspaceSrc).toContain('MAX_PDF_TOOL_BYTES');
    expect(workspaceSrc).toContain('await triggerBlobDownload(');
    expect(previewSrc).toContain('mountedRef');
    expect(previewSrc).toContain('Android WebView tidak menampilkan pratinjau PDF inline');
  });

  it('prevents Page Unresponsive freezes: no OpenCV CDN auto-load, non-overlapping camera loop, fast 160x120 detection', () => {
    const cameraSrc = fs.readFileSync(
      path.join(root, 'src/components/CameraScannerView.tsx'),
      'utf8'
    );
    const editorSrc = fs.readFileSync(
      path.join(root, 'src/components/DocumentEditorView.tsx'),
      'utf8'
    );
    expect(cameraSrc).not.toContain('loadOpenCV(');
    expect(editorSrc).not.toContain('loadOpenCV(');
    expect(cameraSrc).not.toContain('setInterval(');
    expect(cameraSrc).toContain('scheduleNext');

    // Benchmark a realistic noisy 160x120 live frame (must finish rapidly without stalling main thread)
    const w = 160;
    const h = 120;
    const buf = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        const hash = ((x * 73856093) ^ (y * 19349663)) & 255;
        buf[idx] = 60 + (hash % 120);
        buf[idx + 1] = 50 + ((hash * 3) % 120);
        buf[idx + 2] = 45 + ((hash * 7) % 120);
        buf[idx + 3] = 255;
      }
    }
    const t0 = performance.now();
    const res = detectDocumentCornersFromRgba(buf, w, h, { meanLuminance: 120, blurScore: 100 });
    const elapsed = performance.now() - t0;
    expect(res.detected).toBe(false);
    expect(elapsed).toBeLessThan(120);
  });
});
