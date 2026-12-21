import { isApiProxyConfigured, resolveApiUrl } from './apiConfig';
import { getOrCreateInstallId } from './integrityBridge';
import {
  acknowledgeGooglePlayPurchase,
  isGooglePlayBillingSupportedOnPlatform,
  launchGooglePlaySubscriptionPurchase,
  queryGooglePlaySubscriptionOffers,
  queryOwnedGooglePlayPurchases,
} from './playBillingBridge';
import {
  requestAdPrivacyConsent,
  setAdsDisabledForPro,
  showVoluntaryRewardedAd,
} from './adMobBridge';
import { isFeatureQuotaExceededError } from './ocrService';
import {
  FEATURE_ACCESS_CONFIG,
  SUBSCRIPTION_CONFIG,
  isProEntitlementActive,
  type BillingProductOffer,
  type EntitlementSnapshot,
  type FeatureQuotaUsage,
  type MonetizedFeatureKey,
  type SubscriptionBasePlanId,
} from '../types/monetization';

/**
 * Stores ONLY the server-signed short-lived entitlement session token (NOT a raw purchaseToken
 * and NOT a client-trusted isPro boolean). Always re-validated by backend /api/billing/status.
 */
const ENTITLEMENT_SESSION_TOKEN_KEY = 'viscaner_entitlement_session_v1';
const ALL_FEATURES = Object.keys(FEATURE_ACCESS_CONFIG) as MonetizedFeatureKey[];

/**
 * Cloud AI features whose per-feature quota deduction & automatic failure refund
 * are enforced directly inside the backend AI endpoints (/api/ocr, /api/ai/*,
 * /api/translate-document, /api/extract-table). The client must NOT pre-consume
 * /api/billing/quota/consume for these features to avoid double-charging.
 */
const SERVER_ENFORCED_AI_FEATURES = new Set<MonetizedFeatureKey>([
  'ai_ocr_cloud',
  'ai_translate',
  'scan_to_excel',
]);

