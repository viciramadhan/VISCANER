import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  normalizeBaseUrl,
  validateProductionApiBaseUrl,
} from '../services/apiConfig';
import { extractBase64Payload, ocrService } from '../services/ocrService';

const originalFetch = globalThis.fetch;
const originalNavigator = globalThis.navigator;

function setOnline(online: boolean) {
  Object.defineProperty(globalThis, 'navigator', {
    value: { onLine: online },
    configurable: true,
    writable: true,
  });
}

beforeEach(() => {
  setOnline(true);
});

afterEach(() => {
  vi.restoreAllMocks();
  globalThis.fetch = originalFetch;
  Object.defineProperty(globalThis, 'navigator', {
    value: originalNavigator,
    configurable: true,
    writable: true,
  });
});

describe('Production Android AI OCR Configuration & Validation', () => {
  it('strictly rejects localhost and loopback URLs in production even when using HTTPS', () => {
    expect(normalizeBaseUrl('https://localhost:3000', false)).toBe('');
    expect(normalizeBaseUrl('http://localhost:3000', false)).toBe('');
    expect(normalizeBaseUrl('https://127.0.0.1:3000', false)).toBe('');
    expect(normalizeBaseUrl('https://10.0.2.2:3000', false)).toBe('');

    const localhostCheck = validateProductionApiBaseUrl('https://localhost:3000');
    expect(localhostCheck.valid).toBe(false);
    if (!localhostCheck.valid) {
      expect(localhostCheck.reason).toBe('localhost_forbidden');
    }

    const httpCheck = validateProductionApiBaseUrl('http://api.viscaner.example.com');
    expect(httpCheck.valid).toBe(false);
    if (!httpCheck.valid) {
      expect(httpCheck.reason).toBe('insecure_http');
    }

    const emptyCheck = validateProductionApiBaseUrl('');
    expect(emptyCheck.valid).toBe(false);
    if (!emptyCheck.valid) {
      expect(emptyCheck.reason).toBe('empty');
    }
  });

  it('accepts valid HTTPS production backend URLs and unwraps Google redirect links', () => {
    const valid = validateProductionApiBaseUrl('https://viscaner-api.asia-east1.run.app///');
    expect(valid).toEqual({
      valid: true,
      normalized: 'https://viscaner-api.asia-east1.run.app',
    });

    const wrapped = validateProductionApiBaseUrl(
      'https://www.google.com/url?sa=E&q=https%3A%2F%2Fviscaner-api.asia-east1.run.app'
    );
    expect(wrapped).toEqual({
      valid: true,
      normalized: 'https://viscaner-api.asia-east1.run.app',
    });
  });

  it('validates GitHub Actions android-build.yml injects and verifies VITE_API_BASE_URL without leaking secrets', () => {
    const root = process.cwd();
    const workflow = fs.readFileSync(
      path.join(root, '.github/workflows/android-build.yml'),
      'utf8'
    );

    expect(workflow).toContain('vars.VITE_API_BASE_URL');
    expect(workflow).toContain('secrets.VITE_API_BASE_URL');
    expect(workflow).toContain('VITE_API_BASE_URL: ${{ steps.ocr_config.outputs.url }}');
    expect(workflow).toContain('/api/health');
    expect(workflow).toContain('localhost');
    expect(workflow).not.toContain('VITE_GEMINI_API_KEY');

    // Ensure GEMINI_API_KEY is never exposed anywhere in client frontend src/
    const srcFiles = [
      'src/services/apiConfig.ts',
      'src/services/ocrService.ts',
      'src/components/DocumentPreviewView.tsx',
    ];
    for (const rel of srcFiles) {
      const content = fs.readFileSync(path.join(root, rel), 'utf8');
      expect(content).not.toContain('process.env.GEMINI_API_KEY');
      expect(content).not.toContain('VITE_GEMINI_API_KEY');
    }
  });
});

describe('OCR Service Request, Response, Timeout & Failure Handling', () => {
  const sampleDataUrl = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA==';

  it('parses base64 payload and normalizes image/jpg to image/jpeg', () => {
    const parsed = extractBase64Payload('data:image/jpg;base64,AAAA');
    expect(parsed).toEqual({ mimeType: 'image/jpeg', base64: 'AAAA' });
    expect(() => extractBase64Payload('not-a-data-url')).toThrow(/tidak valid/i);
  });

  it('extracts structured and raw OCR text accurately when backend responds 200 OK', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({
        rawText: 'INVOICE #2026-0412\nTanggal: 04/12/2026\nTOTAL: Rp 145.000',
        structuredText: '**INVOICE #2026-0412**\nTanggal: 04/12/2026\nTOTAL: Rp 145.000',
        structuredContent: {
          headings: ['INVOICE #2026-0412'],
          keyFields: [{ label: 'Total', value: 'Rp 145.000' }],
          tables: [],
          smartFields: { date: '04/12/2026', total: 'Rp 145.000' },
        },
        documentType: 'Invoice',
        ocrStatus: 'Completed',
        confidenceNote: 'Jelas',
        detectedLanguage: 'Indonesia',
      }),
    }) as unknown as typeof fetch;

    const res = await ocrService.extractTextFromPage(sampleDataUrl, 1);
    expect(res.ocrStatus).toBe('Completed');
    expect(res.rawText).toContain('Rp 145.000');
    expect(res.structuredContent.smartFields?.date).toBe('04/12/2026');
  });

  it('handles empty OCR results honestly without fabricating text', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({
        rawText: '',
        structuredText: '',
        structuredContent: { headings: [], keyFields: [], tables: [], smartFields: {} },
        documentType: 'Other',
        ocrStatus: 'Completed',
        confidenceNote: '',
        detectedLanguage: '',
      }),
    }) as unknown as typeof fetch;

    const res = await ocrService.extractTextFromPage(sampleDataUrl, 1);
    expect(res.rawText).toBe('');
    expect(res.extractedText).toBe('');
    expect(res.ocrStatus).toBe('Partially Readable');
  });

  it('fails fast with clear message when device is offline', async () => {
    setOnline(false);
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    await expect(ocrService.extractTextFromPage(sampleDataUrl, 1)).rejects.toThrow(/offline/i);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('does not retry on 503 unconfigured server and returns clear error', async () => {
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: false,
      status: 503,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({ error: 'Layanan AI OCR belum diaktifkan pada server.' }),
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    await expect(ocrService.extractTextFromPage(sampleDataUrl, 1)).rejects.toThrow(
      /belum diaktifkan/i
    );
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('handles unreachable backend network failure clearly and preserves local scan assurance', async () => {
    globalThis.fetch = vi
      .fn()
      .mockRejectedValue(new TypeError('Failed to fetch')) as unknown as typeof fetch;

    await expect(ocrService.extractTextFromPage(sampleDataUrl, 1)).rejects.toThrow(
      /tidak dapat dihubungi/i
    );
  });

  it('handles request timeout (AbortError) cleanly', async () => {
    const abortErr = new Error('The operation was aborted');
    abortErr.name = 'AbortError';
    globalThis.fetch = vi.fn().mockRejectedValue(abortErr) as unknown as typeof fetch;

    await expect(ocrService.extractTextFromPage(sampleDataUrl, 1)).rejects.toThrow(/timeout/i);
  });
});
