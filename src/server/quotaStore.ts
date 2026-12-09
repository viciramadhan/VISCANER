import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { FirestoreDocumentClient } from './firestoreClient';

export interface DailyBucketState {
  globalCount: number;
  byInstall: Record<string, number>;
  byIp: Record<string, number>;
  byUnverifiedIp: Record<string, number>;
  byEndpoint: Record<string, number>;
}

export interface UsageLogEntry {
  ts: number;
  day: string;
  endpoint: string;
  installId: string;
  ipHash: string;
  integrityMode: 'verified' | 'unverified_fallback';
  allowed: boolean;
  reason?: string;
}

interface PersistedQuotaFile {
  version: 1;
  updatedAt: number;
  days: Record<string, DailyBucketState>;
  replayNonces: Record<string, number>; // nonce -> expiresAtMs
  recentLogs: UsageLogEntry[];
}

export interface QuotaLimitsConfig {
  dailyPerInstall: number;
  dailyPerIp: number;
  dailyUnverifiedIp: number;
  dailyGlobal: number;
}

export interface QuotaCheckInput {
  installId: string;
  ipKey: string;
  endpoint: string;
  integrityVerified: boolean;
  nowMs?: number;
}

export interface QuotaCheckResult {
  allowed: boolean;
  reason?: 'GLOBAL_DAILY_QUOTA_EXCEEDED' | 'INSTALL_DAILY_QUOTA_EXCEEDED' | 'IP_DAILY_QUOTA_EXCEEDED';
  message?: string;
  retryAfterSec?: number;
  remaining: {
    install: number;
    ip: number;
    global: number;
  };
  used: {
    install: number;
    ip: number;
    global: number;
  };
  dayKey: string;
}

export interface QuotaStoreOptions {
  firestoreClient?: FirestoreDocumentClient | null;
}

const MAX_RETAINED_DAYS = 7;
const MAX_RECENT_LOGS = 200;

const COL_AI_QUOTA_GLOBAL = 'ai_quota_global';
const COL_AI_QUOTA_INSTALL = 'ai_quota_install';
const COL_AI_QUOTA_IP = 'ai_quota_ip';
const COL_REPLAY_NONCES = 'play_integrity_nonces';

function getUtcDayKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function hashDocKey(raw: string): string {
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 32);
}

function secondsUntilNextUtcMidnight(nowMs: number): number {
  const d = new Date(nowMs);
  const nextMidnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0);
  return Math.max(60, Math.ceil((nextMidnight - nowMs) / 1000));
}

function createEmptyDayBucket(): DailyBucketState {
  return {
    globalCount: 0,
    byInstall: {},
    byIp: {},
    byUnverifiedIp: {},
    byEndpoint: {},
  };
}

function createEmptyStore(nowMs: number): PersistedQuotaFile {
  return {
    version: 1,
    updatedAt: nowMs,
    days: {},
    replayNonces: {},
    recentLogs: [],
  };
}

/**
 * Persistent daily AI quota + Play Integrity replay nonce store.
 * Supports Google Cloud Firestore ACID transactions (Cloud Run multi-instance safe)
 * as well as atomic local JSON file fallback (local development & single-process tests).
 */
export class PersistentQuotaStore {
  private readonly filePath: string;
  private readonly limits: QuotaLimitsConfig;
  private readonly firestore: FirestoreDocumentClient | null;
  private state: PersistedQuotaFile;
  private writeSeq = 0;
  private localMutex: Promise<void> = Promise.resolve();

  constructor(filePath: string, limits: QuotaLimitsConfig, options: QuotaStoreOptions = {}) {
    this.filePath = path.resolve(filePath);
    this.limits = {
      dailyPerInstall: Math.max(1, limits.dailyPerInstall),
      dailyPerIp: Math.max(1, limits.dailyPerIp),
      dailyUnverifiedIp: Math.max(1, limits.dailyUnverifiedIp),
      dailyGlobal: Math.max(1, limits.dailyGlobal),
    };
    this.firestore = options.firestoreClient ?? null;
    this.state = this.firestore ? createEmptyStore(Date.now()) : this.loadFromDisk();
  }

