import { jsPDF } from 'jspdf';
import { degrees, PDFDocument } from 'pdf-lib';
import type {
  DocumentPage,
  PdfMarginMode,
  PdfOrientation,
  PdfPageSize,
  PdfQualityPreset,
} from '../types/document';
import { loadImageElement } from './cameraService';
import { saveBlobToDevice, shareBlobViaNativeSheet } from './nativeBridge';

export interface PdfExportConfig {
  fileName: string;
  pageSize: PdfPageSize;
  orientation: PdfOrientation;
  quality: number; // 0.5..1.0
  qualityPreset?: PdfQualityPreset;
  marginMode?: PdfMarginMode;
  includePageNumbers?: boolean;
  includeDateMetadata?: boolean;
  documentTitle?: string;
}

export interface PdfValidationReport {
  valid: boolean;
  pageCount: number;
  byteLength: number;
  headerValid: boolean;
  error?: string;
}

export const PDF_QUALITY_PRESETS: Record<
  PdfQualityPreset,
  { label: string; quality: number; desc: string }
> = {
  high: { label: 'High Quality', quality: 0.94, desc: 'Resolusi tajam untuk cetak & arsip' },
  standard: { label: 'Standard', quality: 0.82, desc: 'Seimbang antara kejernihan dan ukuran' },
  compressed: { label: 'Compressed', quality: 0.64, desc: 'Ukuran ringan untuk kirim cepat' },
};

const PAGE_SIZES_MM: Record<'a4' | 'a5' | 'letter' | 'legal', { width: number; height: number }> = {
  a4: { width: 210, height: 297 },
  a5: { width: 148, height: 210 },
  letter: { width: 215.9, height: 279.4 },
  legal: { width: 215.9, height: 355.6 },
};

const MARGIN_MM: Record<PdfMarginMode, number> = {
  none: 0,
  compact: 6,
  standard: 14,
};

export function sanitizeFileName(raw: string, ext: string): string {
  const cleaned = raw
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .replace(/\s+/g, ' ');
  const base = cleaned || 'VISCANER_Document';
  return base.toLowerCase().endsWith(`.${ext}`) ? base : `${base}.${ext}`;
}

/**
 * Parses a human page-range expression like "1-3, 5" into 0-based unique page indices.
 */
export function parsePageRangeExpression(expr: string, totalPages: number): number[] {
  const indices: number[] = [];
  const seen = new Set<number>();
  const parts = expr
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);

  for (const part of parts) {
    if (part.includes('-')) {
      const [startStr, endStr] = part.split('-').map((s) => s.trim());
      const start = Number(startStr);
      const end = Number(endStr);
      if (
        Number.isInteger(start) &&
        Number.isInteger(end) &&
        start >= 1 &&
        end >= start
      ) {
        const clampedEnd = Math.min(end, totalPages);
        for (let p = start; p <= clampedEnd; p++) {
          const idx = p - 1;
          if (!seen.has(idx)) {
            seen.add(idx);
            indices.push(idx);
          }
        }
      }
    } else {
      const pageNum = Number(part);
      if (Number.isInteger(pageNum) && pageNum >= 1 && pageNum <= totalPages) {
        const idx = pageNum - 1;
        if (!seen.has(idx)) {
          seen.add(idx);
          indices.push(idx);
        }
      }
    }
  }
  return indices;
}

/**
 * Validates that an exported or uploaded PDF binary has a valid %PDF- header,
 * parses cleanly via pdf-lib, and matches expected page count when specified.
 */
export async function validatePdfBytes(
  bytes: Uint8Array,
  expectedPages?: number
): Promise<PdfValidationReport> {
  if (!bytes || bytes.byteLength < 100) {
    return {
      valid: false,
      pageCount: 0,
      byteLength: bytes?.byteLength ?? 0,
      headerValid: false,
      error: 'Ukuran file PDF terlalu kecil atau kosong.',
    };
  }

  const header = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3], bytes[4]);
  const headerValid = header === '%PDF-';
  if (!headerValid) {
    return {
      valid: false,
      pageCount: 0,
      byteLength: bytes.byteLength,
      headerValid: false,
      error: 'Header file bukan format PDF yang valid.',
    };
  }

  try {
    const parsed = await PDFDocument.load(bytes, { ignoreEncryption: true });
    const count = parsed.getPageCount();
    if (count === 0) {
      return {
        valid: false,
        pageCount: 0,
        byteLength: bytes.byteLength,
        headerValid: true,
        error: 'PDF tidak memiliki halaman.',
      };
    }
    if (typeof expectedPages === 'number' && count !== expectedPages) {
      return {
        valid: false,
        pageCount: count,
        byteLength: bytes.byteLength,
        headerValid: true,
        error: `Jumlah halaman PDF (${count}) tidak sesuai dengan yang diharapkan (${expectedPages}).`,
      };
    }
    return {
      valid: true,
      pageCount: count,
      byteLength: bytes.byteLength,
      headerValid: true,
    };
  } catch (err) {
    return {
      valid: false,
      pageCount: 0,
      byteLength: bytes.byteLength,
      headerValid,
      error: err instanceof Error ? err.message : 'PDF rusak atau tidak dapat dibuka.',
    };
  }
}