function generateRewardNonce(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `vsc-rwd-${crypto.randomUUID()}`;
    }
  } catch {
    // Fallback below
  }
  return `vsc-rwd-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export interface SubscribeActionResult {
  ok: boolean;
  pending?: boolean;
  cancelled?: boolean;
  message: string;
  entitlement: EntitlementSnapshot;
}

export interface RestoreActionResult {
  ok: boolean;
  restored: boolean;
  message: string;
  entitlement: EntitlementSnapshot;
}

export interface FeatureAccessCheckResult {
  allowed: boolean;
  quota: FeatureQuotaUsage;
  message?: string;
}

export interface RewardUnlockResult {
  ok: boolean;
  granted: boolean;
  message: string;
  entitlement: EntitlementSnapshot;
}

export function createFallbackFreeSnapshot(notice?: string, nowMs = Date.now()): EntitlementSnapshot {
  const dayKey = new Date(nowMs).toISOString().slice(0, 10);
  const quotas = {} as Record<MonetizedFeatureKey, FeatureQuotaUsage>;
  for (const key of ALL_FEATURES) {
    const rule = FEATURE_ACCESS_CONFIG[key];
    quotas[key] = {
      feature: key,
      usedToday: 0,
      baseDailyLimit: rule.freeDailyLimit,
      rewardBonusCredits: 0,
      remainingToday: rule.freeDailyLimit,
      unlimited: false,
      canEarnRewardAd: isGooglePlayBillingSupportedOnPlatform(),
    };
  }
  return {
    status: 'FREE',
    isProActive: false,
    adsDisabled: false,
    productId: null,
    basePlanId: null,
    expiryTimeMillis: null,
    autoRenewing: false,
    acknowledged: false,
    verifiedByServer: false,
    lastVerifiedAt: nowMs,
    serverDayKey: dayKey,
    quotas,
    source: 'fallback_free',
    notice,
  };
}

let currentSnapshot: EntitlementSnapshot = createFallbackFreeSnapshot();
let cachedOffers: BillingProductOffer[] = [];
const listeners = new Set<(snapshot: EntitlementSnapshot) => void>();

function notifyListeners(snapshot: EntitlementSnapshot): void {
  currentSnapshot = snapshot;
  for (const listener of listeners) {
    try {
      listener(snapshot);
    } catch {
      // Never break subscriber notifications
    }
  }
}

export function subscribeEntitlementChanges(
  listener: (snapshot: EntitlementSnapshot) => void
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getCurrentEntitlementSnapshot(): EntitlementSnapshot {
  return currentSnapshot;
}

export function getCachedPlaySubscriptionOffers(): BillingProductOffer[] {
  return cachedOffers;
}

export function resetEntitlementClientStateForTests(): void {
  cachedOffers = [];
  clearStoredSessionToken();
  currentSnapshot = createFallbackFreeSnapshot();
}

function readStoredSessionToken(): string | null {
  try {
    if (typeof localStorage !== 'undefined') {
      const val = localStorage.getItem(ENTITLEMENT_SESSION_TOKEN_KEY)?.trim();
      return val && val.startsWith('vsc1.') ? val : null;
    }
  } catch {
    // Ignore restricted storage
  }
  return null;
}

function saveStoredSessionToken(token?: string): void {
  try {
    if (typeof localStorage === 'undefined') return;
    if (token && token.startsWith('vsc1.')) {
      localStorage.setItem(ENTITLEMENT_SESSION_TOKEN_KEY, token);
    } else {
      localStorage.removeItem(ENTITLEMENT_SESSION_TOKEN_KEY);
    }
  } catch {
    // Ignore restricted storage
  }
}

function clearStoredSessionToken(): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(ENTITLEMENT_SESSION_TOKEN_KEY);
    }
  } catch {
    // Ignore restricted storage
  }
}

function buildBillingHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'X-VISCANER-Install-Id': getOrCreateInstallId(),
    ...extra,
  };
  const sessionToken = readStoredSessionToken();
  if (sessionToken) {
    headers['X-VISCANER-Entitlement-Token'] = sessionToken;
  }
  return headers;
}

async function applyServerSnapshot(snapshot: EntitlementSnapshot): Promise<EntitlementSnapshot> {
  // Never trust an unverified server payload claiming Pro
  const authoritativeActive =
    snapshot.verifiedByServer &&
    isProEntitlementActive(snapshot.status, snapshot.expiryTimeMillis);

  const normalized: EntitlementSnapshot = {
    ...snapshot,
    isProActive: authoritativeActive,
    adsDisabled: authoritativeActive,
  };

  if (normalized.entitlementToken) {
    saveStoredSessionToken(normalized.entitlementToken);
  } else if (!normalized.verifiedByServer) {
    clearStoredSessionToken();
  }

  await setAdsDisabledForPro(normalized.adsDisabled);
  notifyListeners(normalized);
  return normalized;
}

/**
 * Fetches authoritative entitlement & daily Free quotas from the backend.
 * If offline or backend unavailable, safely defaults to Free without crashing or granting fake Pro.
 */
export async function refreshEntitlementFromServer(
  customFetch: typeof fetch = fetch
): Promise<EntitlementSnapshot> {
  if (!isApiProxyConfigured()) {
    const fallback = createFallbackFreeSnapshot(
      'Backend verifikasi langganan belum dikonfigurasi. Mode gratis offline tetap aktif.'
    );
    await setAdsDisabledForPro(false);
    notifyListeners(fallback);
    return fallback;
  }

  try {
    const resp = await customFetch(resolveApiUrl('/api/billing/status'), {
      method: 'GET',
      headers: buildBillingHeaders(),
    });
    if (!resp.ok) {
      const fallback = createFallbackFreeSnapshot(
        'Server langganan sedang tidak dapat dijangkau. Dokumen lokal Anda tetap dapat digunakan.'
      );
      await setAdsDisabledForPro(false);
      notifyListeners(fallback);
      return fallback;
    }

    const data = (await resp.json()) as {
      ok?: boolean;
      entitlement?: EntitlementSnapshot;
    };
    if (!data?.entitlement) {
      const fallback = createFallbackFreeSnapshot();
      await setAdsDisabledForPro(false);
      notifyListeners(fallback);
      return fallback;
    }

    return applyServerSnapshot(data.entitlement);
  } catch {
    const fallback = createFallbackFreeSnapshot(
      'Tidak dapat terhubung ke server langganan saat ini. Seluruh fitur pemindaian dan dokumen lokal tetap berjalan.'
    );
    await setAdsDisabledForPro(false);
    notifyListeners(fallback);
    return fallback;
  }
}

/**
 * Initializes monetization cleanly on app start:
 * 1. Syncs authoritative server status.
 * 2. On Android, reconciles any active owned Google Play subscription silently so reinstall/device switch restores Pro.
 * 3. For Free Android users, requests UMP privacy consent before allowing AdMob initialization.
 */
export async function initializeMonetizationSession(
  customFetch: typeof fetch = fetch
): Promise<EntitlementSnapshot> {
  let snapshot = await refreshEntitlementFromServer(customFetch);

  if (isGooglePlayBillingSupportedOnPlatform() && !snapshot.isProActive && isApiProxyConfigured()) {
    const existing = await queryOwnedGooglePlayPurchases();
    if (existing.available && existing.purchases.length > 0) {
      const restored = await restoreGooglePlayPurchases(customFetch, existing.purchases);
      snapshot = restored.entitlement;
    }
  }

  if (isGooglePlayBillingSupportedOnPlatform()) {
    if (snapshot.adsDisabled) {
      await setAdsDisabledForPro(true);
    } else {
      await setAdsDisabledForPro(false);
      await requestAdPrivacyConsent();
    }
  }

  return snapshot;
}

export async function loadGooglePlaySubscriptionOffers(): Promise<{
  supported: boolean;
  available: boolean;
  offers: BillingProductOffer[];
  message?: string;
}> {
  const res = await queryGooglePlaySubscriptionOffers();
  if (res.available && res.offers.length > 0) {
    cachedOffers = res.offers;
  }
  return {
    supported: res.supported,
    available: res.available,
    offers: res.offers,
    message: res.message,
  };
}

/**
 * Full official Google Play subscription purchase flow:
 * Android Play Billing -> Backend Google Play Developer API verification -> Acknowledge -> Update entitlement & disable ads.
 */
export async function subscribeWithGooglePlay(
  basePlanId: SubscriptionBasePlanId,
  offerToken?: string,
  customFetch: typeof fetch = fetch
): Promise<SubscribeActionResult> {
  if (!isGooglePlayBillingSupportedOnPlatform()) {
    return {
      ok: false,
      message:
        'Langganan VISCANER Pro hanya dapat dibeli melalui Google Play pada aplikasi Android VISCANER.',
      entitlement: currentSnapshot,
    };
  }

  const flow = await launchGooglePlaySubscriptionPurchase(basePlanId, offerToken);

  if (flow.status === 'cancelled') {
    return {
      ok: false,
      cancelled: true,
      message: 'Pembelian dibatalkan.',
      entitlement: currentSnapshot,
    };
  }

  if (flow.status === 'already_owned') {
    const restored = await restoreGooglePlayPurchases(customFetch);
    return {
      ok: restored.restored,
      message: restored.restored
        ? 'Langganan VISCANER Pro Anda sudah aktif dan berhasil dipulihkan.'
        : restored.message,
      entitlement: restored.entitlement,
    };
  }

  if (flow.status !== 'ok' || !flow.purchase) {
    return {
      ok: false,
      message:
        flow.message || 'Layanan Google Play Billing sedang tidak tersedia. Coba lagi nanti.',
      entitlement: currentSnapshot,
    };
  }

  if (flow.pending || flow.purchase.purchaseState === 'PENDING') {
    return {
      ok: false,
      pending: true,
      message:
        'Pembayaran Anda masih tertunda (Pending) di Google Play. Akses VISCANER Pro akan aktif otomatis setelah pembayaran selesai.',
      entitlement: currentSnapshot,
    };
  }

  if (!isApiProxyConfigured()) {
    return {
      ok: false,
      message:
        'Server verifikasi pembelian belum dikonfigurasi. Gunakan "Pulihkan Pembelian" saat terhubung ke server.',
      entitlement: currentSnapshot,
    };
  }

  try {
    const resp = await customFetch(resolveApiUrl('/api/billing/verify'), {
      method: 'POST',
      headers: buildBillingHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        packageName: flow.purchase.packageName || SUBSCRIPTION_CONFIG.packageName,
        productId: flow.purchase.productId || SUBSCRIPTION_CONFIG.productId,
        basePlanId,
        purchaseToken: flow.purchase.purchaseToken,
      }),
    });

    const data = (await resp.json().catch(() => ({}))) as {
      verified?: boolean;
      pending?: boolean;
      message?: string;
      error?: string;
      entitlement?: EntitlementSnapshot;
    };

    if (resp.status === 202 || data.pending) {
      const snap = data.entitlement ? await applyServerSnapshot(data.entitlement) : currentSnapshot;
      return {
        ok: false,
        pending: true,
        message:
          data.message ||
          'Pembayaran masih menunggu konfirmasi Google Play. Status Pro belum diaktifkan.',
        entitlement: snap,
      };
    }

    if (!resp.ok || !data.verified || !data.entitlement) {
      const snap = data.entitlement ? await applyServerSnapshot(data.entitlement) : currentSnapshot;
      return {
        ok: false,
        message:
          data.error ||
          data.message ||
          'Verifikasi pembelian ke server gagal. Gunakan "Pulihkan Pembelian" untuk mencoba kembali.',
        entitlement: snap,
      };
    }

    // Acknowledge purchase ONLY AFTER backend verification succeeded
    if (!flow.purchase.isAcknowledged && !data.entitlement.acknowledged) {
      await acknowledgeGooglePlayPurchase(flow.purchase.purchaseToken);
    }

    const updated = await applyServerSnapshot(data.entitlement);
    return {
      ok: updated.isProActive,
      message: data.message || 'Selamat! VISCANER Pro Anda kini aktif tanpa iklan.',
      entitlement: updated,
    };
  } catch {
    return {
      ok: false,
      message:
        'Gagal menghubungi server verifikasi pembelian. Koneksi Anda mungkin terputus—gunakan "Pulihkan Pembelian" saat online.',
      entitlement: currentSnapshot,
    };
  }
}

/**
 * Restores active Google Play subscriptions by querying Play Billing and verifying tokens on backend.
 */
export async function restoreGooglePlayPurchases(
  customFetch: typeof fetch = fetch,
  preQueriedPurchases?: Array<{
    packageName: string;
    productId: string;
    basePlanId?: string;
    purchaseToken: string;
    isAcknowledged?: boolean;
  }>
): Promise<RestoreActionResult> {
  if (!isGooglePlayBillingSupportedOnPlatform()) {
    return {
      ok: false,
      restored: false,
      message: 'Pulihkan Pembelian hanya tersedia melalui aplikasi Android Google Play.',
      entitlement: currentSnapshot,
    };
  }

  const purchases = preQueriedPurchases
    ? preQueriedPurchases
    : (await queryOwnedGooglePlayPurchases()).purchases;

  if (!isApiProxyConfigured()) {
    return {
      ok: false,
      restored: false,
      message: 'Server verifikasi belum tersedia untuk memulihkan pembelian.',
      entitlement: currentSnapshot,
    };
  }

  try {
    const resp = await customFetch(resolveApiUrl('/api/billing/restore'), {
      method: 'POST',
      headers: buildBillingHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        purchases: purchases.map((p) => ({
          packageName: p.packageName || SUBSCRIPTION_CONFIG.packageName,
          productId: p.productId || SUBSCRIPTION_CONFIG.productId,
          basePlanId: p.basePlanId,
          purchaseToken: p.purchaseToken,
        })),
      }),
    });

    const data = (await resp.json().catch(() => ({}))) as {
      restored?: boolean;
      message?: string;
      error?: string;
      entitlement?: EntitlementSnapshot;
    };

    if (!resp.ok || !data.entitlement) {
      return {
        ok: false,
        restored: false,
        message: data.error || 'Gagal memulihkan pembelian dari server.',
        entitlement: currentSnapshot,
      };
    }

    if (data.restored) {
      for (const p of purchases) {
        if (!p.isAcknowledged && p.purchaseToken) {
          await acknowledgeGooglePlayPurchase(p.purchaseToken);
        }
      }
    }

    const updated = await applyServerSnapshot(data.entitlement);
    return {
      ok: true,
      restored: Boolean(data.restored && updated.isProActive),
      message:
        data.message ||
        (updated.isProActive
          ? 'Langganan VISCANER Pro berhasil dipulihkan.'
          : 'Tidak ditemukan langganan VISCANER Pro aktif pada akun Google Play ini.'),
      entitlement: updated,
    };
  } catch {
    return {
      ok: false,
      restored: false,
      message: 'Tidak dapat menghubungi server untuk memulihkan pembelian.',
      entitlement: currentSnapshot,
    };
  }
}

/**
 * Checks whether the current user can execute a monetized feature.
 * Never blocks opening, viewing, searching, or exporting existing user documents.
 */
export function checkFeatureAccessLocal(feature: MonetizedFeatureKey): FeatureAccessCheckResult {
  const quota = currentSnapshot.quotas[feature];
  if (currentSnapshot.isProActive || quota?.unlimited) {
    return { allowed: true, quota };
  }
  if (!quota || quota.remainingToday > 0) {
    return { allowed: true, quota };
  }
  return {
    allowed: false,
    quota,
    message: `Kuota harian gratis untuk ${FEATURE_ACCESS_CONFIG[feature].label} sudah habis. Upgrade ke VISCANER Pro atau tonton iklan reward untuk menambah kuota.`,
  };
}

export interface ExecuteWithFeatureQuotaResult<T> {
  ok: boolean;
  value?: T;
  quotaExceeded: boolean;
  error?: string;
  entitlement: EntitlementSnapshot;
}

/**
 * Executes a monetized feature guarded by server-side quota enforcement.
 * - Cloud AI features (ai_ocr_cloud, ai_translate, scan_to_excel) enforce quota & automatic
 *   server-side refund directly inside their backend AI endpoints (preventing bypass and double-charging).
 * - Local features (pdf_advanced_tools, batch_scan_pro) consume quota via /api/billing/quota/consume.
 * - Client-initiated quota refunds are permanently disabled for security.
 */
export async function executeWithFeatureQuota<T>(
  feature: MonetizedFeatureKey,
  operation: () => Promise<T>,
  customFetch: typeof fetch = fetch
): Promise<ExecuteWithFeatureQuotaResult<T>> {
  // Pro users skip Free quota consumption altogether (backend also verifies X-VISCANER-Entitlement-Token)
  if (currentSnapshot.isProActive) {
    try {
      const value = await operation();
      return { ok: true, value, quotaExceeded: false, entitlement: currentSnapshot };
    } catch (err) {
      return {
        ok: false,
        quotaExceeded: false,
        error: err instanceof Error ? err.message : 'Operasi gagal dijalankan.',
        entitlement: currentSnapshot,
      };
    }
  }

  // Server-enforced AI endpoints handle deduction + automatic server-side failure refunds atomically
  if (SERVER_ENFORCED_AI_FEATURES.has(feature)) {
    try {
      const value = await operation();
      if (isApiProxyConfigured()) {
        void refreshEntitlementFromServer(customFetch).catch(() => {});
      }
      return { ok: true, value, quotaExceeded: false, entitlement: currentSnapshot };
    } catch (err) {
      if (isFeatureQuotaExceededError(err)) {
        if (err.entitlement) {
          await applyServerSnapshot(err.entitlement);
        } else if (isApiProxyConfigured()) {
          await refreshEntitlementFromServer(customFetch).catch(() => {});
        }
        return {
          ok: false,
          quotaExceeded: true,
          error:
            err.message ||
            `Kuota harian gratis untuk ${FEATURE_ACCESS_CONFIG[feature].label} sudah habis.`,
          entitlement: currentSnapshot,
        };
      }
      return {
        ok: false,
        quotaExceeded: false,
        error: err instanceof Error ? err.message : 'Operasi gagal dijalankan.',
        entitlement: currentSnapshot,
      };
    }
  }

  // Local features without a dedicated AI endpoint consume quota through /api/billing/quota/consume
  if (isApiProxyConfigured()) {
    try {
      const resp = await customFetch(resolveApiUrl('/api/billing/quota/consume'), {
        method: 'POST',
        headers: buildBillingHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ feature }),
      });
      const data = (await resp.json().catch(() => ({}))) as {
        allowed?: boolean;
        error?: string;
        entitlement?: EntitlementSnapshot;
      };
      if (data.entitlement) {
        await applyServerSnapshot(data.entitlement);
      }
      if (resp.status === 429 || data.allowed === false) {
        return {
          ok: false,
          quotaExceeded: true,
          error:
            data.error ||
            `Kuota harian gratis untuk ${FEATURE_ACCESS_CONFIG[feature].label} sudah habis.`,
          entitlement: currentSnapshot,
        };
      }
    } catch {
      // If server unreachable, allow offline/graceful execution without crashing
    }
  }

  try {
    const value = await operation();
    return { ok: true, value, quotaExceeded: false, entitlement: currentSnapshot };
  } catch (err) {
    return {
      ok: false,
      quotaExceeded: false,
      error: err instanceof Error ? err.message : 'Operasi gagal dijalankan.',
      entitlement: currentSnapshot,
    };
  }
}

export interface RewardSsvPollOptions {
  maxAttempts?: number;
  pollDelayMs?: number;
}

/**
 * Voluntary Rewarded Ad flow:
 * 1. Passes installId (userId) + feature/nonce (customData) to AdMob ServerSideVerificationOptions.
 * 2. Shows Android AdMob Rewarded Ad and waits for OnUserEarnedRewardListener.
 * 3. Confirms credit on backend /api/billing/reward, which ONLY unlocks quota when Google AdMob SSV
 *    has cryptographically verified the reward callback on /api/billing/admob-ssv.
 */
export async function unlockFeatureQuotaViaRewardedAd(
  feature: MonetizedFeatureKey,
  customFetch: typeof fetch = fetch,
  pollOptions?: RewardSsvPollOptions
): Promise<RewardUnlockResult> {
  if (currentSnapshot.isProActive) {
    return {
      ok: true,
      granted: false,
      message: 'VISCANER Pro sudah aktif tanpa iklan dan tanpa batas harian.',
      entitlement: currentSnapshot,
    };
  }

  const installId = getOrCreateInstallId();
  const clientNonce = generateRewardNonce();
  const customData = JSON.stringify({ feature, nonce: clientNonce });

  const adRes = await showVoluntaryRewardedAd({
    userId: installId,
    customData,
    rewardNonce: clientNonce,
  });
  if (!adRes.supported) {
    return {
      ok: false,
      granted: false,
      message: 'Iklan reward hanya tersedia pada aplikasi Android VISCANER.',
      entitlement: currentSnapshot,
    };
  }

  if (!adRes.rewarded || !adRes.rewardNonce) {
    return {
      ok: false,
      granted: false,
      message:
        adRes.reason === 'dismissed_early'
          ? 'Iklan ditutup sebelum selesai sehingga kuota tambahan tidak diberikan.'
          : 'Iklan reward sedang tidak tersedia saat ini. Coba lagi sebentar.',
      entitlement: currentSnapshot,
    };
  }

  if (!isApiProxyConfigured()) {
    return {
      ok: false,
      granted: false,
      message: 'Server sedang tidak tersedia untuk mencatat kuota reward.',
      entitlement: currentSnapshot,
    };
  }

  const maxAttempts = Math.max(1, Math.min(5, pollOptions?.maxAttempts ?? 3));
  const pollDelayMs = Math.max(0, Math.min(3000, pollOptions?.pollDelayMs ?? 650));

  try {
    let lastMessage = 'Verifikasi hadiah iklan dari Google AdMob sedang diproses. Coba beberapa detik lagi.';
    let updated = currentSnapshot;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (attempt > 0 && pollDelayMs > 0) {
        await new Promise((resolve) => globalThis.setTimeout(resolve, pollDelayMs));
      }

      const resp = await customFetch(resolveApiUrl('/api/billing/reward'), {
        method: 'POST',
        headers: buildBillingHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          feature,
          rewardNonce: adRes.rewardNonce,
        }),
      });
      const data = (await resp.json().catch(() => ({}))) as {
        granted?: boolean;
        code?: string;
        message?: string;
        error?: string;
        entitlement?: EntitlementSnapshot;
      };

      if (data.entitlement) {
        updated = await applyServerSnapshot(data.entitlement);
      }

      if (resp.ok && data.granted) {
        return {
          ok: true,
          granted: true,
          message: data.message || 'Kuota tambahan berhasil dibuka!',
          entitlement: updated,
        };
      }

      lastMessage =
        data.message ||
        data.error ||
        'Gagal memverifikasi hadiah iklan di server.';

      // Retry briefly only when waiting for Google's asynchronous SSV callback to arrive
      const shouldRetrySsv = resp.status === 403 && data.code === 'REWARD_SSV_REQUIRED';
      if (!shouldRetrySsv) {
        break;
      }
    }

    return {
      ok: false,
      granted: false,
      message: lastMessage,
      entitlement: updated,
    };
  } catch {
    return {
      ok: false,
      granted: false,
      message: 'Gagal menghubungi server untuk mencatat hadiah iklan.',
      entitlement: currentSnapshot,
    };
  }
}
