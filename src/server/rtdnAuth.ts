import crypto from 'crypto';
import { isPlaceholderValue } from './deployConfigValidator';

const GOOGLE_OIDC_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const VALID_GOOGLE_ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com']);
const CLOCK_SKEW_SEC = 60;

export interface GoogleJwkKey {
  kid: string;
  kty: string;
  alg?: string;
  use?: string;
  n?: string;
  e?: string;
}

export interface GoogleJwksPayload {
  keys: GoogleJwkKey[];
}

export type RtdnAuthMode =
  | 'oidc'
  | 'oidc_and_shared_token'
  | 'shared_token_legacy'
  | 'unconfigured';

export interface RtdnAuthConfig {
  /** Expected OIDC `aud` claim (typically the exact Cloud Run `/api/billing/rtdn` URL). */
  oidcAudience?: string;
  /** Expected Pub/Sub push service account `email` claim (must also have `email_verified === true`). */
  oidcServiceAccountEmail?: string;
  /** Optional legacy shared verification token for relay/dev environments. */
  sharedVerificationToken?: string;
  /**
   * Explicitly allow static shared-token authentication in production.
   * Defaults to `false` in production so Google Pub/Sub Push OIDC JWT is enforced
   * unless an operator deliberately enables a verified relay token.
   */
  allowSharedToken?: boolean;
  isProduction?: boolean;
  jwksUrl?: string;
  fetchFn?: typeof fetch;
  nowFn?: () => number;
}

export interface RtdnAuthVerificationResult {
  authenticated: boolean;
  method?: 'oidc_jwt' | 'shared_token';
  code?:
    | 'RTDN_NOT_CONFIGURED'
    | 'RTDN_UNAUTHORIZED'
    | 'RTDN_OIDC_INVALID_SIGNATURE'
    | 'RTDN_OIDC_INVALID_CLAIMS'
    | 'RTDN_OIDC_EXPIRED'
    | 'RTDN_OIDC_JWKS_UNAVAILABLE';
  error?: string;
  subjectEmail?: string;
}

interface CachedJwks {
  keys: GoogleJwkKey[];
  expiresAtMs: number;
}

function base64UrlDecodeToBuffer(segment: string): Buffer {
  const padded = segment.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  return Buffer.from(padded + '='.repeat(padLen), 'base64');
}

