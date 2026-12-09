import type { NextFunction, Request, Response } from 'express';
import { isPlaceholderValue } from './deployConfigValidator';

export interface CorsConfigOptions {
  appUrl?: string;
  extraOriginsRaw?: string;
  isProduction?: boolean;
}

const CAPACITOR_EXACT_ORIGINS = [
  'https://localhost',
  'capacitor://localhost',
];

const DEV_LOCALHOST_ORIGINS = [
  'http://localhost',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
];

const ALLOWED_HEADERS = [
  'Content-Type',
  'Accept',
  'X-VISCANER-Install-Id',
  'X-VISCANER-Nonce',
  'X-VISCANER-Request-Hash',
  'X-VISCANER-Integrity-Token',
  'X-VISCANER-Entitlement-Token',
].join(', ');

function normalizeExactOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('*') || isPlaceholderValue(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== 'https:' &&
      parsed.protocol !== 'http:' &&
      parsed.protocol !== 'capacitor:'
    ) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Builds an explicit, exact-match CORS origin allowlist.
 * Intentionally rejects wildcard hostnames (including *.run.app).
 * Plain HTTP localhost origins are only allowed outside production mode.
 */
export function buildAllowedOriginSet(options: CorsConfigOptions = {}): Set<string> {
  const isProd = options.isProduction ?? process.env.NODE_ENV === 'production';
  const allowed = new Set<string>(
    isProd ? CAPACITOR_EXACT_ORIGINS : [...CAPACITOR_EXACT_ORIGINS, ...DEV_LOCALHOST_ORIGINS]
  );

  const rawAppUrl = options.appUrl ?? process.env.APP_URL ?? '';
  if (rawAppUrl && rawAppUrl !== 'MY_APP_URL') {
    const normalized = normalizeExactOrigin(rawAppUrl);
    if (normalized) {
      allowed.add(normalized);
    }
  }

  const rawExtra =
    options.extraOriginsRaw ??
    [process.env.ALLOWED_CORS_ORIGINS ?? '', process.env.CORS_ALLOWED_ORIGINS ?? '']
      .filter(Boolean)
      .join(',');
  for (const part of rawExtra.split(',')) {
    const normalized = normalizeExactOrigin(part);
    if (normalized) {
      allowed.add(normalized);
    }
  }

  return allowed;
}

export function isOriginExplicitlyAllowed(origin: string | undefined, allowed: Set<string>): boolean {
  if (!origin) return false;
  return allowed.has(origin.trim());
}

/**
 * Express middleware enforcing explicit CORS allowlist on /api/*.
 * - Unknown Origin on preflight OPTIONS -> 403 without Access-Control-Allow-Origin.
 * - Unknown Origin on API requests -> 403 JSON error without Access-Control-Allow-Origin.
 * - Explicitly allowlisted Origin -> sets exact Access-Control-Allow-Origin + Vary: Origin.
 * - Requests without an Origin header (e.g. direct server/curl/native non-CORS calls) proceed normally.
 */
export function createStrictCorsMiddleware(options: CorsConfigOptions = {}) {
  const allowedOrigins = buildAllowedOriginSet(options);

  return function strictCorsMiddleware(req: Request, res: Response, next: NextFunction) {
    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';

    if (originHeader) {
      if (!isOriginExplicitlyAllowed(originHeader, allowedOrigins)) {
        res.setHeader('Vary', 'Origin');
        if (req.method === 'OPTIONS') {
          return res.status(403).end();
        }
        return res.status(403).json({
          error: 'Origin tidak diizinkan mengakses layanan API VISCANER.',
          code: 'CORS_ORIGIN_DENIED',
        });
      }

      res.setHeader('Access-Control-Allow-Origin', originHeader);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', ALLOWED_HEADERS);
      res.setHeader('Access-Control-Max-Age', '600');
    }

    if (req.method === 'OPTIONS') {
      return res.status(204).end();
    }

    return next();
  };
}
