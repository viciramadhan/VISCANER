export const SUBSCRIPTION_CONFIG = {
  packageName: 'com.viciramadhan.viscaner',
  productId: 'viscaner_pro',
  basePlans: {
    monthly: 'monthly',
    yearly: 'yearly',
  },
  freeTrialDays: 0,
  autoRenewing: true,
  recommendedPricesIdr: {
    monthly: 19_000,
    yearly: 149_000,
  },
  manageSubscriptionUrl:
    'https://play.google.com/store/account/subscriptions?sku=viscaner_pro&package=com.viciramadhan.viscaner',
} as const;

export type SubscriptionBasePlanId =
  (typeof SUBSCRIPTION_CONFIG.basePlans)[keyof typeof SUBSCRIPTION_CONFIG.basePlans];

export type EntitlementStatus =
  | 'FREE'
  | 'PRO_ACTIVE'
  | 'PRO_IN_GRACE_PERIOD'
  | 'PRO_ON_HOLD'
  | 'PRO_EXPIRED'
  | 'PRO_CANCELLED';

export type MonetizedFeatureKey =
  | 'ai_ocr_cloud'
  | 'ai_translate'
  | 'scan_to_excel'
  | 'pdf_advanced_tools'
  | 'batch_scan_pro';

export interface FeatureAccessRule {
  key: MonetizedFeatureKey;
  label: string;
  description: string;
  freeDailyLimit: number;
  rewardBonusPerAd: number;
  maxRewardAdsPerDay: number;
  proUnlimited: true;
  /** Invariant: VISCANER never locks opening, reading, or exporting existing documents. */
  blocksExistingDocuments: false;
}

/**
 * Single centralized, configurable feature-gating matrix for Free vs VISCANER Pro.
 * Core scanning, offline ML Kit OCR, viewing/searching/organizing existing documents,
 * and exporting user's existing documents remain accessible even on Free or expired Pro.
 */
export const FEATURE_ACCESS_CONFIG: Record<MonetizedFeatureKey, FeatureAccessRule> = {
  ai_ocr_cloud: {
    key: 'ai_ocr_cloud',
    label: 'AI OCR & Ringkasan Gemini',
    description: 'Ekstraksi OCR AI berpresisi tinggi, pembersihan teks AI, dan ringkasan dokumen AI.',
    freeDailyLimit: 5,
    rewardBonusPerAd: 1,
    maxRewardAdsPerDay: 5,
    proUnlimited: true,
    blocksExistingDocuments: false,
  },
  ai_translate: {
    key: 'ai_translate',
    label: 'Terjemahkan Dokumen AI',
    description: 'Terjemahan dokumen multi-bahasa sambil mempertahankan tata letak dan angka.',
    freeDailyLimit: 2,
    rewardBonusPerAd: 1,
    maxRewardAdsPerDay: 5,
    proUnlimited: true,
    blocksExistingDocuments: false,
  },
  scan_to_excel: {
    key: 'scan_to_excel',
    label: 'Scan ke Excel (AI Tabel)',
    description: 'Konversi tabel faktur, kuitansi, dan formulir menjadi file spreadsheet .xlsx/.csv.',
    freeDailyLimit: 2,
    rewardBonusPerAd: 1,
    maxRewardAdsPerDay: 5,
    proUnlimited: true,
    blocksExistingDocuments: false,
  },
  pdf_advanced_tools: {
    key: 'pdf_advanced_tools',
    label: 'Alat PDF Lanjutan',
    description: 'Kompresi lanjutan, gabung/pisah PDF, tanda tangan, dan konversi dokumen batch.',
    freeDailyLimit: 5,
    rewardBonusPerAd: 1,
    maxRewardAdsPerDay: 5,
    proUnlimited: true,
    blocksExistingDocuments: false,
  },
  batch_scan_pro: {
    key: 'batch_scan_pro',
    label: 'Pemindaian Batch Lanjutan',
    description: 'Pemindaian multi-halaman beruntun tanpa batas harian.',
    freeDailyLimit: 10,
    rewardBonusPerAd: 1,
    maxRewardAdsPerDay: 5,
    proUnlimited: true,
    blocksExistingDocuments: false,
  },
};

export interface FeatureQuotaUsage {
  feature: MonetizedFeatureKey;
  usedToday: number;
  baseDailyLimit: number;
  rewardBonusCredits: number;
  remainingToday: number;
  unlimited: boolean;
  canEarnRewardAd: boolean;
}

export interface BillingProductOffer {
  productId: string;
  basePlanId: SubscriptionBasePlanId;
  offerToken: string;
  title: string;
  description: string;
  formattedPrice: string;
  priceAmountMicros: number;
  priceCurrencyCode: string;
  billingPeriod: string; // ISO-8601 e.g. P1M or P1Y
}

