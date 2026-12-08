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

interface DailyFeatureUsageBucket {
  used: Record<string, Record<string, number>>; // subjectKey -> featureKey -> count
  rewards: Record<string, Record<string, number>>; // subjectKey -> featureKey -> granted credits
}

interface PersistedEntitlementFile {
  version: 1;
  updatedAt: number;
  entitlements: Record<string, StoredEntitlementRecord>; // tokenHash -> record
  featureQuotaDays: Record<string, DailyFeatureUsageBucket>; // YYYY-MM-DD -> bucket
  processedRewardNonces: Record<string, number>; // nonce -> expiresAtMs
}

const MAX_RETAINED_QUOTA_DAYS = 7;
const ENTITLEMENT_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30d signed lookup handle (expiryTimeMillis is always checked live)
const ALL_FEATURE_KEYS = Object.keys(FEATURE_ACCESS_CONFIG) as MonetizedFeatureKey[];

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
  reason?: 'FEATURE_DAILY_QUOTA_EXCEEDED';
  message?: string;
  quota: FeatureQuotaUsage;
  dayKey: string;
}

export interface RewardGrantResult {
  granted: boolean;
  reason?: 'DUPLICATE_REWARD_NONCE' | 'DAILY_REWARD_CAP_REACHED' | 'NOT_VERIFIED';
  message: string;
  quota: FeatureQuotaUsage;
}

/**
 * Persistent server-side entitlement & tamper-resistant Free quota store.
 * - Never trusts client-provided isPro flags.
 * - Stores SHA-256 hashes of purchase tokens (never logs plaintext tokens).
 * - Uses atomic write-temp + rename so entitlements & daily quotas survive restarts.
 */
export class PersistentEntitlementStore {
  private readonly filePath: string;
  private readonly signingSecret: Buffer;
  private state: PersistedEntitlementFile;
  private writeSeq = 0;

  constructor(filePath: string, signingSecret?: string) {
    this.filePath = path.resolve(filePath);
    const cleanSecret = signingSecret?.trim();
    this.signingSecret =
      cleanSecret && cleanSecret.length >= 16
        ? Buffer.from(cleanSecret, 'utf8')
        : crypto.randomBytes(32);
    this.state = this.loadFromDisk();
  }

  public getStorePath(): string {
    return this.filePath;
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
  }

  private persistToDisk(nowMs: number): void {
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

  /**
   * Idempotently stores or updates a server-verified Google Play entitlement.
   * Submitting the same purchaseToken again updates the existing record without duplication.
   */
  public upsertVerifiedEntitlement(input: UpsertEntitlementInput): {
    record: StoredEntitlementRecord;
    isDuplicateSubmission: boolean;
    entitlementToken: string;
  } {
    const nowMs = input.nowMs ?? Date.now();
    const tokenHash = hashPurchaseToken(input.purchaseToken);
    const existing = this.state.entitlements[tokenHash];
    const isDuplicateSubmission = Boolean(existing);

    const effectiveStatus = resolveEffectiveEntitlementStatus(
      input.status,
      input.expiryTimeMillis,
      nowMs
    );

    const record: StoredEntitlementRecord = {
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
    const rule = FEATURE_ACCESS_CONFIG[feature];
    const dayKey = getUtcDayKey(nowMs);
    const bucket = this.state.featureQuotaDays[dayKey];
    const usedToday = bucket?.used[subjectKey]?.[feature] ?? 0;
    const rewardBonusCredits = bucket?.rewards[subjectKey]?.[feature] ?? 0;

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

  public getAllFeatureQuotas(
    subjectKey: string,
    isProActive: boolean,
    nowMs = Date.now()
  ): Record<MonetizedFeatureKey, FeatureQuotaUsage> {
    const out = {} as Record<MonetizedFeatureKey, FeatureQuotaUsage>;
    for (const key of ALL_FEATURE_KEYS) {
      out[key] = this.getFeatureQuota(subjectKey, key, isProActive, nowMs);
    }
    return out;
  }

  /**
   * Consumes 1 unit of a Free feature's daily quota on the server.
   * For Pro users, always allowed without decrementing Free limits.
   */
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
    this.persistToDisk(nowMs);

    return {
      allowed: true,
      quota: this.getFeatureQuota(params.subjectKey, params.feature, false, nowMs),
      dayKey,
    };
  }

  /**
   * Refunds 1 unit if an upstream feature execution fails after pre-check,
   * guaranteeing failed operations NEVER consume the user's Free quota.
   */
  public refundFeatureQuota(params: {
    subjectKey: string;
    feature: MonetizedFeatureKey;
    nowMs?: number;
  }): void {
    const nowMs = params.nowMs ?? Date.now();
    const dayKey = getUtcDayKey(nowMs);
    const bucket = this.state.featureQuotaDays[dayKey];
    const currentUsed = bucket?.used[params.subjectKey]?.[params.feature] ?? 0;
    if (currentUsed > 0 && bucket) {
      bucket.used[params.subjectKey][params.feature] = currentUsed - 1;
      this.persistToDisk(nowMs);
    }
  }

  /**
   * Grants +1 bonus quota credit ONLY after a verified Rewarded Ad completion callback.
   * Deduplicated by rewardNonce and capped per day per feature.
   */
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
}
