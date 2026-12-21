import { registerPlugin } from '@capacitor/core';
import { isNativeAndroid } from './nativeBridge';
import type { AdConsentSnapshot } from '../types/monetization';

export type BannerScreenKey = 'home' | 'documents';
export type InterstitialPlacementKey = 'post_export';

export interface AdMobConfigurationResult {
  supported: boolean;
  enabled: boolean;
  testMode: boolean;
  hasBannerUnit: boolean;
  hasRewardedUnit: boolean;
  hasInterstitialUnit: boolean;
  adsDisabledForPro: boolean;
}

export interface RewardedAdShowOptions {
  userId?: string;
  customData?: string;
  rewardNonce?: string;
}

export interface RewardedAdShowResult {
  supported: boolean;
  rewarded: boolean;
  amount?: number;
  type?: string;
  rewardNonce?: string;
  reason?: string;
}

export interface InterstitialShowResult {
  supported: boolean;
  shown: boolean;
  reason?: string;
}

export interface AdMobNativePlugin {
  getConfiguration(): Promise<{
    enabled: boolean;
    testMode: boolean;
    hasBannerUnit: boolean;
    hasRewardedUnit: boolean;
    hasInterstitialUnit: boolean;
    adsDisabledForPro: boolean;
  }>;
  requestConsentInfo(): Promise<{
    status: AdConsentSnapshot['status'];
    canRequestAds: boolean;
    privacyOptionsRequired: boolean;
    error?: string;
  }>;
  showPrivacyOptionsForm(): Promise<{
    shown: boolean;
    canRequestAds?: boolean;
    error?: string;
  }>;
  setAdsDisabled(options: { disabled: boolean }): Promise<{ adsDisabledForPro: boolean }>;
  showBanner(options: { screen: BannerScreenKey }): Promise<{
    shown: boolean;
    heightDp: number;
    reason?: string;
  }>;
  hideBanner(): Promise<{ hidden: boolean }>;
  showRewardedAd(options?: RewardedAdShowOptions): Promise<{
    rewarded: boolean;
    amount?: number;
    type?: string;
    rewardNonce?: string;
    reason?: string;
  }>;
  showInterstitialAd(options: { placement: InterstitialPlacementKey }): Promise<{
    shown: boolean;
    reason?: string;
  }>;
}

const AdMobNative = registerPlugin<AdMobNativePlugin>('AdMob');

let testAdapter: AdMobNativePlugin | null = null;
let testPlatformOverride: boolean | null = null;
let adsDisabledState = false;
let consentState: AdConsentSnapshot = {
  status: 'unknown',
  canRequestAds: false,
  privacyOptionsRequired: false,
};
let activeBannerScreen: BannerScreenKey | null = null;

/** Test-only injection hook for deterministic AdMob tests. */
export function setAdMobTestAdapter(
  adapter: AdMobNativePlugin | null,
  simulateAndroidPlatform: boolean | null = null
): void {
  testAdapter = adapter;
  testPlatformOverride = simulateAndroidPlatform;
  adsDisabledState = false;
  activeBannerScreen = null;
  consentState = {
    status: 'unknown',
    canRequestAds: false,
    privacyOptionsRequired: false,
  };
}

function isAndroidAdsPlatform(): boolean {
  if (testPlatformOverride !== null) return testPlatformOverride;
  return isNativeAndroid();
}

function getActivePlugin(): AdMobNativePlugin {
  return testAdapter ?? AdMobNative;
}

export function getCachedAdConsentState(): AdConsentSnapshot {
  return { ...consentState };
}

export function isAdsSuppressedForPro(): boolean {
  return adsDisabledState;
}

export async function getAdMobConfig(): Promise<AdMobConfigurationResult> {
  if (!isAndroidAdsPlatform()) {
    return {
      supported: false,
      enabled: false,
      testMode: false,
      hasBannerUnit: false,
      hasRewardedUnit: false,
      hasInterstitialUnit: false,
      adsDisabledForPro: adsDisabledState,
    };
  }
  try {
    const res = await getActivePlugin().getConfiguration();
    return {
      supported: true,
      enabled: Boolean(res?.enabled),
      testMode: Boolean(res?.testMode),
      hasBannerUnit: Boolean(res?.hasBannerUnit),
      hasRewardedUnit: Boolean(res?.hasRewardedUnit),
      hasInterstitialUnit: Boolean(res?.hasInterstitialUnit),
      adsDisabledForPro: Boolean(res?.adsDisabledForPro || adsDisabledState),
    };
  } catch {
    return {
      supported: true,
      enabled: false,
      testMode: false,
      hasBannerUnit: false,
      hasRewardedUnit: false,
      hasInterstitialUnit: false,
      adsDisabledForPro: adsDisabledState,
    };
  }
}

export async function setAdsDisabledForPro(disabled: boolean): Promise<void> {
  adsDisabledState = Boolean(disabled);
  if (adsDisabledState) {
    activeBannerScreen = null;
  }
  if (!isAndroidAdsPlatform()) return;
  try {
    await getActivePlugin().setAdsDisabled({ disabled: adsDisabledState });
  } catch {
    // Graceful no-crash fallback
  }
}

