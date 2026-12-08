import { saveBlobToDevice } from './nativeBridge';
import { sanitizeFileName } from './pdfService';

/**
 * Pure TypeScript OOXML (.xlsx) SpreadsheetML generator with standards-compliant PKZIP container.
 * Produces real Microsoft Excel .xlsx files (compatible with Excel, Google Sheets, LibreOffice Calc,
 * and Android WPS Office) with styled bold headers, auto-sized columns, and numeric cell types.
 */

export interface ExcelTableSheet {
  sheetName?: string;
  headers: string[];
  rows: string[][];
}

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
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');
}

/** Converts 0-based column index to Excel column letters (0 -> A, 25 -> Z, 26 -> AA). */
export function columnIndexToLetter(index: number): string {
  let col = '';
  let n = index + 1;
  while (n > 0) {
    const rem = (n - 1) % 26;
    col = String.fromCharCode(65 + rem) + col;
    n = Math.floor((n - 1) / 26);
  }
  return col;
}

function sanitizeSheetName(raw?: string): string {
  const cleaned = (raw || 'Hasil Scan')
    .replace(/[\[\]\*\/\\\?\:]/g, ' ')
    .trim()
    .slice(0, 31);
  return cleaned || 'Sheet1';
}

/** Neutralizes spreadsheet formula injection (CSV/Excel cells starting with =, +, -, @) when exporting text. */
function neutralizeFormulaPrefix(val: string): string {
  const trimmed = val.trim();
  if (/^[=+\-@]/.test(trimmed)) {
    return `'${val}`;
  }
  return val;
}

function parsePureNumericCell(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // Only treat strict plain numbers (e.g. "12500", "45.5", "-12.3") as numeric cells; preserve IDs/dates/phones with leading zeros as text
  if (/^0\d+/.test(trimmed)) return null;
  if (!/^-?\d+(?:\.\d+)?$/.test(trimmed)) return null;
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : null;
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

    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, 0, true);
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0x5421, true);
    lv.setUint32(14, checksum, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    localHeader.set(nameBytes, 30);

    localParts.push(localHeader, data);

    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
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

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, centralStart, true);
  ev.setUint16(20, 0, true);

  const out = new Uint8Array(centralStart + centralSize + eocd.length);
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