export async function validatePdfBlob(
  blob: Blob,
  expectedPages?: number
): Promise<PdfValidationReport> {
  const buf = new Uint8Array(await blob.arrayBuffer());
  return validatePdfBytes(buf, expectedPages);
}

async function reencodeImageForPdf(
  dataUrl: string,
  quality: number
): Promise<{ jpegDataUrl: string; width: number; height: number }> {
  const img = await loadImageElement(dataUrl);
  const w = img.naturalWidth;
  const h = img.naturalHeight;

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    return { jpegDataUrl: dataUrl, width: w, height: h };
  }
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(img, 0, 0, w, h);

  const clampedQuality = Math.max(0.5, Math.min(1, quality));
  const jpegDataUrl = canvas.toDataURL('image/jpeg', clampedQuality);
  canvas.width = 0;
  canvas.height = 0;

  return { jpegDataUrl, width: w, height: h };
}

/**
 * Generates and validates a multi-page PDF Blob supporting A4, A5, Letter, Legal, Original Ratio,
 * Portrait/Landscape/Auto, margins, page numbers, and date/title metadata.
 */
export async function generateMultiPagePdfBlob(
  pages: DocumentPage[],
  config: PdfExportConfig
): Promise<{ blob: Blob; fileName: string; validation: PdfValidationReport }> {
  if (!pages.length) {
    throw new Error('Tidak ada halaman untuk diekspor ke PDF.');
  }

  const orderedPages = [...pages].sort((a, b) => a.order - b.order);
  const marginMode: PdfMarginMode = config.marginMode ?? (config.pageSize === 'original' ? 'none' : 'compact');
  const marginMm = config.pageSize === 'original' ? 0 : MARGIN_MM[marginMode];
  const footerReserveMm = config.includePageNumbers || config.includeDateMetadata ? 7 : 0;
  const dateStamp = new Intl.DateTimeFormat('id-ID', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(new Date());

  let pdf: jsPDF | null = null;

  for (let i = 0; i < orderedPages.length; i++) {
    const page = orderedPages[i];
    const { jpegDataUrl, width: imgW, height: imgH } = await reencodeImageForPdf(
      page.processedImage,
      config.quality
    );

    const isImgLandscape = imgW > imgH;
    const resolvedOrientation: 'portrait' | 'landscape' =
      config.orientation === 'auto'
        ? isImgLandscape
          ? 'landscape'
          : 'portrait'
        : config.orientation;

    let pageWmm: number;
    let pageHmm: number;

    if (config.pageSize === 'original') {
      const pxToMm = 25.4 / 150;
      const rawW = imgW * pxToMm;
      const rawH = imgH * pxToMm;
      if (config.orientation === 'landscape' && rawH > rawW) {
        pageWmm = rawH;
        pageHmm = rawW;
      } else if (config.orientation === 'portrait' && rawW > rawH) {
        pageWmm = rawH;
        pageHmm = rawW;
      } else {
        pageWmm = rawW;
        pageHmm = rawH;
      }
    } else {
      const std = PAGE_SIZES_MM[config.pageSize];
      if (resolvedOrientation === 'landscape') {
        pageWmm = std.height;
        pageHmm = std.width;
      } else {
        pageWmm = std.width;
        pageHmm = std.height;
      }
    }

    if (!pdf) {
      pdf = new jsPDF({
        orientation: pageWmm > pageHmm ? 'landscape' : 'portrait',
        unit: 'mm',
        format: [pageWmm, pageHmm],
        compress: true,
      });
    } else {
      pdf.addPage([pageWmm, pageHmm], pageWmm > pageHmm ? 'landscape' : 'portrait');
    }

    const availW = Math.max(10, pageWmm - marginMm * 2);
    const availH = Math.max(10, pageHmm - marginMm * 2 - footerReserveMm);
    const imgRatio = imgW / imgH;
    const boxRatio = availW / availH;

    let drawW: number;
    let drawH: number;
    if (imgRatio > boxRatio) {
      drawW = availW;
      drawH = availW / imgRatio;
    } else {
      drawH = availH;
      drawW = availH * imgRatio;
    }

    const offsetX = (pageWmm - drawW) / 2;
    const offsetY = marginMm + (availH - drawH) / 2;

    pdf.addImage(jpegDataUrl, 'JPEG', offsetX, offsetY, drawW, drawH, undefined, 'FAST');

    // Optional footer metadata (page numbering & date)
    if (config.includePageNumbers || config.includeDateMetadata) {
      pdf.setFontSize(8);
      pdf.setTextColor(100, 116, 139);
      const footerY = pageHmm - Math.max(3.5, marginMm * 0.45);
      if (config.includeDateMetadata) {
        pdf.text(dateStamp, Math.max(6, marginMm), footerY);
      }
      if (config.includePageNumbers) {
        const label = `Halaman ${i + 1} / ${orderedPages.length}`;
        pdf.text(label, pageWmm - Math.max(6, marginMm), footerY, { align: 'right' });
      }
    }
  }

  if (!pdf) {
    throw new Error('Gagal membuat dokumen PDF.');
  }

  pdf.setProperties({
    title: config.documentTitle || config.fileName,
    creator: 'VISCANER',
    subject: `Exported ${dateStamp}`,
  });

  const blob = pdf.output('blob');
  const validation = await validatePdfBlob(blob, orderedPages.length);
  if (!validation.valid) {
    throw new Error(validation.error || 'Validasi file PDF gagal.');
  }

  const fileName = sanitizeFileName(config.fileName, 'pdf');
  return { blob, fileName, validation };
}

/**
 * Merges multiple PDF files (Uint8Array / ArrayBuffer) into one valid PDF using pdf-lib.
 */
export async function mergePdfBuffers(
  inputs: Uint8Array[]
): Promise<{ bytes: Uint8Array; pageCount: number }> {
  if (inputs.length < 2) {
    throw new Error('Pilih minimal 2 file PDF untuk digabungkan.');
  }
  const merged = await PDFDocument.create();
  for (const buf of inputs) {
    const src = await PDFDocument.load(buf, { ignoreEncryption: true });
    const copied = await merged.copyPages(src, src.getPageIndices());
    copied.forEach((p) => merged.addPage(p));
  }
  const bytes = await merged.save({ useObjectStreams: true });
  return { bytes, pageCount: merged.getPageCount() };
}

/**
 * Extracts selected pages (0-based indices) from a PDF into a new valid PDF.
 */
export async function extractPdfPages(
  input: Uint8Array,
  pageIndices: number[]
): Promise<{ bytes: Uint8Array; pageCount: number }> {
  if (!pageIndices.length) {
    throw new Error('Tentukan minimal 1 nomor halaman yang valid untuk diekstrak.');
  }
  const src = await PDFDocument.load(input, { ignoreEncryption: true });
  const total = src.getPageCount();
  const safeIndices = pageIndices.filter((idx) => idx >= 0 && idx < total);
  if (!safeIndices.length) {
    throw new Error(`Nomor halaman di luar jangkauan (PDF memiliki ${total} halaman).`);
  }
  const out = await PDFDocument.create();
  const copied = await out.copyPages(src, safeIndices);
  copied.forEach((p) => out.addPage(p));
  const bytes = await out.save({ useObjectStreams: true });
  return { bytes, pageCount: out.getPageCount() };
}

/**
 * Rotates all or selected pages of a PDF by deltaDegrees (90, 180, 270) using pdf-lib.
 */
export async function rotatePdfBytes(
  input: Uint8Array,
  deltaDegrees: 90 | 180 | 270,
  pageIndices?: number[]
): Promise<{ bytes: Uint8Array; pageCount: number }> {
  const doc = await PDFDocument.load(input, { ignoreEncryption: true });
  const pages = doc.getPages();
  const targets =
    pageIndices && pageIndices.length > 0 ? pageIndices : pages.map((_, i) => i);

  for (const idx of targets) {
    const page = pages[idx];
    if (!page) continue;
    const current = page.getRotation().angle;
    page.setRotation(degrees((current + deltaDegrees) % 360));
  }
  const bytes = await doc.save({ useObjectStreams: true });
  return { bytes, pageCount: pages.length };
}

/**
 * Re-saves a PDF with object streams enabled to reduce overhead size cleanly.
 */
export async function optimizePdfBytes(
  input: Uint8Array
): Promise<{ bytes: Uint8Array; pageCount: number; originalSize: number }> {
  const doc = await PDFDocument.load(input, { ignoreEncryption: true });
  const bytes = await doc.save({ useObjectStreams: true });
  return {
    bytes,
    pageCount: doc.getPageCount(),
    originalSize: input.byteLength,
  };
}

export async function inspectUploadedPdfFile(
  file: File
): Promise<{ pageCount: number; byteLength: number; dataUrl: string }> {
  const arrayBuf = await file.arrayBuffer();
  const bytes = new Uint8Array(arrayBuf);
  const validation = await validatePdfBytes(bytes);
  if (!validation.valid) {
    throw new Error(validation.error || 'File PDF tidak valid atau rusak.');
  }
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('Gagal membaca file PDF.'));
    reader.readAsDataURL(file);
  });
  return {
    pageCount: validation.pageCount,
    byteLength: validation.byteLength,
    dataUrl,
  };
}

