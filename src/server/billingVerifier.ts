import crypto from 'crypto';
import {
  SUBSCRIPTION_CONFIG,
  isValidBasePlanId,
  resolveEffectiveEntitlementStatus,
  type EntitlementStatus,
  type SubscriptionBasePlanId,
} from '../types/monetization';

const ANDROID_PUBLISHER_SCOPE = 'https://www.googleapis.com/auth/androidpublisher';
const GOOGLE_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';

export interface PlaySubscriptionVerificationInput {
  packageName: string;
  productId: string;
  basePlanId?: string;
  purchaseToken: string;
}

export interface GooglePlaySubscriptionV2Payload {
  kind?: string;
  subscriptionState?:
    | 'SUBSCRIPTION_STATE_UNSPECIFIED'
    | 'SUBSCRIPTION_STATE_PENDING'
    | 'SUBSCRIPTION_STATE_ACTIVE'
    | 'SUBSCRIPTION_STATE_PAUSED'
    | 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD'
    | 'SUBSCRIPTION_STATE_ON_HOLD'
    | 'SUBSCRIPTION_STATE_CANCELED'
    | 'SUBSCRIPTION_STATE_EXPIRED'
    | 'SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED';
  acknowledgementState?:
    | 'ACKNOWLEDGEMENT_STATE_UNSPECIFIED'
    | 'ACKNOWLEDGEMENT_STATE_PENDING'
    | 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED';
  latestOrderId?: string;
  startTime?: string;
  canceledStateContext?: {
    userInitiatedCancellation?: Record<string, unknown>;
    systemInitiatedCancellation?: Record<string, unknown>;
    developerInitiatedCancellation?: Record<string, unknown>;
    replacementCancellation?: Record<string, unknown>;
  };
  lineItems?: Array<{
    productId?: string;
    expiryTime?: string;
    autoRenewingPlan?: {
      autoRenewEnabled?: boolean;
    };
    offerDetails?: {
      basePlanId?: string;
      offerId?: string;
    };
  }>;
  testPurchase?: Record<string, unknown>;
}

export interface VerifiedSubscriptionResult {
  valid: boolean;
  pending?: boolean;
  code:
    | 'VERIFIED'
    | 'PENDING_PAYMENT'
    | 'INVALID_INPUT'
    | 'PACKAGE_MISMATCH'
    | 'PRODUCT_MISMATCH'
    | 'BASE_PLAN_MISMATCH'
    | 'TOKEN_INVALID'
    | 'NOT_CONFIGURED'
    | 'UPSTREAM_ERROR';
  message: string;
  status: EntitlementStatus;
  packageName: string;
  productId: string | null;
  basePlanId: SubscriptionBasePlanId | null;
  expiryTimeMillis: number | null;
  autoRenewing: boolean;
  acknowledged: boolean;
  latestOrderId: string | null;
  isTestPurchase?: boolean;
}

export type PlaySubscriptionVerifierFn = (
  input: PlaySubscriptionVerificationInput
) => Promise<GooglePlaySubscriptionV2Payload>;

export type PlaySubscriptionAcknowledgeFn = (input: {
  packageName: string;
  productId: string;
  purchaseToken: string;
}) => Promise<boolean>;

export interface BillingVerifierOptions {
  expectedPackageName?: string;
  serviceAccountJson?: string;
  verifierFn?: PlaySubscriptionVerifierFn;
  acknowledgeFn?: PlaySubscriptionAcknowledgeFn;
  nowFn?: () => number;
}

