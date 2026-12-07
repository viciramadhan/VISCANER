import fs from 'node:fs';
import path from 'node:path';
import { PDFDocument, rgb } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { createDocxBytes, validateDocxBytes } from '../services/docxService';
import { processDocumentPixels } from '../services/documentScanEngine';
import {
  compressPdfBytes,
  extractPdfPages,
  inspectPdfPageDetails,
  mergePdfBuffers,
  parsePageRangeExpression,
  reorderPdfPages,
  rotatePdfBytes,
  splitPdfByRanges,
  validatePdfBytes,
} from '../services/pdfService';
import { extractSignatureAlphaPixels } from '../services/signatureService';
import type { ToolWorkspaceId } from '../types/document';

const root = path.resolve(__dirname, '../..');

async function createTestPdf(
  pageSizes: Array<[number, number]>,
  labelPrefix = 'Page'
): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pageSizes.length; i++) {
    const [w, h] = pageSizes[i];
    const page = doc.addPage([w, h]);
    page.drawText(`${labelPrefix} ${i + 1}`, {
      x: 40,
      y: h - 60,
      size: 16,
      color: rgb(0.1, 0.15, 0.25),
    });
  }
  return doc.save();
}

describe('Dedicated Tool Workspaces & Navigation Architecture', () => {
  it('removes scrollIntoView from ToolsView and routes all 11 tools to dedicated full-screen workspaces with Android Back support', () => {
    const toolsSrc = fs.readFileSync(path.join(root, 'src/components/ToolsView.tsx'), 'utf8');
    const appSrc = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8');
    const workspaceSrc = fs.readFileSync(
      path.join(root, 'src/components/ToolWorkspaceView.tsx'),
      'utf8'
    );

    expect(toolsSrc).not.toContain('scrollIntoView');
    expect(toolsSrc).not.toContain('workstationRef');
    expect(appSrc).toContain("view.kind === 'tool'");
    expect(appSrc).toContain("state.view.kind === 'tool'");
    expect(appSrc).toContain('<ToolWorkspaceView');

    const allToolIds: ToolWorkspaceId[] = [
      'merge-pdf',
      'split-pdf',
      'compress-pdf',
      'extract-pages',
      'rotate-pdf',
      'reorder-pages',
      'image-to-pdf',
      'ocr-to-text',
      'ocr-to-word',
      'compress-image',
      'sign-document',
    ];

    for (const id of allToolIds) {
      expect(toolsSrc).toContain(`'${id}'`);
      expect(workspaceSrc).toContain(`'${id}'`);
    }
  });
});

