import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import type { AddressInfo } from 'net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createVisCanerApp, type CreateAppOptions } from '../../server';
import { TOOL_WORKSPACE_META } from '../components/ToolWorkspaceView';
import { isProToolWorkspace, PRO_TOOL_IDS } from '../components/ProToolWorkspaces';
import {
  computeBookSplitBoxes,
  computeIdCardA4Placement,
  formatIndonesianTimestamp,
  parseSafeQrUrl,
  PASSPORT_SIZE_SPECS,
  sampleLocalPaperColor,
} from '../services/proToolsService';
import {
  columnIndexToLetter,
  createCsvString,
  createXlsxBytes,
  validateXlsxBytes,
} from '../services/xlsxService';
import type { ToolWorkspaceId } from '../types/document';

const activeServers: http.Server[] = [];
const tempDirs: string[] = [];

function createTempQuotaPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viscaner-pro-'));
  tempDirs.push(dir);
  return path.join(dir, 'quota-store.json');
}

async function startTestServer(options: CreateAppOptions): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const { app } = createVisCanerApp(options);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  activeServers.push(server);
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const close = () =>
    new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  return { baseUrl, close };
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv && srv.listening) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('VISCANER Pro Upgrade: OOXML Excel (.xlsx) & CSV Engine', () => {
  it('generates valid PKZIP OOXML .xlsx bytes with spreadsheet entries and neutralizes formula injection', () => {
    expect(columnIndexToLetter(0)).toBe('A');
    expect(columnIndexToLetter(25)).toBe('Z');
    expect(columnIndexToLetter(26)).toBe('AA');

    const bytes = createXlsxBytes({
      sheetName: 'Laporan / Nota *1',
      headers: ['Item', 'Qty', 'Harga', 'Catatan'],
      rows: [
        ['Kertas A4 & Map', '12', '55000', '=HYPERLINK("http://evil.test","Klik")'],
        ['Tinta Printer', '2', '145000.50', '+CMD|" /C calc"!A0'],
      ],
    });

    const check = validateXlsxBytes(bytes);
    expect(check.valid).toBe(true);
    expect(bytes[0]).toBe(0x50); // 'P'
    expect(bytes[1]).toBe(0x4b); // 'K'

    const decoded = new TextDecoder().decode(bytes);
    expect(decoded).toContain('xl/worksheets/sheet1.xml');
    expect(decoded).toContain('Kertas A4 &amp; Map');
    // Numeric cells preserved as numeric values (<v>55000</v>)
    expect(decoded).toContain('<v>55000</v>');
    // Dangerous spreadsheet formula prefixes neutralized with leading apostrophe (XML-escaped as &apos;)
    expect(decoded).toContain('&apos;=HYPERLINK');
    expect(decoded).toContain('&apos;+CMD|');
  });

  it('generates RFC-4180 UTF-8 CSV with BOM and neutralizes formula-leading cells', () => {
    const csv = createCsvString({
      sheetName: 'Sheet1',
      headers: ['Nama', 'Formula'],
      rows: [
        ['PT Maju, Tbk', '=SUM(A1:A5)'],
        ['Normal', '@evil()'],
      ],
    });
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain('"PT Maju, Tbk"');
    expect(csv).toContain("'=SUM(A1:A5)");
    expect(csv).toContain("'@evil()");
  });
});

