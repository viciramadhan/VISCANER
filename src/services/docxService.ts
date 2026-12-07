import { saveBlobToDevice } from './nativeBridge';
import { sanitizeFileName } from './pdfService';

/**
 * Pure TypeScript OOXML (.docx) generator with standards-compliant PKZIP container.
 * Produces real WordprocessingML .docx files (readable in Microsoft Word, Google Docs,
 * LibreOffice Writer, and Android WPS/Docs) preserving headings, paragraphs, bullet lists,
 * and Markdown tables extracted by OCR.
 */

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    // Strip illegal XML 1.0 control characters while preserving tab/newline/CR
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');
}

interface ZipEntry {
  name: string;
  data: Uint8Array;
}

function buildZipArchive(entries: ZipEntry[]): Uint8Array {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const data = entry.data;
    const checksum = crc32(data);

    // Local file header (30 bytes + filename)
    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true); // PK\x03\x04
    lv.setUint16(4, 20, true); // version needed 2.0
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, 0, true); // compression method: STORE (0)
    lv.setUint16(10, 0, true); // mod time
    lv.setUint16(12, 0x5421, true); // mod date
    lv.setUint32(14, checksum, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    localHeader.set(nameBytes, 30);

    localParts.push(localHeader, data);

    // Central directory header (46 bytes + filename)
    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true); // PK\x01\x02
    cv.setUint16(4, 20, true); // version made by
    cv.setUint16(6, 20, true); // version needed
    cv.setUint16(8, 0x0800, true); // UTF-8 flag
    cv.setUint16(10, 0, true); // STORE
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0x5421, true);
    cv.setUint32(16, checksum, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    centralHeader.set(nameBytes, 46);

    centralParts.push(centralHeader);
    offset += localHeader.length + data.length;
  }

  const centralStart = offset;
  let centralSize = 0;
  for (const part of centralParts) centralSize += part.length;

  // End of Central Directory Record (22 bytes)
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true); // PK\x05\x06
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, centralStart, true);
  ev.setUint16(20, 0, true);

  const totalLen = centralStart + centralSize + eocd.length;
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const part of localParts) {
    out.set(part, pos);
    pos += part.length;
  }
  for (const part of centralParts) {
    out.set(part, pos);
    pos += part.length;
  }
  out.set(eocd, pos);
  return out;
}

function buildParagraphXml(text: string, style?: 'Title' | 'Heading1' | 'Heading2' | 'ListBullet'): string {
  const safe = escapeXml(text);
  if (style === 'Title') {
    return `<w:p><w:pPr><w:pStyle w:val="Title"/><w:spacing w:after="200"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="32"/><w:color w:val="172033"/></w:rPr><w:t xml:space="preserve">${safe}</w:t></w:r></w:p>`;
  }
  if (style === 'Heading1') {
    return `<w:p><w:pPr><w:pStyle w:val="Heading1"/><w:spacing w:before="200" w:after="100"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="28"/><w:color w:val="172033"/></w:rPr><w:t xml:space="preserve">${safe}</w:t></w:r></w:p>`;
  }
  if (style === 'Heading2') {
    return `<w:p><w:pPr><w:pStyle w:val="Heading2"/><w:spacing w:before="160" w:after="80"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="24"/><w:color w:val="287FF5"/></w:rPr><w:t xml:space="preserve">${safe}</w:t></w:r></w:p>`;
  }
  if (style === 'ListBullet') {
    return `<w:p><w:pPr><w:ind w:left="360"/><w:spacing w:after="80"/></w:pPr><w:r><w:t xml:space="preserve">• ${safe}</w:t></w:r></w:p>`;
  }
  return `<w:p><w:pPr><w:spacing w:after="120" w:line="276" w:lineRule="auto"/></w:pPr><w:r><w:t xml:space="preserve">${safe}</w:t></w:r></w:p>`;
}

function buildTableXml(rows: string[][]): string {
  const maxCols = Math.max(1, ...rows.map((r) => r.length));
  const colWidthTwips = Math.floor(9000 / maxCols);
  const trs = rows
    .map((cells, rowIdx) => {
      const isHeader = rowIdx === 0;
      const tcs = Array.from({ length: maxCols }, (_, cIdx) => {
        const val = escapeXml((cells[cIdx] ?? '').trim());
        const shading = isHeader ? '<w:shd w:val="clear" w:color="auto" w:fill="EAF3FF"/>' : '';
        const bold = isHeader ? '<w:rPr><w:b/></w:rPr>' : '';
        return `<w:tc><w:tcPr><w:tcW w:w="${colWidthTwips}" w:type="dxa"/>${shading}</w:tcPr><w:p><w:pPr><w:spacing w:before="40" w:after="40"/></w:pPr><w:r>${bold}<w:t xml:space="preserve">${val}</w:t></w:r></w:p></w:tc>`;
      }).join('');
      return `<w:tr>${tcs}</w:tr>`;
    })
    .join('');

  return `<w:tbl><w:tblPr><w:tblW w:w="9000" w:type="dxa"/><w:tblBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/><w:left w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/><w:right w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="E2E8F0"/><w:insideV w:val="single" w:sz="4" w:space="0" w:color="E2E8F0"/></w:tblBorders></w:tblPr>${trs}</w:tbl>`;
}

