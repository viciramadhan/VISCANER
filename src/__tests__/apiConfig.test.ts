import { beforeEach, describe, expect, it } from 'vitest';
import {
  getApiBaseUrl,
  normalizeBaseUrl,
  resolveApiUrl,
  saveCustomApiBaseUrl,
} from '../services/apiConfig';

const memoryStorage = new Map<string, string>();

beforeEach(() => {
  memoryStorage.clear();
  Object.defineProperty(globalThis, 'window', {
    value: {
      localStorage: {
        getItem: (key: string) => memoryStorage.get(key) ?? null,
        setItem: (key: string, val: string) => {
          memoryStorage.set(key, val);
        },
        removeItem: (key: string) => {
          memoryStorage.delete(key);
        },
      },
    },
    configurable: true,
    writable: true,
  });
});

describe('API Proxy Config (Android APK & Web)', () => {
  it('resolves relative /api/* paths on web by default', () => {
    expect(getApiBaseUrl()).toBe('');
    expect(resolveApiUrl('/api/ocr')).toBe('/api/ocr');
  });

  it('accepts valid HTTPS backend proxy URLs and strips trailing slashes', () => {
    const res = saveCustomApiBaseUrl('https://scanner-backend.example.run.app///');
    expect(res.ok).toBe(true);
    expect(res.normalized).toBe('https://scanner-backend.example.run.app');
    expect(resolveApiUrl('/api/ocr')).toBe('https://scanner-backend.example.run.app/api/ocr');
  });

  it('unwraps accidental Google redirect URLs and rejects bare google.com hosts', () => {
    const wrapped =
      'https://www.google.com/url?sa=E&q=https%3A%2F%2Fais-pre-example.asia-east1.run.app';
    expect(normalizeBaseUrl(wrapped, false)).toBe('https://ais-pre-example.asia-east1.run.app');
    expect(normalizeBaseUrl('https://www.google.com/url', false)).toBe('');
    expect(normalizeBaseUrl('https://www.google.com', false)).toBe('');
  });

  it('rejects insecure HTTP remote URLs and unsafe schemes', () => {
    expect(saveCustomApiBaseUrl('http://untrusted.example.com').ok).toBe(false);
    expect(saveCustomApiBaseUrl('javascript:alert(1)').ok).toBe(false);
    expect(saveCustomApiBaseUrl('file:///etc/passwd').ok).toBe(false);
  });

  it('allows Android emulator loopback http://10.0.2.2 for local testing', () => {
    const res = saveCustomApiBaseUrl('http://10.0.2.2:3000');
    expect(res.ok).toBe(true);
    expect(resolveApiUrl('/api/health')).toBe('http://10.0.2.2:3000/api/health');
  });
});
