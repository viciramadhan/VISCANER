import 'dotenv/config';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const OCR_MODEL = 'gemini-4-hydrogen';
const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);
const MAX_BASE64_LENGTH = 24 * 1024 * 1024;
const MAX_TEXT_LENGTH = 150_000;

function isGeminiConfigured(): boolean {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  return Boolean(apiKey && apiKey !== 'MY_GEMINI_API_KEY');
}

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    throw new Error('GEMINI_API_KEY belum dikonfigurasi pada server.');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function mapGeminiError(err: unknown): { status: number; message: string } {
  const raw = err instanceof Error ? err.message : String(err);
  const lower = raw.toLowerCase();

  if (
    lower.includes('api_key_invalid') ||
    lower.includes('permission_denied') ||
    lower.includes('403')
  ) {
    return {
      status: 503,
      message: 'Layanan AI OCR sedang tidak tersedia saat ini.',
    };
  }
  if (lower.includes('resource_exhausted') || lower.includes('429')) {
    return {
      status: 429,
      message: 'Layanan AI sedang sibuk. Tunggu sebentar lalu coba lagi.',
    };
  }
  if (lower.includes('not_found') || lower.includes('404')) {
    return {
      status: 502,
      message: 'Model AI OCR yang diminta tidak tersedia saat ini.',
    };
  }
  if (lower.includes('belum dikonfigurasi')) {
    return {
      status: 503,
      message: 'Layanan AI OCR belum diaktifkan pada server.',
    };
  }
  return {
    status: 500,
    message: 'Gagal memproses dokumen dengan AI. Pastikan gambar jelas dan coba lagi.',
  };
}

function parseModelJson<T>(rawText: string): T {
  const trimmed = rawText.trim();
  const withoutFences = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  try {
    return JSON.parse(withoutFences) as T;
  } catch {
    const start = withoutFences.indexOf('{');
    const end = withoutFences.lastIndexOf('}');
    if (start !== -1 && end > start) {
      return JSON.parse(withoutFences.slice(start, end + 1)) as T;
    }
    throw new Error('Model tidak mengembalikan JSON yang valid.');
  }
}

