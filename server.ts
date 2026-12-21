import 'dotenv/config';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { createStrictCorsMiddleware, type CorsConfigOptions } from './src/server/cors';
import { PersistentQuotaStore, type QuotaLimitsConfig } from './src/server/quotaStore';
import { createRateLimiter, extractClientIp, hashIdentifier } from './src/server/rateLimit';
import {
  createPlayIntegrityMiddleware,
  isPlayIntegrityServerConfigured,
  type PlayIntegrityDecoderFn,
  type PlayIntegrityPolicy,
} from './src/server/playIntegrity';
import {
  PlayBillingVerifier,
  redactBillingSecrets,
  type PlaySubscriptionAcknowledgeFn,
  type PlaySubscriptionVerifierFn,
} from './src/server/billingVerifier';
import {
  PersistentEntitlementStore,
  type StoredEntitlementRecord,
} from './src/server/entitlementStore';
import {
  resolveStorageBackendFromEnv,
  type FirestoreDocumentClient,
} from './src/server/firestoreClient';
import { PubSubRtdnAuthenticator, type RtdnAuthConfig } from './src/server/rtdnAuth';
import { AdMobSsvVerifier, type AdMobSsvKeyFetcher } from './src/server/adMobSsvVerifier';
import {
  FEATURE_ACCESS_CONFIG,
  SUBSCRIPTION_CONFIG,
  isProEntitlementActive,
  isValidFeatureKey,
  type EntitlementStatus,
  type MonetizedFeatureKey,
} from './src/types/monetization';
import crypto from 'crypto';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function resolveServerPort(env: NodeJS.ProcessEnv = process.env): number {
  const rawPort = env.PORT?.trim();
  if (rawPort) {
    const parsed = Number.parseInt(rawPort, 10);
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= 65535) {
      return parsed;
    }
  }
  if (env.NODE_ENV === 'production' || Boolean(env.K_SERVICE)) {
    return 8080;
  }
  const rawDefault = env.DEFAULT_APP_PORT?.trim();
  if (rawDefault) {
    const parsedDefault = Number.parseInt(rawDefault, 10);
    if (Number.isFinite(parsedDefault) && parsedDefault > 0 && parsedDefault <= 65535) {
      return parsedDefault;
    }
  }
  return 3000;
}

export function resolveProductionDistDir(baseDir: string = __dirname): string {
  const candidates = [
    path.resolve(baseDir, 'dist'),
    path.resolve(baseDir, '..', 'dist'),
    path.resolve(process.cwd(), 'dist'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'index.html'))) {
      return candidate;
    }
  }
  return path.resolve(process.cwd(), 'dist');
}

const PORT = resolveServerPort();
const OCR_MODEL = 'gemini-4-hydrogen';
const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);
const MAX_BASE64_LENGTH = 24 * 1024 * 1024;
const MAX_TEXT_LENGTH = 150_000;
const API_REQUEST_TIMEOUT_MS = 45_000;

export interface CreateAppOptions {
  cors?: CorsConfigOptions;
  quotaStorePath?: string;
  quotaLimits?: Partial<QuotaLimitsConfig>;
  storage?: {
    backend?: 'firestore' | 'file';
    firestoreClient?: FirestoreDocumentClient;
    firestoreProjectId?: string;
    firestoreDatabaseId?: string;
    firestoreCollectionPrefix?: string;
    firestoreServiceAccountJson?: string;
    requirePersistentStorage?: boolean;
  };
  rateLimit?: {
    windowMs?: number;
    maxGeneral?: number;
    maxOcr?: number;
    maxBilling?: number;
    duplicateBurstWindowMs?: number;
    maxDuplicateBurst?: number;
  };
  playIntegrity?: {
    policy?: PlayIntegrityPolicy;
    expectedPackageName?: string;
    projectNumber?: string;
    serviceAccountJson?: string;
    allowedCertDigests?: string[];
    maxTokenAgeMs?: number;
    decoderFn?: PlayIntegrityDecoderFn;
  };
  requestTimeoutMs?: number;
  trustProxy?: boolean | number | string;
  /** Optional billing & entitlement config (used in production and deterministic tests). */
  billing?: {
    entitlementStorePath?: string;
    entitlementSigningSecret?: string;
    expectedPackageName?: string;
    serviceAccountJson?: string;
    rtdnVerificationToken?: string;
    rtdnAuth?: RtdnAuthConfig;
    verifierFn?: PlaySubscriptionVerifierFn;
    acknowledgeFn?: PlaySubscriptionAcknowledgeFn;
    nowFn?: () => number;
    adMobSsvPolicy?: 'strict' | 'optional';
    adMobSsvKeyFetcher?: AdMobSsvKeyFetcher;
  };
  /** Optional stub handler used in automated server security tests so tests never bill Gemini. */
  testAiHandlers?: {
    ocr?: (body: Record<string, unknown>) => Promise<Record<string, unknown>>;
    summarize?: (body: Record<string, unknown>) => Promise<Record<string, unknown>>;
    cleanup?: (body: Record<string, unknown>) => Promise<Record<string, unknown>>;
    restore?: (body: Record<string, unknown>) => Promise<Record<string, unknown>>;
    translate?: (body: Record<string, unknown>) => Promise<Record<string, unknown>>;
    extractTable?: (body: Record<string, unknown>) => Promise<Record<string, unknown>>;
  };
}

function parsePositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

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
        'User-Agent': 'viscaner-backend',
      },
    },
  });
}

export function sanitizeLogError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? 'Unknown error');
  return redactBillingSecrets(raw)
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED_API_KEY]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/data:image\/[a-z+]+;base64,[A-Za-z0-9+/=]{32,}/gi, '[REDACTED_IMAGE_DATA]')
    .slice(0, 320);
}

function logStructured(
  severity: 'INFO' | 'WARNING' | 'ERROR',
  event: string,
  meta: Record<string, unknown> = {}
): void {
  const safeMeta: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta)) {
    safeMeta[k] = typeof v === 'string' ? sanitizeLogError(v) : v;
  }
  const entry = JSON.stringify({
    severity,
    service: 'viscaner-backend',
    event,
    timestamp: new Date().toISOString(),
    ...safeMeta,
  });
  if (severity === 'ERROR') {
    console.error(entry);
  } else if (severity === 'WARNING') {
    console.warn(entry);
  } else {
    console.log(entry);
  }
}

