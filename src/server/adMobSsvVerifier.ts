import crypto from 'crypto';
import { isValidFeatureKey, type MonetizedFeatureKey } from '../types/monetization';

const ADMOB_VERIFIER_KEYS_URL = 'https://www.gstatic.com/admob/reward/verifier-keys.json';
const KEY_CACHE_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours

export interface AdMobSsvPublicKeyEntry {
  keyId: number;
  pem: string;
  base64?: string;
}

export interface AdMobSsvKeySet {
  keys: AdMobSsvPublicKeyEntry[];
}

export type AdMobSsvKeyFetcher = () => Promise<AdMobSsvKeySet>;

export interface AdMobSsvCustomData {
  feature: MonetizedFeatureKey;
  nonce?: string;
  subjectKey?: string;
}

export interface AdMobSsvVerificationResult {
  valid: boolean;
  code?:
    | 'MISSING_QUERY'
    | 'MISSING_SIGNATURE'
    | 'MISSING_KEY_ID'
    | 'MISSING_TRANSACTION_ID'
    | 'INVALID_CUSTOM_DATA'
    | 'UNKNOWN_KEY_ID'
    | 'INVALID_SIGNATURE'
    | 'KEY_FETCH_FAILED';
  error?: string;
  transactionId?: string;
  userId?: string;
  adUnit?: string;
  rewardAmount?: number;
  rewardItem?: string;
  customData?: AdMobSsvCustomData;
}

function decodeBase64Flexible(raw: string): Buffer {
  const normalized = raw.trim().replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '==='.slice((normalized.length + 3) % 4);
  return Buffer.from(padded, 'base64');
}

/**
 * Safely parses `custom_data` passed from Android ServerSideVerificationOptions.
 * Accepts either JSON (`{"feature":"ai_translate","nonce":"..."}`) or URL query format
 * (`feature=ai_translate&nonce=...`).
 */
export function parseAdMobSsvCustomData(raw: string | null | undefined): AdMobSsvCustomData | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return null;

  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as {
        feature?: unknown;
        nonce?: unknown;
        subjectKey?: unknown;
      };
      if (!isValidFeatureKey(parsed.feature)) return null;
      const nonce =
        typeof parsed.nonce === 'string' && parsed.nonce.trim().length >= 8
          ? parsed.nonce.trim().slice(0, 128)
          : undefined;
      const subjectKey =
        typeof parsed.subjectKey === 'string' && parsed.subjectKey.trim()
          ? parsed.subjectKey.trim().slice(0, 128)
          : undefined;
      return { feature: parsed.feature, nonce, subjectKey };
    } catch {
      return null;
    }
  }

  const params = new URLSearchParams(trimmed);
  const feature = params.get('feature');
  if (!isValidFeatureKey(feature)) return null;
  const rawNonce = params.get('nonce')?.trim();
  const rawSubject = params.get('subjectKey')?.trim();
  return {
    feature,
    nonce: rawNonce && rawNonce.length >= 8 ? rawNonce.slice(0, 128) : undefined,
    subjectKey: rawSubject ? rawSubject.slice(0, 128) : undefined,
  };
}

/**
 * Official Google AdMob Rewarded Ad Server-Side Verification (SSV) cryptographic verifier.
 * Verifies ECDSA-SHA256 signatures over the exact query string bytes preceding `&signature=`
 * using Google's official public key endpoint (`gstatic.com/admob/reward/verifier-keys.json`).
 */
export class AdMobSsvVerifier {
  private readonly keyFetcher: AdMobSsvKeyFetcher;
  private cachedKeys = new Map<number, string>();
  private cacheExpiresAtMs = 0;

  constructor(options: { keyFetcher?: AdMobSsvKeyFetcher } = {}) {
    this.keyFetcher = options.keyFetcher ?? AdMobSsvVerifier.fetchOfficialGoogleKeys;
  }

  private static async fetchOfficialGoogleKeys(): Promise<AdMobSsvKeySet> {
    const controller = new AbortController();
    const timer = globalThis.setTimeout(() => controller.abort(), 8000);
    try {
      const resp = await fetch(ADMOB_VERIFIER_KEYS_URL, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!resp.ok) {
        throw new Error(`Google AdMob key endpoint returned HTTP ${resp.status}`);
      }
      const data = (await resp.json()) as Partial<AdMobSsvKeySet>;
      if (!Array.isArray(data.keys)) {
        throw new Error('Malformed AdMob verifier key set');
      }
      return { keys: data.keys };
    } finally {
      globalThis.clearTimeout(timer);
    }
  }

