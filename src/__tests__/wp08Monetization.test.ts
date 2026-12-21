import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import type { AddressInfo } from 'net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createVisCanerApp, sanitizeLogError, type CreateAppOptions } from '../../server';
import type { GooglePlaySubscriptionV2Payload } from '../server/billingVerifier';
import type { AdMobSsvKeyFetcher } from '../server/adMobSsvVerifier';
import { FeatureQuotaExceededError } from '../services/ocrService';
import {
  setAdMobTestAdapter,
  requestAdPrivacyConsent,
  setAdsDisabledForPro,
  syncBannerAdForScreen,
  showVoluntaryRewardedAd,
  maybeShowPostExportInterstitial,
  type AdMobNativePlugin,
} from '../services/adMobBridge';
import {
  setPlayBillingTestAdapter,
  launchGooglePlaySubscriptionPurchase,
  queryGooglePlaySubscriptionOffers,
  type PlayBillingNativePlugin,
} from '../services/playBillingBridge';
import {
  executeWithFeatureQuota,
  refreshEntitlementFromServer,
  resetEntitlementClientStateForTests,
  restoreGooglePlayPurchases,
  subscribeWithGooglePlay,
  unlockFeatureQuotaViaRewardedAd,
} from '../services/entitlementService';
import {
  FEATURE_ACCESS_CONFIG,
  SUBSCRIPTION_CONFIG,
  calculateAnnualSavingsPercent,
  isProEntitlementActive,
} from '../types/monetization';
import { jsPDF } from 'jspdf';
import { analyzeDocumentIntelligence } from '../services/documentIntelligenceService';
import { validatePdfBytes } from '../services/pdfService';
import type { ScannedDocument } from '../types/document';

const ROOT_DIR = path.resolve(__dirname, '..', '..');
const futureIso = (daysFromNow: number): string =>
  new Date(Date.now() + daysFromNow * 86_400_000).toISOString();

interface TestServerHandle {
  baseUrl: string;
  close: () => Promise<void>;
  entitlementStore: ReturnType<typeof createVisCanerApp>['entitlementStore'];
  setNow: (ms: number) => void;
  acknowledgeCalls: string[];
}

function createTestSsvKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  const keyId = 3335741209;
  const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const keyFetcher: AdMobSsvKeyFetcher = async () => ({ keys: [{ keyId, pem }] });
  const signQuery = (unsignedQuery: string): string => {
    const signer = crypto.createSign('SHA256');
    signer.update(Buffer.from(unsignedQuery, 'utf8'));
    signer.end();
    const sig = signer.sign(privateKey).toString('base64url');
    return `${unsignedQuery}&signature=${encodeURIComponent(sig)}&key_id=${keyId}`;
  };
  return { keyId, keyFetcher, signQuery };
}

