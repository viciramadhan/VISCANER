import { Capacitor, registerPlugin } from '@capacitor/core';

export interface PlayIntegrityTokenResult {
  available: boolean;
  token?: string;
  reason?: string;
}

interface PlayIntegrityPluginInterface {
  requestIntegrityToken(options: {
    requestHash: string;
    cloudProjectNumber?: string;
  }): Promise<PlayIntegrityTokenResult>;
  isAvailable(): Promise<{ available: boolean; playServicesAvailable: boolean }>;
}

const PlayIntegrityNative = registerPlugin<PlayIntegrityPluginInterface>('PlayIntegrity');

const INSTALL_ID_STORAGE_KEY = 'viscaner_install_id_v1';
const ENTITLEMENT_SESSION_TOKEN_KEY = 'viscaner_entitlement_session_v1';
let cachedEphemeralInstallId: string | null = null;

function readStoredEntitlementToken(): string | null {
  try {
    if (typeof localStorage !== 'undefined') {
      const val = localStorage.getItem(ENTITLEMENT_SESSION_TOKEN_KEY)?.trim();
      return val && val.startsWith('vsc1.') ? val : null;
    }
  } catch {
    // Ignore restricted storage contexts
  }
  return null;
}

function fallbackRandomHex(bytes: number): string {
  let out = '';
  for (let i = 0; i < bytes; i++) {
    out += Math.floor(Math.random() * 256)
      .toString(16)
      .padStart(2, '0');
  }
  return out;
}

function randomHex(bytes = 16): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      const buf = new Uint8Array(bytes);
      crypto.getRandomValues(buf);
      return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
    }
  } catch {
    // Fallback below
  }
  return fallbackRandomHex(bytes);
}

/**
 * Returns a stable anonymous installation ID for per-install daily quota tracking.
 * Does NOT use hardware identifiers or personal info.
 */
export function getOrCreateInstallId(): string {
  try {
    if (typeof localStorage !== 'undefined') {
      const existing = localStorage.getItem(INSTALL_ID_STORAGE_KEY)?.trim();
      if (existing && existing.length >= 16) {
        return existing;
      }
      const created = `vsc-${randomHex(16)}`;
      localStorage.setItem(INSTALL_ID_STORAGE_KEY, created);
      return created;
    }
  } catch {
    // Ignore restricted storage contexts
  }
  if (!cachedEphemeralInstallId) {
    cachedEphemeralInstallId = `vsc-ephemeral-${randomHex(12)}`;
  }
  return cachedEphemeralInstallId;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  const b64 = typeof btoa === 'function' ? btoa(binary) : Buffer.from(bytes).toString('base64');
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function sha256Bytes(input: string): Promise<Uint8Array | null> {
  try {
    if (typeof crypto !== 'undefined' && crypto.subtle && typeof TextEncoder !== 'undefined') {
      const encoded = new TextEncoder().encode(input);
      const digest = await crypto.subtle.digest('SHA-256', encoded);
      return new Uint8Array(digest);
    }
  } catch {
    // SubtleCrypto unavailable in insecure context
  }
  return null;
}

/**
 * Builds security headers for VISCANER AI backend calls:
 * - X-VISCANER-Install-Id (anonymous per-install quota key)
 * - X-VISCANER-Entitlement-Token (server-signed Pro session token when active)
 * - X-VISCANER-Nonce (unique per-request replay prevention nonce)
 * - X-VISCANER-Request-Hash (canonical SHA-256 binding method, path, installId, body, nonce)
 * - X-VISCANER-Integrity-Token (Android Google Play Integrity token when available)
 */
export async function buildApiSecurityHeaders(
  method: string,
  path: string,
  serializedBody: string
): Promise<Record<string, string>> {
  const installId = getOrCreateInstallId();
  const nonce = `${Date.now().toString(36)}-${randomHex(12)}`;

  const headers: Record<string, string> = {
    'X-VISCANER-Install-Id': installId,
    'X-VISCANER-Nonce': nonce,
  };

  const entitlementToken = readStoredEntitlementToken();
  if (entitlementToken) {
    headers['X-VISCANER-Entitlement-Token'] = entitlementToken;
  }

  const bodyBytes = await sha256Bytes(serializedBody);
  if (bodyBytes) {
    const bodyDigestHex = bytesToHex(bodyBytes);
    const canonical = [method.toUpperCase(), path, installId, bodyDigestHex, nonce].join('|');
    const hashBytes = await sha256Bytes(canonical);
    if (hashBytes) {
      const requestHash = bytesToBase64Url(hashBytes);
      headers['X-VISCANER-Request-Hash'] = requestHash;

      if (Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android') {
        try {
          const result = await PlayIntegrityNative.requestIntegrityToken({ requestHash });
          if (result?.available && result.token) {
            headers['X-VISCANER-Integrity-Token'] = result.token;
          }
        } catch {
          // Graceful fallback on sideload/non-Play builds
        }
      }
    }
  }

  return headers;
}