describe('VISCANER Pro Upgrade: Offline Pro Engines (ID Card, Book Split, Passport, Eraser, QR)', () => {
  it('computes accurate dual-page Book split boxes with center spine trim', () => {
    const { left, right } = computeBookSplitBoxes(2000, 1200, {
      splitRatio: 0.5,
      spineTrimRatio: 0.02,
    });
    expect(left.sx).toBe(0);
    expect(left.sy).toBe(0);
    expect(left.sh).toBe(1200);
    expect(left.sw).toBeLessThan(1000);
    expect(right.sx).toBeGreaterThan(1000);
    expect(right.sx + right.sw).toBeLessThanOrEqual(2000);
    expect(right.sh).toBe(1200);
  });

  it('computes proportional ISO ID-1 A4 placements for stacked and side-by-side layouts', () => {
    const stacked = computeIdCardA4Placement(1240, 1754, 'stacked-a4');
    expect(stacked.frontBox.y).toBeLessThan(stacked.backBox.y);
    expect(stacked.frontBox.w).toBeGreaterThan(500);
    expect(Math.abs(stacked.frontBox.w / stacked.frontBox.h - 85.6 / 53.98)).toBeLessThan(0.05);

    const sideBySide = computeIdCardA4Placement(1240, 1754, 'side-by-side-a4');
    expect(sideBySide.frontBox.x).toBeLessThan(sideBySide.backBox.x);
    expect(sideBySide.frontBox.y).toBe(sideBySide.backBox.y);
  });

  it('provides standard Indonesian Passport/Pas Foto specs and timestamp formatter', () => {
    expect(PASSPORT_SIZE_SPECS['3x4'].widthMm).toBe(30);
    expect(PASSPORT_SIZE_SPECS['4x6'].heightMm).toBe(60);
    const stamp = formatIndonesianTimestamp(new Date(2026, 11, 7, 16, 45));
    expect(stamp).toContain('2026');
    expect(stamp).toMatch(/16[:.]45/);
  });

  it('samples local paper color accurately for Smart Eraser brush', () => {
    // 40x40 off-white paper canvas with a dark mark in the center (20,20)
    const width = 40;
    const height = 40;
    const fullPixels = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = (y * width + x) * 4;
        const isDarkInk = Math.hypot(x - 20, y - 20) <= 5;
        fullPixels[idx] = isDarkInk ? 20 : 245;
        fullPixels[idx + 1] = isDarkInk ? 20 : 244;
        fullPixels[idx + 2] = isDarkInk ? 20 : 240;
        fullPixels[idx + 3] = 255;
      }
    }
    const mockCtx = {
      canvas: { width, height },
      getImageData: (x0: number, y0: number, sw: number, sh: number) => {
        const out = new Uint8ClampedArray(sw * sh * 4);
        for (let y = 0; y < sh; y++) {
          for (let x = 0; x < sw; x++) {
            const srcIdx = ((y0 + y) * width + (x0 + x)) * 4;
            const dstIdx = (y * sw + x) * 4;
            out[dstIdx] = fullPixels[srcIdx];
            out[dstIdx + 1] = fullPixels[srcIdx + 1];
            out[dstIdx + 2] = fullPixels[srcIdx + 2];
            out[dstIdx + 3] = fullPixels[srcIdx + 3];
          }
        }
        return { data: out };
      },
    } as unknown as CanvasRenderingContext2D;

    const sampled = sampleLocalPaperColor(mockCtx, 20, 20, 6);
    expect(sampled).toBe('rgb(245, 244, 240)');
  });

  it('strictly validates QR URLs — allows https/http and blocks javascript:/data: payloads', () => {
    expect(parseSafeQrUrl('https://viscaner.id/doc?id=42')).toBe('https://viscaner.id/doc?id=42');
    expect(parseSafeQrUrl('http://example.com')).toBe('http://example.com/');
    expect(parseSafeQrUrl('javascript:alert(1)')).toBeNull();
    expect(parseSafeQrUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(parseSafeQrUrl('file:///etc/passwd')).toBeNull();
    expect(parseSafeQrUrl('Kode Verifikasi: VSC-2026-991')).toBeNull();
  });
});

describe('VISCANER Pro Upgrade: Tools Registry Completeness (20 Tools)', () => {
  it('registers all 20 ToolWorkspaceId entries in TOOL_WORKSPACE_META including all 9 Pro tools', () => {
    const expectedIds: ToolWorkspaceId[] = [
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
      'id-card-scan',
      'book-split',
      'passport-photo',
      'scan-to-excel',
      'ai-translate',
      'pdf-to-image',
      'watermark-tool',
      'smart-eraser',
      'qr-scanner',
    ];
    expect(Object.keys(TOOL_WORKSPACE_META).length).toBe(20);
    for (const id of expectedIds) {
      expect(TOOL_WORKSPACE_META[id]).toBeDefined();
      expect(TOOL_WORKSPACE_META[id].title.length).toBeGreaterThan(3);
    }
    expect(PRO_TOOL_IDS.size).toBe(9);
    expect(isProToolWorkspace('scan-to-excel')).toBe(true);
    expect(isProToolWorkspace('ai-translate')).toBe(true);
    expect(isProToolWorkspace('merge-pdf')).toBe(false);
  });
});

