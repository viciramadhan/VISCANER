import { Capacitor } from '@capacitor/core';

const CUSTOM_API_BASE_KEY = 'viscaner_api_base_url_v1';

function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const isHttps = parsed.protocol === 'https:';
    const isLocalDev =
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' ||
        parsed.hostname === '127.0.0.1' ||
        parsed.hostname === '10.0.2.2');
    if (!isHttps && !isLocalDev) {
      return '';
    }
    return parsed.origin + parsed.pathname.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

export function getStoredCustomApiBaseUrl(): string {
  try {
    return normalizeBaseUrl(window.localStorage.getItem(CUSTOM_API_BASE_KEY) || '');
  } catch {
    return '';
  }
}

export function saveCustomApiBaseUrl(rawUrl: string): { ok: boolean; normalized: string; error?: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    try {
      window.localStorage.removeItem(CUSTOM_API_BASE_KEY);
    } catch {
      // Ignore storage error
    }
    return { ok: true, normalized: '' };
  }

  const normalized = normalizeBaseUrl(trimmed);
  if (!normalized) {
    return {
      ok: false,
      normalized: '',
      error: 'URL server harus menggunakan HTTPS yang valid (mis. https://domain-anda.run.app).',
    };
  }

  try {
    window.localStorage.setItem(CUSTOM_API_BASE_KEY, normalized);
  } catch {
    // Ignore storage error
  }
  return { ok: true, normalized };
}

export function getApiBaseUrl(): string {
  const custom = getStoredCustomApiBaseUrl();
  if (custom) return custom;

  const envUrl = normalizeBaseUrl(import.meta.env.VITE_API_BASE_URL || '');
  if (envUrl) return envUrl;

  return '';
}

export function isApiProxyConfigured(): boolean {
  if (!Capacitor.isNativePlatform()) return true;
  return Boolean(getApiBaseUrl());
}

/**
 * Resolves a backend API path (e.g. "/api/ocr") for both Web/PWA and Android Capacitor APK.
 * On Web/PWA: uses same-origin relative path unless an override base URL is set.
 * On Android APK: resolves against the configured HTTPS backend proxy URL so GEMINI_API_KEY
 * never ships inside the APK.
 */
export function resolveApiUrl(path: string): string {
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  const baseUrl = getApiBaseUrl();

  if (baseUrl) {
    return `${baseUrl}${cleanPath}`;
  }

  if (Capacitor.isNativePlatform()) {
    throw new Error(
      'Server proxy AI OCR belum dikonfigurasi untuk APK Android. Buka Settings > Server Proxy AI OCR untuk mengatur URL backend HTTPS, atau gunakan fitur pemindaian & PDF secara offline.'
    );
  }

  return cleanPath;
}