  public getStorageMode(): 'firestore' | 'file' {
    return this.firestore ? 'firestore' : 'file';
  }

  public isPersistentMultiInstance(): boolean {
    return Boolean(this.firestore);
  }

  public getStorePath(): string {
    return this.firestore
      ? `firestore://${this.firestore.projectId}/${this.firestore.databaseId}`
      : this.filePath;
  }

  public getLimits(): QuotaLimitsConfig {
    return { ...this.limits };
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

  private loadFromDisk(): PersistedQuotaFile {
    try {
      if (!fs.existsSync(this.filePath)) {
        return createEmptyStore(Date.now());
      }
      const raw = fs.readFileSync(this.filePath, 'utf8');
      if (!raw.trim()) {
        return createEmptyStore(Date.now());
      }
      const parsed = JSON.parse(raw) as Partial<PersistedQuotaFile>;
      if (parsed && parsed.version === 1 && typeof parsed.days === 'object' && parsed.days !== null) {
        return {
          version: 1,
          updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
          days: parsed.days,
          replayNonces:
            typeof parsed.replayNonces === 'object' && parsed.replayNonces !== null
              ? parsed.replayNonces
              : {},
          recentLogs: Array.isArray(parsed.recentLogs) ? parsed.recentLogs.slice(-MAX_RECENT_LOGS) : [],
        };
      }
    } catch (err) {
      console.warn(
        '[VISCANER QuotaStore] Failed to load persisted quota file, initializing clean state:',
        err instanceof Error ? err.message : String(err)
      );
    }
    return createEmptyStore(Date.now());
  }

  private pruneOldState(nowMs: number): void {
    for (const [nonce, expiresAt] of Object.entries(this.state.replayNonces)) {
      if (typeof expiresAt !== 'number' || expiresAt <= nowMs) {
        delete this.state.replayNonces[nonce];
      }
    }

    const dayKeys = Object.keys(this.state.days).sort();
    if (dayKeys.length > MAX_RETAINED_DAYS) {
      const toDelete = dayKeys.slice(0, dayKeys.length - MAX_RETAINED_DAYS);
      for (const oldKey of toDelete) {
        delete this.state.days[oldKey];
      }
    }

    if (this.state.recentLogs.length > MAX_RECENT_LOGS) {
      this.state.recentLogs = this.state.recentLogs.slice(-MAX_RECENT_LOGS);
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
        // Best-effort cleanup of temp file
      }
      throw err;
    }
  }

  private getOrCreateBucket(dayKey: string): DailyBucketState {
    if (!this.state.days[dayKey]) {
      this.state.days[dayKey] = createEmptyDayBucket();
    }
    return this.state.days[dayKey];
  }