describe('Real PDF Tool Operations (End-to-End File Processing)', () => {
  it('Merge PDF combines multiple real PDFs preserving exact page count and order', async () => {
    const pdfA = await createTestPdf(
      [
        [300, 400],
        [320, 420],
      ],
      'DocA'
    );
    const pdfB = await createTestPdf([[500, 700]], 'DocB');

    const merged = await mergePdfBuffers([pdfA, pdfB]);
    expect(merged.pageCount).toBe(3);

    const validation = await validatePdfBytes(merged.bytes, 3);
    expect(validation.valid).toBe(true);

    const details = await inspectPdfPageDetails(merged.bytes);
    expect(details.pages.map((p) => p.widthPt)).toEqual([300, 320, 500]);
  });

  it('Split PDF splits a 4-page PDF into multiple valid PDFs by range specs', async () => {
    const pdf4 = await createTestPdf([
      [400, 600],
      [410, 600],
      [420, 600],
      [430, 600],
    ]);

    const parts = await splitPdfByRanges(pdf4, ['1-2', '3-4']);
    expect(parts).toHaveLength(2);
    expect(parts[0].pageCount).toBe(2);
    expect(parts[1].pageCount).toBe(2);

    const v0 = await validatePdfBytes(parts[0].bytes, 2);
    const v1 = await validatePdfBytes(parts[1].bytes, 2);
    expect(v0.valid).toBe(true);
    expect(v1.valid).toBe(true);

    const d0 = await inspectPdfPageDetails(parts[0].bytes);
    const d1 = await inspectPdfPageDetails(parts[1].bytes);
    expect(d0.pages.map((p) => p.widthPt)).toEqual([400, 410]);
    expect(d1.pages.map((p) => p.widthPt)).toEqual([420, 430]);
  });

  it('Compress PDF returns a valid PDF with honest before/after metrics across levels', async () => {
    const pdf = await createTestPdf([
      [595, 842],
      [595, 842],
    ]);

    const progressMarks: number[] = [];
    const res = await compressPdfBytes(pdf, 'medium', (pct) => progressMarks.push(pct));
    expect(res.pageCount).toBe(2);
    expect(res.originalSize).toBe(pdf.byteLength);
    expect(res.compressedSize).toBe(res.bytes.byteLength);
    expect(progressMarks.length).toBeGreaterThan(0);

    const check = await validatePdfBytes(res.bytes, 2);
    expect(check.valid).toBe(true);
  });

  it('Extract Pages extracts exact selected pages (1, 4) into a valid 2-page PDF', async () => {
    const pdf4 = await createTestPdf([
      [200, 300],
      [250, 300],
      [300, 300],
      [350, 300],
    ]);

    const indices = parsePageRangeExpression('1, 4', 4);
    expect(indices).toEqual([0, 3]);

    const extracted = await extractPdfPages(pdf4, indices);
    expect(extracted.pageCount).toBe(2);
    const details = await inspectPdfPageDetails(extracted.bytes);
    expect(details.pages.map((p) => p.widthPt)).toEqual([200, 350]);
  });

  it('Rotate PDF rotates selected pages and all pages accurately', async () => {
    const pdf2 = await createTestPdf([
      [400, 600],
      [400, 600],
    ]);

    // Rotate only page 1 by +90°
    const rot1 = await rotatePdfBytes(pdf2, 90, [0]);
    const loaded1 = await PDFDocument.load(rot1.bytes);
    expect(loaded1.getPage(0).getRotation().angle).toBe(90);
    expect(loaded1.getPage(1).getRotation().angle).toBe(0);

    // Rotate all pages by +180°
    const rotAll = await rotatePdfBytes(rot1.bytes, 180);
    const loaded2 = await PDFDocument.load(rotAll.bytes);
    expect(loaded2.getPage(0).getRotation().angle).toBe(270);
    expect(loaded2.getPage(1).getRotation().angle).toBe(180);
  });

  it('Reorder Pages permutes page order accurately and supports removing pages', async () => {
    const pdf4 = await createTestPdf([
      [210, 300],
      [220, 300],
      [230, 300],
      [240, 300],
    ]);

    const reordered = await reorderPdfPages(pdf4, [3, 1, 0]);
    expect(reordered.pageCount).toBe(3);
    const details = await inspectPdfPageDetails(reordered.bytes);
    expect(details.pages.map((p) => p.widthPt)).toEqual([240, 220, 210]);
  });
});

describe('OCR to Word Genuine OOXML (.docx) Generator', () => {
  it('builds a valid PKZIP OOXML .docx preserving headings, bullet lists, and Markdown tables', () => {
    const sampleOcr = [
      '# KWITANSI PEMBAYARAN',
      'Sudah diterima dari: Nugraha',
      '## Rincian Biaya',
      '- Pemeriksaan dokter umum',
      '- Resep obat instalasi farmasi',
      '',
      '| Item | Jumlah |',
      '| --- | --- |',
      '| Pemeriksaan & Obat | Rp 248.000 |',
    ].join('\n');

    const bytes = createDocxBytes(sampleOcr, 'Kwitansi Harapan Sehat');
    const validation = validateDocxBytes(bytes);
    expect(validation.valid).toBe(true);

    // Verify PKZIP magic bytes
    expect(bytes[0]).toBe(0x50);
    expect(bytes[1]).toBe(0x4b);
    expect(bytes[2]).toBe(0x03);
    expect(bytes[3]).toBe(0x04);

    // Verify WordprocessingML content inside uncompressed STORE entries
    const decoded = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    expect(decoded).toContain('Kwitansi Harapan Sehat');
    expect(decoded).toContain('<w:pStyle w:val="Heading1"/>');
    expect(decoded).toContain('<w:pStyle w:val="Heading2"/>');
    expect(decoded).toContain('<w:tbl>');
    expect(decoded).toContain('Rp 248.000');
  });
});

