import { Capacitor, registerPlugin } from '@capacitor/core';
import { Directory, Filesystem } from '@capacitor/filesystem';
import type {
  OcrTextBlock,
  OcrTextLine,
  PageOcrResult,
  StructuredKeyField,
  StructuredOcrContent,
  StructuredTable,
} from '../types/document';

export interface MlKitOcrAvailabilityResult {
  available: boolean;
  bundledOffline: boolean;
  script: 'latin';
  engine: 'mlkit-text-recognition';
  reason: string;
}

export interface MlKitNativeOcrPayload {
  status: 'ok' | 'cancelled' | 'error';
  engine?: string;
  bundledOffline?: boolean;
  requestId?: string;
  elapsedMs?: number;
  imageWidth?: number;
  imageHeight?: number;
  rawText?: string;
  structuredText?: string;
  extractedText?: string;
  structuredContent?: StructuredOcrContent;
  documentType?: string;
  ocrStatus?: 'Completed' | 'Partially Readable' | 'Failed';
  confidence?: 'High' | 'Medium' | 'Low';
  confidenceScore?: number;
  confidenceNote?: string;
  detectedLanguage?: string;
  blocks?: OcrTextBlock[];
  message?: string;
}

export interface MlKitTextRecognitionPluginInterface {
  isAvailable(): Promise<MlKitOcrAvailabilityResult>;
  recognizeText(options: {
    fileUri?: string;
    filePath?: string;
    base64Image?: string;
    requestId?: string;
    pageNumber?: number;
  }): Promise<MlKitNativeOcrPayload>;
  cancelRecognition(options?: { requestId?: string }): Promise<{ cancelled: boolean; requestId?: string }>;
}

const MlKitTextRecognitionNative = registerPlugin<MlKitTextRecognitionPluginInterface>(
  'MlKitTextRecognition'
);

export interface MlKitOcrBridgeDependencies {
  isNativeAndroidFn?: () => boolean;
  isPluginAvailableFn?: (name: string) => boolean;
  plugin?: MlKitTextRecognitionPluginInterface;
  writeTempImageFn?: (base64Data: string, requestId: string) => Promise<{ fileUri: string; cleanup: () => Promise<void> } | null>;
}

export class MlKitOcrCancelledError extends Error {
  constructor(message = 'Proses OCR dibatalkan oleh pengguna.') {
    super(message);
    this.name = 'MlKitOcrCancelledError';
  }
}

function defaultIsNativeAndroid(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
}

function defaultIsPluginAvailable(name: string): boolean {
  return Capacitor.isPluginAvailable(name);
}

/**
 * Writes OCR image bytes into Capacitor Cache storage so only a tiny `fileUri`
 * crosses the Android native bridge instead of a multi-megabyte Base64 string.
 * Always returns a deterministic cleanup handle to release disk space immediately.
 */
async function defaultWriteTempImage(
  base64Data: string,
  requestId: string
): Promise<{ fileUri: string; cleanup: () => Promise<void> } | null> {
  if (!defaultIsNativeAndroid()) return null;
  const safeId = requestId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || `ocr_${Date.now()}`;
  const relativePath = `viscaner_ocr_tmp/${safeId}.jpg`;
  try {
    const written = await Filesystem.writeFile({
      path: relativePath,
      data: base64Data,
      directory: Directory.Cache,
      recursive: true,
    });
    const uri = written.uri;
    if (!uri) return null;
    return {
      fileUri: uri,
      cleanup: async () => {
        try {
          await Filesystem.deleteFile({ path: relativePath, directory: Directory.Cache });
        } catch {
          // Best-effort temp cleanup
        }
      },
    };
  } catch {
    return null;
  }
}

export function isMlKitOcrPluginPresent(deps?: MlKitOcrBridgeDependencies): boolean {
  const isAndroid = deps?.isNativeAndroidFn ?? defaultIsNativeAndroid;
  const isAvailable = deps?.isPluginAvailableFn ?? defaultIsPluginAvailable;
  return isAndroid() && isAvailable('MlKitTextRecognition');
}