  /**
   * Synchronously checks & consumes 1 daily AI quota unit (local file backend).
   */
  public consumeQuota(input: QuotaCheckInput): QuotaCheckResult {
    const nowMs = input.nowMs ?? Date.now();
    const dayKey = getUtcDayKey(nowMs);
    const bucket = this.getOrCreateBucket(dayKey);

    const rawInstall = input.installId.trim().slice(0, 96);
    const safeIp = input.ipKey.trim().slice(0, 96) || 'unknown';
    const safeInstall = input.integrityVerified
      ? rawInstall || `verified:${safeIp}`
      : `unverified:${safeIp}:${rawInstall || 'anon'}`;

    const usedGlobal = bucket.globalCount || 0;
    const usedInstall = bucket.byInstall[safeInstall] || 0;
    const usedIp = bucket.byIp[safeIp] || 0;
    const usedUnverifiedIp = bucket.byUnverifiedIp[safeIp] || 0;

    const ipCap = input.integrityVerified ? this.limits.dailyPerIp : this.limits.dailyUnverifiedIp;
    const effectiveIpUsed = input.integrityVerified ? usedIp : usedUnverifiedIp;
    const retryAfterSec = secondsUntilNextUtcMidnight(nowMs);

    const recordLog = (allowed: boolean, reason?: string) => {
      this.state.recentLogs.push({
        ts: nowMs,
        day: dayKey,
        endpoint: input.endpoint,
        installId: safeInstall.slice(0, 24),
        ipHash: safeIp.slice(0, 16),
        integrityMode: input.integrityVerified ? 'verified' : 'unverified_fallback',
        allowed,
        reason,
      });
    };

    if (usedGlobal >= this.limits.dailyGlobal) {
      recordLog(false, 'GLOBAL_DAILY_QUOTA_EXCEEDED');
      this.persistToDisk(nowMs);
      return {
        allowed: false,
        reason: 'GLOBAL_DAILY_QUOTA_EXCEEDED',
        message: 'Kuota harian layanan AI VISCANER telah mencapai batas global. Silakan coba lagi besok.',
        retryAfterSec,
        remaining: {
          install: Math.max(0, this.limits.dailyPerInstall - usedInstall),
          ip: Math.max(0, ipCap - effectiveIpUsed),
          global: 0,
        },
        used: { install: usedInstall, ip: effectiveIpUsed, global: usedGlobal },
        dayKey,
      };
    }

    if (usedInstall >= this.limits.dailyPerInstall) {
      recordLog(false, 'INSTALL_DAILY_QUOTA_EXCEEDED');
      this.persistToDisk(nowMs);
      return {
        allowed: false,
        reason: 'INSTALL_DAILY_QUOTA_EXCEEDED',
        message:
          'Batas pemakaian harian AI OCR pada perangkat ini sudah tercapai. Fitur scan, edit, dan PDF tetap aktif offline.',
        retryAfterSec,
        remaining: {
          install: 0,
          ip: Math.max(0, ipCap - effectiveIpUsed),
          global: Math.max(0, this.limits.dailyGlobal - usedGlobal),
        },
        used: { install: usedInstall, ip: effectiveIpUsed, global: usedGlobal },
        dayKey,
      };
    }

    if (effectiveIpUsed >= ipCap) {
      recordLog(false, 'IP_DAILY_QUOTA_EXCEEDED');
      this.persistToDisk(nowMs);
      return {
        allowed: false,
        reason: 'IP_DAILY_QUOTA_EXCEEDED',
        message:
          'Batas pemakaian harian AI OCR untuk jaringan ini sudah tercapai. Silakan coba lagi besok.',
        retryAfterSec,
        remaining: {
          install: Math.max(0, this.limits.dailyPerInstall - usedInstall),
          ip: 0,
          global: Math.max(0, this.limits.dailyGlobal - usedGlobal),
        },
        used: { install: usedInstall, ip: effectiveIpUsed, global: usedGlobal },
        dayKey,
      };
    }

    bucket.globalCount = usedGlobal + 1;
    bucket.byInstall[safeInstall] = usedInstall + 1;
    bucket.byIp[safeIp] = usedIp + 1;
    if (!input.integrityVerified) {
      bucket.byUnverifiedIp[safeIp] = usedUnverifiedIp + 1;
    }
    bucket.byEndpoint[input.endpoint] = (bucket.byEndpoint[input.endpoint] || 0) + 1;

    recordLog(true);
    this.persistToDisk(nowMs);

    return {
      allowed: true,
      remaining: {
        install: Math.max(0, this.limits.dailyPerInstall - (usedInstall + 1)),
        ip: Math.max(0, ipCap - (effectiveIpUsed + 1)),
        global: Math.max(0, this.limits.dailyGlobal - (usedGlobal + 1)),
      },
      used: {
        install: usedInstall + 1,
        ip: effectiveIpUsed + 1,
        global: usedGlobal + 1,
      },
      dayKey,
    };
  }

