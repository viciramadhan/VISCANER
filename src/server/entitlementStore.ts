import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  FEATURE_ACCESS_CONFIG,
  isProEntitlementActive,
  resolveEffectiveEntitlementStatus,
  type EntitlementSnapshot,
  type EntitlementStatus,
  type FeatureQuotaUsage,
  type MonetizedFeatureKey,
  type SubscriptionBasePlanId,
} from '../types/monetization';
import type { FirestoreDocumentClient } from './firestoreClient';

export interface StoredEntitlementRecord {
  tokenHash: string;
  packageName: string;
  productId: string;
  basePlanId: SubscriptionBasePlanId;
  status: EntitlementStatus;
  expiryTimeMillis: number | null;
  autoRenewing: boolean;
  acknowledged: boolean;
  latestOrderIdHash: string | null;
  firstVerifiedAt: number;
  lastVerifiedAt: number;
  verificationCount: number;
}

export interface StoredQuotaReservation {
  reservationId: string;
  subjectKeyHash: string;
  feature: MonetizedFeatureKey;
  dayKey: string;
  refunded: boolean;
  createdAt: number;
  refundedAt: number | null;
}

interface DailyFeatureUsageBucket {
  used: Record<string, Record<string, number>>; // subjectKey -> featureKey -> count
  rewards: Record<string, Record<string, number>>; // subjectKey -> featureKey -> granted credits
}

interface FirestoreFeatureQuotaDoc extends Record<string, unknown> {
  dayKey: string;
  subjectKeyHash: string;
  used: Record<string, number>;
  rewards: Record<string, number>;
  updatedAt: number;
}

interface PersistedEntitlementFile {
  version: 1;
  updatedAt: number;
  entitlements: Record<string, StoredEntitlementRecord>; // tokenHash -> record
  featureQuotaDays: Record<string, DailyFeatureUsageBucket>; // YYYY-MM-DD -> bucket
  processedRewardNonces: Record<string, number>; // nonce -> expiresAtMs
  quotaReservations: Record<string, StoredQuotaReservation>; // reservationId -> reservation
}

const MAX_RETAINED_QUOTA_DAYS = 7;
const MAX_RESERVATION_AGE_MS = 24 * 60 * 60 * 1000;
const ENTITLEMENT_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30d signed lookup handle (expiryTimeMillis is always checked live)
const ALL_FEATURE_KEYS = Object.keys(FEATURE_ACCESS_CONFIG) as MonetizedFeatureKey[];

const COL_ENTITLEMENTS = 'entitlements';
const COL_FEATURE_QUOTAS = 'feature_quotas';
const COL_QUOTA_RESERVATIONS = 'quota_reservations';
const COL_REWARD_NONCES = 'reward_nonces';

function getUtcDayKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function createEmptyStore(nowMs: number): PersistedEntitlementFile {
  return {
    version: 1,
    updatedAt: nowMs,
    entitlements: {},
    featureQuotaDays: {},
    processedRewardNonces: {},
    quotaReservations: {},
  };
}

function createEmptyDayBucket(): DailyFeatureUsageBucket {
  return {
    used: {},
    rewards: {},
  };
}

export function hashPurchaseToken(purchaseToken: string): string {
  return crypto.createHash('sha256').update(purchaseToken.trim()).digest('hex');
}

function hashDocKey(raw: string): string {
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 32);
}

