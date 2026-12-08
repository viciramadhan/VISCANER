# VISCANER WP-08 Security & Monetization Verification Walkthrough

## Scope Audited
- **Backend Billing & Entitlements**: `server.ts`, `src/server/billingVerifier.ts`, `src/server/entitlementStore.ts`, `src/server/cors.ts`, `src/types/monetization.ts`.
- **Android Native Plugins & Build Security**: `PlayBillingPlugin.kt`, `PlayBillingLogic.kt`, `AdMobPlugin.kt`, `AdMobPolicy.kt`, `MainActivity.java`, `android/app/build.gradle`, `android/variables.gradle`, `android/app/src/main/AndroidManifest.xml`, `android/app/proguard-rules.pro`.
- **Frontend Bridges & UI**: `src/services/playBillingBridge.ts`, `src/services/adMobBridge.ts`, `src/services/entitlementService.ts`, `src/components/ProPaywallModal.tsx`, `src/App.tsx`, `src/components/HomeView.tsx`, `src/components/SettingsView.tsx`, `src/components/Layout.tsx`, `src/components/DocumentPreviewView.tsx`.
- **Privacy & Compliance**: `public/privacy-policy.html`, `public/terms-of-service.html`, `docs/PLAY_CONSOLE_DATA_SAFETY_AND_RELEASE.md`, `.env.example`, `.github/workflows/android-build.yml`.

## Security Controls Verified (Automated PoC Coverage in `src/__tests__/wp08Monetization.test.ts`)
1. **No Client-Trusted Pro State**: Client never stores or trusts a local `isPro=true` boolean or raw `purchaseToken` as entitlement authority; backend verifies every token via Google Play Developer API (`subscriptionsv2`) and issues HMAC-SHA256 signed session tokens verified with `crypto.timingSafeEqual`.
2. **Strict Token, Package & Product Validation**: Forged/short tokens, mismatched `packageName`, mismatched `productId`, and `SUBSCRIPTION_STATE_PENDING` are rejected without activating Pro or acknowledging purchases.
3. **Purchase Token Redaction**: `redactBillingSecrets` and `PlayBillingLogic.redactForLog` strip purchase tokens and Google Play order IDs (`GPA.*`) before any error message reaches logs.
4. **RTDN Webhook Hardening**: `POST /api/billing/rtdn` fails closed (`503`) if `PLAY_RTDN_VERIFICATION_TOKEN` is unset and rejects unauthorized callers (`401`) using constant-time token comparison.
5. **AdMob Safety & Pro Suppression**: Debug builds use official Google AdMob Test IDs; release builds require `ADMOB_*` environment variables and keep `ADMOB_ENABLED = false` (no crash, zero test ads) when unset. Active Pro entitlements disable and destroy all ads immediately.
6. **Tamper-Resistant Free Quotas with Failure Rollback**: Daily Free quotas are enforced by server UTC date (`PersistentEntitlementStore`) and automatically refunded if an upstream operation fails.
7. **Zero Document Lock-In**: Existing user documents remain readable, searchable, and exportable regardless of Free quota exhaustion or subscription expiry.