export interface BillingPurchaseRecord {
  packageName: string;
  productId: string;
  basePlanId?: string;
  purchaseToken: string;
  orderId?: string;
  purchaseTime: number;
  purchaseState: 'PURCHASED' | 'PENDING' | 'UNSPECIFIED';
  isAcknowledged: boolean;
  isAutoRenewing: boolean;
}

export interface EntitlementSnapshot {
  status: EntitlementStatus;
  isProActive: boolean;
  adsDisabled: boolean;
  productId: string | null;
  basePlanId: SubscriptionBasePlanId | null;
  expiryTimeMillis: number | null;
  autoRenewing: boolean;
  acknowledged: boolean;
  verifiedByServer: boolean;
  entitlementToken?: string;
  lastVerifiedAt: number;
  serverDayKey: string;
  quotas: Record<MonetizedFeatureKey, FeatureQuotaUsage>;
  source: 'server' | 'cached_server' | 'fallback_free';
  notice?: string;
}

export interface AdConsentSnapshot {
  status: 'unknown' | 'not_required' | 'required' | 'obtained' | 'unavailable';
  canRequestAds: boolean;
  privacyOptionsRequired: boolean;
  error?: string;
}

/**
 * Pure entitlement authority check:
 * - PRO_ACTIVE: active until expiryTimeMillis (if set)
 * - PRO_IN_GRACE_PERIOD: active during grace window until expiryTimeMillis
 * - PRO_CANCELLED: remains active ONLY until expiryTimeMillis, then drops to FREE/expired
 * - PRO_ON_HOLD / PRO_EXPIRED / FREE: never active
 */
export function isProEntitlementActive(
  status: EntitlementStatus,
  expiryTimeMillis: number | null,
  nowMs: number = Date.now()
): boolean {
  if (status === 'FREE' || status === 'PRO_ON_HOLD' || status === 'PRO_EXPIRED') {
    return false;
  }
  if (status === 'PRO_ACTIVE' || status === 'PRO_IN_GRACE_PERIOD') {
    if (typeof expiryTimeMillis === 'number' && Number.isFinite(expiryTimeMillis)) {
      return expiryTimeMillis > nowMs;
    }
    return true;
  }
  if (status === 'PRO_CANCELLED') {
    return typeof expiryTimeMillis === 'number' && Number.isFinite(expiryTimeMillis) && expiryTimeMillis > nowMs;
  }
  return false;
}

/**
 * Resolves effective status accounting for clock-based expiry transition.
 */
export function resolveEffectiveEntitlementStatus(
  status: EntitlementStatus,
  expiryTimeMillis: number | null,
  nowMs: number = Date.now()
): EntitlementStatus {
  if (
    (status === 'PRO_ACTIVE' || status === 'PRO_IN_GRACE_PERIOD' || status === 'PRO_CANCELLED') &&
    typeof expiryTimeMillis === 'number' &&
    Number.isFinite(expiryTimeMillis) &&
    expiryTimeMillis <= nowMs
  ) {
    return 'PRO_EXPIRED';
  }
  return status;
}

/**
 * Calculates verified percentage savings of yearly plan vs 12x monthly plan.
 * Returns null if prices are unavailable or yearly is not actually cheaper.
 */
export function calculateAnnualSavingsPercent(
  monthlyPriceMicros: number | null | undefined,
  yearlyPriceMicros: number | null | undefined
): number | null {
  if (
    typeof monthlyPriceMicros !== 'number' ||
    typeof yearlyPriceMicros !== 'number' ||
    !Number.isFinite(monthlyPriceMicros) ||
    !Number.isFinite(yearlyPriceMicros) ||
    monthlyPriceMicros <= 0 ||
    yearlyPriceMicros <= 0
  ) {
    return null;
  }
  const annualEquivalent = monthlyPriceMicros * 12;
  if (yearlyPriceMicros >= annualEquivalent) {
    return null;
  }
  const savingsPct = Math.round(((annualEquivalent - yearlyPriceMicros) / annualEquivalent) * 100);
  return savingsPct > 0 ? savingsPct : null;
}

export function isValidFeatureKey(value: unknown): value is MonetizedFeatureKey {
  return typeof value === 'string' && value in FEATURE_ACCESS_CONFIG;
}

export function isValidBasePlanId(value: unknown): value is SubscriptionBasePlanId {
  return value === SUBSCRIPTION_CONFIG.basePlans.monthly || value === SUBSCRIPTION_CONFIG.basePlans.yearly;
}
