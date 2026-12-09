import crypto from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import { computeBodyDigest, extractClientIp, hashIdentifier } from './rateLimit';
import type { PersistentQuotaStore } from './quotaStore';

export type PlayIntegrityPolicy = 'optional' | 'strict';

export interface PlayIntegrityPayloadExternal {
  requestDetails?: {
    requestPackageName?: string;
    timestampMillis?: string | number;
    requestHash?: string;
    nonce?: string;
  };
  appIntegrity?: {
    appRecognitionVerdict?: string;
    packageName?: string;
    certificateSha256Digest?: string[];
    versionCode?: string | number;
  };
  deviceIntegrity?: {
    deviceRecognitionVerdict?: string[];
  };
  accountDetails?: {
    appLicensingVerdict?: string;
  };
}

export interface DecodedPlayIntegrityResponse {
  tokenPayloadExternal?: PlayIntegrityPayloadExternal;
}

export type PlayIntegrityDecoderFn = (
  integrityToken: string
) => Promise<DecodedPlayIntegrityResponse>;

export interface PlayIntegrityVerifierConfig {
  expectedPackageName: string;
  policy: PlayIntegrityPolicy;
  projectNumber?: string;
  serviceAccountJson?: string;
  allowedCertDigests?: string[];
  maxTokenAgeMs?: number;
  quotaStore: PersistentQuotaStore;
  decoderFn?: PlayIntegrityDecoderFn;
}

export interface VerifiedRequestMeta {
  installId: string;
  integrityVerified: boolean;
  integrityMode: 'verified' | 'unverified_fallback';
  packageName?: string;
  appRecognitionVerdict?: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      viscanerAuth?: VerifiedRequestMeta;
      rawBody?: Buffer;
    }
  }
}

const VALID_INSTALL_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;

export function sanitizeInstallId(rawHeader: unknown, fallbackIp: string): string {
  if (typeof rawHeader === 'string') {
    const trimmed = rawHeader.trim();
    if (VALID_INSTALL_ID_RE.test(trimmed)) {
      return trimmed;
    }
  }
  return `anon-${hashIdentifier(fallbackIp)}`;
}

interface ServiceAccountKey {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

let cachedAccessToken: { token: string; expiresAtMs: number } | null = null;

function base64UrlEncode(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/**
 * Computes the canonical requestHash that binds a Play Integrity token to:
 * HTTP method + endpoint path + installation ID + SHA-256 of request body + unique client nonce.
 */
export function computeCanonicalRequestHash(params: {
  method: string;
  path: string;
  installId: string;
  bodyDigest: string;
  nonce: string;
}): string {
  const canonical = [
    params.method.toUpperCase(),
    params.path,
    params.installId.trim(),
    params.bodyDigest,
    params.nonce.trim(),
  ].join('|');
  return crypto.createHash('sha256').update(canonical).digest('base64url');
}

function parseServiceAccount(rawJson?: string): ServiceAccountKey | null {
  const trimmed = rawJson?.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as Partial<ServiceAccountKey>;
    if (
      typeof parsed.client_email === 'string' &&
      parsed.client_email.includes('@') &&
      typeof parsed.private_key === 'string' &&
      parsed.private_key.includes('PRIVATE KEY')
    ) {
      return {
        client_email: parsed.client_email,
        private_key: parsed.private_key,
        token_uri: parsed.token_uri || 'https://oauth2.googleapis.com/token',
      };
    }
    return null;
  } catch {
    return null;
  }
}

async function getGoogleOAuthAccessToken(sa: ServiceAccountKey): Promise<string> {
  const nowMs = Date.now();
  if (cachedAccessToken && cachedAccessToken.expiresAtMs - 60_000 > nowMs) {
    return cachedAccessToken.token;
  }

  const iat = Math.floor(nowMs / 1000);
  const exp = iat + 3600;
  const tokenUri = sa.token_uri || 'https://oauth2.googleapis.com/token';

  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claimSet = base64UrlEncode(
    JSON.stringify({
      iss: sa.client_email,
      scope: 'https://www.googleapis.com/auth/playintegrity',
      aud: tokenUri,
      iat,
      exp,
    })
  );

  const signingInput = `${header}.${claimSet}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = base64UrlEncode(signer.sign(sa.private_key));
  const assertion = `${signingInput}.${signature}`;

  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion,
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const resp = await fetch(tokenUri, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: controller.signal,
    });
    if (!resp.ok) {
      throw new Error(`OAuth token exchange failed with status ${resp.status}`);
    }
    const json = (await resp.json()) as { access_token?: string; expires_in?: number };
    if (!json.access_token) {
      throw new Error('OAuth response did not include access_token');
    }
    cachedAccessToken = {
      token: json.access_token,
      expiresAtMs: nowMs + (json.expires_in ?? 3600) * 1000,
    };
    return json.access_token;
  } finally {
    clearTimeout(timer);
  }
}

export function createGooglePlayIntegrityDecoder(
  projectNumber: string,
  serviceAccountJson: string
): PlayIntegrityDecoderFn | null {
  const sa = parseServiceAccount(serviceAccountJson);
  const cleanProject = projectNumber.trim();
  if (!sa || !cleanProject || !/^\d+$/.test(cleanProject)) {
    return null;
  }

  return async (integrityToken: string): Promise<DecodedPlayIntegrityResponse> => {
    const accessToken = await getGoogleOAuthAccessToken(sa);
    const endpoint = `https://playintegrity.googleapis.com/v1/${encodeURIComponent(cleanProject)}:decodeIntegrityToken`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ integrity_token: integrityToken }),
        signal: controller.signal,
      });
      if (!resp.ok) {
        throw new Error(`Play Integrity decode failed with status ${resp.status}`);
      }
      return (await resp.json()) as DecodedPlayIntegrityResponse;
    } finally {
      clearTimeout(timer);
    }
  };
}