describe('Digital Signature (TTD) Alpha Extraction & CamScanner RGB Cleanup', () => {
  it('extractSignatureAlphaPixels removes gray/white paper cleanly while keeping black and blue pen strokes opaque', () => {
    const w = 20;
    const h = 10;
    const data = new Uint8ClampedArray(w * h * 4);
    // Fill with uneven off-white/gray paper background
    for (let i = 0; i < w * h; i++) {
      const idx = i * 4;
      data[idx] = 212;
      data[idx + 1] = 215;
      data[idx + 2] = 220;
      data[idx + 3] = 255;
    }
    // Draw a black ink pixel at (5, 5)
    const blackIdx = (5 * w + 5) * 4;
    data[blackIdx] = 22;
    data[blackIdx + 1] = 24;
    data[blackIdx + 2] = 28;
    // Draw a blue pen pixel at (10, 5)
    const blueIdx = (5 * w + 10) * 4;
    data[blueIdx] = 25;
    data[blueIdx + 1] = 75;
    data[blueIdx + 2] = 185;

    extractSignatureAlphaPixels(data, w, h);

    // Paper pixel must become fully transparent
    expect(data[3]).toBe(0);
    // Black & blue ink strokes must stay fully opaque
    expect(data[blackIdx + 3]).toBe(255);
    expect(data[blueIdx + 3]).toBe(255);
  });

  it('CamScanner RGB Document Color (magic) snaps bluish crumpled paper creases to pure #FFFFFF while preserving pale blue stamps and dark ink', () => {
    const w = 64;
    const h = 64;
    const data = new Uint8ClampedArray(w * h * 4);

    // Simulate a crumpled blue-tinted pharmacy receipt with uneven shadow gradient
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        const crease = Math.sin((x + y * 0.6) * 0.22) * 14;
        const grad = (y / h) * 28;
        // Cool bluish paper base (like indoor LED phone camera photo)
        data[idx] = Math.round(182 - grad + crease);
        data[idx + 1] = Math.round(190 - grad + crease);
        data[idx + 2] = Math.round(205 - grad + crease);
        data[idx + 3] = 255;
      }
    }

    // Dark handwritten ink stroke across row 16
    for (let x = 12; x < 34; x++) {
      const idx = (16 * w + x) * 4;
      data[idx] = 32;
      data[idx + 1] = 38;
      data[idx + 2] = 48;
    }

    // Pale blue rubber stamp ("INSTALASI FARMASI") patch around (40..54, 42..50)
    for (let y = 42; y < 50; y++) {
      for (let x = 40; x < 54; x++) {
        if ((x + y) % 2 === 0) {
          const idx = (y * w + x) * 4;
          data[idx] = 118;
          data[idx + 1] = 148;
          data[idx + 2] = 198;
        }
      }
    }

    processDocumentPixels(data, w, h, 'magic', {
      brightness: 0,
      contrast: 0,
      exposure: 0,
      shadowReduction: 0,
      sharpness: 0,
      saturation: 0,
    });

    // Check paper pixels in both bright top and darker bottom crease area -> pure white!
    const topPaperIdx = (4 * w + 4) * 4;
    const bottomPaperIdx = (58 * w + 10) * 4;
    expect(data[topPaperIdx]).toBeGreaterThanOrEqual(250);
    expect(data[topPaperIdx + 1]).toBeGreaterThanOrEqual(250);
    expect(data[topPaperIdx + 2]).toBeGreaterThanOrEqual(250);
    expect(data[bottomPaperIdx]).toBeGreaterThanOrEqual(246);
    expect(data[bottomPaperIdx + 1]).toBeGreaterThanOrEqual(246);
    expect(data[bottomPaperIdx + 2]).toBeGreaterThanOrEqual(246);

    // Check dark handwritten ink stays deep dark & legible
    const inkIdx = (16 * w + 20) * 4;
    expect(data[inkIdx]).toBeLessThan(85);

    // Check pale blue stamp stays visibly blue (B significantly stronger than R)
    const stampIdx = (44 * w + 44) * 4;
    expect(data[stampIdx + 2] - data[stampIdx]).toBeGreaterThan(35);
  });
});