/**
 * Safely probes bundled Google ML Kit Text Recognition availability on Android.
 * Never throws; returns `available: false` on web/non-Android platforms.
 */
export async function checkMlKitOcrAvailability(
  deps?: MlKitOcrBridgeDependencies
): Promise<MlKitOcrAvailabilityResult> {
  const isAndroid = deps?.isNativeAndroidFn ?? defaultIsNativeAndroid;
  const isAvailable = deps?.isPluginAvailableFn ?? defaultIsPluginAvailable;
  const plugin = deps?.plugin ?? MlKitTextRecognitionNative;

  if (!isAndroid()) {
    return {
      available: false,
      bundledOffline: false,
      script: 'latin',
      engine: 'mlkit-text-recognition',
      reason: 'OCR ML Kit lokal hanya berjalan pada aplikasi Android native.',
    };
  }

  if (!isAvailable('MlKitTextRecognition')) {
    return {
      available: false,
      bundledOffline: false,
      script: 'latin',
      engine: 'mlkit-text-recognition',
      reason: 'Plugin native MlKitTextRecognition belum terdaftar.',
    };
  }

  try {
    const res = await plugin.isAvailable();
    return {
      available: Boolean(res?.available),
      bundledOffline: Boolean(res?.bundledOffline),
      script: 'latin',
      engine: 'mlkit-text-recognition',
      reason: res?.reason || (res?.available ? 'ready' : 'unavailable'),
    };
  } catch (err) {
    return {
      available: false,
      bundledOffline: false,
      script: 'latin',
      engine: 'mlkit-text-recognition',
      reason: err instanceof Error ? err.message : 'ML Kit Text Recognition tidak tersedia.',
    };
  }
}

export async function cancelMlKitOcr(
  requestId?: string,
  deps?: MlKitOcrBridgeDependencies
): Promise<void> {
  if (!isMlKitOcrPluginPresent(deps)) return;
  const plugin = deps?.plugin ?? MlKitTextRecognitionNative;
  try {
    await plugin.cancelRecognition(requestId ? { requestId } : {});
  } catch {
    // Best-effort native cancellation
  }
}

const MONEY_REGEX = /(?:Rp\.?\s*|IDR\s*|USD\s*|\$\s*)?\d{1,3}(?:[.,]\d{3})+(?:[.,]\d{1,2})?/gi;
const DATE_REGEX =
  /\b(?:\d{1,2}[/\-.]\d{1,2}[/\-.]\d{2,4}|\d{1,2}\s+(?:Jan(?:uari)?|Feb(?:ruari)?|Mar(?:et)?|Apr(?:il)?|Mei|May|Jun(?:i)?|Jul(?:i)?|Agu(?:stus)?|Aug(?:ust)?|Sep(?:tember)?|Okt(?:ober)?|Oct(?:ober)?|Nov(?:ember)?|Des(?:ember)?|Dec(?:ember)?)\s+\d{2,4})\b/i;