export function isPlayIntegrityServerConfigured(config: {
  projectNumber?: string;
  serviceAccountJson?: string;
  decoderFn?: PlayIntegrityDecoderFn;
}): boolean {
  if (config.decoderFn) return true;
  return Boolean(
    config.projectNumber?.trim() &&
      /^\d+$/.test(config.projectNumber.trim()) &&
      parseServiceAccount(config.serviceAccountJson)
  );
}

/**
 * Express middleware enforcing Google Play Integrity token verification with:
 * - packageName verification (com.viciramadhan.viscaner)
 * - cryptographic requestHash binding (method + path + installId + bodySha256 + nonce)
 * - timestamp freshness check
 * - persistent single-use replay protection (fails on token/nonce reuse even across restarts)
 * - app & device recognition verdict validation
 * - controlled fallback policy for non-Play sideload / web preview builds when policy === 'optional'
 */
export function createPlayIntegrityMiddleware(config: PlayIntegrityVerifierConfig) {
  const maxTokenAgeMs = Math.max(30_000, config.maxTokenAgeMs ?? 5 * 60 * 1000);
  const allowedCerts = new Set(
    (config.allowedCertDigests ?? []).map((c) => c.trim()).filter(Boolean)
  );
  const decoder: PlayIntegrityDecoderFn | null =
    config.decoderFn ??
    (config.projectNumber && config.serviceAccountJson
      ? createGooglePlayIntegrityDecoder(config.projectNumber, config.serviceAccountJson)
      : null);

  return async function playIntegrityMiddleware(
    req: Request,
    res: Response,
    next: NextFunction
  ) {
    const clientIp = extractClientIp(req);
    const installId = sanitizeInstallId(req.headers['x-viscaner-install-id'], clientIp);

    const integrityToken =
      typeof req.headers['x-viscaner-integrity-token'] === 'string'
        ? req.headers['x-viscaner-integrity-token'].trim()
        : '';
    const clientNonce =
      typeof req.headers['x-viscaner-nonce'] === 'string'
        ? req.headers['x-viscaner-nonce'].trim()
        : '';

    // Case 1: Client did NOT supply a Play Integrity token (web preview or non-Play sideload APK)
    if (!integrityToken) {
      if (config.policy === 'strict') {
        return res.status(403).json({
          error:
            'Verifikasi Google Play Integrity wajib untuk mengakses layanan AI pada server ini.',
          code: 'PLAY_INTEGRITY_REQUIRED',
        });
      }
      req.viscanerAuth = {
        installId,
        integrityVerified: false,
        integrityMode: 'unverified_fallback',
      };
      return next();
    }

    // Case 2: Client supplied an Integrity Token -> MUST validate strictly (never silently pass bad/replayed tokens!)
    if (!decoder) {
      return res.status(503).json({
        error: 'Verifikasi Google Play Integrity belum dikonfigurasi pada server.',
        code: 'PLAY_INTEGRITY_NOT_CONFIGURED',
      });
    }

    if (!clientNonce || clientNonce.length < 12) {
      return res.status(403).json({
        error: 'Nonce verifikasi keamanan permintaan tidak valid.',
        code: 'PLAY_INTEGRITY_INVALID_NONCE',
      });
    }

    try {
      const decoded = await decoder(integrityToken);
      const payload = decoded?.tokenPayloadExternal;
      if (!payload || !payload.requestDetails) {
        return res.status(403).json({
          error: 'Token Play Integrity tidak valid.',
          code: 'PLAY_INTEGRITY_INVALID_TOKEN',
        });
      }

      const reqPackage = payload.requestDetails.requestPackageName || payload.appIntegrity?.packageName;
      if (reqPackage !== config.expectedPackageName) {
        return res.status(403).json({
          error: 'Identitas paket aplikasi pada token Play Integrity tidak cocok.',
          code: 'PLAY_INTEGRITY_PACKAGE_MISMATCH',
        });
      }

      // Freshness check
      const tokenTs = Number(payload.requestDetails.timestampMillis);
      const nowMs = Date.now();
      if (!Number.isFinite(tokenTs) || Math.abs(nowMs - tokenTs) > maxTokenAgeMs) {
        return res.status(403).json({
          error: 'Token Play Integrity sudah kedaluwarsa. Silakan ulangi permintaan.',
          code: 'PLAY_INTEGRITY_EXPIRED',
        });
      }

      // Bind token hash strictly to exact HTTP method, path, installId, raw body digest, and nonce
      const bodyDigest = computeBodyDigest(req.body, req.rawBody);
      const expectedHash = computeCanonicalRequestHash({
        method: req.method,
        path: req.originalUrl.split('?')[0] || req.path,
        installId,
        bodyDigest,
        nonce: clientNonce,
      });

      const tokenHash = payload.requestDetails.requestHash || payload.requestDetails.nonce || '';
      if (!tokenHash || tokenHash !== expectedHash) {
        return res.status(403).json({
          error: 'Tanda tangan permintaan Play Integrity tidak cocok dengan isi permintaan.',
          code: 'PLAY_INTEGRITY_HASH_MISMATCH',
        });
      }

      // Verify device integrity verdict
      const deviceVerdicts = payload.deviceIntegrity?.deviceRecognitionVerdict ?? [];
      const hasValidDevice = deviceVerdicts.some(
        (v) =>
          v === 'MEETS_DEVICE_INTEGRITY' ||
          v === 'MEETS_STRONG_INTEGRITY' ||
          v === 'MEETS_BASIC_INTEGRITY'
      );
      if (!hasValidDevice) {
        return res.status(403).json({
          error: 'Perangkat tidak memenuhi verifikasi integritas Play Integrity.',
          code: 'PLAY_INTEGRITY_DEVICE_REJECTED',
        });
      }

      // Verify app recognition verdict
      const appVerdict = payload.appIntegrity?.appRecognitionVerdict ?? '';
      if (config.policy === 'strict' && appVerdict !== 'PLAY_RECOGNIZED') {
        return res.status(403).json({
          error: 'Build aplikasi tidak dikenali oleh Google Play.',
          code: 'PLAY_INTEGRITY_APP_UNRECOGNIZED',
        });
      }
      if (appVerdict === 'UNEVALUATED' || !appVerdict) {
        return res.status(403).json({
          error: 'Status integritas aplikasi tidak valid.',
          code: 'PLAY_INTEGRITY_APP_INVALID',
        });
      }

      // Optional signing certificate SHA-256 pin check
      if (allowedCerts.size > 0) {
        const tokenCerts = payload.appIntegrity?.certificateSha256Digest ?? [];
        const certMatched = tokenCerts.some((digest) => allowedCerts.has(digest));
        if (!certMatched) {
          return res.status(403).json({
            error: 'Sertifikat penandatanganan aplikasi tidak cocok.',
            code: 'PLAY_INTEGRITY_CERT_MISMATCH',
          });
        }
      }

      // Single-use replay protection persisted across restarts & Cloud Run instances
      const tokenDigest = crypto.createHash('sha256').update(integrityToken).digest('hex').slice(0, 32);
      const nonceAccepted = await config.quotaStore.consumeReplayNonceAsync(
        `nonce:${clientNonce}`,
        maxTokenAgeMs * 2,
        nowMs
      );
      const tokenAccepted = await config.quotaStore.consumeReplayNonceAsync(
        `tok:${tokenDigest}`,
        maxTokenAgeMs * 2,
        nowMs
      );

      if (!nonceAccepted || !tokenAccepted) {
        return res.status(403).json({
          error: 'Token Play Integrity sudah pernah digunakan (replay ditolak).',
          code: 'PLAY_INTEGRITY_REPLAY_DETECTED',
        });
      }

      req.viscanerAuth = {
        installId,
        integrityVerified: true,
        integrityMode: 'verified',
        packageName: reqPackage,
        appRecognitionVerdict: appVerdict,
      };
      return next();
    } catch (err) {
      console.warn(
        '[VISCANER PlayIntegrity] Token verification failed:',
        err instanceof Error ? err.message : String(err)
      );
      return res.status(403).json({
        error: 'Verifikasi Google Play Integrity gagal.',
        code: 'PLAY_INTEGRITY_VERIFICATION_FAILED',
      });
    }
  };
}