function parseJsonSegment<T>(segment: string): T | null {
  try {
    const raw = base64UrlDecodeToBuffer(segment).toString('utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as T) : null;
  } catch {
    return null;
  }
}

function parseCacheControlMaxAgeSec(headerValue: string | null): number {
  if (!headerValue) return 3600;
  const match = headerValue.match(/max-age=(\d+)/i);
  if (!match) return 3600;
  const sec = Number.parseInt(match[1], 10);
  if (!Number.isFinite(sec)) return 3600;
  return Math.max(60, Math.min(24 * 3600, sec));
}

function constantTimeEquals(a: string, b: string): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Verifies inbound Google Cloud Pub/Sub Push requests to `/api/billing/rtdn`.
 *
 * Production security model:
 * 1. Primary (Recommended): Google Cloud Pub/Sub Push OIDC RS256 JWT in
 *    `Authorization: Bearer <jwt>`, verified cryptographically against Google's
 *    public JWKS with strict checks on `iss`, `aud`, `email`, `email_verified`,
 *    `exp`, `iat`, and `nbf`.
 * 2. Optional Fallback (Dev or explicit relay opt-in): Static shared token via
 *    `PLAY_RTDN_VERIFICATION_TOKEN` ONLY when `allowSharedToken` is true (or
 *    outside `NODE_ENV=production` for local/unit test compatibility).
 */
export class PubSubRtdnAuthenticator {
  private readonly oidcAudience: string;
  private readonly oidcServiceAccountEmail: string;
  private readonly sharedVerificationToken: string;
  private readonly sharedTokenEnabled: boolean;
  private readonly jwksUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly nowFn: () => number;
  private jwksCache: CachedJwks | null = null;

  constructor(config: RtdnAuthConfig = {}) {
    const isProd = config.isProduction ?? process.env.NODE_ENV === 'production';

    const rawAudience = (
      config.oidcAudience ??
      process.env.PLAY_RTDN_OIDC_AUDIENCE ??
      ''
    ).trim();
    this.oidcAudience = isPlaceholderValue(rawAudience) ? '' : rawAudience;

    const rawEmail = (
      config.oidcServiceAccountEmail ??
      process.env.PLAY_RTDN_OIDC_SERVICE_ACCOUNT_EMAIL ??
      ''
    )
      .trim()
      .toLowerCase();
    this.oidcServiceAccountEmail = isPlaceholderValue(rawEmail) ? '' : rawEmail;

    const rawShared = (
      config.sharedVerificationToken ??
      process.env.PLAY_RTDN_VERIFICATION_TOKEN ??
      ''
    ).trim();
    this.sharedVerificationToken =
      rawShared && !isPlaceholderValue(rawShared) ? rawShared : '';

    const envAllowShared =
      (process.env.PLAY_RTDN_ALLOW_SHARED_TOKEN ?? '').trim().toLowerCase() === 'true';
    // In production, static shared token is disabled unless explicitly opted in.
    // Outside production (dev/Vitest), configured shared token remains usable for compatibility.
    this.sharedTokenEnabled =
      Boolean(this.sharedVerificationToken) &&
      (config.allowSharedToken !== undefined ? config.allowSharedToken : !isProd || envAllowShared);

    this.jwksUrl = config.jwksUrl ?? GOOGLE_OIDC_JWKS_URL;
    this.fetchFn = config.fetchFn ?? fetch;
    this.nowFn = config.nowFn ?? (() => Date.now());
  }

  public isOidcConfigured(): boolean {
    return Boolean(this.oidcAudience && this.oidcServiceAccountEmail);
  }

  public isSharedTokenEnabled(): boolean {
    return this.sharedTokenEnabled;
  }

  public isConfigured(): boolean {
    return this.isOidcConfigured() || this.sharedTokenEnabled;
  }

  public getAuthMode(): RtdnAuthMode {
    const oidc = this.isOidcConfigured();
    const shared = this.sharedTokenEnabled;
    if (oidc && shared) return 'oidc_and_shared_token';
    if (oidc) return 'oidc';
    if (shared) return 'shared_token_legacy';
    return 'unconfigured';
  }

  private async getJwksKeys(forceRefresh = false): Promise<GoogleJwkKey[]> {
    const nowMs = this.nowFn();
    if (!forceRefresh && this.jwksCache && this.jwksCache.expiresAtMs > nowMs) {
      return this.jwksCache.keys;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    try {
      const resp = await this.fetchFn(this.jwksUrl, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!resp.ok) {
        throw new Error(`JWKS HTTP ${resp.status}`);
      }
      const payload = (await resp.json()) as Partial<GoogleJwksPayload>;
      const keys = Array.isArray(payload.keys)
        ? payload.keys.filter(
            (k): k is GoogleJwkKey =>
              Boolean(k) &&
              typeof k.kid === 'string' &&
              k.kty === 'RSA' &&
              typeof k.n === 'string' &&
              typeof k.e === 'string'
          )
        : [];
      if (keys.length === 0) {
        throw new Error('JWKS empty');
      }
      const maxAgeSec = parseCacheControlMaxAgeSec(resp.headers.get('cache-control'));
      this.jwksCache = {
        keys,
        expiresAtMs: nowMs + maxAgeSec * 1000,
      };
      return keys;
    } finally {
      clearTimeout(timer);
    }
  }

  private async verifyOidcJwt(jwt: string): Promise<RtdnAuthVerificationResult> {
    const parts = jwt.split('.');
    if (parts.length !== 3) {
      return {
        authenticated: false,
        code: 'RTDN_UNAUTHORIZED',
        error: 'Token OIDC Pub/Sub tidak berbentuk JWT yang valid.',
      };
    }

    const [encodedHeader, encodedPayload, encodedSig] = parts;
    const header = parseJsonSegment<{ alg?: string; kid?: string; typ?: string }>(encodedHeader);
    const claims = parseJsonSegment<{
      iss?: string;
      aud?: string | string[];
      email?: string;
      email_verified?: boolean | string;
      exp?: number;
      iat?: number;
      nbf?: number;
    }>(encodedPayload);

    if (!header || !claims || header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) {
      return {
        authenticated: false,
        code: 'RTDN_OIDC_INVALID_CLAIMS',
        error: 'Header atau algoritma JWT OIDC Pub/Sub tidak didukung (wajib RS256).',
      };
    }

    // 1. Validate temporal claims first
    const nowSec = Math.floor(this.nowFn() / 1000);
    if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp) || nowSec >= claims.exp + CLOCK_SKEW_SEC) {
      return {
        authenticated: false,
        code: 'RTDN_OIDC_EXPIRED',
        error: 'Token OIDC Pub/Sub sudah kedaluwarsa.',
      };
    }
    if (typeof claims.nbf === 'number' && nowSec + CLOCK_SKEW_SEC < claims.nbf) {
      return {
        authenticated: false,
        code: 'RTDN_OIDC_INVALID_CLAIMS',
        error: 'Token OIDC Pub/Sub belum berlaku.',
      };
    }
    if (typeof claims.iat === 'number' && claims.iat > nowSec + CLOCK_SKEW_SEC) {
      return {
        authenticated: false,
        code: 'RTDN_OIDC_INVALID_CLAIMS',
        error: 'Timestamp penerbitan token OIDC Pub/Sub tidak valid.',
      };
    }

    // 2. Validate issuer, audience, and verified Pub/Sub push service account email
    if (typeof claims.iss !== 'string' || !VALID_GOOGLE_ISSUERS.has(claims.iss)) {
      return {
        authenticated: false,
        code: 'RTDN_OIDC_INVALID_CLAIMS',
        error: 'Issuer token OIDC Pub/Sub tidak berasal dari Google.',
      };
    }

    const audList = Array.isArray(claims.aud)
      ? claims.aud
      : typeof claims.aud === 'string'
        ? [claims.aud]
        : [];
    if (!audList.includes(this.oidcAudience)) {
      return {
        authenticated: false,
        code: 'RTDN_OIDC_INVALID_CLAIMS',
        error: 'Audience token OIDC Pub/Sub tidak cocok dengan endpoint ini.',
      };
    }

    const emailNormalized = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : '';
    const emailVerified = claims.email_verified === true || claims.email_verified === 'true';
    if (!emailNormalized || !emailVerified || emailNormalized !== this.oidcServiceAccountEmail) {
      return {
        authenticated: false,
        code: 'RTDN_OIDC_INVALID_CLAIMS',
        error: 'Identitas Service Account Pub/Sub pada token OIDC tidak diizinkan.',
      };
    }

    // 3. Cryptographically verify RS256 signature against Google public JWKS
    let jwk: GoogleJwkKey | undefined;
    try {
      let keys = await this.getJwksKeys(false);
      jwk = keys.find((k) => k.kid === header.kid);
      if (!jwk) {
        // Key rotation fallback: refresh JWKS once on unknown kid
        keys = await this.getJwksKeys(true);
        jwk = keys.find((k) => k.kid === header.kid);
      }
    } catch {
      return {
        authenticated: false,
        code: 'RTDN_OIDC_JWKS_UNAVAILABLE',
        error: 'Gagal mengambil kunci publik Google OIDC JWKS untuk memverifikasi webhook RTDN.',
      };
    }

    if (!jwk) {
      return {
        authenticated: false,
        code: 'RTDN_OIDC_INVALID_SIGNATURE',
        error: 'Kunci penandatanganan OIDC (kid) tidak ditemukan pada JWKS Google.',
      };
    }

    try {
      const publicKey = crypto.createPublicKey({
        key: {
          kty: 'RSA',
          n: jwk.n!,
          e: jwk.e!,
        },
        format: 'jwk',
      });
      const signingInput = Buffer.from(`${encodedHeader}.${encodedPayload}`, 'utf8');
      const signatureBuf = base64UrlDecodeToBuffer(encodedSig);
      const isValidSig = crypto.verify('RSA-SHA256', signingInput, publicKey, signatureBuf);
      if (!isValidSig) {
        return {
          authenticated: false,
          code: 'RTDN_OIDC_INVALID_SIGNATURE',
          error: 'Tanda tangan kriptografi JWT OIDC Pub/Sub tidak valid.',
        };
      }
    } catch {
      return {
        authenticated: false,
        code: 'RTDN_OIDC_INVALID_SIGNATURE',
        error: 'Verifikasi tanda tangan JWT OIDC Pub/Sub gagal.',
      };
    }

    return {
      authenticated: true,
      method: 'oidc_jwt',
      subjectEmail: emailNormalized,
    };
  }

  public async verifyRequestHeaders(headers: {
    authorization?: string | string[];
    'x-viscaner-rtdn-token'?: string | string[];
  }): Promise<RtdnAuthVerificationResult> {
    if (!this.isConfigured()) {
      return {
        authenticated: false,
        code: 'RTDN_NOT_CONFIGURED',
        error:
          'Autentikasi webhook RTDN belum dikonfigurasi. Atur PLAY_RTDN_OIDC_AUDIENCE dan PLAY_RTDN_OIDC_SERVICE_ACCOUNT_EMAIL.',
      };
    }

    const authHeader =
      typeof headers.authorization === 'string' ? headers.authorization.trim() : '';
    const bearerToken = authHeader.toLowerCase().startsWith('bearer ')
      ? authHeader.slice(7).trim()
      : '';
    const altHeader =
      typeof headers['x-viscaner-rtdn-token'] === 'string'
        ? headers['x-viscaner-rtdn-token'].trim()
        : '';

    // 1. Prefer Google Pub/Sub Push OIDC JWT whenever configured and Bearer looks like a JWT (3 segments)
    const looksLikeJwt = bearerToken.split('.').length === 3;
    if (this.isOidcConfigured() && looksLikeJwt) {
      return this.verifyOidcJwt(bearerToken);
    }

    // 2. Fallback to static shared token ONLY when explicitly permitted
    if (this.sharedTokenEnabled) {
      const candidate = bearerToken || altHeader;
      if (constantTimeEquals(candidate, this.sharedVerificationToken)) {
        return {
          authenticated: true,
          method: 'shared_token',
        };
      }
    }

    if (this.isOidcConfigured() && bearerToken && !looksLikeJwt) {
      return {
        authenticated: false,
        code: 'RTDN_UNAUTHORIZED',
        error: 'Webhook RTDN membutuhkan Google Pub/Sub Push OIDC JWT yang valid.',
      };
    }

    return {
      authenticated: false,
      code: 'RTDN_UNAUTHORIZED',
      error: 'Token autentikasi webhook RTDN tidak valid.',
    };
  }
}