export function isBlockedInternalHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === 'metadata.google.internal' ||
    host === 'metadata' ||
    host === '169.254.169.254' ||
    host.startsWith('169.254.') ||
    host.startsWith('10.') ||
    host.startsWith('192.168.') ||
    host.startsWith('fe80:') ||
    host.startsWith('fc') ||
    host.startsWith('fd')
  ) {
    return true;
  }
  const m172 = /^172\.(\d{1,3})\./.exec(host);
  if (m172) {
    const second = Number(m172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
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

export function createVisCanerApp(options: CreateAppOptions = {}): {
  app: Express;
  quotaStore: PersistentQuotaStore;
  entitlementStore: PersistentEntitlementStore;
  storageMode: 'firestore' | 'file';
  setShuttingDown: (draining: boolean) => void;
} {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', options.trustProxy ?? 1);
  let isShuttingDown = false;
  const setShuttingDown = (draining: boolean) => {
    isShuttingDown = draining;
  };

  // Strict payload size cap on JSON API bodies + capture exact raw wire bytes for Play Integrity requestHash
  app.use(
    express.json({
      limit: '25mb',
      verify: (req, _res, buf) => {
        (req as Request).rawBody = buf;
      },
    })
  );

  // Handle oversized or malformed JSON payloads cleanly with structured JSON errors
  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (err && typeof err === 'object' && 'type' in err) {
      const errType = (err as { type?: string }).type;
      if (errType === 'entity.too.large') {
        return res.status(413).json({
          error: 'Ukuran payload melebihi batas maksimum server (25 MB).',
          code: 'PAYLOAD_TOO_LARGE',
        });
      }
      if (errType === 'entity.parse.failed') {
        return res.status(400).json({
          error: 'Format JSON permintaan tidak valid.',
          code: 'INVALID_JSON',
        });
      }
    }
    return next(err);
  });

  // Production HTTP security headers & strict no-store cache policy for sensitive document APIs
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const isHttpsReq =
      req.secure ||
      (typeof req.headers['x-forwarded-proto'] === 'string' &&
        req.headers['x-forwarded-proto'].split(',')[0].trim().toLowerCase() === 'https');
    if (isHttpsReq) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });

  app.use('/api', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    next();
  });

  // Strict explicit-origin CORS (no *.run.app wildcard)
  app.use('/api', createStrictCorsMiddleware(options.cors));

  // Request timeout protection for API routes (default 45s)
  const effectiveTimeoutMs = Math.max(50, options.requestTimeoutMs ?? API_REQUEST_TIMEOUT_MS);
  app.use('/api', (_req, res, next) => {
    const timer = setTimeout(() => {
      if (!res.headersSent) {
        res.status(504).json({
          error: 'Permintaan ke layanan AI melebihi batas waktu server.',
          code: 'GATEWAY_TIMEOUT',
        });
      }
    }, effectiveTimeoutMs);
    res.on('finish', () => clearTimeout(timer));
    res.on('close', () => clearTimeout(timer));
    next();
  });

  // Resolve persistent storage backend (Firestore recommended on Cloud Run; local file fallback for dev/tests)
  const storageResolution = resolveStorageBackendFromEnv({
    storageBackend: options.storage?.backend,
    firestoreClient: options.storage?.firestoreClient,
    firestoreProjectId: options.storage?.firestoreProjectId,
    firestoreDatabaseId: options.storage?.firestoreDatabaseId,
    firestoreCollectionPrefix: options.storage?.firestoreCollectionPrefix,
    firestoreServiceAccountJson: options.storage?.firestoreServiceAccountJson,
  });

  const requirePersistent =
    options.storage?.requirePersistentStorage ??
    process.env.REQUIRE_PERSISTENT_STORAGE?.trim().toLowerCase() === 'true';
  if (requirePersistent && storageResolution.mode !== 'firestore') {
    throw new Error(
      'REQUIRE_PERSISTENT_STORAGE=true aktif, tetapi backend storage belum menggunakan Firestore. Set STORAGE_BACKEND=firestore dan FIRESTORE_PROJECT_ID.'
    );
  }

  // Persistent daily quota + Play Integrity replay nonce store
  const quotaStorePath =
    options.quotaStorePath ||
    process.env.QUOTA_STORE_PATH?.trim() ||
    path.resolve(__dirname, '.viscaner-data', 'viscaner-quota.json');

  const quotaLimits: QuotaLimitsConfig = {
    dailyPerInstall:
      options.quotaLimits?.dailyPerInstall ?? parsePositiveIntEnv('DAILY_QUOTA_PER_INSTALL', 40),
    dailyPerIp: options.quotaLimits?.dailyPerIp ?? parsePositiveIntEnv('DAILY_QUOTA_PER_IP', 80),
    dailyUnverifiedIp:
      options.quotaLimits?.dailyUnverifiedIp ??
      parsePositiveIntEnv('DAILY_QUOTA_UNVERIFIED_IP', 25),
    dailyGlobal:
      options.quotaLimits?.dailyGlobal ?? parsePositiveIntEnv('DAILY_QUOTA_GLOBAL', 2000),
  };

  const quotaStore = new PersistentQuotaStore(quotaStorePath, quotaLimits, {
    firestoreClient: storageResolution.firestoreClient,
  });

  // Persistent Google Play subscription entitlement & Free feature quota store
  const entitlementStorePath =
    options.billing?.entitlementStorePath ||
    process.env.ENTITLEMENT_STORE_PATH?.trim() ||
    (options.quotaStorePath
      ? path.join(path.dirname(options.quotaStorePath), 'viscaner-entitlements.json')
      : path.resolve(__dirname, '.viscaner-data', 'viscaner-entitlements.json'));
  const entitlementSigningSecret =
    options.billing?.entitlementSigningSecret ?? process.env.ENTITLEMENT_SIGNING_SECRET?.trim();
  const entitlementStore = new PersistentEntitlementStore(
    entitlementStorePath,
    entitlementSigningSecret,
    {
      firestoreClient: storageResolution.firestoreClient,
    }
  );
  const billingNowFn = options.billing?.nowFn ?? (() => Date.now());
  const billingVerifier = new PlayBillingVerifier({
    expectedPackageName:
      options.billing?.expectedPackageName ||
      options.playIntegrity?.expectedPackageName ||
      process.env.GOOGLE_PLAY_PACKAGE_NAME?.trim() ||
      process.env.GOOGLE_PLAY_APPLICATION_ID?.trim() ||
      process.env.EXPECTED_ANDROID_PACKAGE_ID?.trim() ||
      SUBSCRIPTION_CONFIG.packageName,
    serviceAccountJson: options.billing?.serviceAccountJson,
    verifierFn: options.billing?.verifierFn,
    acknowledgeFn: options.billing?.acknowledgeFn,
    nowFn: billingNowFn,
  });
  const rtdnAuthenticator = new PubSubRtdnAuthenticator({
    sharedVerificationToken: options.billing?.rtdnVerificationToken,
    ...options.billing?.rtdnAuth,
    nowFn: options.billing?.rtdnAuth?.nowFn ?? billingNowFn,
  });
  const adMobSsvVerifier = new AdMobSsvVerifier({
    keyFetcher: options.billing?.adMobSsvKeyFetcher,
  });
  const rawAdMobSsvPolicy = (
    options.billing?.adMobSsvPolicy ||
    process.env.ADMOB_SSV_POLICY ||
    'strict'
  )
    .trim()
    .toLowerCase();
  const adMobSsvPolicy: 'strict' | 'optional' =
    rawAdMobSsvPolicy === 'optional' && process.env.NODE_ENV !== 'production' ? 'optional' : 'strict';

  // Lightweight Cloud Run startup/liveness/readiness probe (exempt from /api rate limits & CORS)
  app.get('/health', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (isShuttingDown) {
      return res.status(503).json({
        ok: false,
        status: 'draining',
        service: 'VISCANER',
        storageBackend: storageResolution.mode,
      });
    }
    return res.status(200).json({
      ok: true,
      status: 'ready',
      service: 'VISCANER',
      storageBackend: storageResolution.mode,
      persistentMultiInstance: entitlementStore.isPersistentMultiInstance(),
      timestamp: new Date().toISOString(),
    });
  });

  // Dedicated rate limiter for billing verification / restore / reward endpoints
  const billingRateLimiter = createRateLimiter({
    windowMs: options.rateLimit?.windowMs ?? parsePositiveIntEnv('RATE_LIMIT_WINDOW_MS', 60_000),
    maxRequests:
      options.rateLimit?.maxBilling ?? parsePositiveIntEnv('RATE_LIMIT_MAX_BILLING', 30),
    duplicateBurstWindowMs: 0,
    keyPrefix: 'api-billing',
    message: 'Terlalu banyak permintaan verifikasi langganan. Tunggu sebentar lalu coba lagi.',
  });

  // Dedicated rate limiter for Google Cloud Pub/Sub RTDN push webhook
  const rtdnRateLimiter = createRateLimiter({
    windowMs: options.rateLimit?.windowMs ?? parsePositiveIntEnv('RATE_LIMIT_WINDOW_MS', 60_000),
    maxRequests: parsePositiveIntEnv('RATE_LIMIT_MAX_RTDN', 120),
    duplicateBurstWindowMs: 0,
    keyPrefix: 'api-billing-rtdn',
    message: 'Terlalu banyak permintaan webhook RTDN dalam waktu singkat.',
  });

  // General API rate limiter
  const generalRateLimiter = createRateLimiter({
    windowMs: options.rateLimit?.windowMs ?? parsePositiveIntEnv('RATE_LIMIT_WINDOW_MS', 60_000),
    maxRequests:
      options.rateLimit?.maxGeneral ?? parsePositiveIntEnv('RATE_LIMIT_MAX_GENERAL', 60),
    duplicateBurstWindowMs: 0,
    keyPrefix: 'api-general',
  });
  app.use('/api', generalRateLimiter);

  // Stricter rate limiter specifically for expensive Gemini OCR & AI endpoints
  const aiRateLimiter = createRateLimiter({
    windowMs: options.rateLimit?.windowMs ?? parsePositiveIntEnv('RATE_LIMIT_WINDOW_MS', 60_000),
    maxRequests: options.rateLimit?.maxOcr ?? parsePositiveIntEnv('RATE_LIMIT_MAX_OCR', 12),
    duplicateBurstWindowMs: options.rateLimit?.duplicateBurstWindowMs ?? 15_000,
    maxDuplicateBurst: options.rateLimit?.maxDuplicateBurst ?? 4,
    keyPrefix: 'api-ai-ocr',
    message:
      'Terlalu banyak permintaan AI OCR dari jaringan ini. Tunggu sebentar lalu coba lagi.',
  });

  // Google Play Integrity verification middleware (with controlled sideload/web fallback)
  const rawPolicy = (
    options.playIntegrity?.policy ||
    process.env.PLAY_INTEGRITY_POLICY ||
    'optional'
  )
    .trim()
    .toLowerCase();
  const playIntegrityPolicy: PlayIntegrityPolicy = rawPolicy === 'strict' ? 'strict' : 'optional';

  const expectedPackageName =
    options.playIntegrity?.expectedPackageName ||
    process.env.GOOGLE_PLAY_PACKAGE_NAME?.trim() ||
    process.env.GOOGLE_PLAY_APPLICATION_ID?.trim() ||
    process.env.EXPECTED_ANDROID_PACKAGE_ID?.trim() ||
    'com.viciramadhan.viscaner';

  const projectNumber =
    options.playIntegrity?.projectNumber ?? process.env.GOOGLE_CLOUD_PROJECT_NUMBER?.trim();
  const serviceAccountJson =
    options.playIntegrity?.serviceAccountJson ??
    process.env.PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON?.trim();
  const PLACEHOLDER_DIGESTS = new Set(['none', 'null', 'unset', 'undefined']);
  const allowedCertDigests = (
    options.playIntegrity?.allowedCertDigests ??
    (process.env.PLAY_INTEGRITY_CERT_SHA256_DIGESTS || '')
      .split(',')
      .map((s) => s.trim())
  ).filter((s) => Boolean(s) && !PLACEHOLDER_DIGESTS.has(s.toLowerCase()));

  const playIntegrityConfigured = isPlayIntegrityServerConfigured({
    projectNumber,
    serviceAccountJson,
    decoderFn: options.playIntegrity?.decoderFn,
  });

  const playIntegrityGuard = createPlayIntegrityMiddleware({
    expectedPackageName,
    policy: playIntegrityPolicy,
    projectNumber,
    serviceAccountJson,
    allowedCertDigests,
    maxTokenAgeMs: options.playIntegrity?.maxTokenAgeMs,
    quotaStore,
    decoderFn: options.playIntegrity?.decoderFn,
  });

  // Persistent daily quota enforcement middleware for AI endpoints (multi-instance safe)
  const dailyQuotaGuard = async (req: Request, res: Response, next: NextFunction) => {
    try {
      const ipHash = hashIdentifier(extractClientIp(req));
      const auth = req.viscanerAuth ?? {
        installId:
          typeof req.headers['x-viscaner-install-id'] === 'string' &&
          req.headers['x-viscaner-install-id'].trim()
            ? req.headers['x-viscaner-install-id'].trim().slice(0, 96)
            : `anon:${ipHash}`,
        integrityVerified: false,
        integrityMode: 'unverified_fallback' as const,
      };

      const quotaRes = await quotaStore.consumeQuotaAsync({
        installId: auth.installId,
        ipKey: ipHash,
        endpoint: req.path,
        integrityVerified: auth.integrityVerified,
      });

      res.setHeader('X-Quota-Day', quotaRes.dayKey);
      res.setHeader('X-Quota-Remaining-Install', String(quotaRes.remaining.install));
      res.setHeader('X-Quota-Remaining-Global', String(quotaRes.remaining.global));

      if (!quotaRes.allowed) {
        if (quotaRes.retryAfterSec) {
          res.setHeader('Retry-After', String(quotaRes.retryAfterSec));
        }
        return res.status(429).json({
          error:
            quotaRes.message ||
            'Kuota harian layanan AI OCR telah tercapai. Silakan coba lagi besok.',
          code: quotaRes.reason || 'DAILY_QUOTA_EXCEEDED',
          retryAfterSec: quotaRes.retryAfterSec,
        });
      }

      return next();
    } catch (err) {
      logStructured('ERROR', 'daily_quota_guard_failed', { error: sanitizeLogError(err) });
      return res.status(503).json({
        error: 'Layanan penyimpanan kuota sedang tidak tersedia. Coba lagi sebentar.',
        code: 'QUOTA_STORAGE_UNAVAILABLE',
      });
    }
  };

  const resolveSubjectKeyFromInstallId = (rawInstallId: string): string =>
    `inst:${hashIdentifier(rawInstallId.trim().slice(0, 96)).slice(0, 24)}`;

  const extractIpLimitKey = (req: Request): string => `ip:${hashIdentifier(extractClientIp(req))}`;

  const extractSubjectKey = (req: Request): string => {
    const rawInstall =
      typeof req.headers['x-viscaner-install-id'] === 'string'
        ? req.headers['x-viscaner-install-id'].trim().slice(0, 96)
        : '';
    if (rawInstall) {
      return resolveSubjectKeyFromInstallId(rawInstall);
    }
    return extractIpLimitKey(req);
  };

  const extractEntitlementTokenHeader = (req: Request): string | undefined => {
    const raw = req.headers['x-viscaner-entitlement-token'];
    return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
  };

  /**
   * Server-authoritative per-feature quota enforcement for all AI endpoints:
   * - Verified Pro subscribers (signed X-VISCANER-Entitlement-Token) bypass Free daily limits.
   * - Free callers are strictly bounded by both per-install AND anti-rotation per-IP daily limits.
   * - Quota is automatically refunded ONLY by the server if the endpoint returns an error (>= 400)
   *   or aborts before sending a response; successful (2xx) calls never refund.
   */
  const createFeatureQuotaGuard = (feature: MonetizedFeatureKey) => {
    return async (req: Request, res: Response, next: NextFunction) => {
      try {
        const subjectKey = extractSubjectKey(req);
        const ipLimitKey = extractIpLimitKey(req);
        const nowMs = billingNowFn();
        const entitlementToken = extractEntitlementTokenHeader(req);
        const record = await entitlementStore.getRecordBySignedTokenAsync(entitlementToken, nowMs);
        const isPro = record
          ? isProEntitlementActive(record.status, record.expiryTimeMillis, nowMs)
          : false;

        if (isPro) {
          res.setHeader('X-VISCANER-Entitlement', 'pro');
          return next();
        }

        const baseLimit = FEATURE_ACCESS_CONFIG[feature].freeDailyLimit;
        const integrityVerified = Boolean(req.viscanerAuth?.integrityVerified);
        // Shared-IP daily ceiling: generous enough for legitimate users behind carrier CGNAT or
        // shared Wi-Fi while still capping unbounded X-VISCANER-Install-Id rotation from a single IP.
        const ipDailyLimit = integrityVerified ? baseLimit * 20 : baseLimit * 10;

        const consumeRes = await entitlementStore.consumeFeatureQuotaAsync({
          subjectKey,
          feature,
          isProActive: false,
          ipLimitKey,
          ipDailyLimit,
          nowMs,
        });

        res.setHeader('X-VISCANER-Entitlement', 'free');
        res.setHeader('X-Feature-Quota-Feature', feature);
        res.setHeader('X-Feature-Quota-Remaining', String(consumeRes.quota.remainingToday));

        if (!consumeRes.allowed) {
          const snapshot = await entitlementStore.buildEntitlementSnapshotAsync({
            record,
            subjectKey,
            entitlementToken: record ? entitlementToken : undefined,
            nowMs,
          });
          return res.status(429).json({
            allowed: false,
            code: consumeRes.reason || 'FEATURE_DAILY_QUOTA_EXCEEDED',
            error: consumeRes.message,
            quota: consumeRes.quota,
            entitlement: snapshot,
          });
        }

        const reservationId = consumeRes.reservationId;
        if (reservationId) {
          let settled = false;
          const refundOnServerFailure = async () => {
            if (settled) return;
            settled = true;
            await entitlementStore
              .refundFeatureQuotaAsync({
                subjectKey,
                feature,
                reservationId,
                ipLimitKey,
                nowMs: billingNowFn(),
              })
              .catch((refundErr) => {
                logStructured('WARNING', 'server_auto_quota_refund_failed', {
                  feature,
                  error: sanitizeLogError(refundErr),
                });
              });
          };

          const originalJson = res.json.bind(res);
          res.json = ((body: unknown) => {
            if (res.statusCode >= 400 && !settled) {
              void refundOnServerFailure().finally(() => {
                originalJson(body);
              });
              return res;
            }
            settled = true;
            return originalJson(body);
          }) as typeof res.json;

          res.on('close', () => {
            if (!res.writableEnded && !settled) {
              void refundOnServerFailure();
            }
          });
        }

        return next();
      } catch (err) {
        logStructured('ERROR', 'feature_quota_guard_failed', {
          feature,
          error: sanitizeLogError(err),
        });
        return res.status(503).json({
          allowed: false,
          code: 'QUOTA_STORAGE_UNAVAILABLE',
          error: 'Layanan kuota sedang tidak tersedia. Coba lagi sebentar.',
        });
      }
    };
  };

  const aiProtectionChain = [aiRateLimiter, playIntegrityGuard, dailyQuotaGuard];

  const getValidatedRestorationModelUrl = (): string | null => {
    const raw = process.env.RESTORATION_MODEL_URL?.trim();
    if (!raw) return null;
    try {
      const parsed = new URL(raw);
      if (isBlockedInternalHostname(parsed.hostname)) {
        return null;
      }
      if (parsed.protocol === 'https:') return parsed.toString();
      if (
        process.env.NODE_ENV !== 'production' &&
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

  app.get('/api/health', async (_req, res) => {
    if (isShuttingDown) {
      return res.status(503).json({
        ok: false,
        status: 'draining',
        service: 'VISCANER',
      });
    }
    const today = await quotaStore.getTodaySummaryAsync().catch(() => quotaStore.getTodaySummary());
    return res.json({
      ok: true,
      status: 'ready',
      service: 'VISCANER',
      version: '2.3.0',
      packageId: expectedPackageName,
      aiConfigured: isGeminiConfigured() || Boolean(options.testAiHandlers),
      restorationEndpoint: true,
      externalRestorationModelConfigured: Boolean(getValidatedRestorationModelUrl()),
      storage: {
        backend: storageResolution.mode,
        persistentMultiInstance: entitlementStore.isPersistentMultiInstance(),
        signingSecretConfigured: entitlementStore.isSigningSecretConfigured(),
      },
      cloudRun: {
        detected: Boolean(process.env.K_SERVICE),
        service: process.env.K_SERVICE || null,
        revision: process.env.K_REVISION || null,
      },
      monetization: {
        billingConfigured: billingVerifier.isConfigured(),
        rtdnConfigured: rtdnAuthenticator.isConfigured(),
        rtdnAuthMode: rtdnAuthenticator.getAuthMode(),
        adMobSsvPolicy,
        subscriptionProductId: SUBSCRIPTION_CONFIG.productId,
        basePlans: [SUBSCRIPTION_CONFIG.basePlans.monthly, SUBSCRIPTION_CONFIG.basePlans.yearly],
      },
      security: {
        corsWildcardRemoved: true,
        rateLimitEnabled: true,
        quotaPersistent: true,
        serverEnforcedAiQuotas: true,
        clientRefundDisabled: true,
        playIntegrityConfigured,
        playIntegrityPolicy,
        dailyQuotaGlobalRemaining: Math.max(0, today.globalLimit - today.globalUsed),
      },
    });
  });

  // ENGINE 04: Real Multimodal OCR (RAW OCR + STRUCTURED OCR + Smart Extraction)
  app.post('/api/ocr', ...aiProtectionChain, createFeatureQuotaGuard('ai_ocr_cloud'), async (req, res) => {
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

      if (options.testAiHandlers?.ocr) {
        const result = await options.testAiHandlers.ocr({
          imageBase64,
          mimeType: cleanMime,
          pageNumber: safePageNum,
        });
        if (res.headersSent) return;
        return res.json(result);
      }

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
      console.error('[VISCANER /api/ocr]', sanitizeLogError(err));
      if (res.headersSent) return;
      const mapped = mapGeminiError(err);
      return res.status(mapped.status).json({ error: mapped.message });
    }
  });

  // ENGINE 04: AI Document Summary, Action Items & Detected Dates
  app.post('/api/ai/summarize', ...aiProtectionChain, createFeatureQuotaGuard('ai_ocr_cloud'), async (req, res) => {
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

      if (options.testAiHandlers?.summarize) {
        const result = await options.testAiHandlers.summarize({ text, documentName, documentType });
        if (res.headersSent) return;
        return res.json(result);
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
      console.error('[VISCANER /api/ai/summarize]', sanitizeLogError(err));
      if (res.headersSent) return;
      const mapped = mapGeminiError(err);
      return res.status(mapped.status).json({ error: mapped.message });
    }
  });

  // ENGINE 04: AI OCR Cleanup (preserve exact meaning, numbers & [TIDAK TERBACA])
  app.post('/api/ai/cleanup', ...aiProtectionChain, createFeatureQuotaGuard('ai_ocr_cloud'), async (req, res) => {
    try {
      const { text } = req.body as { text?: unknown };
      if (typeof text !== 'string' || !text.trim()) {
        return res.status(400).json({ error: 'Teks OCR tidak boleh kosong.' });
      }
      if (text.length > MAX_TEXT_LENGTH) {
        return res.status(413).json({ error: 'Teks terlalu panjang untuk dirapikan.' });
      }

      if (options.testAiHandlers?.cleanup) {
        const result = await options.testAiHandlers.cleanup({ text });
        if (res.headersSent) return;
        return res.json(result);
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
      console.error('[VISCANER /api/ai/cleanup]', sanitizeLogError(err));
      if (res.headersSent) return;
      const mapped = mapGeminiError(err);
      return res.status(mapped.status).json({ error: mapped.message });
    }
  });

  // ENGINE 05 (WP-AI-01): Hybrid AI Document Restoration Diagnosis & Optional Neural Model Proxy
  app.post('/api/ai/restore', ...aiProtectionChain, createFeatureQuotaGuard('ai_ocr_cloud'), async (req, res) => {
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

      if (options.testAiHandlers?.restore) {
        const result = await options.testAiHandlers.restore({
          imageBase64,
          mimeType: cleanMime,
          localMetrics,
        });
        if (res.headersSent) return;
        return res.json(result);
      }

      // Optional Tier 1: External self-hosted neural restoration microservice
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
          console.warn('[VISCANER /api/ai/restore] External model fallback:', sanitizeLogError(extErr));
        } finally {
          clearTimeout(timeout);
        }
      }

      // Built-in Tier 2: Vision-Guided AI Document Diagnosis & Deterministic Restoration Recipe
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
      console.error('[VISCANER /api/ai/restore]', sanitizeLogError(err));
      if (res.headersSent) return;
      const mapped = mapGeminiError(err);
      return res.status(mapped.status).json({ error: mapped.message });
    }
  });

  // PRO TOOL 01: AI Document Translation (Image or Text -> Structured Translated Document)
  const ALLOWED_TRANSLATE_LANGUAGES = new Set([
    'Bahasa Indonesia',
    'English',
    'Bahasa Melayu',
    'العربية (Arabic)',
    '中文 (Mandarin)',
    '日本語 (Japanese)',
    '한국어 (Korean)',
    'Français (French)',
    'Deutsch (German)',
    'Español (Spanish)',
  ]);

  app.post('/api/translate-document', ...aiProtectionChain, createFeatureQuotaGuard('ai_translate'), async (req, res) => {
    try {
      const { imageBase64, mimeType, text, targetLanguage } = req.body as {
        imageBase64?: unknown;
        mimeType?: unknown;
        text?: unknown;
        targetLanguage?: unknown;
      };

      const cleanLang =
        typeof targetLanguage === 'string' && ALLOWED_TRANSLATE_LANGUAGES.has(targetLanguage.trim())
          ? targetLanguage.trim()
          : 'Bahasa Indonesia';

      const hasImage = typeof imageBase64 === 'string' && imageBase64.trim().length > 0;
      const hasText = typeof text === 'string' && text.trim().length > 0;

      if (!hasImage && !hasText) {
        return res
          .status(400)
          .json({ error: 'Sertakan gambar dokumen atau teks untuk diterjemahkan.' });
      }
      if (hasImage && (imageBase64 as string).length > MAX_BASE64_LENGTH) {
        return res.status(413).json({ error: 'Ukuran gambar terlalu besar untuk diterjemahkan.' });
      }
      if (hasText && (text as string).length > MAX_TEXT_LENGTH) {
        return res.status(413).json({ error: 'Teks terlalu panjang untuk diterjemahkan sekaligus.' });
      }

      const safeMime =
        typeof mimeType === 'string' && ALLOWED_MIME_TYPES.has(mimeType.toLowerCase())
          ? mimeType.toLowerCase() === 'image/jpg'
            ? 'image/jpeg'
            : mimeType.toLowerCase()
          : 'image/jpeg';

      if (options.testAiHandlers?.translate) {
        const stub = await options.testAiHandlers.translate({
          imageBase64: hasImage ? imageBase64 : undefined,
          mimeType: safeMime,
          text: hasText ? text : undefined,
          targetLanguage: cleanLang,
        });
        if (res.headersSent) return;
        return res.json(stub);
      }

      const ai = getGeminiClient();
      const prompt = [
        `Terjemahkan dokumen berikut ke dalam bahasa: ${cleanLang}.`,
        'ATURAN WAJIB:',
        '1. Pertahankan struktur asli dokumen (judul, subjudul, poin bernomor, tabel Markdown, dan paragraf).',
        '2. Jaga angka, tanggal, nominal uang, kode nomor surat, dan nama entitas/perusahaan tetap akurat.',
        '3. Jangan mengarang isi yang tidak ada pada dokumen sumber.',
        'Kembalikan JSON dengan sourceLanguage, targetLanguage, originalText, dan translatedText.',
      ].join('\n');

      const parts: Array<{ inlineData: { mimeType: string; data: string } } | { text: string }> =
        [];
      if (hasImage) {
        parts.push({ inlineData: { mimeType: safeMime, data: (imageBase64 as string).trim() } });
      }
      parts.push({
        text: hasText ? `${prompt}\n\nTEKS SUMBER:\n${(text as string).trim()}` : prompt,
      });

      const response = await ai.models.generateContent({
        model: OCR_MODEL,
        contents: [{ role: 'user', parts }],
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              sourceLanguage: { type: Type.STRING },
              targetLanguage: { type: Type.STRING },
              originalText: { type: Type.STRING },
              translatedText: { type: Type.STRING },
            },
            required: ['sourceLanguage', 'targetLanguage', 'originalText', 'translatedText'],
          },
        },
      });

      if (res.headersSent) return;
      const rawJson = (response.text ?? '').trim();
      if (!rawJson) {
        return res.status(502).json({ error: 'Respons terjemahan kosong dari layanan AI.' });
      }
      const parsed = parseModelJson<{
        sourceLanguage?: string;
        targetLanguage?: string;
        originalText?: string;
        translatedText?: string;
      }>(rawJson);

      return res.json({
        sourceLanguage: parsed.sourceLanguage?.trim() || 'Terdeteksi Otomatis',
        targetLanguage: parsed.targetLanguage?.trim() || cleanLang,
        originalText: parsed.originalText?.trim() || (hasText ? (text as string).trim() : ''),
        translatedText: parsed.translatedText?.trim() || '',
      });
    } catch (err) {
      console.error('[VISCANER /api/translate-document]', sanitizeLogError(err));
      if (res.headersSent) return;
      const mapped = mapGeminiError(err);
      return res.status(mapped.status).json({ error: mapped.message });
    }
  });

  // PRO TOOL 02: AI Table Extraction for Scan-to-Excel (.xlsx / .csv)
  app.post('/api/extract-table', ...aiProtectionChain, createFeatureQuotaGuard('scan_to_excel'), async (req, res) => {
    try {
      const { imageBase64, mimeType } = req.body as {
        imageBase64?: unknown;
        mimeType?: unknown;
      };

      if (typeof imageBase64 !== 'string' || !imageBase64.trim()) {
        return res.status(400).json({ error: 'Data gambar tabel base64 wajib diisi.' });
      }
      if (imageBase64.length > MAX_BASE64_LENGTH) {
        return res.status(413).json({ error: 'Ukuran gambar terlalu besar untuk ekstraksi tabel.' });
      }

      const safeMime =
        typeof mimeType === 'string' && ALLOWED_MIME_TYPES.has(mimeType.toLowerCase())
          ? mimeType.toLowerCase() === 'image/jpg'
            ? 'image/jpeg'
            : mimeType.toLowerCase()
          : 'image/jpeg';

      if (options.testAiHandlers?.extractTable) {
        const stub = await options.testAiHandlers.extractTable({
          imageBase64,
          mimeType: safeMime,
        });
        if (res.headersSent) return;
        return res.json(stub);
      }

      const ai = getGeminiClient();
      const response = await ai.models.generateContent({
        model: OCR_MODEL,
        contents: [
          {
            role: 'user',
            parts: [
              { inlineData: { mimeType: safeMime, data: imageBase64.trim() } },
              {
                text: [
                  'Ekstrak seluruh data tabel, struk belanja, faktur, daftar hadir, atau rekap angka dari gambar ini menjadi format tabel spreadsheet terstruktur.',
                  'ATURAN WAJIB:',
                  '1. Buat judul sheet singkat (maks 28 karakter) pada sheetName.',
                  '2. Tentukan nama kolom yang akurat pada headers (minimal 2 kolom).',
                  '3. Isi rows sebagai array 2 dimensi dengan jumlah kolom konsisten mengikuti headers; gunakan string kosong "" jika sel kosong.',
                  '4. Pertahankan angka, kode barang, tanggal, dan nominal persis seperti tertulis di gambar (jangan mengarang baris baru).',
                  '5. Jika dokumen berbentuk daftar item/key-value tanpa garis tabel, susun rapi menjadi kolom ["Item / Keterangan", "Nilai / Jumlah"].',
                ].join('\n'),
              },
            ],
          },
        ],
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              sheetName: { type: Type.STRING },
              headers: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
              },
              rows: {
                type: Type.ARRAY,
                items: {
                  type: Type.ARRAY,
                  items: { type: Type.STRING },
                },
              },
              notes: { type: Type.STRING },
            },
            required: ['sheetName', 'headers', 'rows', 'notes'],
          },
        },
      });

      if (res.headersSent) return;
      const rawJson = (response.text ?? '').trim();
      if (!rawJson) {
        return res.status(502).json({ error: 'Respons ekstraksi tabel kosong dari layanan AI.' });
      }
      const parsed = parseModelJson<{
        sheetName?: string;
        headers?: unknown;
        rows?: unknown;
        notes?: string;
      }>(rawJson);

      const headers = Array.isArray(parsed.headers)
        ? parsed.headers.map((h) => String(h ?? '').trim()).filter(Boolean)
        : ['Kolom 1', 'Kolom 2'];
      const colCount = Math.max(1, headers.length);
      const rows = Array.isArray(parsed.rows)
        ? parsed.rows
            .filter((r): r is unknown[] => Array.isArray(r))
            .slice(0, 500)
            .map((r) => Array.from({ length: colCount }, (_, idx) => String(r[idx] ?? '').trim()))
        : [];

      return res.json({
        sheetName: parsed.sheetName?.trim().slice(0, 31) || 'Tabel VISCANER',
        headers: headers.length > 0 ? headers : ['Kolom 1', 'Kolom 2'],
        rows,
        notes: parsed.notes?.trim().slice(0, 300) || '',
      });
    } catch (err) {
      console.error('[VISCANER /api/extract-table]', sanitizeLogError(err));
      if (res.headersSent) return;
      const mapped = mapGeminiError(err);
      return res.status(mapped.status).json({ error: mapped.message });
    }
  });

  // =========================================================================
  // WP-08 MONETIZATION: GOOGLE PLAY BILLING VERIFICATION & ENTITLEMENT API
  // =========================================================================

  const rankEntitlementStatus = (
    status: EntitlementStatus,
    expiryTimeMillis: number | null,
    nowMs: number
  ): number => {
    if (status === 'PRO_ACTIVE' && isProEntitlementActive(status, expiryTimeMillis, nowMs)) return 6;
    if (status === 'PRO_IN_GRACE_PERIOD' && isProEntitlementActive(status, expiryTimeMillis, nowMs)) return 5;
    if (status === 'PRO_CANCELLED' && isProEntitlementActive(status, expiryTimeMillis, nowMs)) return 4;
    if (status === 'PRO_ON_HOLD') return 3;
    if (status === 'PRO_EXPIRED') return 2;
    return 1;
  };

  // Verify a single Google Play subscription purchase token and return authoritative entitlement
  app.post('/api/billing/verify', billingRateLimiter, async (req, res) => {
    try {
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
        packageName?: unknown;
        productId?: unknown;
        basePlanId?: unknown;
        purchaseToken?: unknown;
      };

      const packageName = typeof body.packageName === 'string' ? body.packageName.trim() : '';
      const productId = typeof body.productId === 'string' ? body.productId.trim() : '';
      const basePlanId = typeof body.basePlanId === 'string' ? body.basePlanId.trim() : undefined;
      const purchaseToken = typeof body.purchaseToken === 'string' ? body.purchaseToken.trim() : '';

      const subjectKey = extractSubjectKey(req);
      const nowMs = billingNowFn();

      const verified = await billingVerifier.verifyAndAcknowledge({
        packageName,
        productId,
        basePlanId,
        purchaseToken,
      });

      if (verified.pending || verified.code === 'PENDING_PAYMENT') {
        const snapshot = await entitlementStore.buildEntitlementSnapshotAsync({
          record: null,
          subjectKey,
          notice: verified.message,
          nowMs,
        });
        return res.status(202).json({
          verified: false,
          pending: true,
          code: verified.code,
          message: verified.message,
          entitlement: snapshot,
        });
      }

      if (!verified.valid) {
        const httpStatus =
          verified.code === 'NOT_CONFIGURED' || verified.code === 'UPSTREAM_ERROR' ? 503 : 400;
        const snapshot = await entitlementStore.buildEntitlementSnapshotAsync({
          record: null,
          subjectKey,
          notice: verified.message,
          nowMs,
        });
        return res.status(httpStatus).json({
          verified: false,
          code: verified.code,
          error: verified.message,
          entitlement: snapshot,
        });
      }

      const stored = await entitlementStore.upsertVerifiedEntitlementAsync({
        purchaseToken,
        packageName: verified.packageName,
        productId: verified.productId || SUBSCRIPTION_CONFIG.productId,
        basePlanId: verified.basePlanId || SUBSCRIPTION_CONFIG.basePlans.monthly,
        status: verified.status,
        expiryTimeMillis: verified.expiryTimeMillis,
        autoRenewing: verified.autoRenewing,
        acknowledged: verified.acknowledged,
        latestOrderId: verified.latestOrderId,
        nowMs,
      });

      const snapshot = await entitlementStore.buildEntitlementSnapshotAsync({
        record: stored.record,
        subjectKey,
        entitlementToken: stored.entitlementToken,
        notice: verified.message,
        nowMs,
      });

      return res.json({
        verified: true,
        idempotentReplay: stored.isDuplicateSubmission,
        code: verified.code,
        message: verified.message,
        entitlement: snapshot,
      });
    } catch (err) {
      logStructured('ERROR', 'billing_verify_failed', { error: sanitizeLogError(err) });
      if (res.headersSent) return;
      return res.status(500).json({
        verified: false,
        code: 'INTERNAL_ERROR',
        error: 'Gagal memverifikasi langganan saat ini. Coba lagi sebentar.',
      });
    }
  });

  // Restore purchases from Google Play Billing queryPurchasesAsync results
  app.post('/api/billing/restore', billingRateLimiter, async (req, res) => {
    try {
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
        purchases?: unknown;
      };
      const subjectKey = extractSubjectKey(req);
      const nowMs = billingNowFn();

      if (!Array.isArray(body.purchases)) {
        return res.status(400).json({
          restored: false,
          code: 'INVALID_INPUT',
          error: 'Daftar pembelian Google Play wajib berbentuk array.',
        });
      }

      const candidates = body.purchases.slice(0, 10);
      if (candidates.length === 0) {
        const snapshot = await entitlementStore.buildEntitlementSnapshotAsync({
          record: null,
          subjectKey,
          notice: 'Tidak ditemukan langganan VISCANER Pro aktif pada akun Google Play ini.',
          nowMs,
        });
        return res.json({
          restored: false,
          code: 'NO_ACTIVE_SUBSCRIPTION',
          message: 'Tidak ditemukan langganan VISCANER Pro aktif pada akun Google Play ini.',
          entitlement: snapshot,
        });
      }

      let bestRecord: StoredEntitlementRecord | null = null;
      let bestToken: string | undefined;
      let bestRank = 0;
      let bestMessage = 'Tidak ditemukan langganan VISCANER Pro aktif pada akun Google Play ini.';
      let serviceUnavailable = false;

      for (const rawItem of candidates) {
        if (!rawItem || typeof rawItem !== 'object') continue;
        const item = rawItem as {
          packageName?: unknown;
          productId?: unknown;
          basePlanId?: unknown;
          purchaseToken?: unknown;
        };
        const resVerify = await billingVerifier.verifyAndAcknowledge({
          packageName: typeof item.packageName === 'string' ? item.packageName.trim() : '',
          productId: typeof item.productId === 'string' ? item.productId.trim() : '',
          basePlanId: typeof item.basePlanId === 'string' ? item.basePlanId.trim() : undefined,
          purchaseToken: typeof item.purchaseToken === 'string' ? item.purchaseToken.trim() : '',
        });

        if (resVerify.code === 'NOT_CONFIGURED' || resVerify.code === 'UPSTREAM_ERROR') {
          serviceUnavailable = true;
          bestMessage = resVerify.message;
          continue;
        }
        if (!resVerify.valid) {
          continue;
        }

        const stored = await entitlementStore.upsertVerifiedEntitlementAsync({
          purchaseToken: typeof item.purchaseToken === 'string' ? item.purchaseToken.trim() : '',
          packageName: resVerify.packageName,
          productId: resVerify.productId || SUBSCRIPTION_CONFIG.productId,
          basePlanId: resVerify.basePlanId || SUBSCRIPTION_CONFIG.basePlans.monthly,
          status: resVerify.status,
          expiryTimeMillis: resVerify.expiryTimeMillis,
          autoRenewing: resVerify.autoRenewing,
          acknowledged: resVerify.acknowledged,
          latestOrderId: resVerify.latestOrderId,
          nowMs,
        });

        const rank = rankEntitlementStatus(stored.record.status, stored.record.expiryTimeMillis, nowMs);
        if (rank > bestRank) {
          bestRank = rank;
          bestRecord = stored.record;
          bestToken = stored.entitlementToken;
          bestMessage = resVerify.message;
        }
      }

      if (!bestRecord && serviceUnavailable) {
        return res.status(503).json({
          restored: false,
          code: 'BILLING_VERIFICATION_UNAVAILABLE',
          error: bestMessage,
        });
      }

      const snapshot = await entitlementStore.buildEntitlementSnapshotAsync({
        record: bestRecord,
        subjectKey,
        entitlementToken: bestToken,
        notice: bestMessage,
        nowMs,
      });

      return res.json({
        restored: snapshot.isProActive,
        code: snapshot.isProActive ? 'RESTORED' : 'NO_ACTIVE_SUBSCRIPTION',
        message: bestMessage,
        entitlement: snapshot,
      });
    } catch (err) {
      logStructured('ERROR', 'billing_restore_failed', { error: sanitizeLogError(err) });
      if (res.headersSent) return;
      return res.status(500).json({
        restored: false,
        code: 'INTERNAL_ERROR',
        error: 'Gagal memulihkan langganan saat ini.',
      });
    }
  });

  // Authoritative server entitlement & Free quota snapshot (never trusts client isPro)
  app.get('/api/billing/status', billingRateLimiter, async (req, res) => {
    try {
      const subjectKey = extractSubjectKey(req);
      const nowMs = billingNowFn();
      const entitlementToken = extractEntitlementTokenHeader(req);
      const record = await entitlementStore.getRecordBySignedTokenAsync(entitlementToken, nowMs);
      const snapshot = await entitlementStore.buildEntitlementSnapshotAsync({
        record,
        subjectKey,
        entitlementToken: record ? entitlementToken : undefined,
        nowMs,
      });
      return res.json({
        ok: true,
        billingConfigured: billingVerifier.isConfigured(),
        storageBackend: storageResolution.mode,
        entitlement: snapshot,
      });
    } catch (err) {
      logStructured('ERROR', 'billing_status_failed', { error: sanitizeLogError(err) });
      if (res.headersSent) return;
      return res.status(500).json({
        ok: false,
        code: 'INTERNAL_ERROR',
        error: 'Gagal membaca status langganan saat ini.',
      });
    }
  });

  // Server-enforced Free quota consumption (client-initiated refunds are permanently disabled)
  app.post('/api/billing/quota/consume', billingRateLimiter, async (req, res) => {
    try {
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
        feature?: unknown;
        action?: unknown;
      };
      if (!isValidFeatureKey(body.feature)) {
        return res.status(400).json({
          allowed: false,
          code: 'INVALID_FEATURE',
          error: 'Fitur yang diminta tidak dikenali.',
        });
      }

      if (body.action === 'refund') {
        return res.status(403).json({
          allowed: false,
          refunded: false,
          code: 'CLIENT_REFUND_DISABLED',
          error:
            'Pengembalian kuota hanya dikelola otomatis oleh server saat terjadi kegagalan sistem.',
        });
      }

      const subjectKey = extractSubjectKey(req);
      const ipLimitKey = extractIpLimitKey(req);
      const nowMs = billingNowFn();
      const entitlementToken = extractEntitlementTokenHeader(req);
      const record = await entitlementStore.getRecordBySignedTokenAsync(entitlementToken, nowMs);
      const isPro = record ? isProEntitlementActive(record.status, record.expiryTimeMillis, nowMs) : false;

      const baseLimit = FEATURE_ACCESS_CONFIG[body.feature].freeDailyLimit;
      const result = await entitlementStore.consumeFeatureQuotaAsync({
        subjectKey,
        feature: body.feature,
        isProActive: isPro,
        ipLimitKey,
        ipDailyLimit: baseLimit * 10,
        nowMs,
      });
      const snapshot = await entitlementStore.buildEntitlementSnapshotAsync({
        record,
        subjectKey,
        entitlementToken: record ? entitlementToken : undefined,
        nowMs,
      });

      if (!result.allowed) {
        return res.status(429).json({
          allowed: false,
          code: result.reason,
          error: result.message,
          quota: result.quota,
          entitlement: snapshot,
        });
      }

      return res.json({
        allowed: true,
        quota: result.quota,
        entitlement: snapshot,
      });
    } catch (err) {
      logStructured('ERROR', 'billing_quota_consume_failed', { error: sanitizeLogError(err) });
      if (res.headersSent) return;
      return res.status(503).json({
        allowed: false,
        code: 'QUOTA_STORAGE_UNAVAILABLE',
        error: 'Layanan kuota sedang tidak tersedia. Coba lagi sebentar.',
      });
    }
  });

  // Google AdMob Server-Side Verification (SSV) signed callback endpoint
  // Configure this exact HTTPS URL in AdMob Console -> Rewarded Ad Unit -> Server-side verification:
  // https://<your-cloud-run-host>/api/billing/admob-ssv
  app.get('/api/billing/admob-ssv', rtdnRateLimiter, async (req, res) => {
    try {
      const verification = await adMobSsvVerifier.verifyCallbackUrl(req.originalUrl);
      if (!verification.valid || !verification.transactionId || !verification.customData) {
        logStructured('WARNING', 'admob_ssv_rejected', {
          code: verification.code || 'INVALID_SIGNATURE',
        });
        return res.status(400).json({
          ok: false,
          verified: false,
          code: verification.code || 'INVALID_SIGNATURE',
          error: verification.error || 'Verifikasi AdMob SSV gagal.',
        });
      }

      const rawUserId = verification.userId || verification.customData.subjectKey || '';
      if (!rawUserId) {
        return res.status(400).json({
          ok: false,
          verified: false,
          code: 'MISSING_USER_ID',
          error: 'Parameter user_id AdMob SSV wajib diisi.',
        });
      }

      const subjectKey = resolveSubjectKeyFromInstallId(rawUserId);
      const nowMs = billingNowFn();
      const result = await entitlementStore.grantVerifiedRewardCreditAsync({
        subjectKey,
        feature: verification.customData.feature,
        rewardNonce: verification.transactionId,
        rewardVerified: true,
        ssvVerified: true,
        clientNonce: verification.customData.nonce,
        nowMs,
      });

      return res.status(200).json({
        ok: true,
        verified: true,
        granted: result.granted,
        code: result.reason,
      });
    } catch (err) {
      logStructured('ERROR', 'admob_ssv_failed', { error: sanitizeLogError(err) });
      if (res.headersSent) return;
      return res.status(503).json({
        ok: false,
        verified: false,
        code: 'REWARD_STORAGE_UNAVAILABLE',
        error: 'Gagal memproses callback AdMob SSV.',
      });
    }
  });

  // Voluntary Rewarded Ad credit confirmation endpoint:
  // In strict SSV mode (default & enforced in production), NEVER trusts client-asserted rewardVerified=true;
  // only confirms credits already cryptographically verified via GET /api/billing/admob-ssv.
  app.post('/api/billing/reward', billingRateLimiter, async (req, res) => {
    try {
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
        feature?: unknown;
        rewardNonce?: unknown;
        rewardVerified?: unknown;
      };

      if (!isValidFeatureKey(body.feature)) {
        return res.status(400).json({
          granted: false,
          code: 'INVALID_FEATURE',
          error: 'Fitur reward tidak valid.',
        });
      }

      const rewardNonce = typeof body.rewardNonce === 'string' ? body.rewardNonce.trim() : '';
      const subjectKey = extractSubjectKey(req);
      const ipLimitKey = extractIpLimitKey(req);
      const nowMs = billingNowFn();
      const entitlementToken = extractEntitlementTokenHeader(req);
      const record = await entitlementStore.getRecordBySignedTokenAsync(entitlementToken, nowMs);

      if (adMobSsvPolicy === 'strict') {
        if (!rewardNonce) {
          const snapshot = await entitlementStore.buildEntitlementSnapshotAsync({
            record,
            subjectKey,
            entitlementToken: record ? entitlementToken : undefined,
            nowMs,
          });
          return res.status(403).json({
            granted: false,
            code: 'REWARD_SSV_REQUIRED',
            error: 'Hadiah iklan wajib terverifikasi oleh Google AdMob Server-Side Verification.',
            quota: snapshot.quotas[body.feature],
            entitlement: snapshot,
          });
        }

        const verifiedBySsv = await entitlementStore.isSsvRewardVerifiedAsync({
          subjectKey,
          feature: body.feature,
          rewardNonce,
          nowMs,
        });
        const snapshot = await entitlementStore.buildEntitlementSnapshotAsync({
          record,
          subjectKey,
          entitlementToken: record ? entitlementToken : undefined,
          nowMs,
        });

        if (!verifiedBySsv) {
          return res.status(403).json({
            granted: false,
            code: 'REWARD_SSV_REQUIRED',
            error:
              'Verifikasi server Google AdMob (SSV) untuk iklan ini belum diterima atau tidak valid.',
            quota: snapshot.quotas[body.feature],
            entitlement: snapshot,
          });
        }

        return res.json({
          granted: true,
          verifiedBySsv: true,
          message: `Kuota tambahan untuk ${FEATURE_ACCESS_CONFIG[body.feature].label} telah terverifikasi.`,
          quota: snapshot.quotas[body.feature],
          entitlement: snapshot,
        });
      }

      const rewardVerified = body.rewardVerified === true;
      const result = await entitlementStore.grantVerifiedRewardCreditAsync({
        subjectKey,
        feature: body.feature,
        rewardNonce,
        rewardVerified,
        ipLimitKey,
        nowMs,
      });

      const snapshot = await entitlementStore.buildEntitlementSnapshotAsync({
        record,
        subjectKey,
        entitlementToken: record ? entitlementToken : undefined,
        nowMs,
      });

      if (!result.granted) {
        return res.status(400).json({
          granted: false,
          code: result.reason,
          error: result.message,
          quota: result.quota,
          entitlement: snapshot,
        });
      }

      return res.json({
        granted: true,
        message: result.message,
        quota: result.quota,
        entitlement: snapshot,
      });
    } catch (err) {
      logStructured('ERROR', 'billing_reward_failed', { error: sanitizeLogError(err) });
      if (res.headersSent) return;
      return res.status(503).json({
        granted: false,
        code: 'REWARD_STORAGE_UNAVAILABLE',
        error: 'Layanan pencatatan hadiah iklan sedang tidak tersedia.',
      });
    }
  });

  // Google Play Real-Time Developer Notifications (RTDN) Pub/Sub Push Webhook
  // Primary production auth: Google Cloud Pub/Sub Push OIDC RS256 JWT
  // (PLAY_RTDN_OIDC_AUDIENCE + PLAY_RTDN_OIDC_SERVICE_ACCOUNT_EMAIL).
  // Optional dev/relay fallback: PLAY_RTDN_VERIFICATION_TOKEN (disabled in prod unless PLAY_RTDN_ALLOW_SHARED_TOKEN=true).
  app.post('/api/billing/rtdn', rtdnRateLimiter, async (req, res) => {
    try {
      const authResult = await rtdnAuthenticator.verifyRequestHeaders({
        authorization: req.headers.authorization,
        'x-viscaner-rtdn-token': req.headers['x-viscaner-rtdn-token'],
      });
      if (!authResult.authenticated) {
        const statusCode =
          authResult.code === 'RTDN_NOT_CONFIGURED' ||
          authResult.code === 'RTDN_OIDC_JWKS_UNAVAILABLE'
            ? 503
            : 401;
        return res.status(statusCode).json({
          ok: false,
          code: authResult.code || 'RTDN_UNAUTHORIZED',
          error: authResult.error || 'Token autentikasi webhook RTDN tidak valid.',
        });
      }

      const pubsubMessage = (
        req.body as {
          message?: {
            data?: unknown;
            messageId?: unknown;
            message_id?: unknown;
            publishTime?: unknown;
          };
        }
      )?.message;
      const encodedData = typeof pubsubMessage?.data === 'string' ? pubsubMessage.data : '';
      if (!encodedData) {
        return res.status(400).json({ ok: false, code: 'INVALID_RTDN_PAYLOAD' });
      }

      const messageId =
        typeof pubsubMessage?.messageId === 'string' && pubsubMessage.messageId.trim()
          ? pubsubMessage.messageId.trim()
          : typeof pubsubMessage?.message_id === 'string' && pubsubMessage.message_id.trim()
            ? pubsubMessage.message_id.trim()
            : '';

      const nowMs = billingNowFn();
      if (messageId) {
        const alreadyProcessed = await entitlementStore.isRtdnMessageProcessedAsync(
          messageId,
          nowMs
        );
        if (alreadyProcessed) {
          return res.status(200).json({
            ok: true,
            handled: 'duplicate_ignored',
            authMethod: authResult.method,
          });
        }
      }

      let notification: {
        packageName?: string;
        eventTimeMillis?: string | number;
        subscriptionNotification?: {
          notificationType?: number;
          purchaseToken?: string;
          subscriptionId?: string;
        };
        testNotification?: Record<string, unknown>;
      };
      try {
        const decodedJson = Buffer.from(encodedData, 'base64').toString('utf8');
        notification = JSON.parse(decodedJson);
      } catch {
        return res.status(400).json({ ok: false, code: 'INVALID_RTDN_PAYLOAD' });
      }

      if (notification.testNotification) {
        return res.status(200).json({
          ok: true,
          handled: 'test_notification',
          authMethod: authResult.method,
        });
      }

      const subNotif = notification.subscriptionNotification;
      if (!subNotif?.purchaseToken || !notification.packageName) {
        return res.status(200).json({
          ok: true,
          handled: 'ignored_non_subscription',
          authMethod: authResult.method,
        });
      }

      const parsedEventTime = Number(notification.eventTimeMillis);
      const eventTimeMillis =
        Number.isFinite(parsedEventTime) && parsedEventTime > 0 ? Math.floor(parsedEventTime) : null;

      const verified = await billingVerifier.verifyAndAcknowledge({
        packageName: notification.packageName,
        productId: subNotif.subscriptionId || SUBSCRIPTION_CONFIG.productId,
        purchaseToken: subNotif.purchaseToken,
      });

      // Google Play RTDN notificationType 12 = SUBSCRIPTION_REVOKED (immediate refund/revocation)
      const isImmediateRevoke = subNotif.notificationType === 12;

      if (verified.valid) {
        const effectiveStatus: EntitlementStatus = isImmediateRevoke
          ? 'PRO_EXPIRED'
          : verified.status;
        const effectiveExpiry = isImmediateRevoke
          ? Math.min(verified.expiryTimeMillis ?? nowMs, nowMs)
          : verified.expiryTimeMillis;

        const applied = await entitlementStore.applyRtdnEntitlementUpdateAsync({
          purchaseToken: subNotif.purchaseToken,
          packageName: verified.packageName,
          productId: verified.productId || SUBSCRIPTION_CONFIG.productId,
          basePlanId: verified.basePlanId || SUBSCRIPTION_CONFIG.basePlans.monthly,
          status: effectiveStatus,
          expiryTimeMillis: effectiveExpiry,
          autoRenewing: isImmediateRevoke ? false : verified.autoRenewing,
          acknowledged: verified.acknowledged,
          latestOrderId: verified.latestOrderId,
          nowMs,
          messageId: messageId || undefined,
          eventTimeMillis,
          notificationType:
            typeof subNotif.notificationType === 'number' ? subNotif.notificationType : null,
        });

        if (!applied.applied) {
          return res.status(200).json({
            ok: true,
            handled:
              applied.reason === 'duplicate_message'
                ? 'duplicate_ignored'
                : 'stale_out_of_order_ignored',
            status: applied.record?.status ?? effectiveStatus,
            authMethod: authResult.method,
          });
        }

        return res.status(200).json({
          ok: true,
          handled: isImmediateRevoke ? 'subscription_revoked' : 'subscription_synced',
          status: effectiveStatus,
          authMethod: authResult.method,
        });
      }

      return res.status(200).json({
        ok: true,
        handled: 'subscription_unverified',
        code: verified.code,
        status: verified.status,
        authMethod: authResult.method,
      });
    } catch (err) {
      logStructured('ERROR', 'billing_rtdn_failed', { error: sanitizeLogError(err) });
      if (res.headersSent) return;
      return res.status(500).json({ ok: false, code: 'RTDN_PROCESSING_ERROR' });
    }
  });

  // Final Express error handler: never expose raw stack traces or sensitive secrets
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    logStructured('ERROR', 'unhandled_api_error', { error: sanitizeLogError(err) });
    if (res.headersSent) return;
    return res.status(500).json({
      error: 'Terjadi kesalahan internal pada server VISCANER.',
      code: 'INTERNAL_SERVER_ERROR',
    });
  });

  return {
    app,
    quotaStore,
    entitlementStore,
    storageMode: storageResolution.mode,
    setShuttingDown,
  };
}

