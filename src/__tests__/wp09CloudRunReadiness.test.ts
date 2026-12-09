import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import type { AddressInfo } from 'net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createVisCanerApp,
  resolveProductionDistDir,
  resolveServerPort,
  sanitizeLogError,
} from '../../server';
import {
  InMemoryTransactionalFirestoreClient,
  resolveStorageBackendFromEnv,
} from '../server/firestoreClient';
import { PlayBillingVerifier, type GooglePlaySubscriptionV2Payload } from '../server/billingVerifier';
import {
  computeCanonicalRequestHash,
  type PlayIntegrityDecoderFn,
  type PlayIntegrityPolicy,
} from '../server/playIntegrity';
import { computeBodyDigest } from '../server/rateLimit';
import { SUBSCRIPTION_CONFIG } from '../types/monetization';

const ROOT_DIR = path.resolve(__dirname, '..', '..');

const futureIso = (daysFromNow: number): string =>
  new Date(Date.now() + daysFromNow * 86_400_000).toISOString();

const pastIso = (hoursAgo: number): string =>
  new Date(Date.now() - hoursAgo * 3_600_000).toISOString();

function makeSubV2Payload(
  state: NonNullable<GooglePlaySubscriptionV2Payload['subscriptionState']>,
  expiryIso: string,
  opts: {
    productId?: string;
    basePlanId?: string;
    autoRenewEnabled?: boolean;
    acknowledged?: boolean;
    latestOrderId?: string;
  } = {}
): GooglePlaySubscriptionV2Payload {
  return {
    subscriptionState: state,
    acknowledgementState: opts.acknowledged
      ? 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED'
      : 'ACKNOWLEDGEMENT_STATE_PENDING',
    latestOrderId: opts.latestOrderId ?? 'GPA.9900-1122-3344-55667',
    lineItems: [
      {
        productId: opts.productId ?? SUBSCRIPTION_CONFIG.productId,
        expiryTime: expiryIso,
        autoRenewingPlan: {
          autoRenewEnabled: opts.autoRenewEnabled ?? state === 'SUBSCRIPTION_STATE_ACTIVE',
        },
        offerDetails: {
          basePlanId: opts.basePlanId ?? SUBSCRIPTION_CONFIG.basePlans.monthly,
        },
      },
    ],
  };
}

interface CloudRunInstanceHandle {
  baseUrl: string;
  setShuttingDown: (value: boolean) => void;
  setNow: (ms: number) => void;
  acknowledgeCalls: string[];
  close: () => Promise<void>;
}

const activeClosers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (activeClosers.length > 0) {
    const close = activeClosers.pop();
    if (close) await close();
  }
});

