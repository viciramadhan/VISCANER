import { registerPlugin } from '@capacitor/core';
import { isNativeAndroid } from './nativeBridge';
import {
  SUBSCRIPTION_CONFIG,
  type BillingProductOffer,
  type BillingPurchaseRecord,
  type SubscriptionBasePlanId,
} from '../types/monetization';

export interface PlayBillingAvailabilityResult {
  supported: boolean;
  available: boolean;
  reason?: 'web_platform' | 'play_unavailable' | 'error';
  packageName?: string;
}

export interface PlayBillingProductsResult {
  supported: boolean;
  available: boolean;
  status: string;
  offers: BillingProductOffer[];
  message?: string;
}

export interface PlayBillingPurchaseFlowResult {
  supported: boolean;
  status:
    | 'ok'
    | 'cancelled'
    | 'already_owned'
    | 'unavailable'
    | 'item_unavailable'
    | 'network_error'
    | 'busy'
    | 'web_platform'
    | 'error';
  pending?: boolean;
  purchase?: BillingPurchaseRecord;
  purchases?: BillingPurchaseRecord[];
  message?: string;
}

export interface PlayBillingExistingPurchasesResult {
  supported: boolean;
  available: boolean;
  status: string;
  purchases: BillingPurchaseRecord[];
  message?: string;
}

export interface PlayBillingNativePlugin {
  isAvailable(): Promise<{ available: boolean; packageName?: string; productId?: string }>;
  querySubscriptionProducts(): Promise<{
    available: boolean;
    status: string;
    offers: BillingProductOffer[];
    message?: string;
  }>;
  purchaseSubscription(options: {
    basePlanId: SubscriptionBasePlanId;
    offerToken?: string;
  }): Promise<{
    status: string;
    pending?: boolean;
    purchase?: BillingPurchaseRecord;
    purchases?: BillingPurchaseRecord[];
    message?: string;
  }>;
  queryExistingPurchases(): Promise<{
    available: boolean;
    status: string;
    purchases: BillingPurchaseRecord[];
    message?: string;
  }>;
  acknowledgePurchase(options: { purchaseToken: string }): Promise<{
    acknowledged: boolean;
    status: string;
  }>;
  openManageSubscriptions(): Promise<{ opened: boolean }>;
}

const PlayBillingNative = registerPlugin<PlayBillingNativePlugin>('PlayBilling');

let testAdapter: PlayBillingNativePlugin | null = null;
let testPlatformOverride: boolean | null = null;

/** Test-only injection hook so unit tests can simulate Android Play Billing without real Play Store. */
export function setPlayBillingTestAdapter(
  adapter: PlayBillingNativePlugin | null,
  simulateAndroidPlatform: boolean | null = null
): void {
  testAdapter = adapter;
  testPlatformOverride = simulateAndroidPlatform;
}

function isAndroidBillingPlatform(): boolean {
  if (testPlatformOverride !== null) return testPlatformOverride;
  return isNativeAndroid();
}

function getActivePlugin(): PlayBillingNativePlugin {
  return testAdapter ?? PlayBillingNative;
}

export function isGooglePlayBillingSupportedOnPlatform(): boolean {
  return isAndroidBillingPlatform();
}

export async function checkPlayBillingAvailability(): Promise<PlayBillingAvailabilityResult> {
  if (!isAndroidBillingPlatform()) {
    return {
      supported: false,
      available: false,
      reason: 'web_platform',
    };
  }
  try {
    const res = await getActivePlugin().isAvailable();
    return {
      supported: true,
      available: Boolean(res?.available),
      reason: res?.available ? undefined : 'play_unavailable',
      packageName: res?.packageName || SUBSCRIPTION_CONFIG.packageName,
    };
  } catch {
    return {
      supported: true,
      available: false,
      reason: 'error',
    };
  }
}