function markdownTextToWordBodyXml(text: string, title: string): string {
  const parts: string[] = [];
  if (title.trim()) {
    parts.push(buildParagraphXml(title.trim(), 'Title'));
  }

  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let i = 0;

  while (i < lines.length) {
    const line = lines[i].trim();
    if (!line) {
      i++;
      continue;
    }

    // Markdown table block detection: lines starting & containing '|'
    if (line.startsWith('|') && line.includes('|', 1)) {
      const tableRows: string[][] = [];
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        const raw = lines[i].trim();
        const stripped = raw.replace(/^\|/, '').replace(/\|$/, '');
        const cells = stripped.split('|').map((c) => c.trim());
        const isSeparator = cells.every((c) => /^:?-{2,}:?$/.test(c));
        if (!isSeparator) {
          tableRows.push(cells);
        }
        i++;
      }
      if (tableRows.length > 0) {
        parts.push(buildTableXml(tableRows));
        parts.push('<w:p><w:pPr><w:spacing w:after="100"/></w:pPr></w:p>');
      }
      continue;
    }

    if (line.startsWith('## ')) {
      parts.push(buildParagraphXml(line.slice(3).trim(), 'Heading2'));
      i++;
      continue;
    }
    if (line.startsWith('# ')) {
      parts.push(buildParagraphXml(line.slice(2).trim(), 'Heading1'));
      i++;
      continue;
    }
    if (/^[-*•]\s+/.test(line)) {
      parts.push(buildParagraphXml(line.replace(/^[-*•]\s+/, '').trim(), 'ListBullet'));
      i++;
      continue;
    }

    parts.push(buildParagraphXml(line));
    i++;
  }

  return parts.join('');
}

const CONTENT_TYPES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>`;

const ROOT_RELS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

const DOC_RELS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

const STYLES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults>
    <w:rPrDefault>
      <w:rPr>
        <w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Arial"/>
        <w:sz w:val="22"/>
        <w:color w:val="172033"/>
      </w:rPr>
    </w:rPrDefault>
  </w:docDefaults>
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Title">
    <w:name w:val="Title"/>
    <w:basedOn w:val="Normal"/>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading1">
    <w:name w:val="heading 1"/>
    <w:basedOn w:val="Normal"/>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading2">
    <w:name w:val="heading 2"/>
    <w:basedOn w:val="Normal"/>
  </w:style>
</w:styles>`;

/**
 * Generates a standards-compliant .docx binary Uint8Array.
 */
export function createDocxBytes(text: string, title = 'Dokumen OCR VISCANER'): Uint8Array {
  const encoder = new TextEncoder();
  const bodyXml = markdownTextToWordBodyXml(text, title);
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    ${bodyXml}
    <w:sectPr>
      <w:pgSz w:w="11906" w:h="16838"/>
      <w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="708" w:footer="708" w:gutter="0"/>
    </w:sectPr>
  </w:body>
</w:document>`;

  return buildZipArchive([
    { name: '[Content_Types].xml', data: encoder.encode(CONTENT_TYPES_XML) },
    { name: '_rels/.rels', data: encoder.encode(ROOT_RELS_XML) },
    { name: 'word/document.xml', data: encoder.encode(documentXml) },
    { name: 'word/_rels/document.xml.rels', data: encoder.encode(DOC_RELS_XML) },
    { name: 'word/styles.xml', data: encoder.encode(STYLES_XML) },
  ]);
}

export function createDocxBlob(text: string, title = 'Dokumen OCR VISCANER'): Blob {
  const bytes = createDocxBytes(text, title);
  return new Blob([bytes.buffer as ArrayBuffer], {
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  });
}

/**
 * Validates that a generated .docx buffer starts with PKZIP magic bytes and contains required OOXML parts.
 */
export function validateDocxBytes(bytes: Uint8Array): { valid: boolean; error?: string } {
  if (!bytes || bytes.byteLength < 200) {
    return { valid: false, error: 'Ukuran file DOCX terlalu kecil atau kosong.' };
  }
  const isZip =
    bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
  if (!isZip) {
    return { valid: false, error: 'Header file bukan arsip ZIP/DOCX yang valid.' };
  }
  const textView = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  if (
    !textView.includes('[Content_Types].xml') ||
    !textView.includes('word/document.xml') ||
    !textView.includes('<w:document')
  ) {
    return { valid: false, error: 'Struktur OOXML word/document.xml tidak lengkap.' };
  }
  return { valid: true };
}

export async function exportTextAsDocx(
  text: string,
  title: string,
  fileName: string
): Promise<{ blob: Blob; fileName: string; byteLength: number }> {
  const bytes = createDocxBytes(text, title);
  const check = validateDocxBytes(bytes);
  if (!check.valid) {
    throw new Error(check.error || 'Gagal memvalidasi file DOCX.');
  }
  const blob = new Blob([bytes.buffer as ArrayBuffer], {
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  });
  const safeName = sanitizeFileName(fileName, 'docx');
  await saveBlobToDevice(blob, safeName);
  return { blob, fileName: safeName, byteLength: bytes.byteLength };
}