const DOC_NO_REGEX =
  /\b(?:nomor(?:\s+(?:surat|faktur|invoice|nota|dokumen|kwitansi|kuitansi|po|ref(?:erensi)?))?(?:\s*[:#-]\s*|\s+)|no\.(?:\s+(?:surat|faktur|invoice|nota|dokumen|kwitansi|kuitansi|po|ref(?:erensi)?))?(?:\s*[:#-]\s*|\s*)|no(?:\s+(?:surat|faktur|invoice|nota|dokumen|kwitansi|kuitansi|po|ref(?:erensi)?))?(?:\s*[:#-]\s*|\s+)|(?:invoice|faktur|ref(?:erence)?)\s*(?:#\s*|no\.?\s*[:#-]?\s*))(?=[A-Z0-9/\-._]*\d)([A-Z0-9][A-Z0-9/\-._]{2,32})/i;
const TOTAL_LABEL_REGEX =
  /\b(?:grand\s*total|total\s*(?:bayar|tagihan|pembayaran|harga|akhir)?|jumlah\s*(?:total|bayar)?|subtotal|amount\s*due)\b/i;
const COMPANY_REGEX =
  /\b(?:PT\.?|CV\.?|UD\.?|KOPERASI|YAYASAN|DINAS|KEMENTERIAN|PEMERINTAH|UNIVERSITAS|RSUD|BANK)[ \t]+[A-Z0-9][A-Za-z0-9.,&\- \t]{2,55}/i;

/**
 * Pure TypeScript layout reconstruction mirroring native `OcrLayoutEngine.kt`.
 * Groups recognized blocks/lines in natural reading order, preserves paragraphs,
 * detects multi-column tables, extracts verbatim keyFields/smartFields without
 * altering numbers/dates/nominals, and produces a backward-compatible `PageOcrResult`.
 */
export function structureRawOcrBlocksToPageResult(
  blocks: OcrTextBlock[],
  imageWidth = 1000,
  imageHeight = 1400
): PageOcrResult {
  const allLines: OcrTextLine[] = [];
  for (const block of blocks) {
    if (block.lines && block.lines.length > 0) {
      for (const ln of block.lines) {
        const text = (ln.text || '').trim();
        if (text) allLines.push({ ...ln, text });
      }
    } else if (block.text && block.text.trim()) {
      allLines.push({
        text: block.text.trim(),
        boundingBox: block.boundingBox ?? { left: 0, top: 0, right: 0, bottom: 0 },
      });
    }
  }

  if (allLines.length === 0) {
    return {
      rawText: '',
      structuredText: '',
      extractedText: '',
      structuredContent: {
        headings: [],
        keyFields: [],
        tables: [],
        smartFields: {},
      },
      documentType: 'Other',
      ocrStatus: 'Partially Readable',
      confidence: 'Low',
      confidenceScore: 0,
      confidenceNote: 'Tidak ada teks yang terbaca jelas pada halaman ini (ML Kit Lokal).',
      detectedLanguage: 'Indonesia / Inggris',
      engineUsed: 'mlkit-local',
      isOfflineResult: true,
      blocks: [],
      processedAt: Date.now(),
    };
  }

  const heights = allLines
    .map((l) => Math.max(1, l.boundingBox.bottom - l.boundingBox.top))
    .sort((a, b) => a - b);
  const medianH = Math.max(10, heights[Math.floor(heights.length / 2)] || 18);

  const sortedByTop = [...allLines].sort(
    (a, b) => a.boundingBox.top - b.boundingBox.top || a.boundingBox.left - b.boundingBox.left
  );

  const visualRows: OcrTextLine[][] = [];
  for (const line of sortedByTop) {
    const lineCenterY = (line.boundingBox.top + line.boundingBox.bottom) / 2;
    const lineH = Math.max(1, line.boundingBox.bottom - line.boundingBox.top);
    const lastRow = visualRows[visualRows.length - 1];
    if (lastRow) {
      const rowCenterY =
        lastRow.reduce((sum, l) => sum + (l.boundingBox.top + l.boundingBox.bottom) / 2, 0) /
        lastRow.length;
      const rowAvgH =
        lastRow.reduce((sum, l) => sum + Math.max(1, l.boundingBox.bottom - l.boundingBox.top), 0) /
        lastRow.length;
      const localTol = Math.max(4, Math.min(medianH, Math.max(rowAvgH, lineH)) * 0.58);
      const rowTop = Math.min(...lastRow.map((l) => l.boundingBox.top));
      const rowBottom = Math.max(...lastRow.map((l) => l.boundingBox.bottom));
      const overlap = Math.min(rowBottom, line.boundingBox.bottom) - Math.max(rowTop, line.boundingBox.top);
      if (Math.abs(lineCenterY - rowCenterY) <= localTol || overlap >= Math.min(rowAvgH, lineH) * 0.45) {
        lastRow.push(line);
        continue;
      }
    }
    visualRows.push([line]);
  }

  const normalizedRows = visualRows.map((row) =>
    [...row].sort((a, b) => a.boundingBox.left - b.boundingBox.left)
  );
  const orderedLines = normalizedRows.flat();
  const pageWidth = Math.max(
    imageWidth,
    ...orderedLines.map((l) => l.boundingBox.right),
    100
  );

  const rawLines: string[] = [];
  let structuredText = '';
  let prevBottom: number | null = null;

  for (const row of normalizedRows) {
    const rowTop = Math.min(...row.map((l) => l.boundingBox.top));
    const rowBottom = Math.max(...row.map((l) => l.boundingBox.bottom));
    let joined = row[0].text;
    for (let i = 1; i < row.length; i++) {
      const gap = row[i].boundingBox.left - row[i - 1].boundingBox.right;
      joined += gap > medianH * 1.8 ? `  |  ${row[i].text}` : ` ${row[i].text}`;
    }
    rawLines.push(joined);
    if (prevBottom !== null) {
      structuredText += rowTop - prevBottom > medianH * 1.45 ? '\n\n' : '\n';
    }
    structuredText += joined;
    prevBottom = rowBottom;
  }

  const rawText = rawLines.join('\n').trim();
  structuredText = structuredText.trim();

  // Headings
  const headings: string[] = [];
  for (let i = 0; i < Math.min(normalizedRows.length, 6); i++) {
    const row = normalizedRows[i];
    const txt = row.map((l) => l.text).join(' ').trim();
    if (txt.length < 3 || txt.length > 90 || txt.includes(':')) continue;
    const avgH = row.reduce((s, l) => s + (l.boundingBox.bottom - l.boundingBox.top), 0) / row.length;
    const letters = txt.replace(/[^A-Za-z]/g, '');
    const upperRatio = letters.length >= 4
      ? (letters.replace(/[^A-Z]/g, '').length / letters.length)
      : 0;
    const rowMid = (Math.min(...row.map((l) => l.boundingBox.left)) + Math.max(...row.map((l) => l.boundingBox.right))) / 2;
    const centered = Math.abs(rowMid - pageWidth / 2) <= pageWidth * 0.16;
    if (avgH >= medianH * 1.18 || upperRatio >= 0.78 || (i === 0 && centered)) {
      if (!headings.includes(txt)) headings.push(txt);
    }
    if (headings.length >= 4) break;
  }

  // Tables (preserve rows & columns verbatim)
  const minColGap = Math.max(medianH * 1.35, pageWidth * 0.035);
  const tables: StructuredTable[] = [];
  let pendingTableRows: string[][] = [];
  const flushTable = () => {
    if (pendingTableRows.length >= 2) {
      const maxCols = Math.max(...pendingTableRows.map((r) => r.length));
      if (maxCols >= 2) {
        tables.push({
          title: `Tabel ${tables.length + 1}`,
          rows: pendingTableRows.map((r) =>
            r.length === maxCols ? r : [...r, ...Array(maxCols - r.length).fill('')]
          ),
        });
      }
    }
    pendingTableRows = [];
  };

  for (const row of normalizedRows) {
    const cells: string[] = [row[0].text];
    for (let i = 1; i < row.length; i++) {
      const gap = row[i].boundingBox.left - row[i - 1].boundingBox.right;
      if (gap >= minColGap) {
        cells.push(row[i].text);
      } else {
        cells[cells.length - 1] = `${cells[cells.length - 1]} ${row[i].text}`;
      }
    }
    const cleanCells = cells.map((c) => c.trim()).filter(Boolean);
    const looksLikeKv = cleanCells.length === 2 && cleanCells[0].endsWith(':');
    if (cleanCells.length >= 2 && !looksLikeKv) {
      pendingTableRows.push(cleanCells);
    } else {
      flushTable();
    }
  }
  flushTable();

  // Key-value fields
  const keyFields: StructuredKeyField[] = [];
  const seenKv = new Set<string>();
  for (const row of normalizedRows) {
    const combined = row.map((l) => l.text).join(' ').trim();
    const colonIdx = combined.indexOf(':');
    if (colonIdx >= 2 && colonIdx <= 36) {
      const label = combined.slice(0, colonIdx).trim();
      const value = combined.slice(colonIdx + 1).trim();
      if (label && value && !/http/i.test(label)) {
        const key = `${label.toLowerCase()}|${value.toLowerCase()}`;
        if (!seenKv.has(key)) {
          seenKv.add(key);
          keyFields.push({ label, value });
        }
        continue;
      }
    }
    if (row.length === 2) {
      const gap = row[1].boundingBox.left - row[0].boundingBox.right;
      const left = row[0].text.trim().replace(/:$/, '');
      const right = row[1].text.trim();
      if (
        gap > medianH * 1.4 &&
        left.length >= 2 &&
        left.length <= 34 &&
        right &&
        (TOTAL_LABEL_REGEX.test(left) || MONEY_REGEX.test(right) || DATE_REGEX.test(right))
      ) {
        MONEY_REGEX.lastIndex = 0;
        const key = `${left.toLowerCase()}|${right.toLowerCase()}`;
        if (!seenKv.has(key)) {
          seenKv.add(key);
          keyFields.push({ label: left, value: right });
        }
      }
    }
    if (keyFields.length >= 16) break;
  }

  // Smart fields verbatim (never modify numbers, dates, or IDs)
  const docNo = rawText.match(DOC_NO_REGEX)?.[1]?.trim();
  const dateField =
    keyFields.find((f) => /tgl|tanggal|date/i.test(f.label))?.value ||
    rawText.match(DATE_REGEX)?.[0]?.trim();
  const totalField =
    [...keyFields].reverse().find((f) => TOTAL_LABEL_REGEX.test(f.label))?.value ||
    (() => {
      const totalLine = [...rawLines].reverse().find((l) => TOTAL_LABEL_REGEX.test(l));
      if (!totalLine) return undefined;
      const matches = totalLine.match(MONEY_REGEX);
      return matches?.[matches.length - 1]?.trim();
    })();
  const allMoney = rawText.match(MONEY_REGEX);
  const amountVal = totalField || allMoney?.[allMoney.length - 1]?.trim();
  const companyVal = rawText.match(COMPANY_REGEX)?.[0]?.trim();
  const nameVal = keyFields.find((f) => /^(nama|name)$/i.test(f.label) || /kepada/i.test(f.label))?.value;
  const addressVal = keyFields.find((f) => /alamat|address/i.test(f.label))?.value;
  const refVal = keyFields.find((f) => /ref|kode/i.test(f.label))?.value;

  const smartFields = {
    ...(nameVal ? { name: nameVal } : {}),
    ...(dateField ? { date: dateField } : {}),
    ...(docNo ? { documentNumber: docNo } : {}),
    ...(refVal ? { referenceNumber: refVal } : {}),
    ...(amountVal ? { amount: amountVal } : {}),
    ...(companyVal ? { companyName: companyVal } : {}),
    ...(addressVal ? { address: addressVal } : {}),
    ...(totalField ? { total: totalField } : {}),
  };

  // Document type classification
  const lower = rawText.toLowerCase();
  const documentType =
    lower.includes('kartu tanda penduduk') || (lower.includes('nik') && lower.includes('provinsi'))
      ? 'Identity'
      : lower.includes('invoice') || lower.includes('faktur') || lower.includes('tagihan')
        ? 'Invoice'
        : lower.includes('kuitansi') || lower.includes('kwitansi') || lower.includes('struk') || lower.includes('nota') || lower.includes('receipt')
          ? 'Receipt'
          : lower.includes('perjanjian') || lower.includes('kontrak') || lower.includes('pasal ')
            ? 'Contract'
            : lower.includes('surat ') || lower.includes('dengan hormat') || lower.includes('mengetahui') || lower.includes('hormat kami')
              ? 'Letter'
              : tables.length > 0 || totalField
                ? 'Business'
                : 'Other';

  const validConfs = orderedLines
    .map((l) => l.confidence)
    .filter((c): c is number => typeof c === 'number' && Number.isFinite(c) && c >= 0 && c <= 1);
  const compactChars = rawText.replace(/\s+/g, '').length;
  const avgConf =
    validConfs.length > 0
      ? validConfs.reduce((a, b) => a + b, 0) / validConfs.length
      : compactChars >= 40
        ? 0.85
        : compactChars >= 12
          ? 0.74
          : 0.58;

  const confidence: 'High' | 'Medium' | 'Low' =
    avgConf >= 0.8 ? 'High' : avgConf >= 0.58 ? 'Medium' : 'Low';
  const ocrStatus: 'Completed' | 'Partially Readable' =
    compactChars < 3 || avgConf < 0.35 ? 'Partially Readable' : 'Completed';
  const pct = Math.round(avgConf * 100);

  return {
    rawText,
    structuredText,
    extractedText: structuredText || rawText,
    structuredContent: {
      headings,
      keyFields,
      tables,
      smartFields,
    },
    documentType,
    ocrStatus,
    confidence,
    confidenceScore: Math.round(avgConf * 1000) / 1000,
    confidenceNote:
      confidence === 'High'
        ? `ML Kit Lokal (Offline): pembacaan tajam (${pct}% keyakinan, ${orderedLines.length} baris).`
        : confidence === 'Medium'
          ? `ML Kit Lokal (Offline): terbaca cukup baik (${pct}%, ${orderedLines.length} baris). Periksa angka penting.`
          : `ML Kit Lokal (Offline): kualitas teks rendah (${pct}%). Pertimbangkan scan ulang atau AI Gemini.`,
    detectedLanguage: 'Indonesia / Inggris',
    engineUsed: 'mlkit-local',
    isOfflineResult: true,
    blocks,
    processedAt: Date.now(),
  };
}

/**
 * Runs on-device Google ML Kit Text Recognition on Android via Capacitor.
 * Writes the image to a temporary app-private cache file so large Base64 payloads
 * are never sent across the native bridge, and guarantees cleanup in `finally`.
 */
export async function recognizeTextWithMlKit(
  imageDataUrl: string,
  options?: {
    pageNumber?: number;
    requestId?: string;
    signal?: AbortSignal;
  },
  deps?: MlKitOcrBridgeDependencies
): Promise<PageOcrResult> {
  const isAndroid = deps?.isNativeAndroidFn ?? defaultIsNativeAndroid;
  const isAvailable = deps?.isPluginAvailableFn ?? defaultIsPluginAvailable;
  const plugin = deps?.plugin ?? MlKitTextRecognitionNative;
  const writeTemp = deps?.writeTempImageFn ?? defaultWriteTempImage;

  if (!isAndroid() || !isAvailable('MlKitTextRecognition')) {
    throw new Error('ML Kit Text Recognition lokal tidak tersedia pada platform ini.');
  }

  if (options?.signal?.aborted) {
    throw new MlKitOcrCancelledError();
  }

  const match = imageDataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
  if (!match || !match[2].trim()) {
    throw new Error('Gambar rusak atau format data gambar tidak valid untuk OCR lokal.');
  }
  const base64Payload = match[2];
  const requestId = options?.requestId || `mlkit_ocr_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

  const abortListener = () => {
    void cancelMlKitOcr(requestId, deps);
  };
  options?.signal?.addEventListener('abort', abortListener, { once: true });

  let tempHandle: { fileUri: string; cleanup: () => Promise<void> } | null = null;
  try {
    tempHandle = await writeTemp(base64Payload, requestId);

    if (options?.signal?.aborted) {
      throw new MlKitOcrCancelledError();
    }

    if (!tempHandle && base64Payload.length > 14_000_000) {
      throw new Error(
        'Gagal menyiapkan file sementara OCR dan ukuran gambar terlalu besar untuk jembatan Base64.'
      );
    }

    const nativeRes = await plugin.recognizeText(
      tempHandle
        ? {
            fileUri: tempHandle.fileUri,
            requestId,
            pageNumber: options?.pageNumber ?? 1,
          }
        : {
            base64Image: base64Payload,
            requestId,
            pageNumber: options?.pageNumber ?? 1,
          }
    );

    if (nativeRes.status === 'cancelled' || options?.signal?.aborted) {
      throw new MlKitOcrCancelledError(nativeRes.message);
    }

    if (nativeRes.status !== 'ok') {
      throw new Error(nativeRes.message || 'ML Kit lokal gagal mengenali teks pada halaman ini.');
    }

    const cleanBlocks = (nativeRes.blocks ?? []).map((b) => ({
      text: b.text || '',
      boundingBox: b.boundingBox ?? { left: 0, top: 0, right: 0, bottom: 0 },
      lines: (b.lines ?? []).map((ln) => ({
        text: ln.text || '',
        boundingBox: ln.boundingBox ?? b.boundingBox ?? { left: 0, top: 0, right: 0, bottom: 0 },
        confidence:
          typeof ln.confidence === 'number' && ln.confidence >= 0 && ln.confidence <= 1
            ? ln.confidence
            : undefined,
        language: ln.language || undefined,
      })),
    }));

    // If native already ran OcrLayoutEngine, normalize & use it; otherwise reconstruct via TS engine
    if (nativeRes.structuredContent && typeof nativeRes.rawText === 'string') {
      const rawText = nativeRes.rawText;
      const structuredText =
        typeof nativeRes.structuredText === 'string' && nativeRes.structuredText.trim()
          ? nativeRes.structuredText
          : rawText;
      const hasReadableText = Boolean(rawText.trim() || structuredText.trim());
      return {
        rawText,
        structuredText,
        extractedText: structuredText || rawText,
        structuredContent: {
          headings: nativeRes.structuredContent.headings ?? [],
          keyFields: nativeRes.structuredContent.keyFields ?? [],
          tables: nativeRes.structuredContent.tables ?? [],
          smartFields: nativeRes.structuredContent.smartFields ?? {},
        },
        documentType: nativeRes.documentType || 'Other',
        ocrStatus: !hasReadableText
          ? 'Partially Readable'
          : nativeRes.ocrStatus ?? 'Completed',
        confidence: nativeRes.confidence ?? (hasReadableText ? 'Medium' : 'Low'),
        confidenceScore:
          typeof nativeRes.confidenceScore === 'number' ? nativeRes.confidenceScore : undefined,
        confidenceNote:
          nativeRes.confidenceNote ||
          (hasReadableText
            ? 'Ekstraksi ML Kit Lokal (Offline) selesai.'
            : 'Tidak ada teks terbaca pada halaman ini (ML Kit Lokal).'),
        detectedLanguage: nativeRes.detectedLanguage || 'Indonesia / Inggris',
        engineUsed: 'mlkit-local',
        isOfflineResult: true,
        blocks: cleanBlocks,
        processedAt: Date.now(),
      };
    }

    return structureRawOcrBlocksToPageResult(
      cleanBlocks,
      nativeRes.imageWidth ?? 1000,
      nativeRes.imageHeight ?? 1400
    );
  } finally {
    options?.signal?.removeEventListener('abort', abortListener);
    if (tempHandle) {
      await tempHandle.cleanup();
    }
  }
}