export async function triggerBlobDownload(blob: Blob, fileName: string): Promise<void> {
  await saveBlobToDevice(blob, fileName);
}

export async function exportPagesAsPdf(
  pages: DocumentPage[],
  config: PdfExportConfig
): Promise<{ fileName: string; validation: PdfValidationReport }> {
  const { blob, fileName, validation } = await generateMultiPagePdfBlob(pages, config);
  await saveBlobToDevice(blob, fileName);
  return { fileName, validation };
}

export async function exportPageAsImage(
  imageDataUrl: string,
  fileName: string,
  format: 'jpg' | 'png' = 'jpg'
): Promise<void> {
  const safeName = sanitizeFileName(fileName, format);
  let targetDataUrl = imageDataUrl;

  const isSourcePng = imageDataUrl.startsWith('data:image/png');
  const isSourceJpeg =
    imageDataUrl.startsWith('data:image/jpeg') || imageDataUrl.startsWith('data:image/jpg');

  if ((format === 'png' && !isSourcePng) || (format === 'jpg' && !isSourceJpeg)) {
    const img = await loadImageElement(imageDataUrl);
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      if (format === 'jpg') {
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
      }
      ctx.drawImage(img, 0, 0);
      targetDataUrl =
        format === 'png'
          ? canvas.toDataURL('image/png')
          : canvas.toDataURL('image/jpeg', 0.92);
    }
    canvas.width = 0;
    canvas.height = 0;
  }

  const res = await fetch(targetDataUrl);
  const blob = await res.blob();
  await saveBlobToDevice(blob, safeName);
}