  /**
   * Atomically checks & consumes 1 daily AI quota unit (Firestore ACID transaction or local mutex).
   */
  public async consumeQuotaAsync(input: QuotaCheckInput): Promise<QuotaCheckResult> {
    if (!this.firestore) {
      return this.runWithLocalMutex(() => this.consumeQuota(input));
    }

    const nowMs = input.nowMs ?? Date.now();
    const dayKey = getUtcDayKey(nowMs);
    const rawInstall = input.installId.trim().slice(0, 96);
    const safeIp = input.ipKey.trim().slice(0, 96) || 'unknown';
    const safeInstall = input.integrityVerified
      ? rawInstall || `verified:${safeIp}`
      : `unverified:${safeIp}:${rawInstall || 'anon'}`;

    const ipCap = input.integrityVerified ? this.limits.dailyPerIp : this.limits.dailyUnverifiedIp;
    const retryAfterSec = secondsUntilNextUtcMidnight(nowMs);

    const installDocId = `${dayKey}__${hashDocKey(safeInstall)}`;
    const ipDocId = `${dayKey}__${hashDocKey(safeIp)}`;

    return this.firestore.runTransaction(async (tx) => {
      const globalDoc = await tx.get<{
        count?: number;
        byEndpoint?: Record<string, number>;
      }>(COL_AI_QUOTA_GLOBAL, dayKey);
      const installDoc = await tx.get<{ count?: number }>(COL_AI_QUOTA_INSTALL, installDocId);
      const ipDoc = await tx.get<{ count?: number; unverifiedCount?: number }>(
        COL_AI_QUOTA_IP,
        ipDocId
      );

      const usedGlobal = Number(globalDoc?.count ?? 0);
      const usedInstall = Number(installDoc?.count ?? 0);
      const usedIp = Number(ipDoc?.count ?? 0);
      const usedUnverifiedIp = Number(ipDoc?.unverifiedCount ?? 0);
      const effectiveIpUsed = input.integrityVerified ? usedIp : usedUnverifiedIp;

      if (usedGlobal >= this.limits.dailyGlobal) {
        return {
          allowed: false,
          reason: 'GLOBAL_DAILY_QUOTA_EXCEEDED' as const,
          message: 'Kuota harian layanan AI VISCANER telah mencapai batas global. Silakan coba lagi besok.',
          retryAfterSec,
          remaining: {
            install: Math.max(0, this.limits.dailyPerInstall - usedInstall),
            ip: Math.max(0, ipCap - effectiveIpUsed),
            global: 0,
          },
          used: { install: usedInstall, ip: effectiveIpUsed, global: usedGlobal },
          dayKey,
        };
      }

      if (usedInstall >= this.limits.dailyPerInstall) {
        return {
          allowed: false,
          reason: 'INSTALL_DAILY_QUOTA_EXCEEDED' as const,
          message:
            'Batas pemakaian harian AI OCR pada perangkat ini sudah tercapai. Fitur scan, edit, dan PDF tetap aktif offline.',
          retryAfterSec,
          remaining: {
            install: 0,
            ip: Math.max(0, ipCap - effectiveIpUsed),
            global: Math.max(0, this.limits.dailyGlobal - usedGlobal),
          },
          used: { install: usedInstall, ip: effectiveIpUsed, global: usedGlobal },
          dayKey,
        };
      }

      if (effectiveIpUsed >= ipCap) {
        return {
          allowed: false,
          reason: 'IP_DAILY_QUOTA_EXCEEDED' as const,
          message:
            'Batas pemakaian harian AI OCR untuk jaringan ini sudah tercapai. Silakan coba lagi besok.',
          retryAfterSec,
          remaining: {
            install: Math.max(0, this.limits.dailyPerInstall - usedInstall),
            ip: 0,
            global: Math.max(0, this.limits.dailyGlobal - usedGlobal),
          },
          used: { install: usedInstall, ip: effectiveIpUsed, global: usedGlobal },
          dayKey,
        };
      }

      const nextByEndpoint: Record<string, number> = {
        ...((globalDoc?.byEndpoint as Record<string, number>) ?? {}),
      };
      nextByEndpoint[input.endpoint] = Number(nextByEndpoint[input.endpoint] ?? 0) + 1;

      const quotaExpireAt = new Date(nowMs + 14 * 24 * 60 * 60 * 1000);

      tx.set(COL_AI_QUOTA_GLOBAL, dayKey, {
        dayKey,
        count: usedGlobal + 1,
        byEndpoint: nextByEndpoint,
        updatedAt: nowMs,
        expireAt: quotaExpireAt,
      });

      tx.set(COL_AI_QUOTA_INSTALL, installDocId, {
        dayKey,
        count: usedInstall + 1,
        updatedAt: nowMs,
        expireAt: quotaExpireAt,
      });

      tx.set(COL_AI_QUOTA_IP, ipDocId, {
        dayKey,
        count: usedIp + 1,
        unverifiedCount: input.integrityVerified ? usedUnverifiedIp : usedUnverifiedIp + 1,
        updatedAt: nowMs,
        expireAt: quotaExpireAt,
      });

      return {
        allowed: true,
        remaining: {
          install: Math.max(0, this.limits.dailyPerInstall - (usedInstall + 1)),
          ip: Math.max(0, ipCap - (effectiveIpUsed + 1)),
          global: Math.max(0, this.limits.dailyGlobal - (usedGlobal + 1)),
        },
        used: {
          install: usedInstall + 1,
          ip: effectiveIpUsed + 1,
          global: usedGlobal + 1,
        },
        dayKey,
      };
    });
  }