  private async getPublicKeyPem(keyId: number, forceRefresh = false): Promise<string | null> {
    const nowMs = Date.now();
    if (!forceRefresh && nowMs < this.cacheExpiresAtMs && this.cachedKeys.has(keyId)) {
      return this.cachedKeys.get(keyId) ?? null;
    }

    const keySet = await this.keyFetcher();
    const nextMap = new Map<number, string>();
    for (const entry of keySet.keys) {
      if (typeof entry?.keyId === 'number' && typeof entry?.pem === 'string' && entry.pem.includes('PUBLIC KEY')) {
        nextMap.set(entry.keyId, entry.pem);
      }
    }
    this.cachedKeys = nextMap;
    this.cacheExpiresAtMs = nowMs + KEY_CACHE_TTL_MS;
    return this.cachedKeys.get(keyId) ?? null;
  }

  /**
   * Verifies a raw Express `req.originalUrl` (or raw query string after `?`) according to
   * Google AdMob SSV specification:
   * - Signed content is every UTF-8 byte in the query string strictly BEFORE `&signature=`.
   * - `signature` is an ECDSA-SHA256 DER signature (base64url or base64 encoded).
   * - `key_id` identifies the signing public key from Google's verifier-keys.json.
   */
  public async verifyCallbackUrl(rawUrlOrQuery: string): Promise<AdMobSsvVerificationResult> {
    const qIdx = rawUrlOrQuery.indexOf('?');
    const rawQuery = qIdx >= 0 ? rawUrlOrQuery.slice(qIdx + 1) : rawUrlOrQuery;
    if (!rawQuery.trim()) {
      return {
        valid: false,
        code: 'MISSING_QUERY',
        error: 'Parameter callback SSV AdMob kosong.',
      };
    }

    const sigMarker = '&signature=';
    const sigIdx = rawQuery.indexOf(sigMarker);
    if (sigIdx <= 0) {
      return {
        valid: false,
        code: 'MISSING_SIGNATURE',
        error: 'Tanda tangan kriptografi AdMob SSV tidak ditemukan.',
      };
    }

    const signedContent = rawQuery.slice(0, sigIdx);
    const params = new URLSearchParams(rawQuery);
    const rawSignature = params.get('signature')?.trim() || '';
    const rawKeyId = params.get('key_id')?.trim() || '';
    const transactionId = params.get('transaction_id')?.trim() || '';
    const userId = params.get('user_id')?.trim() || '';
    const adUnit = params.get('ad_unit')?.trim() || '';
    const rewardItem = params.get('reward_item')?.trim() || '';
    const rewardAmountRaw = Number(params.get('reward_amount') ?? '1');
    const rewardAmount = Number.isFinite(rewardAmountRaw) && rewardAmountRaw > 0 ? Math.floor(rewardAmountRaw) : 1;

    if (!rawSignature) {
      return {
        valid: false,
        code: 'MISSING_SIGNATURE',
        error: 'Nilai signature AdMob SSV kosong.',
      };
    }

    const keyId = Number(rawKeyId);
    if (!rawKeyId || !Number.isInteger(keyId)) {
      return {
        valid: false,
        code: 'MISSING_KEY_ID',
        error: 'Parameter key_id AdMob SSV tidak valid.',
      };
    }

    if (!transactionId || transactionId.length < 6) {
      return {
        valid: false,
        code: 'MISSING_TRANSACTION_ID',
        error: 'Parameter transaction_id AdMob SSV tidak valid.',
      };
    }

    const customData = parseAdMobSsvCustomData(params.get('custom_data'));
    if (!customData) {
      return {
        valid: false,
        code: 'INVALID_CUSTOM_DATA',
        error: 'Parameter custom_data fitur reward tidak valid.',
      };
    }

    let pem: string | null = null;
    try {
      pem = await this.getPublicKeyPem(keyId, false);
      if (!pem) {
        pem = await this.getPublicKeyPem(keyId, true);
      }
    } catch {
      return {
        valid: false,
        code: 'KEY_FETCH_FAILED',
        error: 'Gagal mengambil kunci publik verifikasi Google AdMob.',
      };
    }

    if (!pem) {
      return {
        valid: false,
        code: 'UNKNOWN_KEY_ID',
        error: 'Kunci publik AdMob SSV tidak dikenali.',
      };
    }

    try {
      const signatureBuf = decodeBase64Flexible(rawSignature);
      const verifier = crypto.createVerify('SHA256');
      verifier.update(signedContent, 'utf8');
      verifier.end();
      const verified = verifier.verify(pem, signatureBuf);
      if (!verified) {
        return {
          valid: false,
          code: 'INVALID_SIGNATURE',
          error: 'Verifikasi tanda tangan kriptografi AdMob SSV gagal.',
        };
      }
    } catch {
      return {
        valid: false,
        code: 'INVALID_SIGNATURE',
        error: 'Format tanda tangan AdMob SSV tidak valid.',
      };
    }

    return {
      valid: true,
      transactionId,
      userId: userId || undefined,
      adUnit: adUnit || undefined,
      rewardAmount,
      rewardItem: rewardItem || undefined,
      customData,
    };
  }
}