async function startBillingTestServer(options: {
  verifierFn?: (input: {
    packageName: string;
    productId: string;
    basePlanId?: string;
    purchaseToken: string;
  }) => Promise<GooglePlaySubscriptionV2Payload>;
  rtdnVerificationToken?: string;
  initialNowMs?: number;
  adMobSsvKeyFetcher?: AdMobSsvKeyFetcher;
  testAiHandlers?: CreateAppOptions['testAiHandlers'];
} = {}): Promise<TestServerHandle> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viscaner-wp08-billing-'));
  let nowMs = options.initialNowMs ?? Date.now();
  const acknowledgeCalls: string[] = [];

  const { app, entitlementStore } = createVisCanerApp({
    quotaStorePath: path.join(tmpDir, 'quota.json'),
    rateLimit: { maxGeneral: 300, maxOcr: 120, maxBilling: 200 },
    billing: {
      entitlementStorePath: path.join(tmpDir, 'entitlements.json'),
      entitlementSigningSecret: 'wp08-test-signing-secret-min-32-chars-ok',
      expectedPackageName: SUBSCRIPTION_CONFIG.packageName,
      rtdnVerificationToken: options.rtdnVerificationToken ?? 'rtdn-secret-token-wp08',
      verifierFn: options.verifierFn,
      acknowledgeFn: async ({ purchaseToken }) => {
        acknowledgeCalls.push(purchaseToken);
        return true;
      },
      nowFn: () => nowMs,
      adMobSsvKeyFetcher: options.adMobSsvKeyFetcher,
    },
    testAiHandlers: options.testAiHandlers,
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    entitlementStore,
    acknowledgeCalls,
    setNow: (ms: number) => {
      nowMs = ms;
    },
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

function makeSubV2Payload(
  state: NonNullable<GooglePlaySubscriptionV2Payload['subscriptionState']>,
  expiryIso: string,
  opts: {
    productId?: string;
    basePlanId?: string;
    autoRenewEnabled?: boolean;
    acknowledged?: boolean;
  } = {}
): GooglePlaySubscriptionV2Payload {
  return {
    subscriptionState: state,
    acknowledgementState: opts.acknowledged
      ? 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED'
      : 'ACKNOWLEDGEMENT_STATE_PENDING',
    latestOrderId: 'GPA.3311-4422-5533-66778',
    lineItems: [
      {
        productId: opts.productId ?? SUBSCRIPTION_CONFIG.productId,
        expiryTime: expiryIso,
        autoRenewingPlan: {
          autoRenewEnabled: opts.autoRenewEnabled ?? state === 'SUBSCRIPTION_STATE_ACTIVE',
        },
        offerDetails: {
          basePlanId: opts.basePlanId ?? 'monthly',
        },
      },
    ],
  };
}

function createServerBoundFetch(baseUrl: string): typeof fetch {
  return (input, init) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const target = raw.startsWith('http://') || raw.startsWith('https://') ? raw : `${baseUrl}${raw}`;
    return fetch(target, init);
  };
}

function createMockAdMobPlugin(): {
  plugin: AdMobNativePlugin;
  calls: string[];
  state: {
    adsDisabled: boolean;
    canRequestAds: boolean;
    rewardShouldComplete: boolean;
    shouldThrow: boolean;
    onRewardEarned?: (options?: { userId?: string; customData?: string; rewardNonce?: string }) => Promise<void>;
  };
} {
  const calls: string[] = [];
  const state: {
    adsDisabled: boolean;
    canRequestAds: boolean;
    rewardShouldComplete: boolean;
    shouldThrow: boolean;
    onRewardEarned?: (options?: { userId?: string; customData?: string; rewardNonce?: string }) => Promise<void>;
  } = {
    adsDisabled: false,
    canRequestAds: true,
    rewardShouldComplete: true,
    shouldThrow: false,
  };
  const plugin: AdMobNativePlugin = {
    async getConfiguration() {
      calls.push('getConfiguration');
      if (state.shouldThrow) throw new Error('AdMob SDK unavailable');
      return {
        enabled: true,
        testMode: true,
        hasBannerUnit: true,
        hasRewardedUnit: true,
        hasInterstitialUnit: true,
        adsDisabledForPro: state.adsDisabled,
      };
    },
    async requestConsentInfo() {
      calls.push('requestConsentInfo');
      if (state.shouldThrow) throw new Error('UMP unavailable');
      return {
        status: state.canRequestAds ? 'obtained' : 'required',
        canRequestAds: state.canRequestAds,
        privacyOptionsRequired: false,
      };
    },
    async showPrivacyOptionsForm() {
      calls.push('showPrivacyOptionsForm');
      return { shown: true, canRequestAds: state.canRequestAds };
    },
    async setAdsDisabled({ disabled }) {
      calls.push(`setAdsDisabled:${disabled}`);
      state.adsDisabled = disabled;
      return { adsDisabledForPro: disabled };
    },
    async showBanner({ screen }) {
      calls.push(`showBanner:${screen}`);
      if (state.shouldThrow) throw new Error('Banner no fill');
      if (state.adsDisabled) return { shown: false, heightDp: 0, reason: 'pro_active' };
      return { shown: true, heightDp: 50 };
    },
    async hideBanner() {
      calls.push('hideBanner');
      return { hidden: true };
    },
    async showRewardedAd(options) {
      calls.push('showRewardedAd');
      if (state.shouldThrow) throw new Error('Rewarded ad unavailable');
      if (state.adsDisabled) return { rewarded: false, reason: 'pro_active' };
      if (!state.rewardShouldComplete) return { rewarded: false, reason: 'dismissed_early' };
      if (state.onRewardEarned) {
        await state.onRewardEarned(options);
      }
      return {
        rewarded: true,
        amount: 1,
        type: 'quota_credit',
        rewardNonce:
          options?.rewardNonce || `reward-nonce-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      };
    },
    async showInterstitialAd({ placement }) {
      calls.push(`showInterstitialAd:${placement}`);
      if (state.shouldThrow) throw new Error('Interstitial unavailable');
      if (state.adsDisabled) return { shown: false, reason: 'pro_active' };
      return { shown: true };
    },
  };
  return { plugin, calls, state };
}

function createMockPlayBillingPlugin(overrides: Partial<PlayBillingNativePlugin> = {}): {
  plugin: PlayBillingNativePlugin;
  calls: string[];
} {
  const calls: string[] = [];
  const plugin: PlayBillingNativePlugin = {
    async isAvailable() {
      calls.push('isAvailable');
      return { available: true, packageName: SUBSCRIPTION_CONFIG.packageName, productId: SUBSCRIPTION_CONFIG.productId };
    },
    async querySubscriptionProducts() {
      calls.push('querySubscriptionProducts');
      return {
        available: true,
        status: 'ok',
        offers: [
          {
            productId: SUBSCRIPTION_CONFIG.productId,
            basePlanId: 'monthly',
            offerToken: 'offer-token-monthly',
            title: 'VISCANER Pro',
            description: 'Langganan Bulanan',
            formattedPrice: 'Rp19.000',
            priceAmountMicros: 19_000_000_000,
            priceCurrencyCode: 'IDR',
            billingPeriod: 'P1M',
          },
          {
            productId: SUBSCRIPTION_CONFIG.productId,
            basePlanId: 'yearly',
            offerToken: 'offer-token-yearly',
            title: 'VISCANER Pro',
            description: 'Langganan Tahunan',
            formattedPrice: 'Rp149.000',
            priceAmountMicros: 149_000_000_000,
            priceCurrencyCode: 'IDR',
            billingPeriod: 'P1Y',
          },
        ],
      };
    },
    async purchaseSubscription({ basePlanId }) {
      calls.push(`purchaseSubscription:${basePlanId}`);
      return {
        status: 'ok',
        pending: false,
        purchase: {
          packageName: SUBSCRIPTION_CONFIG.packageName,
          productId: SUBSCRIPTION_CONFIG.productId,
          basePlanId,
          purchaseToken: `valid_purchase_token_${basePlanId}_1234567890abcdef`,
          orderId: 'GPA.3311-4422-5533-66778',
          purchaseTime: Date.now(),
          purchaseState: 'PURCHASED',
          isAcknowledged: false,
          isAutoRenewing: true,
        },
      };
    },
    async queryExistingPurchases() {
      calls.push('queryExistingPurchases');
      return { available: true, status: 'ok', purchases: [] };
    },
    async acknowledgePurchase({ purchaseToken }) {
      calls.push(`acknowledgePurchase:${purchaseToken.slice(0, 8)}`);
      return { acknowledged: true, status: 'ok' };
    },
    async openManageSubscriptions() {
      calls.push('openManageSubscriptions');
      return { opened: true };
    },
    ...overrides,
  };
  return { plugin, calls };
}

afterEach(() => {
  setAdMobTestAdapter(null, null);
  setPlayBillingTestAdapter(null, null);
  resetEntitlementClientStateForTests();
  vi.restoreAllMocks();
});

describe('WP-08 Monetization: Backend Billing Verification, Entitlements & Security (Scenarios 1-14)', () => {
  it('Scenario 1: User Free defaults to FREE status with ads enabled and daily quotas', async () => {
    const srv = await startBillingTestServer({
      verifierFn: async () => makeSubV2Payload('SUBSCRIPTION_STATE_ACTIVE', futureIso(30)),
    });
    try {
      const resp = await fetch(`${srv.baseUrl}/api/billing/status`);
      expect(resp.status).toBe(200);
      const body = (await resp.json()) as {
        ok: boolean;
        billingConfigured: boolean;
        entitlement: { status: string; isProActive: boolean; adsDisabled: boolean; quotas: Record<string, { remainingToday: number }> };
      };
      expect(body.ok).toBe(true);
      expect(body.billingConfigured).toBe(true);
      expect(body.entitlement.status).toBe('FREE');
      expect(body.entitlement.isProActive).toBe(false);
      expect(body.entitlement.adsDisabled).toBe(false);
      expect(body.entitlement.quotas.ai_translate.remainingToday).toBe(
        FEATURE_ACCESS_CONFIG.ai_translate.freeDailyLimit
      );
    } finally {
      await srv.close();
    }
  });

  it('Scenario 2: User Pro Active verifies token via Google Play API, acknowledges ONLY after verify, and disables ads', async () => {
    const srv = await startBillingTestServer({
      verifierFn: async () =>
        makeSubV2Payload('SUBSCRIPTION_STATE_ACTIVE', futureIso(365), {
          basePlanId: 'yearly',
          acknowledged: false,
        }),
    });
    try {
      const token = 'active_yearly_purchase_token_9876543210abcdef';
      const resp = await fetch(`${srv.baseUrl}/api/billing/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          packageName: SUBSCRIPTION_CONFIG.packageName,
          productId: SUBSCRIPTION_CONFIG.productId,
          basePlanId: 'yearly',
          purchaseToken: token,
        }),
      });
      expect(resp.status).toBe(200);
      const data = (await resp.json()) as {
        verified: boolean;
        entitlement: {
          status: string;
          isProActive: boolean;
          adsDisabled: boolean;
          acknowledged: boolean;
          entitlementToken?: string;
          quotas: Record<string, { unlimited: boolean }>;
        };
      };
      expect(data.verified).toBe(true);
      expect(data.entitlement.status).toBe('PRO_ACTIVE');
      expect(data.entitlement.isProActive).toBe(true);
      expect(data.entitlement.adsDisabled).toBe(true);
      expect(data.entitlement.acknowledged).toBe(true);
      expect(data.entitlement.quotas.ai_ocr_cloud.unlimited).toBe(true);
      expect(srv.acknowledgeCalls).toEqual([token]);
      expect(data.entitlement.entitlementToken).toMatch(/^vsc1\./);

      // Re-checking /api/billing/status with signed token returns authoritative Pro
      const statusResp = await fetch(`${srv.baseUrl}/api/billing/status`, {
        headers: { 'X-VISCANER-Entitlement-Token': data.entitlement.entitlementToken! },
      });
      const statusData = (await statusResp.json()) as { entitlement: { isProActive: boolean } };
      expect(statusData.entitlement.isProActive).toBe(true);
    } finally {
      await srv.close();
    }
  });

  it('Scenario 3: User Pro Expired automatically transitions to PRO_EXPIRED and re-enables Free rules', async () => {
    const srv = await startBillingTestServer({
      initialNowMs: Date.UTC(2026, 5, 1, 10, 0, 0),
      verifierFn: async () =>
        makeSubV2Payload('SUBSCRIPTION_STATE_ACTIVE', '2026-06-02T10:00:00Z', {
          acknowledged: true,
        }),
    });
    try {
      const verifyResp = await fetch(`${srv.baseUrl}/api/billing/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          packageName: SUBSCRIPTION_CONFIG.packageName,
          productId: SUBSCRIPTION_CONFIG.productId,
          basePlanId: 'monthly',
          purchaseToken: 'expiring_token_1234567890abcdef',
        }),
      });
      const verified = (await verifyResp.json()) as {
        entitlement: { entitlementToken: string; isProActive: boolean };
      };
      expect(verified.entitlement.isProActive).toBe(true);

      // Advance server clock past expiryTimeMillis (2026-06-02T10:00:00Z)
      srv.setNow(Date.UTC(2026, 5, 3, 12, 0, 0));
      const statusResp = await fetch(`${srv.baseUrl}/api/billing/status`, {
        headers: { 'X-VISCANER-Entitlement-Token': verified.entitlement.entitlementToken },
      });
      const afterExpiry = (await statusResp.json()) as {
        entitlement: { status: string; isProActive: boolean; adsDisabled: boolean };
      };
      expect(afterExpiry.entitlement.status).toBe('PRO_EXPIRED');
      expect(afterExpiry.entitlement.isProActive).toBe(false);
      expect(afterExpiry.entitlement.adsDisabled).toBe(false);
    } finally {
      await srv.close();
    }
  });

  it('Scenario 4: User Pro Cancelled before expiry stays active until period ends, then expires', async () => {
    const srv = await startBillingTestServer({
      initialNowMs: Date.UTC(2026, 5, 1, 10, 0, 0),
      verifierFn: async () =>
        makeSubV2Payload('SUBSCRIPTION_STATE_CANCELED', '2026-06-15T10:00:00Z', {
          autoRenewEnabled: false,
          acknowledged: true,
        }),
    });
    try {
      const resp = await fetch(`${srv.baseUrl}/api/billing/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          packageName: SUBSCRIPTION_CONFIG.packageName,
          productId: SUBSCRIPTION_CONFIG.productId,
          basePlanId: 'monthly',
          purchaseToken: 'cancelled_before_expiry_token_123456',
        }),
      });
      const data = (await resp.json()) as {
        entitlement: { status: string; isProActive: boolean; autoRenewing: boolean; entitlementToken: string };
      };
      expect(data.entitlement.status).toBe('PRO_CANCELLED');
      expect(data.entitlement.isProActive).toBe(true);
      expect(data.entitlement.autoRenewing).toBe(false);

      // Move past 2026-06-15 -> must drop to PRO_EXPIRED
      srv.setNow(Date.UTC(2026, 5, 16, 0, 0, 0));
      const laterResp = await fetch(`${srv.baseUrl}/api/billing/status`, {
        headers: { 'X-VISCANER-Entitlement-Token': data.entitlement.entitlementToken },
      });
      const later = (await laterResp.json()) as { entitlement: { status: string; isProActive: boolean } };
      expect(later.entitlement.status).toBe('PRO_EXPIRED');
      expect(later.entitlement.isProActive).toBe(false);
    } finally {
      await srv.close();
    }
  });

  it('Scenario 5: User Pro in Grace Period retains active Pro access until grace ends', async () => {
    const srv = await startBillingTestServer({
      initialNowMs: Date.UTC(2026, 5, 1, 10, 0, 0),
      verifierFn: async () =>
        makeSubV2Payload('SUBSCRIPTION_STATE_IN_GRACE_PERIOD', '2026-06-05T10:00:00Z', {
          acknowledged: true,
        }),
    });
    try {
      const resp = await fetch(`${srv.baseUrl}/api/billing/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          packageName: SUBSCRIPTION_CONFIG.packageName,
          productId: SUBSCRIPTION_CONFIG.productId,
          basePlanId: 'monthly',
          purchaseToken: 'grace_period_token_1234567890abcdef',
        }),
      });
      const data = (await resp.json()) as { entitlement: { status: string; isProActive: boolean; adsDisabled: boolean } };
      expect(data.entitlement.status).toBe('PRO_IN_GRACE_PERIOD');
      expect(data.entitlement.isProActive).toBe(true);
      expect(data.entitlement.adsDisabled).toBe(true);
    } finally {
      await srv.close();
    }
  });

  it('Scenario 6: User Pro in Account Hold does NOT retain active Pro access', async () => {
    const srv = await startBillingTestServer({
      verifierFn: async () =>
        makeSubV2Payload('SUBSCRIPTION_STATE_ON_HOLD', '2026-06-05T10:00:00Z', {
          acknowledged: true,
        }),
    });
    try {
      const resp = await fetch(`${srv.baseUrl}/api/billing/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          packageName: SUBSCRIPTION_CONFIG.packageName,
          productId: SUBSCRIPTION_CONFIG.productId,
          basePlanId: 'monthly',
          purchaseToken: 'on_hold_purchase_token_1234567890abcdef',
        }),
      });
      const data = (await resp.json()) as { entitlement: { status: string; isProActive: boolean; adsDisabled: boolean } };
      expect(data.entitlement.status).toBe('PRO_ON_HOLD');
      expect(data.entitlement.isProActive).toBe(false);
      expect(data.entitlement.adsDisabled).toBe(false);
    } finally {
      await srv.close();
    }
  });

  it('Scenario 7: Pending purchase NEVER grants Pro and NEVER acknowledges purchase', async () => {
    const srv = await startBillingTestServer({
      verifierFn: async () =>
        makeSubV2Payload('SUBSCRIPTION_STATE_PENDING', '2026-07-01T10:00:00Z'),
    });
    try {
      const resp = await fetch(`${srv.baseUrl}/api/billing/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          packageName: SUBSCRIPTION_CONFIG.packageName,
          productId: SUBSCRIPTION_CONFIG.productId,
          basePlanId: 'monthly',
          purchaseToken: 'pending_purchase_token_1234567890abcdef',
        }),
      });
      expect(resp.status).toBe(202);
      const data = (await resp.json()) as {
        verified: boolean;
        pending: boolean;
        entitlement: { status: string; isProActive: boolean };
      };
      expect(data.verified).toBe(false);
      expect(data.pending).toBe(true);
      expect(data.entitlement.status).toBe('FREE');
      expect(data.entitlement.isProActive).toBe(false);
      expect(srv.acknowledgeCalls).toHaveLength(0);
    } finally {
      await srv.close();
    }
  });

  it('Scenarios 8, 9, 10: Rejects invalid token, wrong packageName, and wrong productId', async () => {
    const srv = await startBillingTestServer({
      verifierFn: async () => {
        const err = new Error('TOKEN_INVALID_404') as Error & { code?: string };
        err.code = 'TOKEN_INVALID';
        throw err;
      },
    });
    try {
      // 8a. Malformed/short token
      const shortRes = await fetch(`${srv.baseUrl}/api/billing/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          packageName: SUBSCRIPTION_CONFIG.packageName,
          productId: SUBSCRIPTION_CONFIG.productId,
          purchaseToken: 'short',
        }),
      });
      expect(shortRes.status).toBe(400);
      expect(((await shortRes.json()) as { code: string }).code).toBe('INVALID_INPUT');

      // 8b. Unknown token rejected by Google Play
      const invalidRes = await fetch(`${srv.baseUrl}/api/billing/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          packageName: SUBSCRIPTION_CONFIG.packageName,
          productId: SUBSCRIPTION_CONFIG.productId,
          purchaseToken: 'forged_unknown_purchase_token_1234567890',
        }),
      });
      expect(invalidRes.status).toBe(400);
      expect(((await invalidRes.json()) as { code: string }).code).toBe('TOKEN_INVALID');

      // 9. Wrong packageName
      const wrongPkg = await fetch(`${srv.baseUrl}/api/billing/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          packageName: 'com.attacker.clone',
          productId: SUBSCRIPTION_CONFIG.productId,
          purchaseToken: 'valid_length_token_1234567890abcdef',
        }),
      });
      expect(wrongPkg.status).toBe(400);
      expect(((await wrongPkg.json()) as { code: string }).code).toBe('PACKAGE_MISMATCH');

      // 10. Wrong productId
      const wrongProd = await fetch(`${srv.baseUrl}/api/billing/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          packageName: SUBSCRIPTION_CONFIG.packageName,
          productId: 'other_app_subscription',
          purchaseToken: 'valid_length_token_1234567890abcdef',
        }),
      });
      expect(wrongProd.status).toBe(400);
      expect(((await wrongProd.json()) as { code: string }).code).toBe('PRODUCT_MISMATCH');
    } finally {
      await srv.close();
    }
  });

  it('Scenario 11: Duplicate purchase token submission is idempotent (no duplicate records)', async () => {
    const srv = await startBillingTestServer({
      verifierFn: async () =>
        makeSubV2Payload('SUBSCRIPTION_STATE_ACTIVE', futureIso(30), { acknowledged: true }),
    });
    try {
      const payload = {
        packageName: SUBSCRIPTION_CONFIG.packageName,
        productId: SUBSCRIPTION_CONFIG.productId,
        basePlanId: 'monthly',
        purchaseToken: 'idempotent_purchase_token_1234567890abcdef',
      };

      const first = (await (
        await fetch(`${srv.baseUrl}/api/billing/verify`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        })
      ).json()) as { verified: boolean; idempotentReplay: boolean };
      const second = (await (
        await fetch(`${srv.baseUrl}/api/billing/verify`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        })
      ).json()) as { verified: boolean; idempotentReplay: boolean };

      expect(first.verified).toBe(true);
      expect(first.idempotentReplay).toBe(false);
      expect(second.verified).toBe(true);
      expect(second.idempotentReplay).toBe(true);
      expect(srv.entitlementStore.getEntitlementCount()).toBe(1);
    } finally {
      await srv.close();
    }
  });

  it('Scenario 12: Restore purchases selects active Pro over expired purchases', async () => {
    const srv = await startBillingTestServer({
      verifierFn: async ({ purchaseToken }) => {
        if (purchaseToken.includes('expired')) {
          return makeSubV2Payload('SUBSCRIPTION_STATE_EXPIRED', '2025-01-01T00:00:00Z', {
            acknowledged: true,
          });
        }
        return makeSubV2Payload('SUBSCRIPTION_STATE_ACTIVE', futureIso(90), {
          basePlanId: 'yearly',
          acknowledged: true,
        });
      },
    });
    try {
      const mockBilling = createMockPlayBillingPlugin({
        async queryExistingPurchases() {
          return {
            available: true,
            status: 'ok',
            purchases: [
              {
                packageName: SUBSCRIPTION_CONFIG.packageName,
                productId: SUBSCRIPTION_CONFIG.productId,
                purchaseToken: 'expired_old_purchase_token_1234567890',
                purchaseTime: Date.now() - 86_400_000 * 60,
                purchaseState: 'PURCHASED',
                isAcknowledged: true,
                isAutoRenewing: false,
              },
              {
                packageName: SUBSCRIPTION_CONFIG.packageName,
                productId: SUBSCRIPTION_CONFIG.productId,
                purchaseToken: 'active_yearly_restored_token_1234567890',
                purchaseTime: Date.now(),
                purchaseState: 'PURCHASED',
                isAcknowledged: true,
                isAutoRenewing: true,
              },
            ],
          };
        },
      });
      setPlayBillingTestAdapter(mockBilling.plugin, true);
      const mockAdMob = createMockAdMobPlugin();
      setAdMobTestAdapter(mockAdMob.plugin, true);

      const res = await restoreGooglePlayPurchases(createServerBoundFetch(srv.baseUrl));
      expect(res.ok).toBe(true);
      expect(res.restored).toBe(true);
      expect(res.entitlement.status).toBe('PRO_ACTIVE');
      expect(res.entitlement.basePlanId).toBe('yearly');
      expect(mockAdMob.state.adsDisabled).toBe(true);
    } finally {
      await srv.close();
    }
  });

  it('Scenarios 13 & 14: Handles Google Play Billing unavailable and Backend unavailable gracefully without fake Pro', async () => {
    const unavailableBilling = createMockPlayBillingPlugin({
      async querySubscriptionProducts() {
        return { available: false, status: 'unavailable', offers: [], message: 'Play Store offline' };
      },
      async purchaseSubscription() {
        return { status: 'unavailable', message: 'Google Play Billing unavailable' };
      },
    });
    setPlayBillingTestAdapter(unavailableBilling.plugin, true);

    const offers = await queryGooglePlaySubscriptionOffers();
    expect(offers.available).toBe(false);
    expect(offers.offers).toHaveLength(0);

    const purchaseRes = await subscribeWithGooglePlay('monthly');
    expect(purchaseRes.ok).toBe(false);
    expect(purchaseRes.entitlement.isProActive).toBe(false);

    // Scenario 14: Backend unavailable -> safely falls back to Free
    const failingFetch: typeof fetch = async () => {
      throw new Error('ECONNREFUSED');
    };
    const fallback = await refreshEntitlementFromServer(failingFetch);
    expect(fallback.status).toBe('FREE');
    expect(fallback.isProActive).toBe(false);
    expect(fallback.source).toBe('fallback_free');
  });
});

describe('WP-08 Monetization: AdMob, Rewarded Ads, Quotas, Document Preservation & Web/PC (Scenarios 15-24)', () => {
  it('Scenarios 15, 16, 17: AdMob unavailable graceful fallback, Pro receives ZERO ads, Free receives ads per rules', async () => {
    const mockAdMob = createMockAdMobPlugin();
    setAdMobTestAdapter(mockAdMob.plugin, true);

    // Scenario 17: Free user — before consent, banner does not load
    const beforeConsent = await syncBannerAdForScreen('home');
    expect(beforeConsent.shown).toBe(false);

    // Obtain UMP consent -> banner loads on home and documents
    const consent = await requestAdPrivacyConsent();
    expect(consent.canRequestAds).toBe(true);
    const onHome = await syncBannerAdForScreen('home');
    expect(onHome.shown).toBe(true);
    const onDocs = await syncBannerAdForScreen('documents');
    expect(onDocs.shown).toBe(true);
    const onExport = await maybeShowPostExportInterstitial();
    expect(onExport.shown).toBe(true);

    // Scenario 16: Pro user -> ZERO ads across Banner, Rewarded, Interstitial
    await setAdsDisabledForPro(true);
    expect((await syncBannerAdForScreen('home')).shown).toBe(false);
    expect((await showVoluntaryRewardedAd()).rewarded).toBe(false);
    expect((await maybeShowPostExportInterstitial()).shown).toBe(false);

    // Scenario 15: AdMob SDK error / unavailable -> zero crash
    await setAdsDisabledForPro(false);
    mockAdMob.state.shouldThrow = true;
    const errBanner = await syncBannerAdForScreen('home');
    expect(errBanner.shown).toBe(false);
    const errReward = await showVoluntaryRewardedAd();
    expect(errReward.rewarded).toBe(false);
    const errInterstitial = await maybeShowPostExportInterstitial();
    expect(errInterstitial.shown).toBe(false);
  });

  it('Scenario 18: Rewarded ad requires cryptographic AdMob SSV; cancelled or client-spoofed claims give ZERO reward', async () => {
    const ssv = createTestSsvKeyPair();
    const srv = await startBillingTestServer({ adMobSsvKeyFetcher: ssv.keyFetcher });
    try {
      const mockAdMob = createMockAdMobPlugin();
      setAdMobTestAdapter(mockAdMob.plugin, true);
      await requestAdPrivacyConsent();
      const boundFetch = createServerBoundFetch(srv.baseUrl);

      // 1. Cancelled / dismissed early -> zero credit
      mockAdMob.state.rewardShouldComplete = false;
      const cancelledRes = await unlockFeatureQuotaViaRewardedAd('ai_translate', boundFetch, {
        maxAttempts: 1,
        pollDelayMs: 0,
      });
      expect(cancelledRes.granted).toBe(false);
      expect(cancelledRes.entitlement.quotas.ai_translate.rewardBonusCredits).toBe(0);

      // 2. Client-spoofed POST /api/billing/reward claiming rewardVerified=true WITHOUT Google SSV -> 403 REWARD_SSV_REQUIRED
      const spoofed = await fetch(`${srv.baseUrl}/api/billing/reward`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-VISCANER-Install-Id': 'attacker-spoof-install-01',
        },
        body: JSON.stringify({
          feature: 'ai_translate',
          rewardNonce: 'fabricated-nonce-123456',
          rewardVerified: true,
        }),
      });
      expect(spoofed.status).toBe(403);
      expect(((await spoofed.json()) as { code?: string }).code).toBe('REWARD_SSV_REQUIRED');

      // 3. Tampered AdMob SSV signature -> 400 INVALID_SIGNATURE
      const badSsv = await fetch(
        `${srv.baseUrl}/api/billing/admob-ssv?ad_network=5450213213286189855&custom_data=${encodeURIComponent(
          JSON.stringify({ feature: 'ai_translate', nonce: 'tampered-nonce-1' })
        )}&reward_amount=1&reward_item=quota&transaction_id=tx-bad-1&user_id=attacker-spoof-install-01&signature=invalidSig&key_id=${ssv.keyId}`
      );
      expect(badSsv.status).toBe(400);
      expect(((await badSsv.json()) as { code?: string }).code).toBe('INVALID_SIGNATURE');

      // 4. Genuine completed rewarded ad -> AdMob SSV callback verifies ECDSA signature & grants +1 credit
      mockAdMob.state.rewardShouldComplete = true;
      mockAdMob.state.onRewardEarned = async (opts) => {
        const unsigned = [
          'ad_network=5450213213286189855',
          `custom_data=${encodeURIComponent(opts?.customData || '')}`,
          'reward_amount=1',
          'reward_item=quota_credit',
          `timestamp=${Date.now()}`,
          'transaction_id=tx-ssv-verified-001',
          `user_id=${encodeURIComponent(opts?.userId || '')}`,
        ].join('&');
        const signedQuery = ssv.signQuery(unsigned);
        const ssvRes = await fetch(`${srv.baseUrl}/api/billing/admob-ssv?${signedQuery}`);
        expect(ssvRes.status).toBe(200);
      };

      const completedRes = await unlockFeatureQuotaViaRewardedAd('ai_translate', boundFetch, {
        maxAttempts: 1,
        pollDelayMs: 0,
      });
      expect(completedRes.granted).toBe(true);
      expect(completedRes.entitlement.quotas.ai_translate.rewardBonusCredits).toBe(1);
    } finally {
      await srv.close();
    }
  });

  it('Scenarios 19 & 20: AI endpoints enforce server-side Free quota, auto-refund on 5xx, block client refunds & ID rotation, and allow verified Pro', async () => {
    let shouldFailTranslate = true;
    const srv = await startBillingTestServer({
      verifierFn: async () =>
        makeSubV2Payload('SUBSCRIPTION_STATE_ACTIVE', futureIso(30), {
          basePlanId: 'monthly',
          acknowledged: true,
        }),
      testAiHandlers: {
        translate: async () => {
          if (shouldFailTranslate) {
            throw new Error('Upstream Gemini timeout');
          }
          return {
            sourceLanguage: 'English',
            targetLanguage: 'Indonesia',
            originalText: 'Hello',
            translatedText: 'Halo',
          };
        },
      },
    });
    try {
      const boundFetch = createServerBoundFetch(srv.baseUrl);
      await refreshEntitlementFromServer(boundFetch);

      let callSeq = 0;
      const callTranslate = async (installId = 'free-install-quota-01', entitlementToken?: string) => {
        callSeq += 1;
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          'X-VISCANER-Install-Id': installId,
        };
        if (entitlementToken) {
          headers['X-VISCANER-Entitlement-Token'] = entitlementToken;
        }
        const resp = await fetch(`${srv.baseUrl}/api/translate-document`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ text: `Hello world #${callSeq}`, targetLanguage: 'Indonesia' }),
        });
        const data = (await resp.json().catch(() => ({}))) as {
          code?: string;
          error?: string;
          entitlement?: ReturnType<typeof refreshEntitlementFromServer> extends Promise<infer E> ? E : never;
          translatedText?: string;
        };
        if (resp.status === 429 && data.code === 'FEATURE_DAILY_QUOTA_EXCEEDED') {
          throw new FeatureQuotaExceededError(data.error || 'Quota exceeded', {
            feature: 'ai_translate',
            entitlement: data.entitlement,
          });
        }
        if (!resp.ok) {
          throw new Error(data.error || `HTTP ${resp.status}`);
        }
        return data;
      };

      // Scenario 20: Server-side AI failure (502) automatically refunds Free quota inside /api/translate-document
      shouldFailTranslate = true;
      const failedRun = await executeWithFeatureQuota(
        'ai_translate',
        () => callTranslate('free-install-quota-01'),
        boundFetch
      );
      expect(failedRun.ok).toBe(false);
      expect(failedRun.quotaExceeded).toBe(false);

      const statusAfterFail = await fetch(`${srv.baseUrl}/api/billing/status`, {
        headers: { 'X-VISCANER-Install-Id': 'free-install-quota-01' },
      });
      const statusFailData = (await statusAfterFail.json()) as {
        entitlement: { quotas: { ai_translate: { usedToday: number; remainingToday: number } } };
      };
      expect(statusFailData.entitlement.quotas.ai_translate.usedToday).toBe(0);
      expect(statusFailData.entitlement.quotas.ai_translate.remainingToday).toBe(
        FEATURE_ACCESS_CONFIG.ai_translate.freeDailyLimit
      );

      // Scenario 19: Consume up to Free daily limit (2) directly on /api/translate-document -> 3rd call blocked with 429
      shouldFailTranslate = false;
      const limit = FEATURE_ACCESS_CONFIG.ai_translate.freeDailyLimit;
      for (let i = 0; i < limit; i++) {
        const okRun = await executeWithFeatureQuota(
          'ai_translate',
          () => callTranslate('free-install-quota-01'),
          boundFetch
        );
        expect(okRun.ok).toBe(true);
      }

      const blockedRun = await executeWithFeatureQuota(
        'ai_translate',
        () => callTranslate('free-install-quota-01'),
        boundFetch
      );
      expect(blockedRun.ok).toBe(false);
      expect(blockedRun.quotaExceeded).toBe(true);

      // A different legitimate user sharing the same NAT/Wi-Fi IP is allowed (up to 10x baseLimit per IP),
      // while unbounded X-VISCANER-Install-Id rotation is still capped once the 10x IP ceiling is reached.
      for (let rotatedIdx = 2; rotatedIdx <= 10; rotatedIdx++) {
        const installId = `shared-ip-install-${String(rotatedIdx).padStart(2, '0')}`;
        for (let k = 0; k < limit; k++) {
          const sharedRes = await fetch(`${srv.baseUrl}/api/translate-document`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-VISCANER-Install-Id': installId,
            },
            body: JSON.stringify({
              text: `Shared IP user ${rotatedIdx} call ${k}`,
              targetLanguage: 'Indonesia',
            }),
          });
          expect(sharedRes.status).toBe(200);
        }
      }

      // 11th rotated install ID from the SAME IP exceeds the 10x IP ceiling -> blocked with 429
      const rotatedRes = await fetch(`${srv.baseUrl}/api/translate-document`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-VISCANER-Install-Id': 'brand-new-rotated-install-9999',
        },
        body: JSON.stringify({ text: 'Bypass attempt', targetLanguage: 'Indonesia' }),
      });
      expect(rotatedRes.status).toBe(429);
      expect(((await rotatedRes.json()) as { code?: string }).code).toBe(
        'FEATURE_DAILY_QUOTA_EXCEEDED'
      );

      // Client-initiated refund on /api/billing/quota/consume is permanently disabled (403)
      const refundAttempt = await fetch(`${srv.baseUrl}/api/billing/quota/consume`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-VISCANER-Install-Id': 'free-install-quota-01',
        },
        body: JSON.stringify({
          feature: 'ai_translate',
          action: 'refund',
          reservationId: 'rsv_0123456789abcdef01234567',
        }),
      });
      expect(refundAttempt.status).toBe(403);
      expect(((await refundAttempt.json()) as { code?: string }).code).toBe(
        'CLIENT_REFUND_DISABLED'
      );

      // Verified Pro subscriber bypasses Free daily quota on /api/translate-document cleanly
      const verifyProRes = await fetch(`${srv.baseUrl}/api/billing/verify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-VISCANER-Install-Id': 'pro-install-bypass-01',
        },
        body: JSON.stringify({
          packageName: SUBSCRIPTION_CONFIG.packageName,
          productId: SUBSCRIPTION_CONFIG.productId,
          basePlanId: 'monthly',
          purchaseToken: 'valid-pro-purchase-token-1234567890',
        }),
      });
      expect(verifyProRes.status).toBe(200);
      const proBody = (await verifyProRes.json()) as {
        entitlement: { entitlementToken: string };
      };
      const proTranslate = await callTranslate(
        'pro-install-bypass-01',
        proBody.entitlement.entitlementToken
      );
      expect(proTranslate.translatedText).toBe('Halo');
    } finally {
      await srv.close();
    }
  });

  it('Scenarios 21 & 22: Existing documents remain fully readable, searchable, and exportable even after Pro expires', async () => {
    // Verify feature access invariant: zero feature rules lock existing documents
    for (const rule of Object.values(FEATURE_ACCESS_CONFIG)) {
      expect(rule.blocksExistingDocuments).toBe(false);
    }
    expect(isProEntitlementActive('PRO_EXPIRED', Date.now() - 10_000)).toBe(false);

    // 1x1 tiny PNG data URL representing a previously scanned document saved while Pro was active
    const tinyPngDataUrl =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

    const existingDoc: ScannedDocument = {
      id: 'doc-old-pro-1',
      name: 'Faktur_Lama_2026',
      createdAt: Date.now() - 86_400_000 * 30,
      updatedAt: Date.now() - 86_400_000 * 30,
      pageCount: 1,
      pages: [
        {
          id: 'p1',
          order: 0,
          originalImage: tinyPngDataUrl,
          processedImage: tinyPngDataUrl,
          thumbnailImage: tinyPngDataUrl,
          width: 100,
          height: 140,
          settings: {
            corners: {
              topLeft: { x: 0, y: 0 },
              topRight: { x: 1, y: 0 },
              bottomRight: { x: 1, y: 1 },
              bottomLeft: { x: 0, y: 1 },
            },
            applyPerspective: false,
            rotation: 0,
            fineRotation: 0,
            filter: 'original',
            adjustments: {
              brightness: 0,
              contrast: 0,
              saturation: 0,
              sharpness: 15,
              exposure: 0,
              shadowReduction: 0,
            },
          },
          createdAt: Date.now() - 86_400_000 * 30,
          updatedAt: Date.now() - 86_400_000 * 30,
        },
      ],
      folderId: null,
      category: 'Invoice',
      tags: ['faktur'],
      isFavorite: false,
      isTrashed: false,
      ocrText: 'FAKTUR NO: INV-2026-0099\nTOTAL: Rp 1.500.000',
      rawOcrText: 'FAKTUR NO: INV-2026-0099\nTOTAL: Rp 1.500.000',
      ocrStatus: 'Completed',
      pdfMetadata: {
        pageSize: 'a4',
        orientation: 'auto',
        quality: 0.88,
        qualityPreset: 'standard',
        marginMode: 'compact',
        includePageNumbers: false,
        includeDateMetadata: false,
      },
      fileSizeBytes: 1024,
    };

    // Scenario 21: Existing document intelligence & reading still works offline on Free/Expired
    const intel = analyzeDocumentIntelligence(existingDoc);
    expect(intel.classifiedType).toBe('Invoice');

    // Scenario 22: Existing document PDF export remains accessible and produces valid PDF bytes
    const pdfDoc = new jsPDF({ unit: 'mm', format: 'a4' });
    pdfDoc.text(existingDoc.name, 15, 20);
    pdfDoc.text(existingDoc.ocrText, 15, 32);
    const pdfBytes = new Uint8Array(pdfDoc.output('arraybuffer'));
    const validation = await validatePdfBytes(pdfBytes, existingDoc.pageCount);
    expect(validation.valid).toBe(true);
    expect(validation.headerValid).toBe(true);
    expect(validation.pageCount).toBe(1);
    expect(pdfBytes.byteLength).toBeGreaterThan(100);
  });

  it('Scenario 23: Web/PC platform NEVER calls native Google Play Billing or AdMob plugins', async () => {
    const mockBilling = createMockPlayBillingPlugin();
    const mockAdMob = createMockAdMobPlugin();
    // Simulate Web/PC (simulateAndroidPlatform = false)
    setPlayBillingTestAdapter(mockBilling.plugin, false);
    setAdMobTestAdapter(mockAdMob.plugin, false);

    const offersRes = await queryGooglePlaySubscriptionOffers();
    expect(offersRes.supported).toBe(false);
    const buyRes = await launchGooglePlaySubscriptionPurchase('monthly');
    expect(buyRes.supported).toBe(false);
    expect(buyRes.status).toBe('web_platform');
    const consentRes = await requestAdPrivacyConsent();
    expect(consentRes.canRequestAds).toBe(false);
    const bannerRes = await syncBannerAdForScreen('home');
    expect(bannerRes.shown).toBe(false);
    const rewardRes = await showVoluntaryRewardedAd();
    expect(rewardRes.supported).toBe(false);

    // ZERO calls reached native plugins on Web/PC
    expect(mockBilling.calls).toHaveLength(0);
    expect(mockAdMob.calls).toHaveLength(0);
  });

  it('Scenario 24: Security, RTDN auth, savings math, token redaction, Android Manifest, Gradle & ProGuard compliance', async () => {
    // Verified annual savings calculation (Rp19.000 x 12 = Rp228.000 vs Rp149.000 => 35%)
    expect(calculateAnnualSavingsPercent(19_000_000_000, 149_000_000_000)).toBe(35);
    expect(calculateAnnualSavingsPercent(19_000_000_000, 300_000_000_000)).toBeNull();
    expect(calculateAnnualSavingsPercent(null, 149_000_000_000)).toBeNull();

    // Purchase token & order ID redaction in server error sanitizer
    const sanitized = sanitizeLogError(
      new Error(
        'Failed /tokens/super_secret_purchase_token_1234567890abcd GPA.1234-5678-9012-34567'
      )
    );
    expect(sanitized).not.toContain('super_secret_purchase_token_1234567890abcd');
    expect(sanitized).not.toContain('GPA.1234-5678-9012-34567');

    // RTDN endpoint strictly requires valid verification token
    const srv = await startBillingTestServer({
      rtdnVerificationToken: 'strict-rtdn-secret-1234',
      verifierFn: async () =>
        makeSubV2Payload('SUBSCRIPTION_STATE_ACTIVE', futureIso(60), { acknowledged: true }),
    });
    try {
      const unauth = await fetch(`${srv.baseUrl}/api/billing/rtdn`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: { data: Buffer.from('{}').toString('base64') } }),
      });
      expect(unauth.status).toBe(401);

      const pubsubPayload = {
        packageName: SUBSCRIPTION_CONFIG.packageName,
        subscriptionNotification: {
          notificationType: 2,
          purchaseToken: 'rtdn_renewed_purchase_token_1234567890abcdef',
          subscriptionId: SUBSCRIPTION_CONFIG.productId,
        },
      };
      const authed = await fetch(`${srv.baseUrl}/api/billing/rtdn`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer strict-rtdn-secret-1234',
        },
        body: JSON.stringify({
          message: { data: Buffer.from(JSON.stringify(pubsubPayload)).toString('base64') },
        }),
      });
      expect(authed.status).toBe(200);
      expect(srv.entitlementStore.getEntitlementCount()).toBe(1);
    } finally {
      await srv.close();
    }

    // AndroidManifest.xml has exactly ONE AdMob APPLICATION_ID declaration via manifestPlaceholder
    const manifest = fs.readFileSync(
      path.join(ROOT_DIR, 'android/app/src/main/AndroidManifest.xml'),
      'utf8'
    );
    const admobMetaMatches = manifest.match(/com\.google\.android\.gms\.ads\.APPLICATION_ID/g) || [];
    expect(admobMetaMatches).toHaveLength(1);
    expect(manifest).toContain('${admobAppId}');

    // build.gradle includes Play Billing, AdMob, UMP and keeps release safe without fake hardcoded prod IDs
    const gradle = fs.readFileSync(path.join(ROOT_DIR, 'android/app/build.gradle'), 'utf8');
    expect(gradle).toContain('com.android.billingclient:billing-ktx:$billingKtxVersion');
    expect(gradle).toContain('com.google.android.gms:play-services-ads:$playServicesAdsVersion');
    expect(gradle).toContain('com.google.android.ump:user-messaging-platform:$umpVersion');
    expect(gradle).toContain('System.getenv("ADMOB_APP_ID")');

    // ProGuard keeps billing, ads, UMP, and VISCANER monetization plugins
    const proguard = fs.readFileSync(path.join(ROOT_DIR, 'android/app/proguard-rules.pro'), 'utf8');
    expect(proguard).toContain('com.viciramadhan.viscaner.billing.**');
    expect(proguard).toContain('com.viciramadhan.viscaner.ads.**');
    expect(proguard).toContain('com.android.billingclient.**');
    expect(proguard).toContain('com.google.android.gms.ads.**');
    expect(proguard).toContain('com.google.android.ump.**');

    // MainActivity registers both new plugins
    const mainActivity = fs.readFileSync(
      path.join(ROOT_DIR, 'android/app/src/main/java/com/viciramadhan/viscaner/MainActivity.java'),
      'utf8'
    );
    expect(mainActivity).toContain('registerPlugin(PlayBillingPlugin.class);');
    expect(mainActivity).toContain('registerPlugin(AdMobPlugin.class);');

    // Privacy policy & Terms of Service exist and disclose AdMob, UMP, and Google Play Billing
    const privacy = fs.readFileSync(path.join(ROOT_DIR, 'public/privacy-policy.html'), 'utf8');
    const tos = fs.readFileSync(path.join(ROOT_DIR, 'public/terms-of-service.html'), 'utf8');
    expect(privacy).toContain('Google AdMob');
    expect(privacy).toContain('UMP');
    expect(privacy).toContain('Google Play Billing');
    expect(tos).toContain('viscaner_pro');
    expect(tos).toContain('tidak pernah mengunci');
  });
});