  public consumeReplayNonce(nonceKey: string, ttlMs = 10 * 60 * 1000, nowMs = Date.now()): boolean {
    const cleanKey = nonceKey.trim();
    if (!cleanKey) return false;

    const existingExpiry = this.state.replayNonces[cleanKey];
    if (typeof existingExpiry === 'number' && existingExpiry > nowMs) {
      return false;
    }

    this.state.replayNonces[cleanKey] = nowMs + Math.max(60_000, ttlMs);
    this.persistToDisk(nowMs);
    return true;
  }

  public async consumeReplayNonceAsync(
    nonceKey: string,
    ttlMs = 10 * 60 * 1000,
    nowMs = Date.now()
  ): Promise<boolean> {
    if (!this.firestore) {
      return this.runWithLocalMutex(() => this.consumeReplayNonce(nonceKey, ttlMs, nowMs));
    }

    const cleanKey = nonceKey.trim();
    if (!cleanKey) return false;
    const docId = hashDocKey(cleanKey);

    return this.firestore.runTransaction(async (tx) => {
      const existing = await tx.get<{ expiresAtMs?: number }>(COL_REPLAY_NONCES, docId);
      if (existing && Number(existing.expiresAtMs ?? 0) > nowMs) {
        return false;
      }
      const expiresAtMs = nowMs + Math.max(60_000, ttlMs);
      // Native Firestore Timestamp for TTL policy, placed strictly AFTER expiresAtMs
      // so any replayed Play Integrity token is already expired before TTL deletion occurs.
      const expireAt = new Date(expiresAtMs + 5 * 60 * 1000);
      tx.set(COL_REPLAY_NONCES, docId, {
        expiresAtMs,
        expireAt,
        updatedAt: nowMs,
      });
      return true;
    });
  }

  public getTodaySummary(nowMs = Date.now()): {
    dayKey: string;
    globalUsed: number;
    globalLimit: number;
    uniqueInstalls: number;
    uniqueIps: number;
    byEndpoint: Record<string, number>;
  } {
    const dayKey = getUtcDayKey(nowMs);
    const bucket = this.state.days[dayKey] ?? createEmptyDayBucket();
    return {
      dayKey,
      globalUsed: bucket.globalCount,
      globalLimit: this.limits.dailyGlobal,
      uniqueInstalls: Object.keys(bucket.byInstall).length,
      uniqueIps: Object.keys(bucket.byIp).length,
      byEndpoint: { ...bucket.byEndpoint },
    };
  }

  public async getTodaySummaryAsync(nowMs = Date.now()): Promise<{
    dayKey: string;
    globalUsed: number;
    globalLimit: number;
    uniqueInstalls: number;
    uniqueIps: number;
    byEndpoint: Record<string, number>;
  }> {
    if (!this.firestore) {
      return this.getTodaySummary(nowMs);
    }
    const dayKey = getUtcDayKey(nowMs);
    const globalDoc = await this.firestore.getDocument<{
      count?: number;
      byEndpoint?: Record<string, number>;
    }>(COL_AI_QUOTA_GLOBAL, dayKey);
    return {
      dayKey,
      globalUsed: Number(globalDoc?.count ?? 0),
      globalLimit: this.limits.dailyGlobal,
      uniqueInstalls: 0,
      uniqueIps: 0,
      byEndpoint: { ...((globalDoc?.byEndpoint as Record<string, number>) ?? {}) },
    };
  }
}