function base64UrlEncode(buf: Buffer | string): string {
  const b = typeof buf === 'string' ? Buffer.from(buf, 'utf8') : buf;
  return b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlDecode(str: string): Buffer {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  return Buffer.from(padded, 'base64');
}

export interface UpsertEntitlementInput {
  purchaseToken: string;
  packageName: string;
  productId: string;
  basePlanId: SubscriptionBasePlanId;
  status: EntitlementStatus;
  expiryTimeMillis: number | null;
  autoRenewing: boolean;
  acknowledged: boolean;
  latestOrderId?: string | null;
  nowMs?: number;
}

export interface FeatureQuotaConsumeResult {
  allowed: boolean;
  reservationId?: string;
  reason?: 'FEATURE_DAILY_QUOTA_EXCEEDED';
  message?: string;
  quota: FeatureQuotaUsage;
  dayKey: string;
}

export interface FeatureQuotaRefundResult {
  refunded: boolean;
  reason?: 'INVALID_RESERVATION' | 'ALREADY_REFUNDED' | 'PRO_USER_NO_REFUND_NEEDED';
  quota?: FeatureQuotaUsage;
}

export interface RewardGrantResult {
  granted: boolean;
  reason?: 'DUPLICATE_REWARD_NONCE' | 'DAILY_REWARD_CAP_REACHED' | 'NOT_VERIFIED';
  message: string;
  quota: FeatureQuotaUsage;
}

export interface EntitlementStoreOptions {
  firestoreClient?: FirestoreDocumentClient | null;
}

/**
 * Persistent server-side entitlement & tamper-resistant Free quota store.
 *
 * Supports two backends:
 * - `firestore`: Managed Google Cloud Firestore with ACID transactions (recommended for Cloud Run).
 * - `file`: Atomic local JSON file + in-process async mutex (for local dev & single-process tests).
 *
 * Security invariants:
 * - Never trusts client-provided isPro flags.
 * - Stores SHA-256 hashes of purchase tokens (never logs plaintext tokens).
 * - Uses single-use reservation IDs so failed-operation quota refunds can only happen once.
 */
export class PersistentEntitlementStore {
  private readonly filePath: string;
  private readonly signingSecret: Buffer;
  private readonly signingSecretConfigured: boolean;
  private readonly firestore: FirestoreDocumentClient | null;
  private state: PersistedEntitlementFile;
  private writeSeq = 0;
  private localMutex: Promise<void> = Promise.resolve();

  constructor(filePath: string, signingSecret?: string, options: EntitlementStoreOptions = {}) {
    this.filePath = path.resolve(filePath);
    const cleanSecret = signingSecret?.trim();
    this.signingSecretConfigured = Boolean(cleanSecret && cleanSecret.length >= 16);
    this.signingSecret = this.signingSecretConfigured
      ? Buffer.from(cleanSecret!, 'utf8')
      : crypto.randomBytes(32);
    this.firestore = options.firestoreClient ?? null;
    this.state = this.firestore ? createEmptyStore(Date.now()) : this.loadFromDisk();
  }

  public getStorageMode(): 'firestore' | 'file' {
    return this.firestore ? 'firestore' : 'file';
  }

  public isPersistentMultiInstance(): boolean {
    return Boolean(this.firestore);
  }

  public isSigningSecretConfigured(): boolean {
    return this.signingSecretConfigured;
  }

  public getStorePath(): string {
    return this.firestore
      ? `firestore://${this.firestore.projectId}/${this.firestore.databaseId}`
      : this.filePath;
  }

  private async runWithLocalMutex<T>(fn: () => Promise<T> | T): Promise<T> {
    let release!: () => void;
    const prev = this.localMutex;
    this.localMutex = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private loadFromDisk(): PersistedEntitlementFile {
    try {
      if (!fs.existsSync(this.filePath)) {
        return createEmptyStore(Date.now());
      }
      const raw = fs.readFileSync(this.filePath, 'utf8');
      if (!raw.trim()) {
        return createEmptyStore(Date.now());
      }
      const parsed = JSON.parse(raw) as Partial<PersistedEntitlementFile>;
      if (parsed && parsed.version === 1) {
        return {
          version: 1,
          updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
          entitlements:
            parsed.entitlements && typeof parsed.entitlements === 'object'
              ? parsed.entitlements
              : {},
          featureQuotaDays:
            parsed.featureQuotaDays && typeof parsed.featureQuotaDays === 'object'
              ? parsed.featureQuotaDays
              : {},
          processedRewardNonces:
            parsed.processedRewardNonces && typeof parsed.processedRewardNonces === 'object'
              ? parsed.processedRewardNonces
              : {},
          quotaReservations:
            parsed.quotaReservations && typeof parsed.quotaReservations === 'object'
              ? parsed.quotaReservations
              : {},
        };
      }
    } catch (err) {
      console.warn(
        '[VISCANER EntitlementStore] Failed to load persisted entitlement file, initializing clean store:',
        err instanceof Error ? err.message : String(err)
      );
    }
    return createEmptyStore(Date.now());
  }

  private pruneOldState(nowMs: number): void {
    const dayKeys = Object.keys(this.state.featureQuotaDays).sort();
    if (dayKeys.length > MAX_RETAINED_QUOTA_DAYS) {
      for (const oldKey of dayKeys.slice(0, dayKeys.length - MAX_RETAINED_QUOTA_DAYS)) {
        delete this.state.featureQuotaDays[oldKey];
      }
    }

    for (const [nonce, exp] of Object.entries(this.state.processedRewardNonces)) {
      if (typeof exp !== 'number' || exp <= nowMs) {
        delete this.state.processedRewardNonces[nonce];
      }
    }

    for (const [rsvId, rsv] of Object.entries(this.state.quotaReservations)) {
      if (!rsv || typeof rsv.createdAt !== 'number' || nowMs - rsv.createdAt > MAX_RESERVATION_AGE_MS) {
        delete this.state.quotaReservations[rsvId];
      }
    }
  }

  private persistToDisk(nowMs: number): void {
    if (this.firestore) return;
    this.pruneOldState(nowMs);
    this.state.updatedAt = nowMs;

    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    this.writeSeq = (this.writeSeq + 1) % 1_000_000;
    const suffix = crypto.randomBytes(4).toString('hex');
    const tmpPath = `${this.filePath}.${process.pid}.${nowMs}.${this.writeSeq}.${suffix}.tmp`;
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(this.state, null, 2), 'utf8');
      fs.renameSync(tmpPath, this.filePath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // Ignore best-effort cleanup error
      }
      throw err;
    }
  }

  private buildFeatureQuotaUsage(
    feature: MonetizedFeatureKey,
    usedToday: number,
    rewardBonusCredits: number,
    isProActive: boolean
  ): FeatureQuotaUsage {
    const rule = FEATURE_ACCESS_CONFIG[feature];
    if (isProActive) {
      return {
        feature,
        usedToday,
        baseDailyLimit: rule.freeDailyLimit,
        rewardBonusCredits,
        remainingToday: 999_999,
        unlimited: true,
        canEarnRewardAd: false,
      };
    }

    const effectiveCap = rule.freeDailyLimit + rewardBonusCredits;
    const remainingToday = Math.max(0, effectiveCap - usedToday);
    const maxRewards = rule.maxRewardAdsPerDay * rule.rewardBonusPerAd;

    return {
      feature,
      usedToday,
      baseDailyLimit: rule.freeDailyLimit,
      rewardBonusCredits,
      remainingToday,
      unlimited: false,
      canEarnRewardAd: rewardBonusCredits < maxRewards,
    };
  }

  private buildAllFeatureQuotasFromMaps(
    usedMap: Record<string, number>,
    rewardsMap: Record<string, number>,
    isProActive: boolean
  ): Record<MonetizedFeatureKey, FeatureQuotaUsage> {
    const out = {} as Record<MonetizedFeatureKey, FeatureQuotaUsage>;
    for (const key of ALL_FEATURE_KEYS) {
      out[key] = this.buildFeatureQuotaUsage(
        key,
        Number(usedMap[key] ?? 0),
        Number(rewardsMap[key] ?? 0),
        isProActive
      );
    }
    return out;
  }

  private buildUpdatedRecord(
    tokenHash: string,
    existing: StoredEntitlementRecord | null,
    input: UpsertEntitlementInput,
    nowMs: number
  ): StoredEntitlementRecord {
    const effectiveStatus = resolveEffectiveEntitlementStatus(
      input.status,
      input.expiryTimeMillis,
      nowMs
    );

    return {
      tokenHash,
      packageName: input.packageName,
      productId: input.productId,
      basePlanId: input.basePlanId,
      status: effectiveStatus,
      expiryTimeMillis: input.expiryTimeMillis,
      autoRenewing: input.autoRenewing,
      acknowledged: input.acknowledged || Boolean(existing?.acknowledged),
      latestOrderIdHash: input.latestOrderId
        ? hashPurchaseToken(input.latestOrderId).slice(0, 24)
        : (existing?.latestOrderIdHash ?? null),
      firstVerifiedAt: existing?.firstVerifiedAt ?? nowMs,
      lastVerifiedAt: nowMs,
      verificationCount: (existing?.verificationCount ?? 0) + 1,
    };
  }

  // =========================================================================
  // SYNCHRONOUS METHODS (kept intact for local file mode & WP-01..08 tests)
  // =========================================================================

  public upsertVerifiedEntitlement(input: UpsertEntitlementInput): {
    record: StoredEntitlementRecord;
    isDuplicateSubmission: boolean;
    entitlementToken: string;
  } {
    const nowMs = input.nowMs ?? Date.now();
    const tokenHash = hashPurchaseToken(input.purchaseToken);
    const existing = this.state.entitlements[tokenHash] ?? null;
    const isDuplicateSubmission = Boolean(existing);
    const record = this.buildUpdatedRecord(tokenHash, existing, input, nowMs);

    this.state.entitlements[tokenHash] = record;
    this.persistToDisk(nowMs);

    return {
      record,
      isDuplicateSubmission,
      entitlementToken: this.signEntitlementToken(tokenHash, nowMs),
    };
  }

  public getEntitlementCount(): number {
    return Object.keys(this.state.entitlements).length;
  }

  public signEntitlementToken(tokenHash: string, nowMs = Date.now()): string {
    const payload = base64UrlEncode(
      JSON.stringify({
        sub: tokenHash,
        iat: nowMs,
        exp: nowMs + ENTITLEMENT_TOKEN_TTL_MS,
      })
    );
    const sig = base64UrlEncode(
      crypto.createHmac('sha256', this.signingSecret).update(payload).digest()
    );
    return `vsc1.${payload}.${sig}`;
  }

  public verifyEntitlementToken(token: string | undefined, nowMs = Date.now()): string | null {
    if (!token || typeof token !== 'string') return null;
    const parts = token.trim().split('.');
    if (parts.length !== 3 || parts[0] !== 'vsc1') return null;
    const [, payloadB64, sigB64] = parts;
    if (!payloadB64 || !sigB64) return null;

    const expectedSig = crypto.createHmac('sha256', this.signingSecret).update(payloadB64).digest();
    let providedSig: Buffer;
    try {
      providedSig = base64UrlDecode(sigB64);
    } catch {
      return null;
    }

    if (providedSig.length !== expectedSig.length) return null;
    if (!crypto.timingSafeEqual(providedSig, expectedSig)) return null;

    try {
      const parsed = JSON.parse(base64UrlDecode(payloadB64).toString('utf8')) as {
        sub?: unknown;
        exp?: unknown;
      };
      if (
        typeof parsed.sub !== 'string' ||
        parsed.sub.length !== 64 ||
        typeof parsed.exp !== 'number' ||
        parsed.exp <= nowMs
      ) {
        return null;
      }
      return parsed.sub;
    } catch {
      return null;
    }
  }

  public getRecordByTokenHash(tokenHash: string, nowMs = Date.now()): StoredEntitlementRecord | null {
    const record = this.state.entitlements[tokenHash];
    if (!record) return null;
    const resolved = resolveEffectiveEntitlementStatus(record.status, record.expiryTimeMillis, nowMs);
    if (resolved !== record.status) {
      record.status = resolved;
      record.autoRenewing = false;
      this.persistToDisk(nowMs);
    }
    return { ...record };
  }

  public getRecordBySignedToken(
    entitlementToken: string | undefined,
    nowMs = Date.now()
  ): StoredEntitlementRecord | null {
    const tokenHash = this.verifyEntitlementToken(entitlementToken, nowMs);
    if (!tokenHash) return null;
    return this.getRecordByTokenHash(tokenHash, nowMs);
  }

  public buildEntitlementSnapshot(params: {
    record: StoredEntitlementRecord | null;
    subjectKey: string;
    entitlementToken?: string;
    notice?: string;
    nowMs?: number;
  }): EntitlementSnapshot {
    const nowMs = params.nowMs ?? Date.now();
    const dayKey = getUtcDayKey(nowMs);
    const status: EntitlementStatus = params.record
      ? resolveEffectiveEntitlementStatus(params.record.status, params.record.expiryTimeMillis, nowMs)
      : 'FREE';
    const isPro = params.record
      ? isProEntitlementActive(status, params.record.expiryTimeMillis, nowMs)
      : false;

    const quotas = this.getAllFeatureQuotas(params.subjectKey, isPro, nowMs);

    return {
      status,
      isProActive: isPro,
      adsDisabled: isPro,
      productId: params.record?.productId ?? null,
      basePlanId: params.record?.basePlanId ?? null,
      expiryTimeMillis: params.record?.expiryTimeMillis ?? null,
      autoRenewing: isPro ? Boolean(params.record?.autoRenewing) : false,
      acknowledged: Boolean(params.record?.acknowledged),
      verifiedByServer: Boolean(params.record),
      entitlementToken: params.entitlementToken,
      lastVerifiedAt: params.record?.lastVerifiedAt ?? nowMs,
      serverDayKey: dayKey,
      quotas,
      source: 'server',
      notice: params.notice,
    };
  }

  private getOrCreateQuotaDay(dayKey: string): DailyFeatureUsageBucket {
    if (!this.state.featureQuotaDays[dayKey]) {
      this.state.featureQuotaDays[dayKey] = createEmptyDayBucket();
    }
    return this.state.featureQuotaDays[dayKey];
  }

  public getFeatureQuota(
    subjectKey: string,
    feature: MonetizedFeatureKey,
    isProActive: boolean,
    nowMs = Date.now()
  ): FeatureQuotaUsage {
    const dayKey = getUtcDayKey(nowMs);
    const bucket = this.state.featureQuotaDays[dayKey];
    const usedToday = bucket?.used[subjectKey]?.[feature] ?? 0;
    const rewardBonusCredits = bucket?.rewards[subjectKey]?.[feature] ?? 0;
    return this.buildFeatureQuotaUsage(feature, usedToday, rewardBonusCredits, isProActive);
  }

  public getAllFeatureQuotas(
    subjectKey: string,
    isProActive: boolean,
    nowMs = Date.now()
  ): Record<MonetizedFeatureKey, FeatureQuotaUsage> {
    const dayKey = getUtcDayKey(nowMs);
    const bucket = this.state.featureQuotaDays[dayKey];
    return this.buildAllFeatureQuotasFromMaps(
      bucket?.used[subjectKey] ?? {},
      bucket?.rewards[subjectKey] ?? {},
      isProActive
    );
  }

  public consumeFeatureQuota(params: {
    subjectKey: string;
    feature: MonetizedFeatureKey;
    isProActive: boolean;
    nowMs?: number;
  }): FeatureQuotaConsumeResult {
    const nowMs = params.nowMs ?? Date.now();
    const dayKey = getUtcDayKey(nowMs);

    if (params.isProActive) {
      return {
        allowed: true,
        quota: this.getFeatureQuota(params.subjectKey, params.feature, true, nowMs),
        dayKey,
      };
    }

    const current = this.getFeatureQuota(params.subjectKey, params.feature, false, nowMs);
    if (current.remainingToday <= 0) {
      return {
        allowed: false,
        reason: 'FEATURE_DAILY_QUOTA_EXCEEDED',
        message: `Kuota harian gratis untuk ${FEATURE_ACCESS_CONFIG[params.feature].label} sudah habis. Upgrade ke VISCANER Pro atau tonton iklan reward untuk menambah kuota.`,
        quota: current,
        dayKey,
      };
    }

    const bucket = this.getOrCreateQuotaDay(dayKey);
    if (!bucket.used[params.subjectKey]) {
      bucket.used[params.subjectKey] = {};
    }
    bucket.used[params.subjectKey][params.feature] = current.usedToday + 1;

    const reservationId = `rsv_${crypto.randomBytes(12).toString('hex')}`;
    this.state.quotaReservations[reservationId] = {
      reservationId,
      subjectKeyHash: hashDocKey(params.subjectKey),
      feature: params.feature,
      dayKey,
      refunded: false,
      createdAt: nowMs,
      refundedAt: null,
    };

    this.persistToDisk(nowMs);

    return {
      allowed: true,
      reservationId,
      quota: this.getFeatureQuota(params.subjectKey, params.feature, false, nowMs),
      dayKey,
    };
  }

  public refundFeatureQuota(params: {
    subjectKey: string;
    feature: MonetizedFeatureKey;
    reservationId?: string;
    nowMs?: number;
  }): FeatureQuotaRefundResult {
    const nowMs = params.nowMs ?? Date.now();
    const subjectKeyHash = hashDocKey(params.subjectKey);
    const cleanRsvId = typeof params.reservationId === 'string' ? params.reservationId.trim() : '';

    if (!cleanRsvId) {
      return { refunded: false, reason: 'INVALID_RESERVATION' };
    }

    const reservation = this.state.quotaReservations[cleanRsvId];
    if (
      !reservation ||
      reservation.subjectKeyHash !== subjectKeyHash ||
      reservation.feature !== params.feature
    ) {
      return { refunded: false, reason: 'INVALID_RESERVATION' };
    }

    if (reservation.refunded) {
      return {
        refunded: false,
        reason: 'ALREADY_REFUNDED',
        quota: this.getFeatureQuota(params.subjectKey, params.feature, false, nowMs),
      };
    }

    reservation.refunded = true;
    reservation.refundedAt = nowMs;

    const bucket = this.state.featureQuotaDays[reservation.dayKey];
    const currentUsed = bucket?.used[params.subjectKey]?.[params.feature] ?? 0;
    if (currentUsed > 0 && bucket) {
      bucket.used[params.subjectKey][params.feature] = currentUsed - 1;
    }

    this.persistToDisk(nowMs);
    return {
      refunded: true,
      quota: this.getFeatureQuota(params.subjectKey, params.feature, false, nowMs),
    };
  }

  public grantVerifiedRewardCredit(params: {
    subjectKey: string;
    feature: MonetizedFeatureKey;
    rewardNonce: string;
    rewardVerified: boolean;
    nowMs?: number;
  }): RewardGrantResult {
    const nowMs = params.nowMs ?? Date.now();
    const dayKey = getUtcDayKey(nowMs);
    const rule = FEATURE_ACCESS_CONFIG[params.feature];

    if (!params.rewardVerified) {
      return {
        granted: false,
        reason: 'NOT_VERIFIED',
        message: 'Iklan reward tidak selesai ditonton, sehingga kuota tambahan tidak diberikan.',
        quota: this.getFeatureQuota(params.subjectKey, params.feature, false, nowMs),
      };
    }

    const cleanNonce = params.rewardNonce.trim();
    if (!cleanNonce || this.state.processedRewardNonces[cleanNonce] > nowMs) {
      return {
        granted: false,
        reason: 'DUPLICATE_REWARD_NONCE',
        message: 'Hadiah iklan ini sudah pernah diklaim sebelumnya.',
        quota: this.getFeatureQuota(params.subjectKey, params.feature, false, nowMs),
      };
    }

    const bucket = this.getOrCreateQuotaDay(dayKey);
    const currentRewards = bucket.rewards[params.subjectKey]?.[params.feature] ?? 0;
    const maxDailyRewards = rule.maxRewardAdsPerDay * rule.rewardBonusPerAd;
    if (currentRewards >= maxDailyRewards) {
      return {
        granted: false,
        reason: 'DAILY_REWARD_CAP_REACHED',
        message: 'Batas maksimum hadiah iklan harian untuk fitur ini sudah tercapai.',
        quota: this.getFeatureQuota(params.subjectKey, params.feature, false, nowMs),
      };
    }

    if (!bucket.rewards[params.subjectKey]) {
      bucket.rewards[params.subjectKey] = {};
    }
    bucket.rewards[params.subjectKey][params.feature] = currentRewards + rule.rewardBonusPerAd;
    this.state.processedRewardNonces[cleanNonce] = nowMs + 24 * 60 * 60 * 1000;
    this.persistToDisk(nowMs);

    return {
      granted: true,
      message: `Kuota tambahan +${rule.rewardBonusPerAd} untuk ${rule.label} berhasil ditambahkan.`,
      quota: this.getFeatureQuota(params.subjectKey, params.feature, false, nowMs),
    };
  }

  // =========================================================================
  // ASYNC TRANSACTIONAL METHODS (Cloud Run Multi-Instance / Firestore Safe)
  // =========================================================================

  public async upsertVerifiedEntitlementAsync(input: UpsertEntitlementInput): Promise<{
    record: StoredEntitlementRecord;
    isDuplicateSubmission: boolean;
    entitlementToken: string;
  }> {
    if (!this.firestore) {
      return this.runWithLocalMutex(() => this.upsertVerifiedEntitlement(input));
    }

    const nowMs = input.nowMs ?? Date.now();
    const tokenHash = hashPurchaseToken(input.purchaseToken);

    const { record, isDuplicateSubmission } = await this.firestore.runTransaction(async (tx) => {
      const existing = await tx.get<StoredEntitlementRecord & Record<string, unknown>>(
        COL_ENTITLEMENTS,
        tokenHash
      );
      const updated = this.buildUpdatedRecord(tokenHash, existing, input, nowMs);
      tx.set(COL_ENTITLEMENTS, tokenHash, updated as unknown as Record<string, unknown>);
      return {
        record: updated,
        isDuplicateSubmission: Boolean(existing),
      };
    });

    // Mirror to in-memory cache count only for diagnostics; source of truth is Firestore.
    this.state.entitlements[tokenHash] = record;

    return {
      record,
      isDuplicateSubmission,
      entitlementToken: this.signEntitlementToken(tokenHash, nowMs),
    };
  }

  public async getRecordByTokenHashAsync(
    tokenHash: string,
    nowMs = Date.now()
  ): Promise<StoredEntitlementRecord | null> {
    if (!this.firestore) {
      return this.runWithLocalMutex(() => this.getRecordByTokenHash(tokenHash, nowMs));
    }

    const raw = await this.firestore.getDocument<StoredEntitlementRecord & Record<string, unknown>>(
      COL_ENTITLEMENTS,
      tokenHash
    );
    if (!raw) return null;

    const record: StoredEntitlementRecord = {
      tokenHash: String(raw.tokenHash || tokenHash),
      packageName: String(raw.packageName || ''),
      productId: String(raw.productId || ''),
      basePlanId: (raw.basePlanId === 'yearly' ? 'yearly' : 'monthly') as SubscriptionBasePlanId,
      status: raw.status as EntitlementStatus,
      expiryTimeMillis: typeof raw.expiryTimeMillis === 'number' ? raw.expiryTimeMillis : null,
      autoRenewing: Boolean(raw.autoRenewing),
      acknowledged: Boolean(raw.acknowledged),
      latestOrderIdHash: typeof raw.latestOrderIdHash === 'string' ? raw.latestOrderIdHash : null,
      firstVerifiedAt: typeof raw.firstVerifiedAt === 'number' ? raw.firstVerifiedAt : nowMs,
      lastVerifiedAt: typeof raw.lastVerifiedAt === 'number' ? raw.lastVerifiedAt : nowMs,
      verificationCount: typeof raw.verificationCount === 'number' ? raw.verificationCount : 1,
    };

    const resolved = resolveEffectiveEntitlementStatus(record.status, record.expiryTimeMillis, nowMs);
    if (resolved !== record.status) {
      record.status = resolved;
      record.autoRenewing = false;
      await this.firestore.setDocument(
        COL_ENTITLEMENTS,
        tokenHash,
        record as unknown as Record<string, unknown>
      );
    }

    return record;
  }

  public async getRecordBySignedTokenAsync(
    entitlementToken: string | undefined,
    nowMs = Date.now()
  ): Promise<StoredEntitlementRecord | null> {
    const tokenHash = this.verifyEntitlementToken(entitlementToken, nowMs);
    if (!tokenHash) return null;
    return this.getRecordByTokenHashAsync(tokenHash, nowMs);
  }

  private getQuotaDocId(dayKey: string, subjectKey: string): string {
    return `${dayKey}__${hashDocKey(subjectKey)}`;
  }

  public async getAllFeatureQuotasAsync(
    subjectKey: string,
    isProActive: boolean,
    nowMs = Date.now()
  ): Promise<Record<MonetizedFeatureKey, FeatureQuotaUsage>> {
    if (!this.firestore) {
      return this.runWithLocalMutex(() => this.getAllFeatureQuotas(subjectKey, isProActive, nowMs));
    }

    const dayKey = getUtcDayKey(nowMs);
    const doc = await this.firestore.getDocument<FirestoreFeatureQuotaDoc>(
      COL_FEATURE_QUOTAS,
      this.getQuotaDocId(dayKey, subjectKey)
    );
    return this.buildAllFeatureQuotasFromMaps(
      (doc?.used as Record<string, number>) ?? {},
      (doc?.rewards as Record<string, number>) ?? {},
      isProActive
    );
  }

  public async buildEntitlementSnapshotAsync(params: {
    record: StoredEntitlementRecord | null;
    subjectKey: string;
    entitlementToken?: string;
    notice?: string;
    nowMs?: number;
  }): Promise<EntitlementSnapshot> {
    const nowMs = params.nowMs ?? Date.now();
    const dayKey = getUtcDayKey(nowMs);
    const status: EntitlementStatus = params.record
      ? resolveEffectiveEntitlementStatus(params.record.status, params.record.expiryTimeMillis, nowMs)
      : 'FREE';
    const isPro = params.record
      ? isProEntitlementActive(status, params.record.expiryTimeMillis, nowMs)
      : false;

    const quotas = await this.getAllFeatureQuotasAsync(params.subjectKey, isPro, nowMs);

    return {
      status,
      isProActive: isPro,
      adsDisabled: isPro,
      productId: params.record?.productId ?? null,
      basePlanId: params.record?.basePlanId ?? null,
      expiryTimeMillis: params.record?.expiryTimeMillis ?? null,
      autoRenewing: isPro ? Boolean(params.record?.autoRenewing) : false,
      acknowledged: Boolean(params.record?.acknowledged),
      verifiedByServer: Boolean(params.record),
      entitlementToken: params.entitlementToken,
      lastVerifiedAt: params.record?.lastVerifiedAt ?? nowMs,
      serverDayKey: dayKey,
      quotas,
      source: 'server',
      notice: params.notice,
    };
  }

  /**
   * Atomically checks and consumes 1 Free feature quota unit inside a Firestore ACID transaction
   * (or serialized local mutex in file mode) and issues a single-use `reservationId`.
   * Prevents parallel requests across multiple instances from exceeding daily limits.
   */
  public async consumeFeatureQuotaAsync(params: {
    subjectKey: string;
    feature: MonetizedFeatureKey;
    isProActive: boolean;
    nowMs?: number;
  }): Promise<FeatureQuotaConsumeResult> {
    if (!this.firestore) {
      return this.runWithLocalMutex(() => this.consumeFeatureQuota(params));
    }

    const nowMs = params.nowMs ?? Date.now();
    const dayKey = getUtcDayKey(nowMs);
    const subjectHash = hashDocKey(params.subjectKey);
    const docId = this.getQuotaDocId(dayKey, params.subjectKey);

    if (params.isProActive) {
      const quotas = await this.getAllFeatureQuotasAsync(params.subjectKey, true, nowMs);
      return {
        allowed: true,
        quota: quotas[params.feature],
        dayKey,
      };
    }

    return this.firestore.runTransaction(async (tx) => {
      const existing = await tx.get<FirestoreFeatureQuotaDoc>(COL_FEATURE_QUOTAS, docId);
      const used: Record<string, number> = { ...((existing?.used as Record<string, number>) ?? {}) };
      const rewards: Record<string, number> = {
        ...((existing?.rewards as Record<string, number>) ?? {}),
      };

      const usedToday = Number(used[params.feature] ?? 0);
      const rewardBonus = Number(rewards[params.feature] ?? 0);
      const currentQuota = this.buildFeatureQuotaUsage(params.feature, usedToday, rewardBonus, false);

      if (currentQuota.remainingToday <= 0) {
        return {
          allowed: false,
          reason: 'FEATURE_DAILY_QUOTA_EXCEEDED' as const,
          message: `Kuota harian gratis untuk ${FEATURE_ACCESS_CONFIG[params.feature].label} sudah habis. Upgrade ke VISCANER Pro atau tonton iklan reward untuk menambah kuota.`,
          quota: currentQuota,
          dayKey,
        };
      }

      const nextUsed = usedToday + 1;
      used[params.feature] = nextUsed;
      const reservationId = `rsv_${crypto.randomBytes(12).toString('hex')}`;

      tx.set(COL_FEATURE_QUOTAS, docId, {
        dayKey,
        subjectKeyHash: subjectHash,
        used,
        rewards,
        updatedAt: nowMs,
      });

      tx.set(COL_QUOTA_RESERVATIONS, reservationId, {
        reservationId,
        subjectKeyHash: subjectHash,
        feature: params.feature,
        dayKey,
        refunded: false,
        createdAt: nowMs,
        refundedAt: null,
      });

      return {
        allowed: true,
        reservationId,
        quota: this.buildFeatureQuotaUsage(params.feature, nextUsed, rewardBonus, false),
        dayKey,
      };
    });
  }

  /**
   * Atomically refunds 1 consumed quota unit AT MOST ONCE for a matching single-use `reservationId`.
   * Rejects missing, forged, mismatched, or already-refunded reservations.
   */
  public async refundFeatureQuotaAsync(params: {
    subjectKey: string;
    feature: MonetizedFeatureKey;
    reservationId?: string;
    nowMs?: number;
  }): Promise<FeatureQuotaRefundResult> {
    if (!this.firestore) {
      return this.runWithLocalMutex(() => this.refundFeatureQuota(params));
    }

    const nowMs = params.nowMs ?? Date.now();
    const subjectHash = hashDocKey(params.subjectKey);
    const cleanRsvId = typeof params.reservationId === 'string' ? params.reservationId.trim() : '';
    if (!cleanRsvId || !/^rsv_[a-f0-9]{24}$/.test(cleanRsvId)) {
      return { refunded: false, reason: 'INVALID_RESERVATION' };
    }

    return this.firestore.runTransaction(async (tx) => {
      const rsv = await tx.get<StoredQuotaReservation & Record<string, unknown>>(
        COL_QUOTA_RESERVATIONS,
        cleanRsvId
      );
      if (
        !rsv ||
        rsv.subjectKeyHash !== subjectHash ||
        rsv.feature !== params.feature ||
        typeof rsv.dayKey !== 'string'
      ) {
        return { refunded: false, reason: 'INVALID_RESERVATION' as const };
      }

      const quotaDocId = `${rsv.dayKey}__${subjectHash}`;
      const existing = await tx.get<FirestoreFeatureQuotaDoc>(COL_FEATURE_QUOTAS, quotaDocId);
      const used: Record<string, number> = { ...((existing?.used as Record<string, number>) ?? {}) };
      const rewards: Record<string, number> = {
        ...((existing?.rewards as Record<string, number>) ?? {}),
      };

      if (rsv.refunded === true) {
        return {
          refunded: false,
          reason: 'ALREADY_REFUNDED' as const,
          quota: this.buildFeatureQuotaUsage(
            params.feature,
            Number(used[params.feature] ?? 0),
            Number(rewards[params.feature] ?? 0),
            false
          ),
        };
      }

      const currentUsed = Number(used[params.feature] ?? 0);
      const nextUsed = Math.max(0, currentUsed - 1);
      used[params.feature] = nextUsed;

      tx.set(COL_QUOTA_RESERVATIONS, cleanRsvId, {
        ...rsv,
        refunded: true,
        refundedAt: nowMs,
      });

      tx.set(COL_FEATURE_QUOTAS, quotaDocId, {
        dayKey: rsv.dayKey,
        subjectKeyHash: subjectHash,
        used,
        rewards,
        updatedAt: nowMs,
      });

      return {
        refunded: true,
        quota: this.buildFeatureQuotaUsage(
          params.feature,
          nextUsed,
          Number(rewards[params.feature] ?? 0),
          false
        ),
      };
    });
  }

  public async grantVerifiedRewardCreditAsync(params: {
    subjectKey: string;
    feature: MonetizedFeatureKey;
    rewardNonce: string;
    rewardVerified: boolean;
    nowMs?: number;
  }): Promise<RewardGrantResult> {
    if (!this.firestore) {
      return this.runWithLocalMutex(() => this.grantVerifiedRewardCredit(params));
    }

    const nowMs = params.nowMs ?? Date.now();
    const dayKey = getUtcDayKey(nowMs);
    const rule = FEATURE_ACCESS_CONFIG[params.feature];
    const subjectHash = hashDocKey(params.subjectKey);
    const quotaDocId = this.getQuotaDocId(dayKey, params.subjectKey);

    if (!params.rewardVerified) {
      const quotas = await this.getAllFeatureQuotasAsync(params.subjectKey, false, nowMs);
      return {
        granted: false,
        reason: 'NOT_VERIFIED',
        message: 'Iklan reward tidak selesai ditonton, sehingga kuota tambahan tidak diberikan.',
        quota: quotas[params.feature],
      };
    }

    const cleanNonce = params.rewardNonce.trim();
    if (!cleanNonce) {
      const quotas = await this.getAllFeatureQuotasAsync(params.subjectKey, false, nowMs);
      return {
        granted: false,
        reason: 'DUPLICATE_REWARD_NONCE',
        message: 'Hadiah iklan ini sudah pernah diklaim sebelumnya.',
        quota: quotas[params.feature],
      };
    }

    const nonceDocId = hashDocKey(cleanNonce);

    return this.firestore.runTransaction(async (tx) => {
      const existingNonce = await tx.get<{ expiresAtMs?: number }>(COL_REWARD_NONCES, nonceDocId);
      const existingQuota = await tx.get<FirestoreFeatureQuotaDoc>(COL_FEATURE_QUOTAS, quotaDocId);
      const used: Record<string, number> = {
        ...((existingQuota?.used as Record<string, number>) ?? {}),
      };
      const rewards: Record<string, number> = {
        ...((existingQuota?.rewards as Record<string, number>) ?? {}),
      };

      const usedToday = Number(used[params.feature] ?? 0);
      const currentRewards = Number(rewards[params.feature] ?? 0);

      if (existingNonce && Number(existingNonce.expiresAtMs ?? 0) > nowMs) {
        return {
          granted: false,
          reason: 'DUPLICATE_REWARD_NONCE' as const,
          message: 'Hadiah iklan ini sudah pernah diklaim sebelumnya.',
          quota: this.buildFeatureQuotaUsage(params.feature, usedToday, currentRewards, false),
        };
      }

      const maxDailyRewards = rule.maxRewardAdsPerDay * rule.rewardBonusPerAd;
      if (currentRewards >= maxDailyRewards) {
        return {
          granted: false,
          reason: 'DAILY_REWARD_CAP_REACHED' as const,
          message: 'Batas maksimum hadiah iklan harian untuk fitur ini sudah tercapai.',
          quota: this.buildFeatureQuotaUsage(params.feature, usedToday, currentRewards, false),
        };
      }

      const nextRewards = currentRewards + rule.rewardBonusPerAd;
      rewards[params.feature] = nextRewards;

      tx.set(COL_REWARD_NONCES, nonceDocId, {
        nonceHash: nonceDocId,
        subjectKeyHash: subjectHash,
        feature: params.feature,
        expiresAtMs: nowMs + 24 * 60 * 60 * 1000,
        createdAt: nowMs,
      });

      tx.set(COL_FEATURE_QUOTAS, quotaDocId, {
        dayKey,
        subjectKeyHash: subjectHash,
        used,
        rewards,
        updatedAt: nowMs,
      });

      return {
        granted: true,
        message: `Kuota tambahan +${rule.rewardBonusPerAd} untuk ${rule.label} berhasil ditambahkan.`,
        quota: this.buildFeatureQuotaUsage(params.feature, usedToday, nextRewards, false),
      };
    });
  }
}
