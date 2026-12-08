import type {
  DocumentIntelligence,
  DocumentIntelligenceEntities,
  OcrReviewFlag,
  ScannedDocument,
  StructuredTable,
} from '../types/document';

const DOC_NO_REGEX =
  /\b(?:nomor(?:\s+(?:surat|faktur|invoice|nota|dokumen|kwitansi|kuitansi|po|ref(?:erensi)?))?(?:\s*[:#-]\s*|\s+)|no\.(?:\s+(?:surat|faktur|invoice|nota|dokumen|kwitansi|kuitansi|po|ref(?:erensi)?))?(?:\s*[:#-]\s*|\s*)|no(?:\s+(?:surat|faktur|invoice|nota|dokumen|kwitansi|kuitansi|po|ref(?:erensi)?))?(?:\s*[:#-]\s*|\s+)|(?:invoice|faktur|ref(?:erence)?)\s*(?:#\s*|no\.?\s*[:#-]?\s*))(?=[A-Z0-9/\-._]*\d)([A-Z0-9][A-Z0-9/\-._]{2,32})/i;

const DATE_REGEX =
  /\b(?:\d{1,2}[/\-.]\d{1,2}[/\-.]\d{2,4}|\d{1,2}\s+(?:Jan(?:uari)?|Feb(?:ruari)?|Mar(?:et)?|Apr(?:il)?|Mei|May|Jun(?:i)?|Jul(?:i)?|Agu(?:stus)?|Aug(?:ust)?|Sep(?:tember)?|Okt(?:ober)?|Oct(?:ober)?|Nov(?:ember)?|Des(?:ember)?|Dec(?:ember)?)\s+\d{2,4})\b/i;

const DUE_DATE_REGEX =
  /(?:jatuh\s*tempo|due\s*date|batas\s*(?:bayar|pembayaran))\s*[:#-]?\s*([^\n]{4,36})/i;

const COMPANY_REGEX =
  /\b(?:PT\.?|CV\.?|UD\.?|KOPERASI|YAYASAN|DINAS|KEMENTERIAN|PEMERINTAH|UNIVERSITAS|RSUD|BANK)[ \t]+[A-Z0-9][A-Za-z0-9.,&\- \t]{2,55}/i;

const MONEY_REGEX = /(?:Rp\.?\s*|IDR\s*|USD\s*|\$\s*)?\d{1,3}(?:[.,]\d{3})+(?:[.,]\d{1,2})?/gi;

const TOTAL_LABEL_REGEX =
  /\b(?:grand\s*total|total\s*(?:bayar|tagihan|pembayaran|harga|akhir)?|jumlah\s*(?:total|bayar)?|subtotal|amount\s*due)\b/i;

const NPWP_REGEX = /\b\d{2}\.\d{3}\.\d{3}\.\d-\d{3}\.\d{3}\b/;
const NPWP_DIGITS_REGEX = /\bNPWP\s*[:#-]?\s*(\d{15,16})\b/i;

const AMBIGUOUS_NOMINAL_REGEX =
  /(?:Rp\.?\s*|IDR\s*|USD\s*|\$\s*)(?:[0-9.,]*[OlI]+[0-9.,]+|\d[0-9.,]*[OlI]+\b)|\b\d{1,3}[.,]\d*[OlI]+[0-9.,]*\d\b/;

const UNREADABLE_MARKER_REGEX = /\[(?:TIDAK TERBACA|UNREADABLE|ILLEGIBLE|\?\?\?)\]|\?{3,}/i;

const LIST_ITEM_REGEX = /^(?:[-•*▪◦]\s+|\d{1,2}[.)]\s+)(.{3,180})$/;

export const ENTITY_LABELS_ID: Record<keyof DocumentIntelligenceEntities, string> = {
  documentNumber: 'Nomor Dokumen',
  referenceNumber: 'Nomor Referensi',
  date: 'Tanggal Dokumen',
  dueDate: 'Jatuh Tempo',
  companyName: 'Perusahaan / Instansi',
  amount: 'Nominal',
  total: 'Total Tagihan',
  name: 'Nama / Pihak Terkait',
  address: 'Alamat',
  taxId: 'NPWP / ID Pajak',
};

export const DOCUMENT_TYPE_LABELS_ID: Record<string, string> = {
  Invoice: 'Faktur / Invoice',
  Receipt: 'Kuitansi / Struk',
  Identity: 'Dokumen Identitas',
  Contract: 'Kontrak / Perjanjian',
  Letter: 'Surat Resmi',
  Tax: 'Dokumen Pajak',
  Bank: 'Bukti Transaksi / Bank',
  Academic: 'Akademik / Sertifikat',
  Business: 'Dokumen Bisnis / Laporan',
  Other: 'Dokumen Umum',
};

/**
 * Returns the active OCR text to display or export: user's edited text if present,
 * otherwise the auto-extracted structured OCR text, falling back to verbatim raw OCR.
 */
export function getActiveDocumentOcrText(
  doc: Pick<ScannedDocument, 'ocrText' | 'editedOcrText' | 'rawOcrText'>
): string {
  if (typeof doc.editedOcrText === 'string' && doc.editedOcrText.trim().length > 0) {
    return doc.editedOcrText;
  }
  return doc.ocrText || doc.rawOcrText || '';
}

/**
 * Checks whether the user has made manual edits distinct from the auto-extracted OCR text.
 */
export function hasUserOcrEdits(
  doc: Pick<ScannedDocument, 'ocrText' | 'editedOcrText'>
): boolean {
  if (typeof doc.editedOcrText !== 'string' || doc.editedOcrText.trim().length === 0) return false;
  return doc.editedOcrText.trim() !== (doc.ocrText || '').trim();
}

/**
 * Collects all extracted structured tables across all pages in exact page order.
 */
export function collectDocumentTables(
  doc: Pick<ScannedDocument, 'pages'>
): Array<{ pageNumber: number; table: StructuredTable }> {
  const orderedPages = [...(doc.pages || [])].sort((a, b) => a.order - b.order);
  const out: Array<{ pageNumber: number; table: StructuredTable }> = [];
  orderedPages.forEach((pg, idx) => {
    const tables = pg.ocr?.structuredContent?.tables ?? [];
    tables.forEach((tbl) => {
      if (tbl.rows && tbl.rows.length > 0) {
        out.push({ pageNumber: idx + 1, table: tbl });
      }
    });
  });
  return out;
}

function classifyDocumentOffline(
  fullText: string,
  tablesCount: number,
  entities: DocumentIntelligenceEntities,
  existingType?: string
): {
  classifiedType: string;
  suggestedCategory: string;
  confidence: 'High' | 'Medium' | 'Low';
  reason: string;
} {
  const lower = fullText.toLowerCase();

  const score = (keywords: string[]): number =>
    keywords.reduce((acc, kw) => (lower.includes(kw) ? acc + 1 : acc), 0);

  const identityHits = score([
    'kartu tanda penduduk',
    'nik',
    'provinsi',
    'kewarganegaraan',
    'berlaku hingga',
    'surat izin mengemudi',
    'paspor',
    'passport',
  ]);
  if (
    lower.includes('kartu tanda penduduk') ||
    lower.includes('surat izin mengemudi') ||
    lower.includes('paspor') ||
    lower.includes('passport') ||
    (lower.includes('nik') && (lower.includes('provinsi') || lower.includes('tempat/tgl lahir'))) ||
    identityHits >= 3
  ) {
    return {
      classifiedType: 'Identity',
      suggestedCategory: 'Identity',
      confidence: identityHits >= 2 ? 'High' : 'Medium',
      reason: 'Terdeteksi penanda dokumen identitas resmi (KTP/SIM/Paspor).',
    };
  }

  const dedicatedTaxHits = score([
    'faktur pajak',
    'direktorat jenderal pajak',
    'surat pemberitahuan',
    'spt tahunan',
    'spt masa',
    'surat setoran pajak',
    'bukti potong',
    'bukti pemotongan',
    'e-billing',
    'nomor pokok wajib pajak',
  ]);
  const generalTaxHits = score(['npwp', 'djp', 'ppn', 'pph', 'spt']);

  if (dedicatedTaxHits >= 1) {
    return {
      classifiedType: 'Tax',
      suggestedCategory: 'Business',
      confidence: dedicatedTaxHits >= 2 || generalTaxHits >= 2 ? 'High' : 'Medium',
      reason: 'Terdeteksi dokumen resmi perpajakan (Faktur Pajak, DJP, SPT, atau Bukti Potong).',
    };
  }

  const invoiceHits = score([
    'invoice',
    'faktur',
    'tagihan',
    'jatuh tempo',
    'due date',
    'bill to',
    'grand total',
    'subtotal',
    'no. invoice',
  ]);
  if (invoiceHits >= 2 || lower.includes('invoice') || lower.includes('faktur')) {
    return {
      classifiedType: 'Invoice',
      suggestedCategory: 'Invoice',
      confidence: invoiceHits >= 2 || Boolean(entities.total) ? 'High' : 'Medium',
      reason: 'Terdeteksi penanda faktur/tagihan beserta rincian nominal.',
    };
  }

  if (generalTaxHits >= 2 || (Boolean(entities.taxId) && generalTaxHits >= 1)) {
    return {
      classifiedType: 'Tax',
      suggestedCategory: 'Business',
      confidence: generalTaxHits >= 2 ? 'High' : 'Medium',
      reason: 'Terdeteksi nomor NPWP atau istilah administrasi perpajakan.',
    };
  }

  const receiptHits = score([
    'kuitansi',
    'kwitansi',
    'struk',
    'nota',
    'receipt',
    'telah terima dari',
    'sudah terima dari',
    'kembalian',
    'tunai',
    'kasir',
    'lunas',
  ]);
  if (
    receiptHits >= 2 ||
    lower.includes('kuitansi') ||
    lower.includes('kwitansi') ||
    lower.includes('struk')
  ) {
    return {
      classifiedType: 'Receipt',
      suggestedCategory: 'Receipt',
      confidence: receiptHits >= 2 ? 'High' : 'Medium',
      reason: 'Terdeteksi format bukti pembayaran, nota, atau kuitansi.',
    };
  }

  const bankHits = score([
    'bukti transfer',
    'mutasi rekening',
    'rekening',
    'no. referensi',
    'berhasil ditransfer',
    'bank transfer',
    'virtual account',
  ]);
  if (
    bankHits >= 2 ||
    lower.includes('bukti transfer') ||
    lower.includes('mutasi rekening')
  ) {
    return {
      classifiedType: 'Bank',
      suggestedCategory: 'Business',
      confidence: bankHits >= 2 ? 'High' : 'Medium',
      reason: 'Terdeteksi penanda bukti transfer atau dokumen perbankan.',
    };
  }

  const contractHits = score([
    'perjanjian',
    'kontrak',
    'pasal 1',
    'pasal ',
    'pihak pertama',
    'pihak kedua',
    'mou',
    'memorandum of understanding',
    'kesepakatan bersama',
  ]);
  if (
    contractHits >= 2 ||
    lower.includes('perjanjian') ||
    lower.includes('kontrak') ||
    lower.includes('pihak pertama') ||
    lower.includes('memorandum of understanding')
  ) {
    return {
      classifiedType: 'Contract',
      suggestedCategory: 'Contract',
      confidence: contractHits >= 2 ? 'High' : 'Medium',
      reason: 'Terdeteksi struktur pasal atau kesepakatan para pihak.',
    };
  }

  const academicHits = score([
    'sertifikat',
    'ijazah',
    'transkrip',
    'universitas',
    'fakultas',
    'ipk',
    'mahasiswa',
    'certificate',
  ]);
  if (
    academicHits >= 2 ||
    lower.includes('ijazah') ||
    lower.includes('transkrip') ||
    lower.includes('sertifikat')
  ) {
    return {
      classifiedType: 'Academic',
      suggestedCategory: 'Personal',
      confidence: academicHits >= 2 ? 'High' : 'Medium',
      reason: 'Terdeteksi penanda sertifikat atau dokumen akademik.',
    };
  }

  const letterHits = score([
    'surat ',
    'dengan hormat',
    'mengetahui',
    'hormat kami',
    'perihal',
    'lampiran',
    'kepada yth',
    'dear ',
    'sincerely',
  ]);
  if (letterHits >= 2 || lower.includes('surat ') || lower.includes('dengan hormat')) {
    return {
      classifiedType: 'Letter',
      suggestedCategory: 'Letter',
      confidence: letterHits >= 2 ? 'High' : 'Medium',
      reason: 'Terdeteksi format surat resmi, salam pembuka, atau blok tanda tangan.',
    };
  }

  if (tablesCount > 0 || Boolean(entities.total) || Boolean(entities.companyName)) {
    return {
      classifiedType: 'Business',
      suggestedCategory: 'Business',
      confidence: 'Medium',
      reason: 'Terdeteksi tabel data, nama instansi/perusahaan, atau rincian angka bisnis.',
    };
  }

  const fallbackType = existingType && existingType !== 'Other' ? existingType : 'Other';
  const fallbackCategory =
    fallbackType === 'Invoice' ||
    fallbackType === 'Receipt' ||
    fallbackType === 'Identity' ||
    fallbackType === 'Contract' ||
    fallbackType === 'Letter' ||
    fallbackType === 'Business'
      ? fallbackType
      : 'Other';

  return {
    classifiedType: fallbackType,
    suggestedCategory: fallbackCategory,
    confidence: fullText.trim().length >= 30 ? 'Medium' : 'Low',
    reason: fullText.trim()
      ? 'Dokumen umum berbasis teks hasil ekstraksi OCR lokal.'
      : 'Belum cukup teks untuk menentukan jenis dokumen secara otomatis.',
  };
}

function extractEntitiesFromText(source: string): DocumentIntelligenceEntities {
  const out: DocumentIntelligenceEntities = {};
  if (!source.trim()) return out;

  const docNoMatch = source.match(DOC_NO_REGEX);
  if (docNoMatch?.[1]) out.documentNumber = docNoMatch[1].trim();

  const dateMatch = source.match(DATE_REGEX);
  if (dateMatch?.[0]) out.date = dateMatch[0].trim();

  const dueMatch = source.match(DUE_DATE_REGEX);
  if (dueMatch?.[1]) out.dueDate = dueMatch[1].trim();

  const companyMatch = source.match(COMPANY_REGEX);
  if (companyMatch?.[0]) out.companyName = companyMatch[0].trim();

  const npwpMatch = source.match(NPWP_REGEX) || source.match(NPWP_DIGITS_REGEX);
  if (npwpMatch) out.taxId = (npwpMatch[1] || npwpMatch[0]).trim();

  const lines = source.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (TOTAL_LABEL_REGEX.test(lines[i])) {
      const matches = lines[i].match(MONEY_REGEX);
      if (matches && matches.length > 0) {
        out.total = matches[matches.length - 1].trim();
        break;
      }
    }
  }
  if (out.total) {
    out.amount = out.total;
  } else {
    const allMoney = source.match(MONEY_REGEX);
    if (allMoney && allMoney.length > 0) {
      out.amount = allMoney[allMoney.length - 1].trim();
    }
  }

  return out;
}

function extractVerbatimEntities(
  doc: Pick<ScannedDocument, 'pages' | 'ocrText' | 'rawOcrText' | 'editedOcrText'>
): DocumentIntelligenceEntities {
  const orderedPages = [...(doc.pages || [])].sort((a, b) => a.order - b.order);
  const entities: DocumentIntelligenceEntities = {};
  const edited = hasUserOcrEdits(doc);

  // If user manually corrected OCR text, respect corrected verbatim entities first
  if (edited && doc.editedOcrText) {
    Object.assign(entities, extractEntitiesFromText(doc.editedOcrText));
  }

  // Aggregate smartFields & keyFields already extracted on each page (verbatim)
  for (const pg of orderedPages) {
    const sf = pg.ocr?.structuredContent?.smartFields;
    if (sf) {
      if (!entities.documentNumber && sf.documentNumber?.trim()) {
        entities.documentNumber = sf.documentNumber.trim();
      }
      if (!entities.referenceNumber && sf.referenceNumber?.trim()) {
        entities.referenceNumber = sf.referenceNumber.trim();
      }
      if (!entities.date && sf.date?.trim()) {
        entities.date = sf.date.trim();
      }
      if (!entities.companyName && sf.companyName?.trim()) {
        entities.companyName = sf.companyName.trim();
      }
      if (!entities.amount && sf.amount?.trim()) {
        entities.amount = sf.amount.trim();
      }
      if (!entities.total && sf.total?.trim()) {
        entities.total = sf.total.trim();
      }
      if (!entities.name && sf.name?.trim()) {
        entities.name = sf.name.trim();
      }
      if (!entities.address && sf.address?.trim()) {
        entities.address = sf.address.trim();
      }
    }

    const kfs = pg.ocr?.structuredContent?.keyFields ?? [];
    for (const kf of kfs) {
      const label = kf.label.trim();
      const value = kf.value.trim();
      if (!label || !value) continue;
      if (!entities.dueDate && /jatuh\s*tempo|due\s*date|batas\s*bayar/i.test(label)) {
        entities.dueDate = value;
      }
      if (!entities.taxId && /npwp|tax\s*id/i.test(label)) {
        entities.taxId = value;
      }
      if (
        !entities.documentNumber &&
        /^(?:no\.?|nomor)(?:\s+(?:surat|faktur|invoice|nota|dokumen|kwitansi|kuitansi|po))?$/i.test(
          label
        )
      ) {
        entities.documentNumber = value;
      }
      if (
        !entities.companyName &&
        /(?:perusahaan|instansi|vendor|supplier|penerbit|company)/i.test(label)
      ) {
        entities.companyName = value;
      }
    }
  }

  // Fallback regex extraction strictly verbatim from active/original/raw text
  const combinedSource = [
    getActiveDocumentOcrText(doc),
    doc.ocrText || '',
    doc.rawOcrText || '',
  ]
    .filter(Boolean)
    .join('\n');

  const fallback = extractEntitiesFromText(combinedSource);
  if (!entities.documentNumber && fallback.documentNumber) entities.documentNumber = fallback.documentNumber;
  if (!entities.date && fallback.date) entities.date = fallback.date;
  if (!entities.dueDate && fallback.dueDate) entities.dueDate = fallback.dueDate;
  if (!entities.companyName && fallback.companyName) entities.companyName = fallback.companyName;
  if (!entities.taxId && fallback.taxId) entities.taxId = fallback.taxId;
  if (!entities.total && fallback.total) entities.total = fallback.total;
  if (!entities.amount && fallback.amount) entities.amount = fallback.amount;

  return entities;
}

function buildReviewFlags(
  doc: Pick<ScannedDocument, 'pages' | 'ocrText' | 'rawOcrText' | 'editedOcrText' | 'ocrStatus'>,
  classifiedType: string,
  entities: DocumentIntelligenceEntities
): OcrReviewFlag[] {
  const flags: OcrReviewFlag[] = [];
  const orderedPages = [...(doc.pages || [])].sort((a, b) => a.order - b.order);

  orderedPages.forEach((pg, idx) => {
    const pageNumber = idx + 1;
    const ocr = pg.ocr;
    if (!ocr) return;

    const textToInspect = ocr.structuredText || ocr.rawText || '';

    if (ocr.ocrStatus === 'Partially Readable' || !textToInspect.trim()) {
      flags.push({
        id: `partial_p${pageNumber}`,
        pageNumber,
        severity: 'warning',
        category: 'partial-read',
        title: `Halaman ${pageNumber} terbaca sebagian atau kosong`,
        detail:
          'Beberapa area tidak terbaca jelas oleh OCR. Periksa gambar asli sebelum digunakan.',
      });
    }

    if (
      ocr.confidence === 'Low' ||
      (typeof ocr.confidenceScore === 'number' && ocr.confidenceScore > 0 && ocr.confidenceScore < 0.72)
    ) {
      const pct =
        typeof ocr.confidenceScore === 'number'
          ? ` (${Math.round(ocr.confidenceScore * 100)}%)`
          : '';
      flags.push({
        id: `lowconf_p${pageNumber}`,
        pageNumber,
        severity: 'warning',
        category: 'low-confidence',
        title: `Keyakinan OCR rendah pada Halaman ${pageNumber}${pct}`,
        detail: 'Periksa kembali ejaan nama, angka, dan tanda baca penting pada halaman ini.',
      });
    }

    // Flag individual low-confidence ML Kit lines (up to 2 excerpts per page)
    let lowLineCount = 0;
    for (const blk of ocr.blocks ?? []) {
      for (const ln of blk.lines ?? []) {
        if (
          typeof ln.confidence === 'number' &&
          ln.confidence >= 0 &&
          ln.confidence < 0.68 &&
          ln.text.trim().length >= 3
        ) {
          lowLineCount++;
          if (lowLineCount <= 2) {
            flags.push({
              id: `lowline_p${pageNumber}_${lowLineCount}`,
              pageNumber,
              severity: 'warning',
              category: 'low-confidence',
              title: `Baris keyakinan rendah (${Math.round(ln.confidence * 100)}%)`,
              detail: 'Bandingkan baris ini dengan foto asli dokumen.',
              excerpt: ln.text.trim().slice(0, 90),
            });
          }
        }
      }
    }

    // Check unreadable markers or ambiguous OCR characters inside numbers
    // When the user has manually edited OCR text, evaluate these markers on edited text instead
    if (!hasUserOcrEdits(doc)) {
      const lines = textToInspect.split(/\r?\n/);
      let unreadableFound = false;
      let ambiguousNumFound = false;
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (!unreadableFound && UNREADABLE_MARKER_REGEX.test(trimmed)) {
          unreadableFound = true;
          flags.push({
            id: `unreadable_p${pageNumber}`,
            pageNumber,
            severity: 'warning',
            category: 'unreadable',
            title: `Ada bagian tidak terbaca di Halaman ${pageNumber}`,
            detail: 'Teks tidak dikarang otomatis — silakan lengkapi manual sesuai dokumen fisik.',
            excerpt: trimmed.slice(0, 90),
          });
        }
        if (!ambiguousNumFound && AMBIGUOUS_NOMINAL_REGEX.test(trimmed)) {
          ambiguousNumFound = true;
          flags.push({
            id: `ambignum_p${pageNumber}`,
            pageNumber,
            severity: 'warning',
            category: 'ambiguous-number',
            title: `Periksa angka/nominal pada Halaman ${pageNumber}`,
            detail:
              'Terdeteksi huruf mirip angka (O/l/I) di dalam nominal. Verifikasi digit asli sebelum ekspor.',
            excerpt: trimmed.slice(0, 90),
          });
        }
      }
    }
  });

  // Document-level unreadable/ambiguous check when edited by user OR when page.ocr lacks detail
  const hasPageUnreadable = flags.some((f) => f.category === 'unreadable');
  const hasPageAmbiguous = flags.some((f) => f.category === 'ambiguous-number');
  if (hasUserOcrEdits(doc) || (!hasPageUnreadable && !hasPageAmbiguous)) {
    const activeText = getActiveDocumentOcrText(doc);
    if (!hasPageUnreadable && activeText && UNREADABLE_MARKER_REGEX.test(activeText)) {
      const sampleLine = activeText
        .split(/\r?\n/)
        .find((l) => UNREADABLE_MARKER_REGEX.test(l));
      flags.push({
        id: 'unreadable_doc',
        pageNumber: 1,
        severity: 'warning',
        category: 'unreadable',
        title: 'Ada bagian tidak terbaca pada teks OCR',
        detail: 'Periksa bagian bertanda tidak terbaca dan koreksi sesuai dokumen asli.',
        excerpt: sampleLine?.trim().slice(0, 90),
      });
    }
    if (!hasPageAmbiguous && activeText && AMBIGUOUS_NOMINAL_REGEX.test(activeText)) {
      const sampleLine = activeText
        .split(/\r?\n/)
        .find((l) => AMBIGUOUS_NOMINAL_REGEX.test(l));
      flags.push({
        id: 'ambignum_doc',
        pageNumber: 1,
        severity: 'warning',
        category: 'ambiguous-number',
        title: 'Periksa huruf mirip angka di nominal',
        detail: 'Terdeteksi karakter O/l/I di dalam angka. Pastikan nominal sesuai dokumen fisik.',
        excerpt: sampleLine?.trim().slice(0, 90),
      });
    }
  }

  // Missing critical fields by classified type (informational review hints)
  const hasAnyText = Boolean(getActiveDocumentOcrText(doc).trim());
  if (hasAnyText) {
    if (classifiedType === 'Invoice') {
      if (!entities.documentNumber) {
        flags.push({
          id: 'missing_invoice_no',
          pageNumber: 1,
          severity: 'info',
          category: 'missing-field',
          title: 'Nomor Invoice belum terdeteksi otomatis',
          detail: 'Pastikan nomor faktur/invoice sudah tertulis jelas pada dokumen.',
        });
      }
      if (!entities.total && !entities.amount) {
        flags.push({
          id: 'missing_invoice_total',
          pageNumber: 1,
          severity: 'info',
          category: 'missing-field',
          title: 'Total tagihan belum terdeteksi otomatis',
          detail: 'Periksa nominal total pembayaran pada hasil OCR.',
        });
      }
    } else if (classifiedType === 'Receipt' && !entities.amount && !entities.total) {
      flags.push({
        id: 'missing_receipt_amount',
        pageNumber: 1,
        severity: 'info',
        category: 'missing-field',
        title: 'Nominal kuitansi/struk belum terdeteksi',
        detail: 'Cek angka total pembayaran pada foto struk asli.',
      });
    } else if (classifiedType === 'Contract' && !entities.date) {
      flags.push({
        id: 'missing_contract_date',
        pageNumber: 1,
        severity: 'info',
        category: 'missing-field',
        title: 'Tanggal perjanjian belum terdeteksi otomatis',
        detail: 'Periksa tanggal penandatanganan atau masa berlaku kontrak.',
      });
    }
  }

  return flags;
}

/**
 * Deterministic 100% offline Document Intelligence analyzer (WP-04).
 * Never mutates the input document, never calls external AI APIs, and never invents unreadable text.
 */
export function analyzeDocumentIntelligence(
  doc: Pick<
    ScannedDocument,
    'name' | 'pages' | 'pageCount' | 'ocrText' | 'editedOcrText' | 'rawOcrText' | 'ocrStatus' | 'documentType'
  >
): DocumentIntelligence {
  const orderedPages = [...(doc.pages || [])].sort((a, b) => a.order - b.order);
  const activeText = getActiveDocumentOcrText(doc);
  const fullTextForAnalysis = [activeText, doc.rawOcrText || ''].filter(Boolean).join('\n');

  // Collect headings, list items, and tables preserving exact reading order
  const headings: string[] = [];
  const listItems: string[] = [];
  let tableCount = 0;

  for (const pg of orderedPages) {
    const content = pg.ocr?.structuredContent;
    if (content) {
      for (const h of content.headings ?? []) {
        const clean = h.trim();
        if (clean && !headings.includes(clean) && headings.length < 8) {
          headings.push(clean);
        }
      }
      tableCount += (content.tables ?? []).length;
    }
  }

  for (const rawLine of activeText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    const listMatch = trimmed.match(LIST_ITEM_REGEX);
    if (listMatch?.[1] && listItems.length < 8) {
      listItems.push(trimmed);
    }
  }

  const entities = extractVerbatimEntities(doc);
  const classification = classifyDocumentOffline(
    fullTextForAnalysis,
    tableCount,
    entities,
    doc.documentType
  );
  const reviewFlags = buildReviewFlags(doc, classification.classifiedType, entities);
  const needsReview = reviewFlags.some((f) => f.severity === 'warning');

  // Key facts strictly derived from verbatim extracted data
  const keyFacts: string[] = [];
  const typeLabel = DOCUMENT_TYPE_LABELS_ID[classification.classifiedType] || classification.classifiedType;
  keyFacts.push(`Jenis dokumen: ${typeLabel}`);
  if (entities.documentNumber) keyFacts.push(`Nomor dokumen: ${entities.documentNumber}`);
  if (entities.date) keyFacts.push(`Tanggal: ${entities.date}`);
  if (entities.dueDate) keyFacts.push(`Jatuh tempo: ${entities.dueDate}`);
  if (entities.companyName) keyFacts.push(`Perusahaan / Instansi: ${entities.companyName}`);
  if (entities.total || entities.amount) {
    keyFacts.push(`Nominal utama: ${entities.total || entities.amount}`);
  }
  if (entities.name) keyFacts.push(`Nama / Pihak: ${entities.name}`);
  if (entities.taxId) keyFacts.push(`NPWP: ${entities.taxId}`);
  if (tableCount > 0) keyFacts.push(`Struktur tabel terdeteksi: ${tableCount} tabel`);
  if (listItems.length > 0) keyFacts.push(`Daftar / poin terstruktur: ${listItems.length} item`);

  // Factual offline local summary without inventing content
  const pageCount = Math.max(orderedPages.length, doc.pageCount || 1);
  let localSummary = '';
  if (!activeText.trim()) {
    localSummary =
      'Belum ada teks OCR pada dokumen ini. Jalankan OCR lokal atau Gemini AI untuk mengekstrak struktur dan informasi penting.';
  } else {
    const parts: string[] = [];
    parts.push(`${typeLabel} (${pageCount} halaman)`);
    if (entities.companyName) parts.push(`dari/terkait ${entities.companyName}`);
    if (entities.documentNumber) parts.push(`dengan nomor ${entities.documentNumber}`);
    if (entities.date) parts.push(`tertanggal ${entities.date}`);
    if (entities.total || entities.amount) {
      parts.push(`senilai ${entities.total || entities.amount}`);
    }
    localSummary = `${parts.join(' ')}.`;
    if (headings.length > 0) {
      localSummary += ` Judul terdeteksi: "${headings[0]}".`;
    }
    if (tableCount > 0) {
      localSummary += ` Memuat ${tableCount} tabel terstruktur.`;
    }
    if (needsReview) {
      const warnCount = reviewFlags.filter((f) => f.severity === 'warning').length;
      localSummary += ` Terdapat ${warnCount} catatan yang disarankan untuk diperiksa ulang.`;
    }
  }

  // Suggested offline tags (never auto-mutated onto doc without user action)
  const suggestedTags: string[] = [];
  if (classification.classifiedType !== 'Other') {
    suggestedTags.push(classification.classifiedType.toLowerCase());
  }
  const yearMatch = (entities.date || fullTextForAnalysis).match(/\b(20\d{2})\b/);
  if (yearMatch?.[1]) {
    suggestedTags.push(yearMatch[1]);
  }
  if (entities.companyName) {
    const shortCompany = entities.companyName
      .replace(/^(?:PT\.?|CV\.?|UD\.?)\s+/i, '')
      .split(/\s+/)
      .slice(0, 2)
      .join(' ')
      .trim()
      .toLowerCase();
    if (shortCompany.length >= 3 && !suggestedTags.includes(shortCompany)) {
      suggestedTags.push(shortCompany);
    }
  }
  if (tableCount > 0 && !suggestedTags.includes('tabel')) {
    suggestedTags.push('tabel');
  }

  return {
    source: 'local-extraction',
    classifiedType: classification.classifiedType,
    suggestedCategory: classification.suggestedCategory,
    classificationConfidence: classification.confidence,
    classificationReason: classification.reason,
    entities,
    keyFacts,
    localSummary,
    headings,
    listItems,
    tableCount,
    reviewFlags,
    needsReview,
    suggestedTags: suggestedTags.slice(0, 4),
    analyzedAt: Date.now(),
  };
}

export interface SmartSearchMatchField {
  field:
    | 'name'
    | 'documentNumber'
    | 'companyName'
    | 'date'
    | 'amount'
    | 'category'
    | 'tag'
    | 'folder'
    | 'ocr';
  label: string;
  snippet: string;
}

export interface SmartSearchResult {
  doc: ScannedDocument;
  score: number;
  matchedFields: SmartSearchMatchField[];
}

function buildExcerptSnippet(text: string, token: string, radius = 32): string {
  const lower = text.toLowerCase();
  const idx = lower.indexOf(token);
  if (idx < 0) return text.slice(0, 72).trim();
  const start = Math.max(0, idx - radius);
  const end = Math.min(text.length, idx + token.length + radius);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  return `${prefix}${text.slice(start, end).replace(/\s+/g, ' ').trim()}${suffix}`;
}

/**
 * 100% Offline Smart Document Search (WP-04).
 * Searches across document name, OCR text (edited/structured/raw), document number,
 * date, company name, nominal/total, category, document type, folder name, and tags.
 * Supports multi-token queries (AND semantics across all tokens) and is strictly read-only.
 */
export function searchDocumentsSmart(
  documents: ScannedDocument[],
  rawQuery: string,
  options?: { folderMap?: Map<string, string> }
): SmartSearchResult[] {
  const trimmed = rawQuery.trim();
  if (!trimmed) {
    return documents.map((doc) => ({ doc, score: 0, matchedFields: [] }));
  }

  const tokens = trimmed
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length > 0);

  const results: SmartSearchResult[] = [];

  for (const doc of documents) {
    // Use persisted intelligence when available, or compute lightweight entity view without mutating doc
    const intel = doc.intelligence ?? analyzeDocumentIntelligence(doc);
    const entities = intel.entities;
    const folderName = doc.folderId ? options?.folderMap?.get(doc.folderId) ?? '' : '';
    const ocrLayers = Array.from(
      new Set(
        [doc.editedOcrText, doc.ocrText, doc.rawOcrText]
          .map((t) => (typeof t === 'string' ? t.trim() : ''))
          .filter(Boolean)
      )
    );
    const combinedOcr = ocrLayers.join('\n');

    const searchableBuckets: Array<{
      field: SmartSearchMatchField['field'];
      label: string;
      weight: number;
      value: string;
    }> = [
      { field: 'name', label: 'Nama', weight: 100, value: doc.name || '' },
      {
        field: 'documentNumber',
        label: 'No. Dok',
        weight: 95,
        value: [entities.documentNumber, entities.referenceNumber, entities.taxId].filter(Boolean).join(' '),
      },
      { field: 'companyName', label: 'Perusahaan', weight: 90, value: entities.companyName || '' },
      {
        field: 'date',
        label: 'Tanggal',
        weight: 85,
        value: [entities.date, entities.dueDate].filter(Boolean).join(' '),
      },
      {
        field: 'amount',
        label: 'Nominal',
        weight: 85,
        value: [entities.total, entities.amount].filter(Boolean).join(' '),
      },
      {
        field: 'category',
        label: 'Kategori',
        weight: 80,
        value: [
          doc.category,
          doc.documentType,
          intel.classifiedType,
          DOCUMENT_TYPE_LABELS_ID[intel.classifiedType],
        ]
          .filter(Boolean)
          .join(' '),
      },
      { field: 'tag', label: 'Tag', weight: 80, value: (doc.tags || []).join(' ') },
      { field: 'folder', label: 'Folder', weight: 75, value: folderName },
      { field: 'ocr', label: 'Teks OCR', weight: 65, value: combinedOcr },
    ];

    let totalScore = 0;
    let allTokensMatched = true;
    const matchedFields: SmartSearchMatchField[] = [];
    const seenFields = new Set<string>();

    for (const token of tokens) {
      let bestTokenScore = 0;
      let bestMatch: SmartSearchMatchField | null = null;

      for (const bucket of searchableBuckets) {
        if (!bucket.value) continue;
        const lowerVal = bucket.value.toLowerCase();
        if (lowerVal.includes(token)) {
          // Exact phrase / prefix boost
          const bonus = lowerVal.startsWith(token) ? 15 : 0;
          const candidateScore = bucket.weight + bonus;
          if (candidateScore > bestTokenScore) {
            bestTokenScore = candidateScore;
            bestMatch = {
              field: bucket.field,
              label: bucket.label,
              snippet:
                bucket.field === 'ocr'
                  ? buildExcerptSnippet(bucket.value, token)
                  : bucket.value.slice(0, 72),
            };
          }
        }
      }

      if (bestTokenScore === 0) {
        allTokensMatched = false;
        break;
      }

      totalScore += bestTokenScore;
      if (bestMatch && !seenFields.has(bestMatch.field)) {
        seenFields.add(bestMatch.field);
        matchedFields.push(bestMatch);
      }
    }

    if (allTokensMatched) {
      results.push({ doc, score: totalScore, matchedFields });
    }
  }

  return results.sort((a, b) => b.score - a.score || b.doc.updatedAt - a.doc.updatedAt);
}