async function createServer() {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '25mb' }));

  const extraOrigins = (process.env.ALLOWED_CORS_ORIGINS || '')
    .split(',')
    .map((raw) => {
      const trimmed = raw.trim();
      if (!trimmed) return '';
      try {
        return new URL(trimmed).origin;
      } catch {
        return '';
      }
    })
    .filter(Boolean);
  const allowedOrigins = new Set<string>([
    'https://localhost',
    'capacitor://localhost',
    'http://localhost',
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    ...extraOrigins,
  ]);
  if (process.env.APP_URL) {
    try {
      allowedOrigins.add(new URL(process.env.APP_URL).origin);
    } catch {
      // Ignore invalid APP_URL placeholder
    }
  }

  const isAllowedOrigin = (origin: string): boolean => {
    if (allowedOrigins.has(origin)) return true;
    return /^https:\/\/[a-z0-9-]+\.run\.app$/i.test(origin);
  };

  app.use('/api', (req, res, next) => {
    const origin = req.headers.origin;
    if (origin && isAllowedOrigin(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept');
    }
    if (req.method === 'OPTIONS') {
      return res.status(204).end();
    }
    return next();
  });

  const getValidatedRestorationModelUrl = (): string | null => {
    const raw = process.env.RESTORATION_MODEL_URL?.trim();
    if (!raw) return null;
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === 'https:') return parsed.toString();
      if (
        parsed.protocol === 'http:' &&
        (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
      ) {
        return parsed.toString();
      }
      return null;
    } catch {
      return null;
    }
  };

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'VISCANER',
      version: '2.1.0',
      aiConfigured: isGeminiConfigured(),
      restorationEndpoint: true,
      externalRestorationModelConfigured: Boolean(getValidatedRestorationModelUrl()),
    });
  });

  // ENGINE 04: Real Multimodal OCR (RAW OCR + STRUCTURED OCR + Smart Extraction)
  app.post('/api/ocr', async (req, res) => {
    try {
      const { imageBase64, mimeType, pageNumber } = req.body as {
        imageBase64?: unknown;
        mimeType?: unknown;
        pageNumber?: unknown;
      };

      if (typeof imageBase64 !== 'string' || !imageBase64.trim()) {
        return res.status(400).json({ error: 'Data gambar base64 wajib diisi.' });
      }
      if (imageBase64.length > MAX_BASE64_LENGTH) {
        return res.status(413).json({ error: 'Ukuran gambar terlalu besar untuk diproses OCR.' });
      }
      const cleanMime = typeof mimeType === 'string' ? mimeType.toLowerCase().trim() : 'image/jpeg';
      if (!ALLOWED_MIME_TYPES.has(cleanMime)) {
        return res.status(400).json({ error: 'Format gambar tidak didukung untuk OCR.' });
      }
      const safePageNum =
        typeof pageNumber === 'number' && pageNumber > 0 ? Math.floor(pageNumber) : 1;

      const ai = getGeminiClient();

      const prompt = [
        `Analisis gambar halaman dokumen #${safePageNum} ini secara sangat teliti.`,
        'ATURAN KRITIS OCR:',
        '1. Baca HANYA teks yang benar-benar terlihat pada gambar (dokumen cetak, surat resmi, administrasi, kuitansi, struk kasir/thermal, invoice, formulir, tabel multi-kolom, identitas, teks berukuran kecil, maupun tulisan tangan sejauh terbaca — termasuk dokumen yang sudah melalui perspective correction dan image enhancement).',
        '2. JANGAN pernah mengarang, menebak, atau melengkapi teks yang tidak ada di gambar.',
        '3. Perhatikan presisi penuh untuk angka, nominal mata uang (Rp/IDR/USD), kuantitas, kode referensi, nomor faktur, serta tanggal dan jam; jangan membulatkan atau mengubah digit.',
        '4. Untuk kuitansi/struk dan tabel, pertahankan relasi baris-kolom antara nama item, qty, harga satuan, subtotal, pajak, dan total.',
        '5. Tandai bagian yang buram, terpotong, atau tidak dapat dipastikan tepat di posisinya dengan [TIDAK TERBACA].',
        '6. Hasilkan DUA bentuk teks:',
        '   - rawText: teks mentah sedekat mungkin dengan sumber asli tanpa mengubah angka, tanggal, nominal, ejaan, atau urutan baris.',
        '   - structuredText: teks yang tersusun rapi berdasarkan heading, paragraf, dan tabel Markdown jika ada tabel/daftar item, tanpa mengubah fakta sedikit pun.',
        '7. Isi smartFields (name, date, documentNumber, referenceNumber, amount, companyName, address, total) HANYA untuk field yang benar-benar ditemukan pada gambar; biarkan string kosong "" bila tidak ditemukan.',
        '8. Pilih documentType dari: Letter, Invoice, Receipt, Contract, Form, Identity, Report, Business, Personal, Other.',
        '9. Tentukan ocrStatus secara jujur: "Completed" jika teks terbaca jelas, "Partially Readable" jika ada bagian [TIDAK TERBACA] atau gambar tidak berisi teks/buram, "Failed" jika gambar rusak/tidak bisa dibaca sama sekali. Jangan pernah membuat angka persentase akurasi palsu.',
      ].join('\n');

      const response = await ai.models.generateContent({
        model: OCR_MODEL,
        contents: {
          parts: [
            {
              inlineData: {
                mimeType: cleanMime === 'image/jpg' ? 'image/jpeg' : cleanMime,
                data: imageBase64,
              },
            },
            { text: prompt },
          ],
        },
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          systemInstruction:
            'Anda adalah mesin OCR dokumen profesional berpresisi tinggi. Prioritaskan akurasi literal atas segala hal. Jangan pernah berhalusinasi atau membuat angka akurasi palsu.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              rawText: {
                type: Type.STRING,
                description: 'Teks OCR mentah sedekat mungkin dengan sumber gambar asli.',
              },
              structuredText: {
                type: Type.STRING,
                description: 'Teks OCR terstruktur dengan heading, paragraf, dan tabel Markdown.',
              },
              structuredContent: {
                type: Type.OBJECT,
                properties: {
                  headings: {
                    type: Type.ARRAY,
                    items: { type: Type.STRING },
                  },
                  keyFields: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        label: { type: Type.STRING },
                        value: { type: Type.STRING },
                      },
                      required: ['label', 'value'],
                    },
                  },
                  tables: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        title: { type: Type.STRING },
                        rows: {
                          type: Type.ARRAY,
                          items: {
                            type: Type.ARRAY,
                            items: { type: Type.STRING },
                          },
                        },
                      },
                      required: ['title', 'rows'],
                    },
                  },
                  smartFields: {
                    type: Type.OBJECT,
                    properties: {
                      name: { type: Type.STRING },
                      date: { type: Type.STRING },
                      documentNumber: { type: Type.STRING },
                      referenceNumber: { type: Type.STRING },
                      amount: { type: Type.STRING },
                      companyName: { type: Type.STRING },
                      address: { type: Type.STRING },
                      total: { type: Type.STRING },
                    },
                  },
                },
                required: ['headings', 'keyFields', 'tables'],
              },
              documentType: { type: Type.STRING },
              ocrStatus: {
                type: Type.STRING,
                description: 'Completed, Partially Readable, atau Failed',
              },
              confidenceNote: {
                type: Type.STRING,
                description: 'Catatan singkat mengenai keterbacaan visual gambar.',
              },
              detectedLanguage: { type: Type.STRING },
            },
            required: [
              'rawText',
              'structuredText',
              'structuredContent',
              'documentType',
              'ocrStatus',
              'confidenceNote',
              'detectedLanguage',
            ],
          },
        },
      });

      const rawJson = (response.text ?? '').trim();
      if (!rawJson) {
        return res.status(502).json({ error: 'Respons OCR kosong dari layanan AI.' });
      }

      const parsed = parseModelJson<{
        rawText?: string;
        structuredText?: string;
        structuredContent?: {
          headings?: string[];
          keyFields?: Array<{ label: string; value: string }>;
          tables?: Array<{ title: string; rows: string[][] }>;
          smartFields?: Record<string, string>;
        };
        documentType?: string;
        ocrStatus?: string;
        confidenceNote?: string;
        detectedLanguage?: string;
      }>(rawJson);

      const rawText = parsed.rawText ?? '';
      const structuredText = parsed.structuredText || rawText;
      const hasUnreadable =
        rawText.includes('[TIDAK TERBACA]') || rawText.includes('[tidak terbaca]');

      let ocrStatus: 'Completed' | 'Partially Readable' | 'Failed' = 'Completed';
      if (parsed.ocrStatus === 'Failed') {
        ocrStatus = 'Failed';
      } else if (
        parsed.ocrStatus === 'Partially Readable' ||
        hasUnreadable ||
        !rawText.trim()
      ) {
        ocrStatus = 'Partially Readable';
      }

      // Filter smartFields so only genuinely populated values are returned
      const cleanedSmartFields: Record<string, string> = {};
      if (parsed.structuredContent?.smartFields) {
        for (const [k, v] of Object.entries(parsed.structuredContent.smartFields)) {
          if (typeof v === 'string' && v.trim()) {
            cleanedSmartFields[k] = v.trim();
          }
        }
      }

      return res.json({
        rawText,
        structuredText,
        extractedText: structuredText,
        structuredContent: {
          headings: Array.isArray(parsed.structuredContent?.headings)
            ? parsed.structuredContent.headings
            : [],
          keyFields: Array.isArray(parsed.structuredContent?.keyFields)
            ? parsed.structuredContent.keyFields.filter((kf) => kf?.value?.trim())
            : [],
          tables: Array.isArray(parsed.structuredContent?.tables)
            ? parsed.structuredContent.tables
            : [],
          smartFields: cleanedSmartFields,
        },
        documentType: parsed.documentType || 'Other',
        ocrStatus,
        confidenceNote:
          parsed.confidenceNote || 'Ekstraksi OCR selesai berdasarkan gambar pindaian.',
        detectedLanguage: parsed.detectedLanguage || 'Indonesia / Inggris',
      });
    } catch (err) {
      console.error('[VISCANER /api/ocr]', err instanceof Error ? err.message : String(err));
      const mapped = mapGeminiError(err);
      return res.status(mapped.status).json({ error: mapped.message });
    }
  });

  // ENGINE 04: AI Document Summary, Action Items & Detected Dates
  app.post('/api/ai/summarize', async (req, res) => {
    try {
      const { text, documentName, documentType } = req.body as {
        text?: unknown;
        documentName?: unknown;
        documentType?: unknown;
      };

      if (typeof text !== 'string' || !text.trim()) {
        return res.status(400).json({ error: 'Teks dokumen tidak boleh kosong.' });
      }
      if (text.length > MAX_TEXT_LENGTH) {
        return res.status(413).json({ error: 'Teks dokumen terlalu panjang untuk dirangkum.' });
      }

      const ai = getGeminiClient();
      const safeName = typeof documentName === 'string' ? documentName.slice(0, 120) : 'Dokumen';
      const safeType = typeof documentType === 'string' ? documentType.slice(0, 80) : '';

      const response = await ai.models.generateContent({
        model: OCR_MODEL,
        contents: [
          `Nama Dokumen: ${safeName}`,
          safeType ? `Kategori Awal: ${safeType}` : '',
          'Buat ringkasan faktual, daftar poin penting, action items (bila ada tindak lanjut yang diminta dokumen), dan daftar tanggal/tenggat yang ditemukan berdasarkan teks OCR berikut.',
          'Jangan menambahkan fakta di luar teks. Jika tidak ada action item atau tanggal, kembalikan array kosong.',
          '--- TEKS OCR ---',
          text,
        ]
          .filter(Boolean)
          .join('\n'),
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          systemInstruction:
            'Anda adalah analis dokumen profesional. Rangkum isi dokumen secara akurat, ringkas, dan objektif hanya berdasarkan teks yang diberikan.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              summary: {
                type: Type.STRING,
                description: 'Ringkasan faktual 2-4 kalimat mengenai isi dokumen.',
              },
              keyPoints: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
                description: 'Daftar poin informasi utama (nominal, pihak, nomor dokumen, isi pokok).',
              },
              actionItems: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
                description: 'Daftar tindak lanjut jika secara eksplisit disebutkan dalam dokumen.',
              },
              detectedDates: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
                description: 'Tanggal atau tenggat waktu yang ditemukan di dokumen.',
              },
              documentType: {
                type: Type.STRING,
                description: 'Salah satu: Letter, Invoice, Receipt, Contract, Form, Identity, Report, Business, Personal, Other.',
              },
            },
            required: ['summary', 'keyPoints', 'actionItems', 'detectedDates', 'documentType'],
          },
        },
      });

      const rawSummary = (response.text ?? '').trim();
      if (!rawSummary) {
        return res.status(502).json({ error: 'Respons ringkasan kosong dari layanan AI.' });
      }

      const parsed = parseModelJson<{
        summary?: string;
        keyPoints?: string[];
        actionItems?: string[];
        detectedDates?: string[];
        documentType?: string;
      }>(rawSummary);

      return res.json({
        summary: parsed.summary || 'Ringkasan tidak tersedia.',
        keyPoints: Array.isArray(parsed.keyPoints) ? parsed.keyPoints : [],
        actionItems: Array.isArray(parsed.actionItems) ? parsed.actionItems : [],
        detectedDates: Array.isArray(parsed.detectedDates) ? parsed.detectedDates : [],
        documentType: parsed.documentType || safeType || 'Other',
      });
    } catch (err) {
      console.error('[VISCANER /api/ai/summarize]', err instanceof Error ? err.message : String(err));
      const mapped = mapGeminiError(err);
      return res.status(mapped.status).json({ error: mapped.message });
    }
  });

  // ENGINE 04: AI OCR Cleanup (preserve exact meaning, numbers & [TIDAK TERBACA])
  app.post('/api/ai/cleanup', async (req, res) => {
    try {
      const { text } = req.body as { text?: unknown };
      if (typeof text !== 'string' || !text.trim()) {
        return res.status(400).json({ error: 'Teks OCR tidak boleh kosong.' });
      }
      if (text.length > MAX_TEXT_LENGTH) {
        return res.status(413).json({ error: 'Teks terlalu panjang untuk dirapikan.' });
      }

      const ai = getGeminiClient();
      const response = await ai.models.generateContent({
        model: OCR_MODEL,
        contents: [
          'Rapikan format dan pemenggalan baris pada teks hasil OCR berikut.',
          'ATURAN KETAT:',
          '- Jangan mengubah makna, nama, angka, tanggal, nominal, atau kode referensi sedikit pun.',
          '- Pertahankan tanda [TIDAK TERBACA] jika ada; jangan pernah menebak atau mengarang kata yang hilang.',
          '- Perbaiki hanya spasi ganda, pemotongan baris yang salah, atau karakter artefak scan yang jelas.',
          '- Kembalikan hanya teks yang sudah dirapikan tanpa kata pengantar.',
          '--- TEKS OCR ---',
          text,
        ].join('\n'),
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          systemInstruction:
            'Anda adalah editor pemformatan teks OCR. Kembalikan teks yang bersih dan terstruktur tanpa mengubah fakta atau mengarang isi baru.',
        },
      });

      return res.json({
        cleanedText: (response.text ?? text).trim(),
      });
    } catch (err) {
      console.error('[VISCANER /api/ai/cleanup]', err instanceof Error ? err.message : String(err));
      const mapped = mapGeminiError(err);
      return res.status(mapped.status).json({ error: mapped.message });
    }
  });

  // ENGINE 05 (WP-AI-01): Hybrid AI Document Restoration Diagnosis & Optional Neural Model Proxy
  app.post('/api/ai/restore', async (req, res) => {
    const clampNum = (value: unknown, minVal: number, maxVal: number, fallback: number): number => {
      if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
      return Math.max(minVal, Math.min(maxVal, value));
    };

    try {
      const { imageBase64, mimeType, localMetrics } = req.body as {
        imageBase64?: unknown;
        mimeType?: unknown;
        localMetrics?: Record<string, unknown>;
      };

      if (typeof imageBase64 !== 'string' || !imageBase64.trim()) {
        return res.status(400).json({ error: 'Data gambar base64 wajib diisi untuk restorasi AI.' });
      }
      if (imageBase64.length > MAX_BASE64_LENGTH) {
        return res.status(413).json({ error: 'Ukuran gambar terlalu besar untuk restorasi AI.' });
      }
      const cleanMime = typeof mimeType === 'string' ? mimeType.toLowerCase().trim() : 'image/jpeg';
      if (!ALLOWED_MIME_TYPES.has(cleanMime)) {
        return res.status(400).json({ error: 'Format gambar tidak didukung untuk restorasi AI.' });
      }

      // Optional Tier 1: External self-hosted neural restoration microservice (e.g. NAFNet / DocRes ONNX)
      const externalModelUrl = getValidatedRestorationModelUrl();
      if (externalModelUrl) {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 20_000);
        try {
          const upstream = await fetch(externalModelUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ imageBase64, mimeType: cleanMime }),
            signal: controller.signal,
          });
          if (upstream.ok) {
            const payload = (await upstream.json()) as {
              imageBase64?: unknown;
              mimeType?: unknown;
              modelName?: unknown;
            };
            if (
              typeof payload.imageBase64 === 'string' &&
              payload.imageBase64.length > 100 &&
              payload.imageBase64.length <= MAX_BASE64_LENGTH
            ) {
              return res.json({
                mode: 'neural_image',
                provider:
                  typeof payload.modelName === 'string'
                    ? payload.modelName.slice(0, 64)
                    : 'External Neural Restoration Service',
                restoredImageBase64: payload.imageBase64,
                mimeType:
                  typeof payload.mimeType === 'string' && ALLOWED_MIME_TYPES.has(payload.mimeType)
                    ? payload.mimeType
                    : 'image/jpeg',
                diagnosisSummary: 'Restorasi gambar dijalankan oleh model neural khusus server.',
              });
            }
          }
        } catch (extErr) {
          console.warn(
            '[VISCANER /api/ai/restore] External model fallback:',
            extErr instanceof Error ? extErr.message : String(extErr)
          );
        } finally {
          clearTimeout(timeout);
        }
      }

      // Built-in Tier 2: Vision-Guided AI Document Diagnosis & Deterministic Restoration Recipe
      // Uses gemini-4-hydrogen (zero text/digit pixel hallucination — outputs bounded CV parameters).
      const ai = getGeminiClient();

      const safeSummaryMetrics =
        localMetrics && typeof localMetrics === 'object'
          ? {
              blurScore: clampNum(localMetrics.blurScore, 0, 5000, 120),
              shadowSeverity: clampNum(localMetrics.shadowSeverity, 0, 100, 30),
              noiseScore: clampNum(localMetrics.noiseScore, 0, 100, 15),
              glareRatio: clampNum(localMetrics.glareRatio, 0, 1, 0),
              textRegionContrast: clampNum(localMetrics.textRegionContrast, 0, 255, 120),
              chromaRatio: clampNum(localMetrics.chromaRatio, 0, 1, 0),
            }
          : null;

      const prompt = [
        'Anda adalah ahli pemrosesan citra dokumen profesional untuk mesin Hybrid CV + AI VISCANER.',
        'Analisis gambar dokumen yang mengalami degradasi ini dan tentukan resep restorasi piksel deterministik paling akurat.',
        'ATURAN KRITIS:',
        '1. Identifikasi jenis dokumen (official_letter, receipt, invoice, photocopy, book_page, colored_document, handwritten, stamped_signed).',
        '2. Deteksi keberadaan stempel berwarna, tanda tangan tinta biru/merah, logo berwarna, angka kecil, koma/desimal, dan garis tabel.',
        '3. Jika ada stempel, tanda tangan berwarna, atau elemen warna penting, WAJIB set preserveColorStamps=true dan pilih recommendedMode="magic" atau "enhance" (BUKAN bw).',
        '4. Untuk struk thermal pudar/angka sangat kecil tanpa stempel berwarna, pilih recommendedMode="receipt" dengan denoiseRangeSigma rendah (12-16) agar titik desimal tidak hilang.',
        '5. Jangan pernah menyarankan penghapusan latar terlalu agresif yang bisa menghilangkan huruf tipis atau tanda tangan.',
        '6. Kembalikan diagnosisSummary singkat (1 kalimat Bahasa Indonesia) mengenai degradasi visual yang terlihat.',
        safeSummaryMetrics
          ? `Metrik lokal awal: ${JSON.stringify(safeSummaryMetrics)}`
          : '',
      ]
        .filter(Boolean)
        .join('\n');

      const response = await ai.models.generateContent({
        model: OCR_MODEL,
        contents: {
          parts: [
            {
              inlineData: {
                mimeType: cleanMime === 'image/jpg' ? 'image/jpeg' : cleanMime,
                data: imageBase64,
              },
            },
            { text: prompt },
          ],
        },
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          systemInstruction:
            'Anda adalah analis kualitas citra dokumen. Kembalikan hanya JSON valid berisi diagnosis visual dan parameter restorasi terukur tanpa mengarang isi teks.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              documentClass: {
                type: Type.STRING,
                description:
                  'Salah satu: official_letter, receipt, invoice, photocopy, book_page, colored_document, handwritten, stamped_signed',
              },
              recommendedMode: {
                type: Type.STRING,
                description: 'Salah satu: magic, enhance, bw, grayscale, receipt',
              },
              preserveColorStamps: { type: Type.BOOLEAN },
              denoiseStrength: { type: Type.NUMBER, description: '0.0 hingga 0.75' },
              denoiseRangeSigma: { type: Type.NUMBER, description: '11 hingga 28' },
              glareSuppressionStrength: { type: Type.NUMBER, description: '0.0 hingga 0.95' },
              shadowLiftStrength: { type: Type.NUMBER, description: '0.0 hingga 1.0' },
              whiteFloor: { type: Type.NUMBER, description: '190 hingga 230' },
              inkGamma: { type: Type.NUMBER, description: '1.02 hingga 1.45' },
              inkDarkenOffset: { type: Type.NUMBER, description: '0 hingga 24' },
              deblurIterations: { type: Type.NUMBER, description: '0, 1, atau 2' },
              deblurAmount: { type: Type.NUMBER, description: '0 hingga 70' },
              sauvolaBlend: { type: Type.NUMBER, description: '0.0 hingga 0.75' },
              sauvolaK: { type: Type.NUMBER, description: '0.12 hingga 0.28' },
              diagnosisSummary: { type: Type.STRING },
              warnings: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
              },
            },
            required: [
              'documentClass',
              'recommendedMode',
              'preserveColorStamps',
              'denoiseStrength',
              'denoiseRangeSigma',
              'glareSuppressionStrength',
              'shadowLiftStrength',
              'whiteFloor',
              'inkGamma',
              'inkDarkenOffset',
              'deblurIterations',
              'deblurAmount',
              'sauvolaBlend',
              'sauvolaK',
              'diagnosisSummary',
              'warnings',
            ],
          },
        },
      });

      const rawJson = (response.text ?? '').trim();
      if (!rawJson) {
        return res.status(502).json({ error: 'Respons restorasi AI kosong dari server.' });
      }

      const parsed = parseModelJson<Record<string, unknown>>(rawJson);

      const allowedClasses = new Set([
        'official_letter',
        'receipt',
        'invoice',
        'photocopy',
        'book_page',
        'colored_document',
        'handwritten',
        'stamped_signed',
      ]);
      const allowedModes = new Set(['magic', 'enhance', 'bw', 'grayscale', 'receipt']);

      const documentClass =
        typeof parsed.documentClass === 'string' && allowedClasses.has(parsed.documentClass)
          ? parsed.documentClass
          : 'official_letter';
      const preserveColorStamps = Boolean(parsed.preserveColorStamps);
      let recommendedMode =
        typeof parsed.recommendedMode === 'string' && allowedModes.has(parsed.recommendedMode)
          ? parsed.recommendedMode
          : preserveColorStamps
            ? 'magic'
            : 'enhance';
      if (preserveColorStamps && (recommendedMode === 'bw' || recommendedMode === 'grayscale')) {
        recommendedMode = 'magic';
      }

      return res.json({
        mode: 'guided_recipe',
        provider: 'VISCANER Vision-Guided AI Restoration (Gemini 4 Hydrogen)',
        documentClass,
        diagnosisSummary:
          typeof parsed.diagnosisSummary === 'string' && parsed.diagnosisSummary.trim()
            ? parsed.diagnosisSummary.trim().slice(0, 260)
            : 'Diagnosis visual AI selesai — resep restorasi adaptif diterapkan.',
        warnings: Array.isArray(parsed.warnings)
          ? parsed.warnings
              .filter((w): w is string => typeof w === 'string' && w.trim().length > 0)
              .slice(0, 4)
          : [],
        recipe: {
          targetMode: recommendedMode,
          preserveColorStamps,
          denoiseStrength: clampNum(parsed.denoiseStrength, 0, 0.75, 0.34),
          denoiseRangeSigma: clampNum(parsed.denoiseRangeSigma, 11, 28, 18),
          glareSuppressionStrength: clampNum(parsed.glareSuppressionStrength, 0, 0.95, 0),
          shadowLiftStrength: clampNum(parsed.shadowLiftStrength, 0, 1, 0.85),
          whiteFloor: clampNum(parsed.whiteFloor, 190, 230, 206),
          inkGamma: clampNum(parsed.inkGamma, 1.02, 1.45, 1.22),
          inkDarkenOffset: clampNum(parsed.inkDarkenOffset, 0, 24, 14),
          deblurIterations: Math.round(clampNum(parsed.deblurIterations, 0, 2, 1)),
          deblurAmount: clampNum(parsed.deblurAmount, 0, 70, 36),
          sauvolaBlend: clampNum(parsed.sauvolaBlend, 0, 0.75, 0),
          sauvolaK: clampNum(parsed.sauvolaK, 0.12, 0.28, 0.18),
        },
      });
    } catch (err) {
      console.error('[VISCANER /api/ai/restore]', err instanceof Error ? err.message : String(err));
      const mapped = mapGeminiError(err);
      return res.status(mapped.status).json({ error: mapped.message });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('/{*splat}', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`VISCANER server listening on http://0.0.0.0:${PORT}`);
  });
}

createServer().catch((err) => {
  console.error('Failed to start VISCANER server:', err);
  process.exit(1);
});
