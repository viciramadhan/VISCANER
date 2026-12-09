import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import path from 'path';
import type { AddressInfo } from 'net';
import { afterEach, describe, expect, it } from 'vitest';
import { createVisCanerApp } from '../../server';
import { buildAllowedOriginSet } from '../server/cors';
import {
  GoogleCloudFirestoreClient,
  InMemoryTransactionalFirestoreClient,
  decodeFirestoreValue,
  encodeFirestoreFields,
  encodeFirestoreValue,
} from '../server/firestoreClient';
import { PubSubRtdnAuthenticator, type GoogleJwkKey } from '../server/rtdnAuth';
import type { GooglePlaySubscriptionV2Payload } from '../server/billingVerifier';
import { PersistentEntitlementStore } from '../server/entitlementStore';
import { PersistentQuotaStore } from '../server/quotaStore';
import { SUBSCRIPTION_CONFIG } from '../types/monetization';

const ROOT_DIR = path.resolve(__dirname, '..', '..');

const futureIso = (daysFromNow: number): string =>
  new Date(Date.now() + daysFromNow * 86_400_000).toISOString();

function base64UrlEncode(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function createRsaKeyPairWithJwk(kid: string): {
  privateKey: crypto.KeyObject;
  jwk: GoogleJwkKey;
} {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });
  const exported = publicKey.export({ format: 'jwk' }) as {
    kty: string;
    n: string;
    e: string;
  };
  return {
    privateKey,
    jwk: {
      kid,
      kty: exported.kty,
      alg: 'RS256',
      use: 'sig',
      n: exported.n,
      e: exported.e,
    },
  };
}

function signOidcJwt(
  privateKey: crypto.KeyObject,
  kid: string,
  claims: Record<string, unknown>
): string {
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid }));
  const payload = base64UrlEncode(JSON.stringify(claims));
  const signingInput = `${header}.${payload}`;
  const sig = crypto.sign('RSA-SHA256', Buffer.from(signingInput, 'utf8'), privateKey);
  return `${signingInput}.${base64UrlEncode(sig)}`;
}

function makeSubPayload(
  state: NonNullable<GooglePlaySubscriptionV2Payload['subscriptionState']>,
  expiryIso: string
): GooglePlaySubscriptionV2Payload {
  return {
    subscriptionState: state,
    acknowledgementState: 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED',
    latestOrderId: 'GPA.5544-3322-1100-99887',
    lineItems: [
      {
        productId: SUBSCRIPTION_CONFIG.productId,
        expiryTime: expiryIso,
        autoRenewingPlan: { autoRenewEnabled: state === 'SUBSCRIPTION_STATE_ACTIVE' },
        offerDetails: { basePlanId: SUBSCRIPTION_CONFIG.basePlans.monthly },
      },
    ],
  };
}

const activeClosers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (activeClosers.length > 0) {
    const close = activeClosers.pop();
    if (close) await close();
  }
});