describe('VISCANER Pro Upgrade: Secure Backend Routes (/api/translate-document & /api/extract-table)', () => {
  it('validates input, enforces CORS, and returns structured JSON for /api/translate-document', async () => {
    const quotaStorePath = createTempQuotaPath();
    const { baseUrl } = await startTestServer({
      quotaStorePath,
      cors: { appUrl: 'https://viscaner.example.com' },
      testAiHandlers: {
        translate: async (payload) => ({
          sourceLanguage: 'English',
          targetLanguage: payload.targetLanguage,
          sourceText: payload.text || 'Invoice #001 Total Rp 500.000',
          translatedText: 'Faktur #001 Total Rp 500.000',
          notes: 'Format dipertahankan',
        }),
      },
    });

    // Reject unknown origin
    const blocked = await fetch(`${baseUrl}/api/translate-document`, {
      method: 'POST',
      headers: {
        Origin: 'https://evil-site.example.org',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text: 'Hello', targetLanguage: 'Bahasa Indonesia' }),
    });
    expect(blocked.status).toBe(403);

    // Reject missing payload (400)
    const badReq = await fetch(`${baseUrl}/api/translate-document`, {
      method: 'POST',
      headers: {
        Origin: 'https://viscaner.example.com',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ targetLanguage: 'Bahasa Indonesia' }),
    });
    expect(badReq.status).toBe(400);

    // Succeed with valid text & allowlisted origin
    const okRes = await fetch(`${baseUrl}/api/translate-document`, {
      method: 'POST',
      headers: {
        Origin: 'https://viscaner.example.com',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        text: 'Invoice #001 Total Rp 500.000',
        targetLanguage: 'Bahasa Indonesia',
      }),
    });
    expect(okRes.status).toBe(200);
    const body = (await okRes.json()) as {
      translatedText: string;
      targetLanguage: string;
      sourceLanguage: string;
    };
    expect(body.translatedText).toContain('Faktur #001');
    expect(body.targetLanguage).toBe('Bahasa Indonesia');
    expect(body.sourceLanguage).toBe('English');
  });

  it('validates input and returns structured Excel table rows for /api/extract-table', async () => {
    const quotaStorePath = createTempQuotaPath();
    const { baseUrl } = await startTestServer({
      quotaStorePath,
      cors: { appUrl: 'https://viscaner.example.com' },
      testAiHandlers: {
        extractTable: async () => ({
          sheetName: 'Nota Belanja',
          headers: ['Barang', 'Qty', 'Subtotal'],
          rows: [
            ['Kertas HVS A4', '5', '250000'],
            ['Pulpen Gel', '10', '50000'],
          ],
          notes: '2 baris terdeteksi',
        }),
      },
    });

    // Reject missing imageBase64
    const badRes = await fetch(`${baseUrl}/api/extract-table`, {
      method: 'POST',
      headers: {
        Origin: 'https://viscaner.example.com',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    expect(badRes.status).toBe(400);

    // Succeed with valid base64 payload
    const okRes = await fetch(`${baseUrl}/api/extract-table`, {
      method: 'POST',
      headers: {
        Origin: 'https://viscaner.example.com',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        imageBase64: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
        mimeType: 'image/jpeg',
      }),
    });
    expect(okRes.status).toBe(200);
    const data = (await okRes.json()) as {
      sheetName: string;
      headers: string[];
      rows: string[][];
    };
    expect(data.sheetName).toBe('Nota Belanja');
    expect(data.headers).toEqual(['Barang', 'Qty', 'Subtotal']);
    expect(data.rows.length).toBe(2);
  });
});