export function createXlsxBytes(sheet: ExcelTableSheet): Uint8Array {
  const encoder = new TextEncoder();
  const safeSheetName = escapeXml(sanitizeSheetName(sheet.sheetName));
  const headers = sheet.headers.length > 0 ? sheet.headers : ['Kolom 1'];
  const maxCols = Math.max(
    headers.length,
    ...sheet.rows.map((r) => r.length)
  );

  // Track max character length per column for clean auto-width in Excel
  const colWidths = new Array<number>(maxCols).fill(12);
  for (let c = 0; c < maxCols; c++) {
    colWidths[c] = Math.max(colWidths[c], Math.min(48, (headers[c] || '').length + 4));
  }
  for (const row of sheet.rows) {
    for (let c = 0; c < maxCols; c++) {
      colWidths[c] = Math.max(colWidths[c], Math.min(48, (row[c] || '').length + 3));
    }
  }

  const colsXml = colWidths
    .map(
      (width, i) => `<col min="${i + 1}" max="${i + 1}" width="${width}" customWidth="1"/>`
    )
    .join('');

  const allRows: { isHeader: boolean; cells: string[] }[] = [
    { isHeader: true, cells: headers },
    ...sheet.rows.map((r) => ({ isHeader: false, cells: r })),
  ];

  const rowsXml = allRows
    .map((rowObj, rowIdx) => {
      const excelRowNum = rowIdx + 1;
      const cellsXml = Array.from({ length: maxCols }, (_, colIdx) => {
        const ref = `${columnIndexToLetter(colIdx)}${excelRowNum}`;
        const rawVal = rowObj.cells[colIdx] ?? '';
        const styleAttr = rowObj.isHeader ? ' s="1"' : ' s="2"';
        if (!rowObj.isHeader) {
          const numVal = parsePureNumericCell(rawVal);
          if (numVal !== null) {
            return `<c r="${ref}"${styleAttr}><v>${numVal}</v></c>`;
          }
        }
        const safeText = escapeXml(neutralizeFormulaPrefix(rawVal));
        return `<c r="${ref}" t="inlineStr"${styleAttr}><is><t xml:space="preserve">${safeText}</t></is></c>`;
      }).join('');
      return `<row r="${excelRowNum}">${cellsXml}</row>`;
    })
    .join('');

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`;

  const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="${safeSheetName}" sheetId="1" r:id="rId1"/>
  </sheets>
</workbook>`;

  const workbookRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="2">
    <font><sz val="11"/><name val="Calibri"/></font>
    <font><b/><sz val="11"/><color rgb="FF172033"/><name val="Calibri"/></font>
  </fonts>
  <fills count="3">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFEAF3FF"/><bgColor indexed="64"/></patternFill></fill>
  </fills>
  <borders count="2">
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border>
      <left style="thin"><color rgb="FFD8E2EE"/></left>
      <right style="thin"><color rgb="FFD8E2EE"/></right>
      <top style="thin"><color rgb="FFD8E2EE"/></top>
      <bottom style="thin"><color rgb="FFD8E2EE"/></bottom>
      <diagonal/>
    </border>
  </borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="3">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1"/>
  </cellXfs>
</styleSheet>`;

  const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <cols>${colsXml}</cols>
  <sheetData>${rowsXml}</sheetData>
</worksheet>`;

  return buildZipArchive([
    { name: '[Content_Types].xml', data: encoder.encode(contentTypesXml) },
    { name: '_rels/.rels', data: encoder.encode(rootRelsXml) },
    { name: 'xl/workbook.xml', data: encoder.encode(workbookXml) },
    { name: 'xl/_rels/workbook.xml.rels', data: encoder.encode(workbookRelsXml) },
    { name: 'xl/styles.xml', data: encoder.encode(stylesXml) },
    { name: 'xl/worksheets/sheet1.xml', data: encoder.encode(sheetXml) },
  ]);
}

export function validateXlsxBytes(bytes: Uint8Array): { valid: boolean; reason?: string } {
  if (!bytes || bytes.length < 100) {
    return { valid: false, reason: 'File Excel kosong atau terlalu kecil.' };
  }
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 0x03 || bytes[3] !== 0x04) {
    return { valid: false, reason: 'Header PKZIP (.xlsx) tidak valid.' };
  }
  const text = new TextDecoder('latin1').decode(bytes);
  if (!text.includes('xl/worksheets/sheet1.xml') || !text.includes('xl/workbook.xml')) {
    return { valid: false, reason: 'Struktur worksheet SpreadsheetML tidak lengkap.' };
  }
  return { valid: true };
}

export function createCsvString(sheet: ExcelTableSheet): string {
  const escapeCell = (raw: string) => {
    const safe = neutralizeFormulaPrefix(raw ?? '');
    if (/[",\r\n]/.test(safe)) {
      return `"${safe.replace(/"/g, '""')}"`;
    }
    return safe;
  };
  const lines = [
    sheet.headers.map(escapeCell).join(','),
    ...sheet.rows.map((r) => r.map(escapeCell).join(',')),
  ];
  // UTF-8 BOM ensures Excel opens Indonesian characters cleanly
  return `\uFEFF${lines.join('\r\n')}`;
}

export async function exportTableAsXlsx(sheet: ExcelTableSheet, baseFileName: string) {
  const bytes = createXlsxBytes(sheet);
  const check = validateXlsxBytes(bytes);
  if (!check.valid) {
    throw new Error(check.reason || 'Gagal memvalidasi file Excel.');
  }
  const blob = new Blob([bytes.buffer as ArrayBuffer], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const fileName = sanitizeFileName(baseFileName || 'VISCANER_Table', 'xlsx');
  await saveBlobToDevice(blob, fileName);
  return { blob, fileName };
}

export async function exportTableAsCsv(sheet: ExcelTableSheet, baseFileName: string) {
  const csv = createCsvString(sheet);
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const fileName = sanitizeFileName(baseFileName || 'VISCANER_Table', 'csv');
  await saveBlobToDevice(blob, fileName);
  return { blob, fileName };
}