async function startCloudRunInstance(options: {
  firestoreClient: InMemoryTransactionalFirestoreClient;
  verifierFn?: (input: {
    packageName: string;
    productId: string;
    basePlanId?: string;
    purchaseToken: string;
  }) => Promise<GooglePlaySubscriptionV2Payload>;
  signingSecret?: string;
  rtdnToken?: string;
  initialNowMs?: number;
  playIntegrityPolicy?: PlayIntegrityPolicy;
  playIntegrityDecoder?: PlayIntegrityDecoderFn;
}): Promise<CloudRunInstanceHandle> {
  let nowMs = options.initialNowMs ?? Date.now();
  const acknowledgeCalls: string[] = [];

  const { app, setShuttingDown } = createVisCanerApp({
    storage: {
      backend: 'firestore',
      firestoreClient: options.firestoreClient,
      firestoreCollectionPrefix: 'viscaner_test',
      requirePersistentStorage: true,
    },
    billing: {
      entitlementSigningSecret:
        options.signingSecret ?? 'wp09-cloudrun-shared-signing-secret-64-chars-ok-1234',
      expectedPackageName: SUBSCRIPTION_CONFIG.packageName,
      rtdnVerificationToken: options.rtdnToken ?? 'wp09-rtdn-webhook-secret-token-2026',
      verifierFn: options.verifierFn,
      acknowledgeFn: async ({ purchaseToken }) => {
        acknowledgeCalls.push(purchaseToken);
        return true;
      },
      nowFn: () => nowMs,
    },
    playIntegrity: options.playIntegrityPolicy
      ? {
          policy: options.playIntegrityPolicy,
          expectedPackageName: SUBSCRIPTION_CONFIG.packageName,
          decoderFn: options.playIntegrityDecoder,
        }
      : { policy: 'optional' },
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  activeClosers.push(close);

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    setShuttingDown,
    setNow: (ms: number) => {
      nowMs = ms;
    },
    acknowledgeCalls,
    close,
  };
}

describe('WP-09 — Google Cloud Run Deployment Readiness', () => {
  describe('1. Cloud Run Runtime, Port, Dist Resolution & Health Probes', () => {
    it('resolves PORT env var with Cloud Run 8080 production default and 3000 local default', () => {
      expect(resolveServerPort({ PORT: '8080', NODE_ENV: 'production' })).toBe(8080);
      expect(resolveServerPort({ PORT: '9095' })).toBe(9095);
      expect(resolveServerPort({ NODE_ENV: 'production' })).toBe(8080);
      expect(resolveServerPort({ K_SERVICE: 'viscaner-backend' })).toBe(8080);
      expect(resolveServerPort({ NODE_ENV: 'development' })).toBe(3000);
      expect(resolveServerPort({ PORT: 'invalid', NODE_ENV: 'development' })).toBe(3000);
    });

    it('resolves storage backend cleanly for Firestore Cloud Run vs local file development', () => {
      expect(
        resolveStorageBackendFromEnv({
          storageBackend: 'firestore',
          firestoreProjectId: 'viscaner-prod',
        })
      ).toMatchObject({
        mode: 'firestore',
        projectId: 'viscaner-prod',
        databaseId: '(default)',
      });

      expect(
        resolveStorageBackendFromEnv({
          storageBackend: 'firestore',
          firestoreProjectId: 'viscaner-gcp',
          firestoreCollectionPrefix: 'custom_prefix',
        })
      ).toMatchObject({
        mode: 'firestore',
        projectId: 'viscaner-gcp',
      });

      expect(resolveStorageBackendFromEnv({ storageBackend: 'file' })).toMatchObject({
        mode: 'file',
      });
    });

    it('resolves production dist directory whether invoked from repo root or dist-server/', () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'viscaner-dist-check-'));
      try {
        const distDir = path.join(tmpRoot, 'dist');
        const distServerDir = path.join(tmpRoot, 'dist-server');
        fs.mkdirSync(distDir, { recursive: true });
        fs.mkdirSync(distServerDir, { recursive: true });
        fs.writeFileSync(path.join(distDir, 'index.html'), '<html></html>', 'utf8');

        expect(resolveProductionDistDir(tmpRoot)).toBe(distDir);
        expect(resolveProductionDistDir(distServerDir)).toBe(distDir);
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    it('exposes /health with 200 ready and 503 draining during graceful shutdown, plus safe /api/health', async () => {
      const sharedDb = new InMemoryTransactionalFirestoreClient();
      const instance = await startCloudRunInstance({ firestoreClient: sharedDb });

      const readyRes = await fetch(`${instance.baseUrl}/health`);
      expect(readyRes.status).toBe(200);
      const readyBody = await readyRes.json();
      expect(readyBody).toMatchObject({
        ok: true,
        status: 'ready',
        storageBackend: 'firestore',
      });

      const apiHealthRes = await fetch(`${instance.baseUrl}/api/health`);
      expect(apiHealthRes.status).toBe(200);
      const apiHealthText = await apiHealthRes.text();
      const apiHealth = JSON.parse(apiHealthText);
      expect(apiHealth.storage).toMatchObject({
        backend: 'firestore',
        persistentMultiInstance: true,
        signingSecretConfigured: true,
      });
      expect(apiHealth.monetization).toMatchObject({
        rtdnConfigured: true,
      });
      // Must never leak signing secret or RTDN token
      expect(apiHealthText).not.toContain('wp09-cloudrun-shared-signing-secret');
      expect(apiHealthText).not.toContain('wp09-rtdn-webhook-secret-token');

      // Simulate SIGTERM graceful draining
      instance.setShuttingDown(true);
      const drainingRes = await fetch(`${instance.baseUrl}/health`);
      expect(drainingRes.status).toBe(503);
      const drainingBody = await drainingRes.json();
      expect(drainingBody).toMatchObject({
        ok: false,
        status: 'draining',
      });
    });

    it('fails fast when REQUIRE_PERSISTENT_STORAGE=true but Firestore is not configured', () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viscaner-wp09-failfast-'));
      try {
        expect(() =>
          createVisCanerApp({
            quotaStorePath: path.join(tmpDir, 'quota.json'),
            storage: {
              backend: 'file',
              requirePersistentStorage: true,
            },
            billing: {
              entitlementStorePath: path.join(tmpDir, 'entitlements.json'),
            },
          })
        ).toThrow(/REQUIRE_PERSISTENT_STORAGE/);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe('2. Multi-Instance Firestore Persistence & Container Restart Survival', () => {
    it('shares verified Pro entitlements across multiple Cloud Run instances and survives restarts', async () => {
      const sharedDb = new InMemoryTransactionalFirestoreClient();
      const purchaseToken = 'purchase-token-multi-instance-pro-001';
      const verifierFn = async () =>
        makeSubV2Payload('SUBSCRIPTION_STATE_ACTIVE', futureIso(30), {
          basePlanId: SUBSCRIPTION_CONFIG.basePlans.yearly,
          acknowledged: false,
        });

      const instanceA = await startCloudRunInstance({ firestoreClient: sharedDb, verifierFn });
      const instanceB = await startCloudRunInstance({ firestoreClient: sharedDb, verifierFn });

      // 1. Instance A verifies purchase
      const verifyRes = await fetch(`${instanceA.baseUrl}/api/billing/verify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-viscaner-install-id': 'dev_cloud_0001',
        },
        body: JSON.stringify({
          packageName: SUBSCRIPTION_CONFIG.packageName,
          productId: SUBSCRIPTION_CONFIG.productId,
          basePlanId: SUBSCRIPTION_CONFIG.basePlans.yearly,
          purchaseToken,
        }),
      });
      expect(verifyRes.status).toBe(200);
      const verifyBody = await verifyRes.json();
      expect(verifyBody.verified).toBe(true);
      expect(verifyBody.entitlement.status).toBe('PRO_ACTIVE');
      expect(verifyBody.entitlement.isProActive).toBe(true);
      expect(verifyBody.entitlement.entitlementToken).toMatch(/^vsc1\./);
      expect(instanceA.acknowledgeCalls).toEqual([purchaseToken]);

      const sessionToken = verifyBody.entitlement.entitlementToken as string;

      // 2. Instance B immediately recognizes Pro entitlement from shared Firestore
      const statusBRes = await fetch(`${instanceB.baseUrl}/api/billing/status`, {
        headers: {
          'x-viscaner-install-id': 'dev_cloud_0001',
          'x-viscaner-entitlement-token': sessionToken,
        },
      });
      expect(statusBRes.status).toBe(200);
      const statusB = await statusBRes.json();
      expect(statusB.entitlement.status).toBe('PRO_ACTIVE');
      expect(statusB.entitlement.isProActive).toBe(true);
      expect(statusB.entitlement.adsDisabled).toBe(true);

      // 3. Simulate container restart: close Instance A, boot Instance C against same Firestore
      await instanceA.close();
      const instanceC = await startCloudRunInstance({ firestoreClient: sharedDb, verifierFn });
      const statusCRes = await fetch(`${instanceC.baseUrl}/api/billing/status`, {
        headers: {
          'x-viscaner-install-id': 'dev_cloud_0001',
          'x-viscaner-entitlement-token': sessionToken,
        },
      });
      expect(statusCRes.status).toBe(200);
      const statusC = await statusCRes.json();
      expect(statusC.entitlement.status).toBe('PRO_ACTIVE');
      expect(statusC.entitlement.isProActive).toBe(true);
      expect(statusC.entitlement.basePlanId).toBe(SUBSCRIPTION_CONFIG.basePlans.yearly);
    });

    it('propagates RTDN SUBSCRIPTION_REVOKED (notificationType=12) immediately across all instances', async () => {
      const sharedDb = new InMemoryTransactionalFirestoreClient();
      const purchaseToken = 'purchase-token-rtdn-revoke-002';
      const verifierFn = async () =>
        makeSubV2Payload('SUBSCRIPTION_STATE_ACTIVE', futureIso(30), { acknowledged: true });

      const instanceA = await startCloudRunInstance({ firestoreClient: sharedDb, verifierFn });
      const instanceB = await startCloudRunInstance({ firestoreClient: sharedDb, verifierFn });

      const verifyRes = await fetch(`${instanceA.baseUrl}/api/billing/verify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-viscaner-install-id': 'dev_revoke_001',
        },
        body: JSON.stringify({
          packageName: SUBSCRIPTION_CONFIG.packageName,
          productId: SUBSCRIPTION_CONFIG.productId,
          purchaseToken,
        }),
      });
      const verifyBody = await verifyRes.json();
      expect(verifyBody.entitlement.status).toBe('PRO_ACTIVE');
      const sessionToken = verifyBody.entitlement.entitlementToken as string;

      // Google Play sends RTDN notificationType 12 (SUBSCRIPTION_REVOKED) to Instance B
      const rtdnPayload = {
        packageName: SUBSCRIPTION_CONFIG.packageName,
        subscriptionNotification: {
          notificationType: 12,
          purchaseToken,
          subscriptionId: SUBSCRIPTION_CONFIG.productId,
        },
      };
      const rtdnRes = await fetch(`${instanceB.baseUrl}/api/billing/rtdn`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer wp09-rtdn-webhook-secret-token-2026',
        },
        body: JSON.stringify({
          message: {
            data: Buffer.from(JSON.stringify(rtdnPayload), 'utf8').toString('base64'),
          },
        }),
      });
      expect(rtdnRes.status).toBe(200);
      const rtdnBody = await rtdnRes.json();
      expect(rtdnBody.handled).toBe('subscription_revoked');
      expect(rtdnBody.status).toBe('PRO_EXPIRED');

      // Instance A immediately sees PRO_EXPIRED (revoked, Pro deactivated, ads re-enabled)
      const statusARes = await fetch(`${instanceA.baseUrl}/api/billing/status`, {
        headers: {
          'x-viscaner-install-id': 'dev_revoke_001',
          'x-viscaner-entitlement-token': sessionToken,
        },
      });
      const statusA = await statusARes.json();
      expect(statusA.entitlement.status).toBe('PRO_EXPIRED');
      expect(statusA.entitlement.isProActive).toBe(false);
      expect(statusA.entitlement.adsDisabled).toBe(false);
    });
  });

  describe('3. Google Play Billing Lifecycle on Firestore & Package Alias', () => {
    it('handles Pending, Active+Ack, Grace Period, Account Hold, Cancelled+Expired, and Restore on Firestore', async () => {
      const sharedDb = new InMemoryTransactionalFirestoreClient();
      let payload = makeSubV2Payload('SUBSCRIPTION_STATE_PENDING', futureIso(30));

      const instance = await startCloudRunInstance({
        firestoreClient: sharedDb,
        verifierFn: async () => payload,
      });
      const token = 'purchase-token-lifecycle-003';

      // 1. Pending -> HTTP 202 pending, Pro NOT granted, must NOT acknowledge
      const pendingRes = await fetch(`${instance.baseUrl}/api/billing/verify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-viscaner-install-id': 'dev_life_0001',
        },
        body: JSON.stringify({
          packageName: SUBSCRIPTION_CONFIG.packageName,
          productId: SUBSCRIPTION_CONFIG.productId,
          purchaseToken: token,
        }),
      });
      expect(pendingRes.status).toBe(202);
      const pendingBody = await pendingRes.json();
      expect(pendingBody.pending).toBe(true);
      expect(pendingBody.code).toBe('PENDING_PAYMENT');
      expect(pendingBody.entitlement.isProActive).toBe(false);
      expect(instance.acknowledgeCalls).toHaveLength(0);

      // 2. Active -> PRO_ACTIVE + acknowledged
      payload = makeSubV2Payload('SUBSCRIPTION_STATE_ACTIVE', futureIso(30), { acknowledged: false });
      const activeRes = await fetch(`${instance.baseUrl}/api/billing/verify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-viscaner-install-id': 'dev_life_0001',
        },
        body: JSON.stringify({
          packageName: SUBSCRIPTION_CONFIG.packageName,
          productId: SUBSCRIPTION_CONFIG.productId,
          purchaseToken: token,
        }),
      });
      expect(activeRes.status).toBe(200);
      const activeBody = await activeRes.json();
      expect(activeBody.entitlement.status).toBe('PRO_ACTIVE');
      expect(activeBody.entitlement.isProActive).toBe(true);
      expect(instance.acknowledgeCalls).toEqual([token]);

      // 3. Grace Period -> still PRO_ACTIVE via restore
      payload = makeSubV2Payload('SUBSCRIPTION_STATE_IN_GRACE_PERIOD', futureIso(3), {
        acknowledged: true,
      });
      const graceRes = await fetch(`${instance.baseUrl}/api/billing/restore`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-viscaner-install-id': 'dev_life_0001',
        },
        body: JSON.stringify({
          purchases: [
            {
              packageName: SUBSCRIPTION_CONFIG.packageName,
              productId: SUBSCRIPTION_CONFIG.productId,
              purchaseToken: token,
            },
          ],
        }),
      });
      const graceBody = await graceRes.json();
      expect(graceBody.restored).toBe(true);
      expect(graceBody.entitlement.status).toBe('PRO_IN_GRACE_PERIOD');
      expect(graceBody.entitlement.isProActive).toBe(true);

      // 4. Account Hold -> PRO_ON_HOLD (Pro suspended)
      payload = makeSubV2Payload('SUBSCRIPTION_STATE_ON_HOLD', futureIso(10), {
        acknowledged: true,
      });
      const holdRes = await fetch(`${instance.baseUrl}/api/billing/verify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-viscaner-install-id': 'dev_life_0001',
        },
        body: JSON.stringify({
          packageName: SUBSCRIPTION_CONFIG.packageName,
          productId: SUBSCRIPTION_CONFIG.productId,
          purchaseToken: token,
        }),
      });
      const holdBody = await holdRes.json();
      expect(holdBody.entitlement.status).toBe('PRO_ON_HOLD');
      expect(holdBody.entitlement.isProActive).toBe(false);

      // 5. Cancelled with past expiry -> PRO_EXPIRED
      payload = makeSubV2Payload('SUBSCRIPTION_STATE_CANCELED', pastIso(2), {
        acknowledged: true,
        autoRenewEnabled: false,
      });
      const expiredRes = await fetch(`${instance.baseUrl}/api/billing/verify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-viscaner-install-id': 'dev_life_0001',
        },
        body: JSON.stringify({
          packageName: SUBSCRIPTION_CONFIG.packageName,
          productId: SUBSCRIPTION_CONFIG.productId,
          purchaseToken: token,
        }),
      });
      const expiredBody = await expiredRes.json();
      expect(expiredBody.entitlement.status).toBe('PRO_EXPIRED');
      expect(expiredBody.entitlement.isProActive).toBe(false);
    });

    it('supports GOOGLE_PLAY_APPLICATION_ID environment alias in PlayBillingVerifier', async () => {
      const prevPkg = process.env.GOOGLE_PLAY_PACKAGE_NAME;
      const prevAppId = process.env.GOOGLE_PLAY_APPLICATION_ID;
      try {
        delete process.env.GOOGLE_PLAY_PACKAGE_NAME;
        process.env.GOOGLE_PLAY_APPLICATION_ID = 'com.viciramadhan.viscaner';

        const verifier = new PlayBillingVerifier({
          verifierFn: async () =>
            makeSubV2Payload('SUBSCRIPTION_STATE_ACTIVE', futureIso(15), { acknowledged: true }),
        });

        const mismatch = await verifier.verifyAndAcknowledge({
          packageName: 'com.other.fakeapp',
          productId: SUBSCRIPTION_CONFIG.productId,
          purchaseToken: 'tok-pkg-check-001',
        });
        expect(mismatch.valid).toBe(false);
        expect(mismatch.code).toBe('PACKAGE_MISMATCH');

        const match = await verifier.verifyAndAcknowledge({
          packageName: 'com.viciramadhan.viscaner',
          productId: SUBSCRIPTION_CONFIG.productId,
          purchaseToken: 'tok-pkg-check-002',
        });
        expect(match.valid).toBe(true);
        expect(match.status).toBe('PRO_ACTIVE');
      } finally {
        if (prevPkg === undefined) delete process.env.GOOGLE_PLAY_PACKAGE_NAME;
        else process.env.GOOGLE_PLAY_PACKAGE_NAME = prevPkg;
        if (prevAppId === undefined) delete process.env.GOOGLE_PLAY_APPLICATION_ID;
        else process.env.GOOGLE_PLAY_APPLICATION_ID = prevAppId;
      }
    });
  });

  describe('4. Concurrency, Single-Use Refund, Reward & Play Integrity Anti-Replay', () => {
    it('enforces exact Free daily quota under 10 parallel requests across 2 Cloud Run instances', async () => {
      const sharedDb = new InMemoryTransactionalFirestoreClient();
      const instanceA = await startCloudRunInstance({ firestoreClient: sharedDb });
      const instanceB = await startCloudRunInstance({ firestoreClient: sharedDb });

      const installId = 'dev_parallel_race_001';
      // ai_translate Free daily limit is 2. Fire 10 simultaneous requests across A and B.
      const requests = Array.from({ length: 10 }, (_, idx) => {
        const target = idx % 2 === 0 ? instanceA.baseUrl : instanceB.baseUrl;
        return fetch(`${target}/api/billing/quota/consume`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-viscaner-install-id': installId,
          },
          body: JSON.stringify({ feature: 'ai_translate', action: 'consume' }),
        }).then(async (res) => ({ status: res.status, body: await res.json() }));
      });

      const results = await Promise.all(requests);
      const allowed = results.filter((r) => r.status === 200 && r.body.allowed === true);
      const blocked = results.filter(
        (r) =>
          r.status === 429 &&
          r.body.allowed === false &&
          r.body.code === 'FEATURE_DAILY_QUOTA_EXCEEDED'
      );

      expect(allowed).toHaveLength(2);
      expect(blocked).toHaveLength(8);
      const reservationIds = new Set(allowed.map((r) => r.body.reservationId));
      expect(reservationIds.size).toBe(2);
    });

    it('enforces single-use reservationId on quota refund and blocks replays or forged refunds', async () => {
      const sharedDb = new InMemoryTransactionalFirestoreClient();
      const instanceA = await startCloudRunInstance({ firestoreClient: sharedDb });
      const instanceB = await startCloudRunInstance({ firestoreClient: sharedDb });

      const installId = 'dev_refund_guard_001';

      // 1. Consume 1 unit on Instance A
      const consumeRes = await fetch(`${instanceA.baseUrl}/api/billing/quota/consume`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-viscaner-install-id': installId,
        },
        body: JSON.stringify({ feature: 'ai_translate', action: 'consume' }),
      });
      expect(consumeRes.status).toBe(200);
      const consumeBody = await consumeRes.json();
      expect(consumeBody.quota.usedToday).toBe(1);
      expect(consumeBody.reservationId).toMatch(/^rsv_[a-f0-9]{24}$/);

      // 2. Missing reservationId -> rejected with 400
      const missingRes = await fetch(`${instanceA.baseUrl}/api/billing/quota/consume`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-viscaner-install-id': installId,
        },
        body: JSON.stringify({ feature: 'ai_translate', action: 'refund' }),
      });
      expect(missingRes.status).toBe(400);
      expect((await missingRes.json()).code).toBe('INVALID_RESERVATION');

      // 3. Cross-device refund attempt -> rejected with 400
      const wrongDeviceRes = await fetch(`${instanceB.baseUrl}/api/billing/quota/consume`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-viscaner-install-id': 'dev_attacker_0099',
        },
        body: JSON.stringify({
          feature: 'ai_translate',
          action: 'refund',
          reservationId: consumeBody.reservationId,
        }),
      });
      expect(wrongDeviceRes.status).toBe(400);
      expect((await wrongDeviceRes.json()).code).toBe('INVALID_RESERVATION');

      // 4. Valid refund on Instance B -> succeeds once and restores quota
      const refundRes = await fetch(`${instanceB.baseUrl}/api/billing/quota/consume`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-viscaner-install-id': installId,
        },
        body: JSON.stringify({
          feature: 'ai_translate',
          action: 'refund',
          reservationId: consumeBody.reservationId,
        }),
      });
      expect(refundRes.status).toBe(200);
      const refundBody = await refundRes.json();
      expect(refundBody.refunded).toBe(true);
      expect(refundBody.quota.usedToday).toBe(0);

      // 5. Replay same reservationId on Instance A -> rejected with 400 ALREADY_REFUNDED
      const replayRes = await fetch(`${instanceA.baseUrl}/api/billing/quota/consume`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-viscaner-install-id': installId,
        },
        body: JSON.stringify({
          feature: 'ai_translate',
          action: 'refund',
          reservationId: consumeBody.reservationId,
        }),
      });
      expect(replayRes.status).toBe(400);
      expect((await replayRes.json()).code).toBe('ALREADY_REFUNDED');
    });

    it('blocks duplicate rewarded-ad credit claims across separate Cloud Run instances', async () => {
      const sharedDb = new InMemoryTransactionalFirestoreClient();
      const instanceA = await startCloudRunInstance({ firestoreClient: sharedDb });
      const instanceB = await startCloudRunInstance({ firestoreClient: sharedDb });

      const payload = {
        feature: 'ai_translate',
        rewardNonce: 'reward-nonce-cross-instance-001',
        rewardVerified: true,
      };

      const first = await fetch(`${instanceA.baseUrl}/api/billing/reward`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-viscaner-install-id': 'dev_reward_0001',
        },
        body: JSON.stringify(payload),
      });
      expect(first.status).toBe(200);
      expect((await first.json()).granted).toBe(true);

      const second = await fetch(`${instanceB.baseUrl}/api/billing/reward`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-viscaner-install-id': 'dev_reward_0001',
        },
        body: JSON.stringify(payload),
      });
      expect(second.status).toBe(400);
      expect((await second.json()).code).toBe('DUPLICATE_REWARD_NONCE');
    });

    it('blocks Play Integrity replay nonces across separate Cloud Run instances via Firestore', async () => {
      const sharedDb = new InMemoryTransactionalFirestoreClient();
      const installId = 'dev_integrity_001';
      const sharedNonce = 'play-integrity-cross-instance-nonce-123456';
      const rawBodyStr = JSON.stringify({});
      const bodyDigest = computeBodyDigest({}, Buffer.from(rawBodyStr, 'utf8'));
      const expectedHash = computeCanonicalRequestHash({
        method: 'POST',
        path: '/api/ocr',
        installId,
        bodyDigest,
        nonce: sharedNonce,
      });

      const decoder: PlayIntegrityDecoderFn = async () => ({
        tokenPayloadExternal: {
          requestDetails: {
            requestPackageName: SUBSCRIPTION_CONFIG.packageName,
            timestampMillis: String(Date.now()),
            requestHash: expectedHash,
          },
          appIntegrity: {
            appRecognitionVerdict: 'PLAY_RECOGNIZED',
            packageName: SUBSCRIPTION_CONFIG.packageName,
          },
          deviceIntegrity: {
            deviceRecognitionVerdict: ['MEETS_DEVICE_INTEGRITY'],
          },
          accountDetails: {
            appLicensingVerdict: 'LICENSED',
          },
        },
      });

      const instanceA = await startCloudRunInstance({
        firestoreClient: sharedDb,
        playIntegrityPolicy: 'strict',
        playIntegrityDecoder: decoder,
      });
      const instanceB = await startCloudRunInstance({
        firestoreClient: sharedDb,
        playIntegrityPolicy: 'strict',
        playIntegrityDecoder: decoder,
      });

      // Request 1 on Instance A passes Play Integrity (then fails input validation 400 because imageBase64 is missing)
      const resA = await fetch(`${instanceA.baseUrl}/api/ocr`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-viscaner-install-id': installId,
          'x-viscaner-integrity-token': 'mock-valid-integrity-token-aaaa',
          'x-viscaner-nonce': sharedNonce,
        },
        body: rawBodyStr,
      });
      expect(resA.status).toBe(400); // Passed Play Integrity middleware, rejected by /api/ocr body validator

      // Request 2 on Instance B replaying the exact same nonce MUST be blocked with 403
      const resB = await fetch(`${instanceB.baseUrl}/api/ocr`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-viscaner-install-id': installId,
          'x-viscaner-integrity-token': 'mock-valid-integrity-token-aaaa',
          'x-viscaner-nonce': sharedNonce,
        },
        body: rawBodyStr,
      });
      expect(resB.status).toBe(403);
      const bodyB = await resB.json();
      expect(bodyB.code).toBe('PLAY_INTEGRITY_REPLAY_DETECTED');
    });
  });

  describe('5. Security Hardening, Secret Redaction & Deployment Artifacts Audit', () => {
    it('redacts Gemini keys, session tokens, purchase tokens, order IDs, and PEM private keys from logs', () => {
      const leakyMessage = [
        'Failed call with key AIzaSyD1234567890ABCDEFGHIJKLMNOPQRS',
        'session=vsc1.eyJoIjoiYWJjIn0.deadbeefcafebabe0123456789abcdef',
        'purchaseToken=opaque-google-play-secret-token-99999',
        'order=GPA.1234-5678-9012-34567',
        '-----BEGIN PRIVATE KEY-----MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw-----END PRIVATE KEY-----',
      ].join(' | ');

      const safe = sanitizeLogError(new Error(leakyMessage));
      expect(safe).not.toContain('AIzaSyD1234567890');
      expect(safe).not.toContain('deadbeefcafebabe');
      expect(safe).not.toContain('opaque-google-play-secret-token');
      expect(safe).not.toContain('GPA.1234-5678');
      expect(safe).not.toContain('MIIEvQIBADANBg');
      expect(safe).toContain('[REDACTED_API_KEY]');
      expect(safe).toContain('[REDACTED_ENTITLEMENT_TOKEN]');
      expect(safe).toContain('[REDACTED_PURCHASE_TOKEN]');
      expect(safe).toContain('[REDACTED_ORDER_ID]');
      expect(safe).toContain('[REDACTED_PRIVATE_KEY]');
    });

    it('provides production-ready non-root multi-stage Dockerfile and strict .dockerignore', () => {
      const dockerfile = fs.readFileSync(path.join(ROOT_DIR, 'Dockerfile'), 'utf8');
      const dockerignore = fs.readFileSync(path.join(ROOT_DIR, '.dockerignore'), 'utf8');
      const envExample = fs.readFileSync(path.join(ROOT_DIR, '.env.example'), 'utf8');
      const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));

      // Dockerfile requirements
      expect(dockerfile).toContain('FROM node:22-slim AS runner');
      expect(dockerfile).toContain('USER node');
      expect(dockerfile).toContain('ENV NODE_ENV=production');
      expect(dockerfile).toContain('ENV PORT=8080');
      expect(dockerfile).toContain('dist-server/server.mjs');
      expect(dockerfile).toContain('HEALTHCHECK');
      expect(dockerfile).not.toMatch(/GEMINI_API_KEY\s*=/);
      expect(dockerfile).not.toMatch(/ENTITLEMENT_SIGNING_SECRET\s*=/);

      // .dockerignore requirements
      expect(dockerignore).toContain('.env');
      expect(dockerignore).toContain('*service-account*.json');
      expect(dockerignore).toContain('android/');
      expect(dockerignore).toContain('.aistudio/');
      expect(dockerignore).toContain('.viscaner-data/');
      expect(dockerignore).toContain('*.keystore');

      // .env.example requirements
      expect(envExample).toContain('STORAGE_BACKEND=');
      expect(envExample).toContain('REQUIRE_PERSISTENT_STORAGE=');
      expect(envExample).toContain('FIRESTORE_PROJECT_ID=');
      expect(envExample).toContain('GOOGLE_PLAY_APPLICATION_ID=');
      expect(envExample).toContain('ENTITLEMENT_SIGNING_SECRET=');
      expect(envExample).toContain('PLAY_RTDN_VERIFICATION_TOKEN=');
      expect(envExample).not.toContain('BEGIN PRIVATE KEY');

      // package.json scripts preserved + Cloud Run scripts added
      expect(pkg.scripts['build:server']).toContain('dist-server/server.mjs');
      expect(pkg.scripts['start:cloudrun']).toContain('dist-server/server.mjs');
      expect(pkg.scripts.dev).toBe('tsx server.ts');
      expect(pkg.scripts['android:aab:release']).toContain('bundleRelease');
    });
  });
});