async function startServer() {
  const { app, entitlementStore, storageMode, setShuttingDown } = createVisCanerApp();

  if (process.env.K_SERVICE) {
    if (storageMode !== 'firestore') {
      logStructured('WARNING', 'cloudrun_ephemeral_storage_warning', {
        message:
          'Cloud Run terdeteksi tetapi storage masih mode file lokal. Aktifkan STORAGE_BACKEND=firestore dan FIRESTORE_PROJECT_ID agar entitlement & kuota permanen antar-instance.',
      });
    }
    if (!entitlementStore.isSigningSecretConfigured()) {
      logStructured('WARNING', 'cloudrun_ephemeral_signing_secret_warning', {
        message:
          'ENTITLEMENT_SIGNING_SECRET belum dikonfigurasi di Secret Manager. Token sesi tidak akan konsisten antar-instance Cloud Run.',
      });
    }
  }

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = resolveProductionDistDir(__dirname);
    const indexHtmlPath = path.join(distDir, 'index.html');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
    }
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/') || req.path === '/health') {
        return next();
      }
      if (!fs.existsSync(indexHtmlPath)) {
        return res.status(404).json({
          error: 'Frontend static bundle tidak tersedia pada instance ini.',
          code: 'NOT_FOUND',
        });
      }
      return res.sendFile(indexHtmlPath);
    });
  }

  const httpServer = app.listen(PORT, '0.0.0.0', () => {
    logStructured('INFO', 'server_started', {
      port: PORT,
      host: '0.0.0.0',
      nodeEnv: process.env.NODE_ENV || 'development',
      storageBackend: storageMode,
      cloudRunService: process.env.K_SERVICE || null,
    });
  });

  // Align keep-alive timeouts above Google Cloud Load Balancer's 60s idle timeout
  httpServer.keepAliveTimeout = 65_000;
  httpServer.headersTimeout = 66_000;

  let shutdownStarted = false;
  const handleShutdownSignal = (signal: string) => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    setShuttingDown(true);
    logStructured('INFO', 'graceful_shutdown_started', { signal });

    const forceTimer = setTimeout(() => {
      logStructured('WARNING', 'graceful_shutdown_forced_exit', { signal });
      process.exit(0);
    }, 8_500);
    forceTimer.unref();

    httpServer.close((err) => {
      clearTimeout(forceTimer);
      if (err) {
        logStructured('ERROR', 'graceful_shutdown_error', { error: sanitizeLogError(err) });
        process.exit(1);
      }
      logStructured('INFO', 'graceful_shutdown_completed', { signal });
      process.exit(0);
    });
  };

  process.on('SIGTERM', () => handleShutdownSignal('SIGTERM'));
  process.on('SIGINT', () => handleShutdownSignal('SIGINT'));
}

const isDirectExecution =
  !process.env.VITEST &&
  Boolean(process.argv[1]) &&
  (path.resolve(process.argv[1]) === path.resolve(__filename) ||
    path.basename(process.argv[1]) === 'server.ts' ||
    path.basename(process.argv[1]) === 'server.js' ||
    path.basename(process.argv[1]) === 'server.mjs');

if (isDirectExecution) {
  startServer().catch((err) => {
    logStructured('ERROR', 'server_boot_failed', { error: sanitizeLogError(err) });
    process.exit(1);
  });
}