export async function exportTextAsTxt(text: string, fileName: string): Promise<void> {
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  await triggerBlobDownload(blob, sanitizeFileName(fileName, 'txt'));
}

export async function exportTextAsWordDoc(
  text: string,
  title: string,
  fileName: string
): Promise<void> {
  const escapeHtml = (input: string) =>
    input
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  const paragraphs = text
    .split(/\n{2,}/)
    .map((block) => `<p style="margin:0 0 10pt 0;line-height:1.5;">${escapeHtml(block).replace(/\n/g, '<br/>')}</p>`)
    .join('');

  const html = `<!DOCTYPE html>
<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" lang="id">
<head>
<meta charset="utf-8" />
<title>${escapeHtml(title)}</title>
<style>
  body { font-family: Calibri, Arial, sans-serif; font-size: 11pt; color: #172033; margin: 24pt; }
  h1 { font-size: 16pt; color: #172033; margin-bottom: 14pt; border-bottom: 1px solid #E8EDF4; padding-bottom: 6pt; }
</style>
</head>
<body>
  <h1>${escapeHtml(title)}</h1>
  ${paragraphs}
</body>
</html>`;

  const blob = new Blob(['\ufeff', html], { type: 'application/msword;charset=utf-8' });
  await triggerBlobDownload(blob, sanitizeFileName(fileName, 'doc'));
}

export async function sharePdfBlob(
  blob: Blob,
  documentName: string,
  pageCount?: number
): Promise<'shared' | 'downloaded'> {
  const fileName = sanitizeFileName(documentName, 'pdf');
  const description = pageCount
    ? `Dokumen PDF dari VISCANER (${pageCount} halaman)`
    : 'Dokumen PDF dari VISCANER';
  return shareBlobViaNativeSheet(blob, fileName, documentName, description);
}

export async function shareDocumentFile(
  pages: DocumentPage[],
  documentName: string
): Promise<'shared' | 'downloaded'> {
  const { blob, fileName } = await generateMultiPagePdfBlob(pages, {
    fileName: documentName,
    pageSize: 'a4',
    orientation: 'auto',
    quality: 0.86,
  });

  return shareBlobViaNativeSheet(
    blob,
    fileName,
    documentName,
    `Dokumen pindaian dari VISCANER (${pages.length} halaman)`
  );
}