export async function queryGooglePlaySubscriptionOffers(): Promise<PlayBillingProductsResult> {
  if (!isAndroidBillingPlatform()) {
    return {
      supported: false,
      available: false,
      status: 'web_platform',
      offers: [],
      message: 'Langganan VISCANER Pro hanya dapat dibeli melalui aplikasi Android Google Play.',
    };
  }
  try {
    const res = await getActivePlugin().querySubscriptionProducts();
    const rawOffers = Array.isArray(res?.offers) ? res.offers : [];
    const offers = rawOffers.filter(
      (o): o is BillingProductOffer =>
        Boolean(
          o &&
            o.productId === SUBSCRIPTION_CONFIG.productId &&
            (o.basePlanId === 'monthly' || o.basePlanId === 'yearly') &&
            typeof o.formattedPrice === 'string' &&
            o.formattedPrice.trim().length > 0
        )
    );
    return {
      supported: true,
      available: Boolean(res?.available && offers.length > 0),
      status: res?.status || (offers.length > 0 ? 'ok' : 'item_unavailable'),
      offers,
      message: res?.message,
    };
  } catch {
    return {
      supported: true,
      available: false,
      status: 'unavailable',
      offers: [],
      message: 'Google Play Billing tidak dapat dihubungi saat ini.',
    };
  }
}

export async function launchGooglePlaySubscriptionPurchase(
  basePlanId: SubscriptionBasePlanId,
  offerToken?: string
): Promise<PlayBillingPurchaseFlowResult> {
  if (!isAndroidBillingPlatform()) {
    return {
      supported: false,
      status: 'web_platform',
      message:
        'Pembelian langganan hanya tersedia melalui Google Play pada aplikasi Android VISCANER.',
    };
  }
  try {
    const res = await getActivePlugin().purchaseSubscription({ basePlanId, offerToken });
    const normalizedStatus = (res?.status || 'error') as PlayBillingPurchaseFlowResult['status'];
    return {
      supported: true,
      status: normalizedStatus,
      pending: Boolean(res?.pending || res?.purchase?.purchaseState === 'PENDING'),
      purchase: res?.purchase,
      purchases: Array.isArray(res?.purchases) ? res.purchases : undefined,
      message: res?.message,
    };
  } catch {
    return {
      supported: true,
      status: 'unavailable',
      message: 'Tidak dapat membuka layar pembayaran Google Play saat ini.',
    };
  }
}

export async function queryOwnedGooglePlayPurchases(): Promise<PlayBillingExistingPurchasesResult> {
  if (!isAndroidBillingPlatform()) {
    return {
      supported: false,
      available: false,
      status: 'web_platform',
      purchases: [],
      message: 'Pemulihan pembelian Google Play hanya tersedia di aplikasi Android.',
    };
  }
  try {
    const res = await getActivePlugin().queryExistingPurchases();
    return {
      supported: true,
      available: Boolean(res?.available),
      status: res?.status || 'ok',
      purchases: Array.isArray(res?.purchases) ? res.purchases : [],
      message: res?.message,
    };
  } catch {
    return {
      supported: true,
      available: false,
      status: 'unavailable',
      purchases: [],
      message: 'Gagal memeriksa daftar pembelian dari Google Play.',
    };
  }
}

export async function acknowledgeGooglePlayPurchase(purchaseToken: string): Promise<boolean> {
  if (!isAndroidBillingPlatform() || !purchaseToken.trim()) {
    return false;
  }
  try {
    const res = await getActivePlugin().acknowledgePurchase({ purchaseToken: purchaseToken.trim() });
    return Boolean(res?.acknowledged);
  } catch {
    return false;
  }
}

export async function openGooglePlaySubscriptionManagement(): Promise<boolean> {
  if (isAndroidBillingPlatform()) {
    try {
      const res = await getActivePlugin().openManageSubscriptions();
      if (res?.opened) return true;
    } catch {
      // Fallback below
    }
  }
  return false;
}