export async function requestAdPrivacyConsent(): Promise<AdConsentSnapshot> {
  if (!isAndroidAdsPlatform() || adsDisabledState) {
    consentState = {
      status: 'not_required',
      canRequestAds: false,
      privacyOptionsRequired: false,
    };
    return { ...consentState };
  }

  try {
    const res = await getActivePlugin().requestConsentInfo();
    consentState = {
      status: res?.status ?? 'unavailable',
      canRequestAds: Boolean(res?.canRequestAds),
      privacyOptionsRequired: Boolean(res?.privacyOptionsRequired),
      error: res?.error,
    };
    return { ...consentState };
  } catch {
    consentState = {
      status: 'unavailable',
      canRequestAds: false,
      privacyOptionsRequired: false,
      error: 'UMP consent unavailable',
    };
    return { ...consentState };
  }
}

export async function openAdPrivacyOptions(): Promise<{ shown: boolean; canRequestAds: boolean }> {
  if (!isAndroidAdsPlatform()) {
    return { shown: false, canRequestAds: false };
  }
  try {
    const res = await getActivePlugin().showPrivacyOptionsForm();
    if (typeof res?.canRequestAds === 'boolean') {
      consentState = {
        ...consentState,
        canRequestAds: res.canRequestAds,
      };
    }
    return {
      shown: Boolean(res?.shown),
      canRequestAds: Boolean(res?.canRequestAds ?? consentState.canRequestAds),
    };
  } catch {
    return { shown: false, canRequestAds: consentState.canRequestAds };
  }
}

/**
 * Shows a non-intrusive bottom banner ONLY on Home or Documents screens for Free Android users.
 * Never loads on Web/PC, Pro users, Camera, Document Editor, Preview, or Tool workspaces.
 */
export async function syncBannerAdForScreen(screen: BannerScreenKey | null): Promise<{
  shown: boolean;
  heightDp: number;
}> {
  if (!isAndroidAdsPlatform() || adsDisabledState || !screen || !consentState.canRequestAds) {
    if (activeBannerScreen !== null && isAndroidAdsPlatform()) {
      activeBannerScreen = null;
      try {
        await getActivePlugin().hideBanner();
      } catch {
        // Ignore cleanup failure
      }
    }
    return { shown: false, heightDp: 0 };
  }

  if (activeBannerScreen === screen) {
    return { shown: true, heightDp: 50 };
  }

  try {
    const res = await getActivePlugin().showBanner({ screen });
    if (res?.shown) {
      activeBannerScreen = screen;
      return { shown: true, heightDp: res.heightDp || 50 };
    }
    activeBannerScreen = null;
    return { shown: false, heightDp: 0 };
  } catch {
    activeBannerScreen = null;
    return { shown: false, heightDp: 0 };
  }
}

export async function hideBannerAd(): Promise<void> {
  activeBannerScreen = null;
  if (!isAndroidAdsPlatform()) return;
  try {
    await getActivePlugin().hideBanner();
  } catch {
    // Graceful no-crash fallback
  }
}

/**
 * Shows a voluntary Rewarded Ad on Android Free accounts.
 * Strictly returns rewarded=true ONLY if native SDK confirms reward callback + rewardNonce.
 */
export async function showVoluntaryRewardedAd(
  options?: RewardedAdShowOptions
): Promise<RewardedAdShowResult> {
  if (!isAndroidAdsPlatform()) {
    return { supported: false, rewarded: false, reason: 'web_platform' };
  }
  if (adsDisabledState) {
    return { supported: true, rewarded: false, reason: 'pro_active' };
  }
  if (!consentState.canRequestAds) {
    return { supported: true, rewarded: false, reason: 'consent_not_ready' };
  }
  try {
    const res = await getActivePlugin().showRewardedAd(options);
    const earned = Boolean(res?.rewarded === true && typeof res?.rewardNonce === 'string' && res.rewardNonce.trim());
    return {
      supported: true,
      rewarded: earned,
      amount: earned ? res.amount ?? 1 : 0,
      type: earned ? res.type : undefined,
      rewardNonce: earned ? res.rewardNonce : undefined,
      reason: earned ? undefined : res?.reason || 'not_completed',
    };
  } catch {
    return { supported: true, rewarded: false, reason: 'unavailable' };
  }
}

/**
 * Optional natural-transition interstitial (e.g. post-export) with native frequency cap.
 * Strictly blocked for Pro users, Web/PC, and non-approved placements.
 */
export async function maybeShowPostExportInterstitial(): Promise<InterstitialShowResult> {
  if (!isAndroidAdsPlatform()) {
    return { supported: false, shown: false, reason: 'web_platform' };
  }
  if (adsDisabledState) {
    return { supported: true, shown: false, reason: 'pro_active' };
  }
  if (!consentState.canRequestAds) {
    return { supported: true, shown: false, reason: 'consent_not_ready' };
  }
  try {
    const res = await getActivePlugin().showInterstitialAd({ placement: 'post_export' });
    return {
      supported: true,
      shown: Boolean(res?.shown),
      reason: res?.reason,
    };
  } catch {
    return { supported: true, shown: false, reason: 'unavailable' };
  }
}