interface ParsedServiceAccount {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

interface CachedAccessToken {
  accessToken: string;
  expiresAtMs: number;
}

const tokenCache = new Map<string, CachedAccessToken>();

export function redactBillingSecrets(raw: string): string {
  return raw
    .replace(/(purchase[_-]?token["'=:\s]+)([A-Za-z0-9._~+/=-]{8,})/gi, '$1[REDACTED_PURCHASE_TOKEN]')
    .replace(/\/tokens\/[A-Za-z0-9._~+/=-]+/gi, '/tokens/[REDACTED_PURCHASE_TOKEN]')
    .replace(/GPA\.\d{4}-\d{4}-\d{4}-\d{5,}/gi, '[REDACTED_ORDER_ID]')
    .replace(/vsc1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[REDACTED_ENTITLEMENT_TOKEN]')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]')
    .replace(/"private_key"\s*:\s*"[^"]+"/gi, '"private_key":"[REDACTED_PRIVATE_KEY]"');
}

function base64UrlEncode(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function parseServiceAccount(raw?: string): ParsedServiceAccount | null {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed.startsWith('PASTE_') || trimmed === 'MY_SERVICE_ACCOUNT_JSON') {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed) as Partial<ParsedServiceAccount>;
    if (
      typeof parsed.client_email === 'string' &&
      parsed.client_email.includes('@') &&
      typeof parsed.private_key === 'string' &&
      parsed.private_key.includes('BEGIN')
    ) {
      return {
        client_email: parsed.client_email,
        private_key: parsed.private_key.replace(/\\n/g, '\n'),
        token_uri:
          typeof parsed.token_uri === 'string' && parsed.token_uri.startsWith('https://')
            ? parsed.token_uri
            : GOOGLE_OAUTH_TOKEN_URL,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function isBillingServerConfigured(options: BillingVerifierOptions = {}): boolean {
  if (typeof options.verifierFn === 'function') return true;
  const raw = options.serviceAccountJson ?? process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON;
  return Boolean(parseServiceAccount(raw));
}

async function getGooglePublisherAccessToken(sa: ParsedServiceAccount): Promise<string> {
  const cacheKey = crypto.createHash('sha256').update(sa.client_email).digest('hex').slice(0, 16);
  const cached = tokenCache.get(cacheKey);
  const nowMs = Date.now();
  if (cached && cached.expiresAtMs - 60_000 > nowMs) {
    return cached.accessToken;
  }

  const nowSec = Math.floor(nowMs / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claimSet = base64UrlEncode(
    JSON.stringify({
      iss: sa.client_email,
      scope: ANDROID_PUBLISHER_SCOPE,
      aud: sa.token_uri || GOOGLE_OAUTH_TOKEN_URL,
      iat: nowSec,
      exp: nowSec + 3600,
    })
  );
  const unsignedJwt = `${header}.${claimSet}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(unsignedJwt);
  signer.end();
  const signature = base64UrlEncode(signer.sign(sa.private_key));
  const assertion = `${unsignedJwt}.${signature}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const resp = await fetch(sa.token_uri || GOOGLE_OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }).toString(),
      signal: controller.signal,
    });
    if (!resp.ok) {
      throw new Error(`Google OAuth token exchange gagal (${resp.status}).`);
    }
    const data = (await resp.json()) as { access_token?: string; expires_in?: number };
    if (!data.access_token) {
      throw new Error('Google OAuth tidak mengembalikan access_token.');
    }
    const expiresInMs = Math.max(300, Number(data.expires_in) || 3600) * 1000;
    tokenCache.set(cacheKey, {
      accessToken: data.access_token,
      expiresAtMs: nowMs + expiresInMs,
    });
    return data.access_token;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchSubscriptionV2FromGooglePlay(
  sa: ParsedServiceAccount,
  input: PlaySubscriptionVerificationInput
): Promise<GooglePlaySubscriptionV2Payload> {
  const accessToken = await getGooglePublisherAccessToken(sa);
  const encodedPkg = encodeURIComponent(input.packageName);
  const encodedToken = encodeURIComponent(input.purchaseToken);
  const url = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodedPkg}/purchases/subscriptionsv2/tokens/${encodedToken}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const resp = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
      signal: controller.signal,
    });

    if (resp.status === 404 || resp.status === 400 || resp.status === 410) {
      const err = new Error(`TOKEN_INVALID_${resp.status}`);
      (err as Error & { code?: string }).code = 'TOKEN_INVALID';
      throw err;
    }

    if (!resp.ok) {
      throw new Error(`Google Play Developer API error (${resp.status}).`);
    }

    return (await resp.json()) as GooglePlaySubscriptionV2Payload;
  } finally {
    clearTimeout(timer);
  }
}

async function acknowledgeSubscriptionOnGooglePlay(
  sa: ParsedServiceAccount,
  input: { packageName: string; productId: string; purchaseToken: string }
): Promise<boolean> {
  const accessToken = await getGooglePublisherAccessToken(sa);
  const encodedPkg = encodeURIComponent(input.packageName);
  const encodedProduct = encodeURIComponent(input.productId);
  const encodedToken = encodeURIComponent(input.purchaseToken);
  const url = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodedPkg}/purchases/subscriptions/${encodedProduct}/tokens/${encodedToken}:acknowledge`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
      signal: controller.signal,
    });
    return resp.ok || resp.status === 204;
  } finally {
    clearTimeout(timer);
  }
}

export function isPlausiblePurchaseToken(token: unknown): token is string {
  if (typeof token !== 'string') return false;
  const trimmed = token.trim();
  if (trimmed.length < 16 || trimmed.length > 512) return false;
  return /^[A-Za-z0-9._~+/=-]+$/.test(trimmed);
}

/**
 * Pure mapper from Google Play SubscriptionsV2 payload to VISCANER EntitlementStatus.
 */
export function mapGooglePlaySubscriptionToEntitlement(
  payload: GooglePlaySubscriptionV2Payload,
  expectedPackageName: string,
  requestedBasePlanId: string | undefined,
  nowMs: number
): VerifiedSubscriptionResult {
  const lineItems = Array.isArray(payload.lineItems) ? payload.lineItems : [];
  const matchingItem = lineItems.find(
    (item) => item?.productId === SUBSCRIPTION_CONFIG.productId
  );

  if (!matchingItem) {
    return {
      valid: false,
      code: 'PRODUCT_MISMATCH',
      message: 'Produk langganan pada bukti pembelian tidak sesuai dengan VISCANER Pro.',
      status: 'FREE',
      packageName: expectedPackageName,
      productId: lineItems[0]?.productId ?? null,
      basePlanId: null,
      expiryTimeMillis: null,
      autoRenewing: false,
      acknowledged: false,
      latestOrderId: payload.latestOrderId ?? null,
    };
  }

  const rawBasePlan = matchingItem.offerDetails?.basePlanId || requestedBasePlanId;
  if (rawBasePlan && !isValidBasePlanId(rawBasePlan)) {
    return {
      valid: false,
      code: 'BASE_PLAN_MISMATCH',
      message: 'Paket dasar langganan tidak dikenali oleh VISCANER.',
      status: 'FREE',
      packageName: expectedPackageName,
      productId: matchingItem.productId ?? SUBSCRIPTION_CONFIG.productId,
      basePlanId: null,
      expiryTimeMillis: null,
      autoRenewing: false,
      acknowledged: false,
      latestOrderId: payload.latestOrderId ?? null,
    };
  }

  const resolvedBasePlan: SubscriptionBasePlanId = isValidBasePlanId(rawBasePlan)
    ? rawBasePlan
    : SUBSCRIPTION_CONFIG.basePlans.monthly;

  const parsedExpiry = matchingItem.expiryTime ? Date.parse(matchingItem.expiryTime) : Number.NaN;
  const expiryTimeMillis = Number.isFinite(parsedExpiry) ? parsedExpiry : null;
  const autoRenewing = Boolean(matchingItem.autoRenewingPlan?.autoRenewEnabled);
  const acknowledged = payload.acknowledgementState === 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED';
  const latestOrderId = payload.latestOrderId ?? null;
  const isTestPurchase = Boolean(payload.testPurchase);

  switch (payload.subscriptionState) {
    case 'SUBSCRIPTION_STATE_PENDING':
    case 'SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED':
      return {
        valid: false,
        pending: payload.subscriptionState === 'SUBSCRIPTION_STATE_PENDING',
        code: 'PENDING_PAYMENT',
        message:
          'Pembayaran langganan masih menunggu penyelesaian di Google Play. Akses Pro aktif otomatis setelah pembayaran selesai.',
        status: 'FREE',
        packageName: expectedPackageName,
        productId: SUBSCRIPTION_CONFIG.productId,
        basePlanId: resolvedBasePlan,
        expiryTimeMillis,
        autoRenewing: false,
        acknowledged,
        latestOrderId,
        isTestPurchase,
      };

    case 'SUBSCRIPTION_STATE_ACTIVE': {
      const effectiveStatus = resolveEffectiveEntitlementStatus('PRO_ACTIVE', expiryTimeMillis, nowMs);
      return {
        valid: true,
        code: 'VERIFIED',
        message:
          effectiveStatus === 'PRO_ACTIVE'
            ? 'Langganan VISCANER Pro terverifikasi aktif.'
            : 'Masa langganan VISCANER Pro telah berakhir.',
        status: effectiveStatus,
        packageName: expectedPackageName,
        productId: SUBSCRIPTION_CONFIG.productId,
        basePlanId: resolvedBasePlan,
        expiryTimeMillis,
        autoRenewing,
        acknowledged,
        latestOrderId,
        isTestPurchase,
      };
    }

    case 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD': {
      const effectiveStatus = resolveEffectiveEntitlementStatus(
        'PRO_IN_GRACE_PERIOD',
        expiryTimeMillis,
        nowMs
      );
      return {
        valid: true,
        code: 'VERIFIED',
        message:
          effectiveStatus === 'PRO_IN_GRACE_PERIOD'
            ? 'Langganan VISCANER Pro sedang dalam masa tenggang pembayaran. Perbarui metode pembayaran di Google Play.'
            : 'Masa tenggang langganan telah berakhir.',
        status: effectiveStatus,
        packageName: expectedPackageName,
        productId: SUBSCRIPTION_CONFIG.productId,
        basePlanId: resolvedBasePlan,
        expiryTimeMillis,
        autoRenewing,
        acknowledged,
        latestOrderId,
        isTestPurchase,
      };
    }

    case 'SUBSCRIPTION_STATE_ON_HOLD':
    case 'SUBSCRIPTION_STATE_PAUSED':
      return {
        valid: true,
        code: 'VERIFIED',
        message:
          'Langganan VISCANER Pro sedang ditangguhkan (Account Hold). Perbarui metode pembayaran di Google Play untuk mengaktifkan kembali.',
        status: 'PRO_ON_HOLD',
        packageName: expectedPackageName,
        productId: SUBSCRIPTION_CONFIG.productId,
        basePlanId: resolvedBasePlan,
        expiryTimeMillis,
        autoRenewing: false,
        acknowledged,
        latestOrderId,
        isTestPurchase,
      };

    case 'SUBSCRIPTION_STATE_CANCELED': {
      const effectiveStatus = resolveEffectiveEntitlementStatus('PRO_CANCELLED', expiryTimeMillis, nowMs);
      return {
        valid: true,
        code: 'VERIFIED',
        message:
          effectiveStatus === 'PRO_CANCELLED'
            ? 'Langganan dibatalkan, tetapi akses VISCANER Pro tetap aktif hingga akhir periode tagihan.'
            : 'Langganan VISCANER Pro yang dibatalkan telah berakhir.',
        status: effectiveStatus,
        packageName: expectedPackageName,
        productId: SUBSCRIPTION_CONFIG.productId,
        basePlanId: resolvedBasePlan,
        expiryTimeMillis,
        autoRenewing: false,
        acknowledged,
        latestOrderId,
        isTestPurchase,
      };
    }

    case 'SUBSCRIPTION_STATE_EXPIRED':
      return {
        valid: true,
        code: 'VERIFIED',
        message: 'Masa langganan VISCANER Pro telah berakhir. Dokumen lama Anda tetap aman dan dapat diakses.',
        status: 'PRO_EXPIRED',
        packageName: expectedPackageName,
        productId: SUBSCRIPTION_CONFIG.productId,
        basePlanId: resolvedBasePlan,
        expiryTimeMillis,
        autoRenewing: false,
        acknowledged,
        latestOrderId,
        isTestPurchase,
      };

    default:
      return {
        valid: false,
        code: 'TOKEN_INVALID',
        message: 'Status langganan dari Google Play tidak dapat diverifikasi.',
        status: 'FREE',
        packageName: expectedPackageName,
        productId: SUBSCRIPTION_CONFIG.productId,
        basePlanId: resolvedBasePlan,
        expiryTimeMillis,
        autoRenewing: false,
        acknowledged,
        latestOrderId,
        isTestPurchase,
      };
  }
}

export class PlayBillingVerifier {
  private readonly expectedPackageName: string;
  private readonly serviceAccount: ParsedServiceAccount | null;
  private readonly verifierFn?: PlaySubscriptionVerifierFn;
  private readonly acknowledgeFn?: PlaySubscriptionAcknowledgeFn;
  private readonly nowFn: () => number;

  constructor(options: BillingVerifierOptions = {}) {
    this.expectedPackageName =
      options.expectedPackageName?.trim() ||
      process.env.GOOGLE_PLAY_PACKAGE_NAME?.trim() ||
      process.env.GOOGLE_PLAY_APPLICATION_ID?.trim() ||
      process.env.EXPECTED_ANDROID_PACKAGE_ID?.trim() ||
      SUBSCRIPTION_CONFIG.packageName;
    this.serviceAccount = parseServiceAccount(
      options.serviceAccountJson ?? process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON
    );
    this.verifierFn = options.verifierFn;
    this.acknowledgeFn = options.acknowledgeFn;
    this.nowFn = options.nowFn ?? (() => Date.now());
  }

  public isConfigured(): boolean {
    return Boolean(this.verifierFn || this.serviceAccount);
  }

  public getExpectedPackageName(): string {
    return this.expectedPackageName;
  }

  public async verifyAndAcknowledge(
    input: PlaySubscriptionVerificationInput
  ): Promise<VerifiedSubscriptionResult> {
    const cleanPackage = typeof input.packageName === 'string' ? input.packageName.trim() : '';
    const cleanProduct = typeof input.productId === 'string' ? input.productId.trim() : '';
    const cleanBasePlan = typeof input.basePlanId === 'string' ? input.basePlanId.trim() : undefined;
    const cleanToken = typeof input.purchaseToken === 'string' ? input.purchaseToken.trim() : '';

    if (!isPlausiblePurchaseToken(cleanToken)) {
      return {
        valid: false,
        code: 'INVALID_INPUT',
        message: 'Token pembelian tidak valid.',
        status: 'FREE',
        packageName: this.expectedPackageName,
        productId: null,
        basePlanId: null,
        expiryTimeMillis: null,
        autoRenewing: false,
        acknowledged: false,
        latestOrderId: null,
      };
    }

    if (cleanPackage !== this.expectedPackageName) {
      return {
        valid: false,
        code: 'PACKAGE_MISMATCH',
        message: 'Package aplikasi tidak sesuai dengan VISCANER resmi.',
        status: 'FREE',
        packageName: this.expectedPackageName,
        productId: cleanProduct || null,
        basePlanId: null,
        expiryTimeMillis: null,
        autoRenewing: false,
        acknowledged: false,
        latestOrderId: null,
      };
    }

    if (cleanProduct !== SUBSCRIPTION_CONFIG.productId) {
      return {
        valid: false,
        code: 'PRODUCT_MISMATCH',
        message: 'ID produk langganan tidak sesuai dengan VISCANER Pro.',
        status: 'FREE',
        packageName: this.expectedPackageName,
        productId: cleanProduct || null,
        basePlanId: null,
        expiryTimeMillis: null,
        autoRenewing: false,
        acknowledged: false,
        latestOrderId: null,
      };
    }

    if (cleanBasePlan && !isValidBasePlanId(cleanBasePlan)) {
      return {
        valid: false,
        code: 'BASE_PLAN_MISMATCH',
        message: 'Paket dasar langganan tidak valid (harus monthly atau yearly).',
        status: 'FREE',
        packageName: this.expectedPackageName,
        productId: cleanProduct,
        basePlanId: null,
        expiryTimeMillis: null,
        autoRenewing: false,
        acknowledged: false,
        latestOrderId: null,
      };
    }

    if (!this.isConfigured()) {
      return {
        valid: false,
        code: 'NOT_CONFIGURED',
        message:
          'Verifikasi langganan Google Play belum dikonfigurasi pada server (GOOGLE_PLAY_SERVICE_ACCOUNT_JSON belum tersedia).',
        status: 'FREE',
        packageName: this.expectedPackageName,
        productId: cleanProduct,
        basePlanId: cleanBasePlan && isValidBasePlanId(cleanBasePlan) ? cleanBasePlan : null,
        expiryTimeMillis: null,
        autoRenewing: false,
        acknowledged: false,
        latestOrderId: null,
      };
    }

    try {
      const payload = this.verifierFn
        ? await this.verifierFn({
            packageName: cleanPackage,
            productId: cleanProduct,
            basePlanId: cleanBasePlan,
            purchaseToken: cleanToken,
          })
        : await fetchSubscriptionV2FromGooglePlay(this.serviceAccount!, {
            packageName: cleanPackage,
            productId: cleanProduct,
            basePlanId: cleanBasePlan,
            purchaseToken: cleanToken,
          });

      const mapped = mapGooglePlaySubscriptionToEntitlement(
        payload,
        this.expectedPackageName,
        cleanBasePlan,
        this.nowFn()
      );

      // Acknowledge ONLY after Google Play verification confirms a valid paid active/grace/cancelled subscription
      if (
        mapped.valid &&
        !mapped.acknowledged &&
        (mapped.status === 'PRO_ACTIVE' ||
          mapped.status === 'PRO_IN_GRACE_PERIOD' ||
          mapped.status === 'PRO_CANCELLED')
      ) {
        try {
          const acked = this.acknowledgeFn
            ? await this.acknowledgeFn({
                packageName: cleanPackage,
                productId: cleanProduct,
                purchaseToken: cleanToken,
              })
            : this.serviceAccount
              ? await acknowledgeSubscriptionOnGooglePlay(this.serviceAccount, {
                  packageName: cleanPackage,
                  productId: cleanProduct,
                  purchaseToken: cleanToken,
                })
              : false;
          if (acked) {
            mapped.acknowledged = true;
          }
        } catch (ackErr) {
          console.warn(
            '[VISCANER Billing] Acknowledge deferred (client/retry will complete):',
            redactBillingSecrets(ackErr instanceof Error ? ackErr.message : String(ackErr))
          );
        }
      }

      return mapped;
    } catch (err) {
      const code = (err as Error & { code?: string })?.code;
      if (code === 'TOKEN_INVALID') {
        return {
          valid: false,
          code: 'TOKEN_INVALID',
          message: 'Token pembelian Google Play tidak valid atau tidak ditemukan.',
          status: 'FREE',
          packageName: this.expectedPackageName,
          productId: cleanProduct,
          basePlanId: cleanBasePlan && isValidBasePlanId(cleanBasePlan) ? cleanBasePlan : null,
          expiryTimeMillis: null,
          autoRenewing: false,
          acknowledged: false,
          latestOrderId: null,
        };
      }
      console.error(
        '[VISCANER Billing] Verification upstream error:',
        redactBillingSecrets(err instanceof Error ? err.message : String(err))
      );
      return {
        valid: false,
        code: 'UPSTREAM_ERROR',
        message: 'Gagal menghubungi server verifikasi Google Play. Coba lagi sebentar.',
        status: 'FREE',
        packageName: this.expectedPackageName,
        productId: cleanProduct,
        basePlanId: cleanBasePlan && isValidBasePlanId(cleanBasePlan) ? cleanBasePlan : null,
        expiryTimeMillis: null,
        autoRenewing: false,
        acknowledged: false,
        latestOrderId: null,
      };
    }
  }
}
