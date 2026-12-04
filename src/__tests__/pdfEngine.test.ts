import { describe, expect, it } from 'vitest';
import { jsPDF } from 'jspdf';
import { PDFDocument } from 'pdf-lib';
import {
  extractPdfPages,
  mergePdfBuffers,
  optimizePdfBytes,
  parsePageRangeExpression,
  rotatePdfBytes,
  sanitizeFileName,
  validatePdfBytes,
} from '../services/pdfService';

function createTestPdfBytes(pages: string[]): Uint8Array {
  const doc = new jsPDF({ unit: 'mm', format: 'a4' });
  pages.forEach((text, i) => {
    if (i > 0) doc.addPage();
    doc.text(text, 15, 25);
  });
  return new Uint8Array(doc.output('arraybuffer'));
}

describe('PDF Generation & pdf-lib Manipulation Engine', () => {
  it('sanitizes unsafe filename characters and ensures extension', () => {
    expect(sanitizeFileName('Invoice: 01/05*2026', 'pdf')).toBe('Invoice_ 01_05_2026.pdf');
    expect(sanitizeFileName('Contract.PDF', 'pdf')).toBe('Contract.PDF');
    expect(sanitizeFileName('   ', 'txt')).toBe('VISCANER_Document.txt');
  });

  it('parses human page ranges cleanly into deduplicated 0-based indices', () => {
    expect(parsePageRangeExpression('1-3, 5, 2', 6)).toEqual([0, 1, 2, 4]);
    expect(parsePageRangeExpression('1-10', 3)).toEqual([0, 1, 2]);
    expect(parsePageRangeExpression('0, 99, abc', 3)).toEqual([]);
  });

  it('generates and validates real multi-page PDF binaries (%PDF- header & page count)', async () => {
    const bytes = createTestPdfBytes(['Page 1', 'Page 2', 'Page 3']);
    const valid = await validatePdfBytes(bytes, 3);
    expect(valid.valid).toBe(true);
    expect(valid.headerValid).toBe(true);
    expect(valid.pageCount).toBe(3);

    const wrongCount = await validatePdfBytes(bytes, 2);
    expect(wrongCount.valid).toBe(false);

    const invalidHeader = await validatePdfBytes(new Uint8Array([1, 2, 3, 4, 5, 6]));
    expect(invalidHeader.valid).toBe(false);
  });

  it('merges multiple PDFs into one valid combined PDF', async () => {
    const pdfA = createTestPdfBytes(['Doc A - 1', 'Doc A - 2']);
    const pdfB = createTestPdfBytes(['Doc B - 1']);

    const merged = await mergePdfBuffers([pdfA, pdfB]);
    expect(merged.pageCount).toBe(3);

    const report = await validatePdfBytes(merged.bytes, 3);
    expect(report.valid).toBe(true);
  });

  it('extracts selected pages from a multi-page PDF', async () => {
    const source = createTestPdfBytes(['P1', 'P2', 'P3', 'P4']);
    const extracted = await extractPdfPages(source, [1, 3]);
    expect(extracted.pageCount).toBe(2);

    const report = await validatePdfBytes(extracted.bytes, 2);
    expect(report.valid).toBe(true);
  });

  it('rotates selected PDF pages by 90 degrees and persists rotation angle', async () => {
    const source = createTestPdfBytes(['P1', 'P2']);
    const rotated = await rotatePdfBytes(source, 90, [0]);
    expect(rotated.pageCount).toBe(2);

    const parsed = await PDFDocument.load(rotated.bytes);
    expect(parsed.getPage(0).getRotation().angle).toBe(90);
    expect(parsed.getPage(1).getRotation().angle).toBe(0);
  });

  it('optimizes PDF binary while preserving valid structure and page count', async () => {
    const source = createTestPdfBytes(['Page 1', 'Page 2']);
    const optimized = await optimizePdfBytes(source);
    expect(optimized.pageCount).toBe(2);
    expect(optimized.originalSize).toBe(source.byteLength);

    const report = await validatePdfBytes(optimized.bytes, 2);
    expect(report.valid).toBe(true);
  });
});