describe('WP-09.1 — Pre-Deployment Validation & Hardening', () => {
  describe('1. CORS & Cloud Run YAML Environment Configuration', () => {
    it('provides secret-free deploy/cloudrun.env.yaml with comma-safe ALLOWED_CORS_ORIGINS and zero wildcards', () => {
      const yamlPath = path.join(ROOT_DIR, 'deploy', 'cloudrun.env.yaml');
      const yaml = fs.readFileSync(yamlPath, 'utf8');
      const guide = fs.readFileSync(path.join(ROOT_DIR, 'docs', 'CLOUD_RUN_DEPLOYMENT_GUIDE.md'), 'utf8');

      // Single YAML key holding comma-separated origins cleanly
      const corsMatch = yaml.match(/^ALLOWED_CORS_ORIGINS:\s*"([^"]*)"/m);
      expect(corsMatch).not.toBeNull();
      const origins = corsMatch![1].split(',').map((s) => s.trim());
      expect(origins).toContain('https://localhost');
      expect(origins).toContain('capacitor://localhost');
      expect(origins.some((o) => o.includes('*'))).toBe(false);
      expect(origins.some((o) => o.startsWith('http://localhost'))).toBe(false);

      // Must contain zero secrets
      expect(yaml).not.toMatch(/^GEMINI_API_KEY:/m);
      expect(yaml).not.toMatch(/^ENTITLEMENT_SIGNING_SECRET:/m);
      expect(yaml).not.toMatch(/^GOOGLE_PLAY_SERVICE_ACCOUNT_JSON:/m);
      expect(yaml).not.toMatch(/^PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON:/m);
      expect(yaml).not.toMatch(/^PLAY_RTDN_VERIFICATION_TOKEN:/m);
      expect(yaml).not.toContain('BEGIN PRIVATE KEY');

      // Production RTDN OIDC configured and static shared token disabled by default
      expect(yaml).toMatch(/^PLAY_RTDN_OIDC_AUDIENCE:/m);
      expect(yaml).toMatch(/^PLAY_RTDN_OIDC_SERVICE_ACCOUNT_EMAIL:/m);
      expect(yaml).toMatch(/^PLAY_RTDN_ALLOW_SHARED_TOKEN:\s*"false"/m);

      // Guide must deploy with --env-vars-file and NOT the broken comma-colliding CORS_ALLOWED_ORIGINS flag
      expect(guide).toContain('--env-vars-file=deploy/cloudrun.env.yaml');
      expect(guide).not.toContain('CORS_ALLOWED_ORIGINS=https://localhost,capacitor://localhost');
    });

    it('reads comma-separated ALLOWED_CORS_ORIGINS as one env var and supports CORS_ALLOWED_ORIGINS alias without wildcards', () => {
      const prevAllowed = process.env.ALLOWED_CORS_ORIGINS;
      const prevAlias = process.env.CORS_ALLOWED_ORIGINS;
      try {
        process.env.ALLOWED_CORS_ORIGINS =
          'https://viscaner.example.com, https://app.viscaner.example.com, https://*.run.app';
        process.env.CORS_ALLOWED_ORIGINS = 'https://backup.viscaner.example.com';

        const allowed = buildAllowedOriginSet({ isProduction: true });
        expect(allowed.has('https://localhost')).toBe(true);
        expect(allowed.has('capacitor://localhost')).toBe(true);
        expect(allowed.has('https://viscaner.example.com')).toBe(true);
        expect(allowed.has('https://app.viscaner.example.com')).toBe(true);
        expect(allowed.has('https://backup.viscaner.example.com')).toBe(true);
        expect(allowed.has('https://*.run.app')).toBe(false);
        expect(allowed.has('http://localhost')).toBe(false);
      } finally {
        if (prevAllowed === undefined) delete process.env.ALLOWED_CORS_ORIGINS;
        else process.env.ALLOWED_CORS_ORIGINS = prevAllowed;
        if (prevAlias === undefined) delete process.env.CORS_ALLOWED_ORIGINS;
        else process.env.CORS_ALLOWED_ORIGINS = prevAlias;
      }
    });
  });

  describe('2. Google Play RTDN — Native Pub/Sub Push OIDC JWT, Deduplication & Out-of-Order Protection', () => {
    it('verifies RS256 Google Pub/Sub Push OIDC JWTs, handles key rotation, and blocks forged/expired/wrong-claim JWTs and legacy tokens in production', async () => {
      const keyV1 = createRsaKeyPairWithJwk('google-key-v1');
      const keyV2 = createRsaKeyPairWithJwk('google-key-v2');
      let currentKeys: GoogleJwkKey[] = [keyV1.jwk];
      let jwksFetchCount = 0;

      const expectedAudience = 'https://viscaner-backend.a.run.app/api/billing/rtdn';
      const expectedEmail = 'viscaner-pubsub-push@viscaner-prod.iam.gserviceaccount.com';
      const fixedNowMs = Date.now();
      const nowSec = Math.floor(fixedNowMs / 1000);

      const auth = new PubSubRtdnAuthenticator({
        oidcAudience: expectedAudience,
        oidcServiceAccountEmail: expectedEmail,
        sharedVerificationToken: 'legacy-shared-secret-that-should-be-blocked-in-prod',
        isProduction: true,
        nowFn: () => fixedNowMs,
        fetchFn: (async () => {
          jwksFetchCount += 1;
          return new Response(JSON.stringify({ keys: currentKeys }), {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              'Cache-Control': 'public, max-age=3600',
            },
          });
        }) as typeof fetch,
      });

      expect(auth.getAuthMode()).toBe('oidc');
      expect(auth.isSharedTokenEnabled()).toBe(false);

      // 1. Valid RS256 OIDC JWT passes
      const validJwt = signOidcJwt(keyV1.privateKey, 'google-key-v1', {
        iss: 'https://accounts.google.com',
        aud: expectedAudience,
        email: expectedEmail,
        email_verified: true,
        iat: nowSec - 10,
        exp: nowSec + 300,
      });
      const okRes = await auth.verifyRequestHeaders({ authorization: `Bearer ${validJwt}` });
      expect(okRes.authenticated).toBe(true);
      expect(okRes.method).toBe('oidc_jwt');
      expect(jwksFetchCount).toBe(1);

      // 2. Legacy shared token is REJECTED in production mode (OIDC enforced)
      const legacyRejected = await auth.verifyRequestHeaders({
        authorization: 'Bearer legacy-shared-secret-that-should-be-blocked-in-prod',
      });
      expect(legacyRejected.authenticated).toBe(false);
      expect(legacyRejected.code).toBe('RTDN_UNAUTHORIZED');

      // 3. Wrong audience rejected
      const badAudJwt = signOidcJwt(keyV1.privateKey, 'google-key-v1', {
        iss: 'https://accounts.google.com',
        aud: 'https://evil.example.com/api/billing/rtdn',
        email: expectedEmail,
        email_verified: true,
        iat: nowSec - 10,
        exp: nowSec + 300,
      });
      expect(
        (await auth.verifyRequestHeaders({ authorization: `Bearer ${badAudJwt}` })).code
      ).toBe('RTDN_OIDC_INVALID_CLAIMS');

      // 4. Unverified or wrong email rejected
      const badEmailJwt = signOidcJwt(keyV1.privateKey, 'google-key-v1', {
        iss: 'https://accounts.google.com',
        aud: expectedAudience,
        email: 'attacker@evil.iam.gserviceaccount.com',
        email_verified: true,
        iat: nowSec - 10,
        exp: nowSec + 300,
      });
      expect(
        (await auth.verifyRequestHeaders({ authorization: `Bearer ${badEmailJwt}` })).code
      ).toBe('RTDN_OIDC_INVALID_CLAIMS');

      // 5. Expired JWT rejected
      const expiredJwt = signOidcJwt(keyV1.privateKey, 'google-key-v1', {
        iss: 'https://accounts.google.com',
        aud: expectedAudience,
        email: expectedEmail,
        email_verified: true,
        iat: nowSec - 600,
        exp: nowSec - 120,
      });
      expect(
        (await auth.verifyRequestHeaders({ authorization: `Bearer ${expiredJwt}` })).code
      ).toBe('RTDN_OIDC_EXPIRED');

      // 6. Tampered signature rejected
      const tamperedJwt = `${validJwt.slice(0, -6)}AAAAAA`;
      expect(
        (await auth.verifyRequestHeaders({ authorization: `Bearer ${tamperedJwt}` })).code
      ).toBe('RTDN_OIDC_INVALID_SIGNATURE');

      // 7. Key rotation (new kid triggers automatic JWKS refresh and succeeds)
      currentKeys = [keyV1.jwk, keyV2.jwk];
      const rotatedJwt = signOidcJwt(keyV2.privateKey, 'google-key-v2', {
        iss: 'https://accounts.google.com',
        aud: expectedAudience,
        email: expectedEmail,
        email_verified: true,
        iat: nowSec - 5,
        exp: nowSec + 300,
      });
      const rotatedRes = await auth.verifyRequestHeaders({ authorization: `Bearer ${rotatedJwt}` });
      expect(rotatedRes.authenticated).toBe(true);
      expect(jwksFetchCount).toBe(2);
    });

    it('deduplicates repeated Pub/Sub messageIds and ignores stale out-of-order RTDN notifications across Cloud Run instances', async () => {
      const sharedDb = new InMemoryTransactionalFirestoreClient();
      const { privateKey, jwk } = createRsaKeyPairWithJwk('rtdn-e2e-key');
      const audience = 'https://viscaner-api.a.run.app/api/billing/rtdn';
      const pushSa = 'viscaner-pubsub-push@viscaner-prod.iam.gserviceaccount.com';
      const purchaseToken = 'purchase-token-rtdn-order-test-001';
      let verifyCalls = 0;

      const startInstance = async () => {
        const { app } = createVisCanerApp({
          storage: {
            backend: 'firestore',
            firestoreClient: sharedDb,
            requirePersistentStorage: true,
          },
          billing: {
            entitlementSigningSecret: 'wp091-shared-hmac-secret-at-least-32-chars-ok',
            expectedPackageName: SUBSCRIPTION_CONFIG.packageName,
            rtdnAuth: {
              oidcAudience: audience,
              oidcServiceAccountEmail: pushSa,
              isProduction: true,
              fetchFn: (async () =>
                new Response(JSON.stringify({ keys: [jwk] }), {
                  status: 200,
                  headers: { 'Content-Type': 'application/json' },
                })) as typeof fetch,
            },
            verifierFn: async () => {
              verifyCalls += 1;
              return makeSubPayload('SUBSCRIPTION_STATE_ACTIVE', futureIso(30));
            },
            acknowledgeFn: async () => true,
          },
        });
        const srv = http.createServer(app);
        await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
        const { port } = srv.address() as AddressInfo;
        activeClosers.push(() => new Promise<void>((r) => srv.close(() => r())));
        return `http://127.0.0.1:${port}`;
      };

      const urlA = await startInstance();
      const urlB = await startInstance();

      const makePushJwt = () => {
        const nowSec = Math.floor(Date.now() / 1000);
        return signOidcJwt(privateKey, 'rtdn-e2e-key', {
          iss: 'https://accounts.google.com',
          aud: audience,
          email: pushSa,
          email_verified: true,
          iat: nowSec - 5,
          exp: nowSec + 300,
        });
      };

      // Check /api/health reports rtdnAuthMode === 'oidc'
      const health = await (await fetch(`${urlA}/api/health`)).json();
      expect(health.monetization.rtdnConfigured).toBe(true);
      expect(health.monetization.rtdnAuthMode).toBe('oidc');

      // Initial verify to obtain session token
      const verifyResp = await (
        await fetch(`${urlA}/api/billing/verify`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-viscaner-install-id': 'dev_rtdn_0001' },
          body: JSON.stringify({
            packageName: SUBSCRIPTION_CONFIG.packageName,
            productId: SUBSCRIPTION_CONFIG.productId,
            purchaseToken,
          }),
        })
      ).json();
      const sessionToken = verifyResp.entitlement.entitlementToken as string;
      const baseEventTime = Date.now();
      verifyCalls = 0;

      // 1. Newer renewal arrives FIRST on Instance A (eventTime = T + 10_000, messageId = msg-renew-2)
      const renewalBody = {
        message: {
          messageId: 'msg-renew-2',
          data: Buffer.from(
            JSON.stringify({
              packageName: SUBSCRIPTION_CONFIG.packageName,
              eventTimeMillis: String(baseEventTime + 10_000),
              subscriptionNotification: {
                notificationType: 2, // SUBSCRIPTION_RENEWED
                purchaseToken,
                subscriptionId: SUBSCRIPTION_CONFIG.productId,
              },
            })
          ).toString('base64'),
        },
      };
      const res1 = await fetch(`${urlA}/api/billing/rtdn`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${makePushJwt()}`,
        },
        body: JSON.stringify(renewalBody),
      });
      expect(res1.status).toBe(200);
      const body1 = await res1.json();
      expect(body1).toMatchObject({
        ok: true,
        handled: 'subscription_synced',
        status: 'PRO_ACTIVE',
        authMethod: 'oidc_jwt',
      });
      expect(verifyCalls).toBe(1);

      // 2. Duplicate delivery of exact same messageId ('msg-renew-2') hits Instance B -> skipped BEFORE Play API call!
      const resDup = await fetch(`${urlB}/api/billing/rtdn`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${makePushJwt()}`,
        },
        body: JSON.stringify(renewalBody),
      });
      expect(resDup.status).toBe(200);
      expect(await resDup.json()).toMatchObject({
        ok: true,
        handled: 'duplicate_ignored',
        authMethod: 'oidc_jwt',
      });
      expect(verifyCalls).toBe(1); // Did NOT call Google Play API a second time!

      // 3. Stale out-of-order REVOKED event arrives LATE (eventTime = T < T + 10_000, new messageId = msg-stale-revoke-1)
      const staleRevokeBody = {
        message: {
          messageId: 'msg-stale-revoke-1',
          data: Buffer.from(
            JSON.stringify({
              packageName: SUBSCRIPTION_CONFIG.packageName,
              eventTimeMillis: String(baseEventTime),
              subscriptionNotification: {
                notificationType: 12, // SUBSCRIPTION_REVOKED (older than renewal!)
                purchaseToken,
                subscriptionId: SUBSCRIPTION_CONFIG.productId,
              },
            })
          ).toString('base64'),
        },
      };
      const resStale = await fetch(`${urlB}/api/billing/rtdn`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${makePushJwt()}`,
        },
        body: JSON.stringify(staleRevokeBody),
      });
      expect(resStale.status).toBe(200);
      expect(await resStale.json()).toMatchObject({
        ok: true,
        handled: 'stale_out_of_order_ignored',
        status: 'PRO_ACTIVE',
      });

      // Entitlement on Instance A MUST still be PRO_ACTIVE!
      const statusAfterStale = await (
        await fetch(`${urlA}/api/billing/status`, {
          headers: {
            'x-viscaner-install-id': 'dev_rtdn_0001',
            'x-viscaner-entitlement-token': sessionToken,
          },
        })
      ).json();
      expect(statusAfterStale.entitlement.status).toBe('PRO_ACTIVE');
      expect(statusAfterStale.entitlement.isProActive).toBe(true);

      // 4. Truly NEWER revocation (eventTime = T + 20_000) DOES revoke immediately
      const realRevokeBody = {
        message: {
          messageId: 'msg-real-revoke-3',
          data: Buffer.from(
            JSON.stringify({
              packageName: SUBSCRIPTION_CONFIG.packageName,
              eventTimeMillis: String(baseEventTime + 20_000),
              subscriptionNotification: {
                notificationType: 12,
                purchaseToken,
                subscriptionId: SUBSCRIPTION_CONFIG.productId,
              },
            })
          ).toString('base64'),
        },
      };
      const resRevoke = await fetch(`${urlB}/api/billing/rtdn`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${makePushJwt()}`,
        },
        body: JSON.stringify(realRevokeBody),
      });
      expect(resRevoke.status).toBe(200);
      expect(await resRevoke.json()).toMatchObject({
        ok: true,
        handled: 'subscription_revoked',
        status: 'PRO_EXPIRED',
      });

      const statusAfterRevoke = await (
        await fetch(`${urlA}/api/billing/status`, {
          headers: {
            'x-viscaner-install-id': 'dev_rtdn_0001',
            'x-viscaner-entitlement-token': sessionToken,
          },
        })
      ).json();
      expect(statusAfterRevoke.entitlement.status).toBe('PRO_EXPIRED');
      expect(statusAfterRevoke.entitlement.isProActive).toBe(false);
    });
  });

  describe('3. Firestore Native Timestamp TTL Compatibility & Safe Deletion Semantics', () => {
    it('encodes Date values to native Firestore timestampValue (RFC 3339) and writes expireAt on all ephemeral collections only', async () => {
      const sampleDate = new Date('2026-12-20T12:34:56.789Z');
      const encoded = encodeFirestoreValue(sampleDate);
      expect(encoded).toEqual({ timestampValue: '2026-12-20T12:34:56.789Z' });
      const decoded = decodeFirestoreValue(encoded);
      expect(decoded).toBeInstanceOf(Date);
      expect((decoded as Date).toISOString()).toBe('2026-12-20T12:34:56.789Z');

      const sharedDb = new InMemoryTransactionalFirestoreClient();
      const entitlementStore = new PersistentEntitlementStore('/tmp/unused-ent.json', 'sec-32-chars-min-ok-123456789012', {
        firestoreClient: sharedDb,
      });
      const quotaStore = new PersistentQuotaStore(
        '/tmp/unused-q.json',
        { dailyPerInstall: 40, dailyPerIp: 80, dailyUnverifiedIp: 25, dailyGlobal: 2000 },
        { firestoreClient: sharedDb }
      );

      const nowMs = Date.now();

      // 1. Entitlement record must NOT have expireAt (permanent lifecycle state)
      const upserted = await entitlementStore.upsertVerifiedEntitlementAsync({
        purchaseToken: 'tok-ttl-check-001',
        packageName: SUBSCRIPTION_CONFIG.packageName,
        productId: SUBSCRIPTION_CONFIG.productId,
        basePlanId: 'monthly',
        status: 'PRO_ACTIVE',
        expiryTimeMillis: nowMs + 30 * 86_400_000,
        autoRenewing: true,
        acknowledged: true,
        latestOrderId: 'GPA.1000-2000-3000-40000',
        nowMs,
      });
      const entDoc = await sharedDb.getDocument('entitlements', upserted.record.tokenHash);
      expect(entDoc).not.toBeNull();
      expect(entDoc?.expireAt).toBeUndefined();

      // 2. Feature quota & reservation MUST have native Date expireAt (encodes to timestampValue)
      const consumed = await entitlementStore.consumeFeatureQuotaAsync({
        subjectKey: 'install:ttl-device-01',
        feature: 'ai_translate',
        isProActive: false,
        nowMs,
      });
      expect(consumed.allowed).toBe(true);
      const rsvDoc = await sharedDb.getDocument('quota_reservations', consumed.reservationId!);
      expect(rsvDoc?.expireAt).toBeInstanceOf(Date);
      expect(encodeFirestoreFields(rsvDoc!).expireAt).toHaveProperty('timestampValue');

      // 3. Simulating Firestore TTL deletion of an expired reservation NEVER allows refund inflation
      await sharedDb.deleteDocument('quota_reservations', consumed.reservationId!);
      const refundAfterTtl = await entitlementStore.refundFeatureQuotaAsync({
        subjectKey: 'install:ttl-device-01',
        feature: 'ai_translate',
        reservationId: consumed.reservationId!,
        nowMs: nowMs + 49 * 3_600_000,
      });
      expect(refundAfterTtl.refunded).toBe(false);
      expect(refundAfterTtl.reason).toBe('INVALID_RESERVATION');

      // 4. Reward nonce MUST have native Date expireAt strictly AFTER expiresAtMs
      const rewardRes = await entitlementStore.grantVerifiedRewardCreditAsync({
        subjectKey: 'install:ttl-device-01',
        feature: 'ai_translate',
        rewardNonce: 'nonce-ttl-check-001',
        rewardVerified: true,
        nowMs,
      });
      expect(rewardRes.granted).toBe(true);
      const nonceHash = crypto.createHash('sha256').update('nonce-ttl-check-001').digest('hex').slice(0, 32);
      const rewardDoc = await sharedDb.getDocument('reward_nonces', nonceHash);
      expect(rewardDoc?.expireAt).toBeInstanceOf(Date);
      expect((rewardDoc?.expireAt as Date).getTime()).toBeGreaterThan(Number(rewardDoc?.expiresAtMs));

      // 5. Play Integrity replay nonce & AI daily quotas MUST have native Date expireAt
      const nonceOk = await quotaStore.consumeReplayNonceAsync('integrity-ttl-nonce-1', 600_000, nowMs);
      expect(nonceOk).toBe(true);
      const piHash = crypto.createHash('sha256').update('integrity-ttl-nonce-1').digest('hex').slice(0, 32);
      const piDoc = await sharedDb.getDocument('play_integrity_nonces', piHash);
      expect(piDoc?.expireAt).toBeInstanceOf(Date);
      expect((piDoc?.expireAt as Date).getTime()).toBeGreaterThan(Number(piDoc?.expiresAtMs));

      const guideText = fs.readFileSync(
        path.join(ROOT_DIR, 'docs', 'CLOUD_RUN_DEPLOYMENT_GUIDE.md'),
        'utf8'
      );
      for (const expectedCol of [
        'viscaner_feature_quotas',
        'viscaner_quota_reservations',
        'viscaner_reward_nonces',
        'viscaner_rtdn_events',
        'viscaner_ai_quota_global',
        'viscaner_ai_quota_install',
        'viscaner_ai_quota_ip',
        'viscaner_play_integrity_nonces',
      ]) {
        expect(guideText).toContain(expectedCol);
      }

      const aiQuota = await quotaStore.consumeQuotaAsync({
        installId: 'ttl_install_001',
        ipKey: 'iphash001',
        endpoint: '/api/ocr',
        integrityVerified: true,
        nowMs,
      });
      expect(aiQuota.allowed).toBe(true);
      const globalDoc = await sharedDb.getDocument('ai_quota_global', aiQuota.dayKey);
      expect(globalDoc?.expireAt).toBeInstanceOf(Date);
      expect(encodeFirestoreFields(globalDoc!).expireAt).toHaveProperty('timestampValue');
    });
  });

  describe('4. Firestore REST v1 Wire-Protocol, Cloud Run ADC Auth, Retry & Rollback Audit', () => {
    it('authenticates via Cloud Run Metadata Server ADC, retries 401 once after cache invalidation, retries 409 ABORTED, coalesces duplicate writes, and rolls back read-only or permanent errors', async () => {
      const calls: Array<{ url: string; method: string; auth?: string; metadataFlavor?: string; body?: unknown }> = [];
      let metadataCalls = 0;
      let commitCalls = 0;
      let rollbackCalls = 0;
      let simulate401Once = true;
      let simulate409Once = true;

      const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const parsedBody =
          typeof init?.body === 'string' && init.body.startsWith('{')
            ? JSON.parse(init.body)
            : undefined;
        calls.push({
          url,
          method,
          auth: headers.Authorization,
          metadataFlavor: headers['Metadata-Flavor'],
          body: parsedBody,
        });

        // 1. Cloud Run Metadata Server ADC endpoint
        if (url.startsWith('http://metadata.google.internal/')) {
          metadataCalls += 1;
          expect(headers['Metadata-Flavor']).toBe('Google');
          return new Response(
            JSON.stringify({ access_token: `adc-token-${metadataCalls}`, expires_in: 3600 }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }

        // 2. Simulate early 401 on first beginTransaction to verify automatic cache refresh
        if (url.endsWith(':beginTransaction')) {
          if (simulate401Once) {
            simulate401Once = false;
            return new Response(JSON.stringify({ error: { status: 'UNAUTHENTICATED' } }), {
              status: 401,
            });
          }
          return new Response(JSON.stringify({ transaction: `tx-${calls.length}` }), { status: 200 });
        }

        if (url.endsWith(':rollback')) {
          rollbackCalls += 1;
          return new Response('{}', { status: 200 });
        }

        if (url.endsWith(':commit')) {
          commitCalls += 1;
          if (simulate409Once) {
            simulate409Once = false;
            return new Response(JSON.stringify({ error: { status: 'ABORTED' } }), { status: 409 });
          }
          return new Response(JSON.stringify({ commitTime: new Date().toISOString() }), {
            status: 200,
          });
        }

        // Document GET inside transaction
        return new Response('{}', { status: 404 });
      }) as typeof fetch;

      const client = new GoogleCloudFirestoreClient({
        projectId: 'viscaner-prod',
        databaseId: '(default)',
        collectionPrefix: 'viscaner',
        fetchFn: mockFetch,
      });

      // A. Transaction with 401 ADC refresh + 409 ABORTED retry + duplicate tx.set coalescing + timestampValue wire format
      const expireAt = new Date('2026-12-30T00:00:00.000Z');
      const ok = await client.runTransaction(async (tx) => {
        await tx.get('quota_reservations', 'rsv_test_1');
        // Write same doc twice in one transaction -> MUST coalesce into 1 write!
        tx.set('quota_reservations', 'rsv_test_1', { step: 1, expireAt });
        tx.set('quota_reservations', 'rsv_test_1', { step: 2, expireAt });
        return 'committed';
      });

      expect(ok).toBe('committed');
      expect(metadataCalls).toBe(2); // Initial ADC token + 1 automatic refresh on 401
      expect(commitCalls).toBe(2); // First 409 ABORTED, second 200 OK
      expect(rollbackCalls).toBe(1); // Rolled back failed attempt before retry

      const finalCommitCall = calls.filter((c) => c.url.endsWith(':commit')).at(-1)!;
      expect(finalCommitCall.auth).toBe('Bearer adc-token-2');
      const commitPayload = finalCommitCall.body as {
        writes: Array<{ update: { name: string; fields: Record<string, unknown> } }>;
      };
      // Coalesced to strictly 1 write (step: 2) with native Firestore timestampValue!
      expect(commitPayload.writes).toHaveLength(1);
      expect(commitPayload.writes[0].update.fields.step).toEqual({ integerValue: '2' });
      expect(commitPayload.writes[0].update.fields.expireAt).toEqual({
        timestampValue: '2026-12-30T00:00:00.000Z',
      });

      // B. Read-only early-return transaction releases locks via :rollback (zero :commit calls)
      const commitsBeforeReadOnly = commitCalls;
      const rollbacksBeforeReadOnly = rollbackCalls;
      const readOnlyResult = await client.runTransaction(async (tx) => {
        await tx.get('feature_quotas', '2026-12-08__subj1');
        return 'early-exit';
      });
      expect(readOnlyResult).toBe('early-exit');
      expect(commitCalls).toBe(commitsBeforeReadOnly);
      expect(rollbackCalls).toBe(rollbacksBeforeReadOnly + 1);

      // C. Permanent 403 PERMISSION_DENIED must rollback and throw immediately (zero retries!)
      let permAttempts = 0;
      const permClient = new GoogleCloudFirestoreClient({
        projectId: 'viscaner-prod',
        fetchFn: (async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.startsWith('http://metadata.google.internal/')) {
            return new Response(JSON.stringify({ access_token: 'tok-perm', expires_in: 3600 }), {
              status: 200,
            });
          }
          if (url.endsWith(':beginTransaction')) {
            permAttempts += 1;
            return new Response(JSON.stringify({ transaction: 'tx-perm' }), { status: 200 });
          }
          if (url.endsWith(':commit')) {
            return new Response(JSON.stringify({ error: { status: 'PERMISSION_DENIED' } }), {
              status: 403,
            });
          }
          return new Response('{}', { status: 200 });
        }) as typeof fetch,
      });

      await expect(
        permClient.runTransaction(async (tx) => {
          tx.set('entitlements', 'doc1', { status: 'PRO_ACTIVE' });
        }, 5)
      ).rejects.toThrow(/403 PERMISSION_DENIED/);
      expect(permAttempts).toBe(1); // Did NOT waste retries on permanent 403!
    });
  });

  describe('5. Deployment Configuration & Frontend Secret Isolation Audit', () => {
    it('keeps .dockerignore excluding deploy/ and secrets, and ensures no server secret names leak into frontend src/', () => {
      const dockerignore = fs.readFileSync(path.join(ROOT_DIR, '.dockerignore'), 'utf8');
      expect(dockerignore).toContain('deploy/');
      expect(dockerignore).toContain('.env');
      expect(dockerignore).toContain('*service-account*.json');

      // Scan client frontend files (excluding src/server and src/__tests__) for server-only secret vars
      const forbiddenInClient = [
        'GEMINI_API_KEY',
        'ENTITLEMENT_SIGNING_SECRET',
        'GOOGLE_PLAY_SERVICE_ACCOUNT_JSON',
        'PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON',
        'PLAY_RTDN_VERIFICATION_TOKEN',
      ];
      const walk = (dir: string): string[] => {
        const out: string[] = [];
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            if (entry.name === 'server' || entry.name === '__tests__') continue;
            out.push(...walk(full));
          } else if (/\.(ts|tsx)$/.test(entry.name)) {
            out.push(full);
          }
        }
        return out;
      };
      const clientFiles = walk(path.join(ROOT_DIR, 'src'));
      expect(clientFiles.length).toBeGreaterThan(10);
      for (const filePath of clientFiles) {
        const rawContent = fs.readFileSync(filePath, 'utf8');
        // Strip comments so explanatory JSDoc notes ("so GEMINI_API_KEY never ships") aren't false positives,
        // while any executable code or string literal referencing server secrets fails immediately.
        const codeOnly = rawContent
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/^\s*\/\/.*$/gm, '');
        for (const secretName of forbiddenInClient) {
          expect(
            codeOnly,
            `${path.relative(ROOT_DIR, filePath)} must not reference ${secretName} in code`
          ).not.toContain(secretName);
        }
        expect(codeOnly).not.toMatch(/AIza[0-9A-Za-z_-]{20,}/);
      }
    });
  });
});
