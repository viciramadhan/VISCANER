import { Capacitor } from '@capacitor/core';
import { IS_DEV_BUILD } from '../utils/buildMode';

const CUSTOM_API_BASE_KEY = 'viscaner_api_base_url_v1';

export type AiServiceHealthStatus = 'available' | 'unconfigured' | 'unavailable' | 'offline';

export interface AiServiceStatusResult {
  status: AiServiceHealthStatus;
  latencyMs?: number;
  message: string;
}

function normalizeBaseUrl(raw: string, allowLocalDevHttp = IS_DEV_BUILD): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const isHttps = parsed.protocol === 'https:';
    const isLocalDev =
      allowLocalDevHttp &&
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
  if (!IS_DEV_BUILD) return '';
  try {
    return normalizeBaseUrl(window.localStorage.getItem(CUSTOM_API_BASE_KEY) || '', true);
  } catch {
    return '';
  }
}

export function saveCustomApiBaseUrl(rawUrl: string): { ok: boolean; normalized: string; error?: string } {
  if (!IS_DEV_BUILD) {
    return {
      ok: false,
      normalized: '',
      error: 'Konfigurasi server hanya tersedia pada build pengembangan.',
    };
  }

  const trimmed = rawUrl.trim();
  if (!trimmed) {
    try {
      window.localStorage.removeItem(CUSTOM_API_BASE_KEY);
    } catch {
      // Ignore storage error
    }
    return { ok: true, normalized: '' };
  }

  const normalized = normalizeBaseUrl(trimmed, true);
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
  if (IS_DEV_BUILD) {
    const custom = getStoredCustomApiBaseUrl();
    if (custom) return custom;
  }

  const envUrl = normalizeBaseUrl(import.meta.env.VITE_API_BASE_URL || '', IS_DEV_BUILD);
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
 * On Android APK: resolves strictly against the build-configured HTTPS backend proxy URL
 * so GEMINI_API_KEY never ships inside the APK.
 */
export function resolveApiUrl(path: string): string {
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  const baseUrl = getApiBaseUrl();

  if (baseUrl) {
    return `${baseUrl}${cleanPath}`;
  }

  if (Capacitor.isNativePlatform()) {
    throw new Error(
      'Layanan AI OCR belum dikonfigurasi pada build aplikasi ini. Fitur pemindaian, crop, filter, dan ekspor PDF tetap dapat digunakan secara offline.'
    );
  }

  return cleanPath;
}

/**
 * Checks real AI OCR service availability via GET /api/health without faking an online state.
 */
export async function checkAiOcrServiceStatus(timeoutMs = 7000): Promise<AiServiceStatusResult> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return {
      status: 'offline',
      message:
        'Perangkat sedang offline. Fitur pemindaian, crop, filter, dan PDF tetap aktif secara lokal.',
    };
  }

  if (!isApiProxyConfigured()) {
    return {
      status: 'unconfigured',
      message:
        'Layanan AI OCR belum dikonfigurasi untuk rilis APK ini. Seluruh fitur pemindaian, edit, dan PDF tetap berjalan penuh secara offline.',
    };
  }

  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => controller.abort(), timeoutMs);
  const started = typeof performance !== 'undefined' ? performance.now() : Date.now();

  try {
    const resp = await fetch(resolveApiUrl('/api/health'), {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!resp.ok) {
      return {
        status: 'unavailable',
        message:
          'Layanan AI OCR sedang tidak dapat dijangkau saat ini. Fitur pemindaian dan PDF offline tetap tersedia.',
      };
    }

    const payload = (await resp.json().catch(() => null)) as {
      ok?: boolean;
      aiConfigured?: boolean;
    } | null;

    if (!payload || payload.ok !== true) {
      return {
        status: 'unavailable',
        message: 'Layanan AI OCR sedang tidak tersedia saat ini.',
      };
    }

    if (payload.aiConfigured === false) {
      return {
        status: 'unconfigured',
        message:
          'Layanan AI OCR belum diaktifkan pada server. Fitur pemindaian, crop, filter, dan PDF offline tetap berjalan normal.',
      };
    }

    const ended = typeof performance !== 'undefined' ? performance.now() : Date.now();
    return {
      status: 'available',
      latencyMs: Math.max(1, Math.round(ended - started)),
      message: 'Layanan AI OCR dan ringkasan dokumen aktif dan siap digunakan.',
    };
  } catch {
    return {
      status: 'unavailable',
      message:
        'Layanan AI OCR sedang tidak dapat dijangkau. Periksa koneksi internet Anda atau lanjutkan pemindaian secara offline.',
    };
  } finally {
    globalThis.clearTimeout(timer);
  }
}
