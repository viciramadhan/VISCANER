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

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'VISCANER',
      version: '2.0.0',
      aiConfigured: isGeminiConfigured(),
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
        '1. Baca HANYA teks yang benar-benar terlihat pada gambar (surat resmi, administrasi, kuitansi, struk, invoice, formulir, tabel, identitas, dokumen cetak, maupun tulisan tangan sejauh terbaca).',
        '2. JANGAN pernah mengarang, menebak, atau melengkapi teks yang tidak ada di gambar.',
        '3. Tandai bagian yang buram, terpotong, atau tidak dapat dipastikan tepat di posisinya dengan [TIDAK TERBACA].',
        '4. Hasilkan DUA bentuk teks:',
        '   - rawText: teks mentah sedekat mungkin dengan sumber asli tanpa mengubah angka, tanggal, nominal, ejaan, atau urutan baris.',
        '   - structuredText: teks yang tersusun rapi berdasarkan heading, paragraf, dan tabel Markdown jika ada tabel, tanpa mengubah fakta sedikit pun.',
        '5. Isi smartFields (name, date, documentNumber, referenceNumber, amount, companyName, address, total) HANYA untuk field yang benar-benar ditemukan pada gambar; biarkan string kosong "" bila tidak ditemukan.',
        '6. Pilih documentType dari: Letter, Invoice, Receipt, Contract, Form, Identity, Report, Business, Personal, Other.',
        '7. Tentukan ocrStatus secara jujur: "Completed" jika teks terbaca jelas, "Partially Readable" jika ada bagian [TIDAK TERBACA] atau gambar tidak berisi teks/buram, "Failed" jika gambar rusak/tidak bisa dibaca sama sekali. Jangan pernah membuat angka persentase akurasi palsu.',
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
