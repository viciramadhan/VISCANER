package com.viciramadhan.viscaner.ads

/**
 * Pure Kotlin AdMob placement, Pro suppression, frequency-cap, and unit-ID safety rules.
 * Unit-testable under standard JUnit 4 without Android framework dependencies.
 */
object AdMobPolicy {
    const val GOOGLE_TEST_APP_ID = "ca-app-pub-3940256099942544~3347511713"
    const val GOOGLE_TEST_BANNER_ID = "ca-app-pub-3940256099942544/6300978111"
    const val GOOGLE_TEST_REWARDED_ID = "ca-app-pub-3940256099942544/5224354917"
    const val GOOGLE_TEST_INTERSTITIAL_ID = "ca-app-pub-3940256099942544/1033173712"

    /** Banner ads are strictly limited to Home and Documents screens; NEVER Camera or Editor. */
    val ALLOWED_BANNER_SCREENS = setOf("home", "documents")

    /** Natural interstitial milestones ONLY; NEVER during scan, crop, OCR, or saving. */
    val ALLOWED_INTERSTITIAL_PLACEMENTS = setOf("post_export")

    /** Minimum cooldown between interstitial impressions (3 minutes). */
    const val INTERSTITIAL_COOLDOWN_MS = 3L * 60L * 1000L

    fun isBannerAllowed(
        screen: String?,
        adsDisabledForPro: Boolean,
        adMobEnabled: Boolean,
        consentAllowsAds: Boolean,
        unitId: String?
    ): Boolean {
        if (adsDisabledForPro || !adMobEnabled || !consentAllowsAds) return false
        if (!isValidAdUnitId(unitId)) return false
        return screen != null && ALLOWED_BANNER_SCREENS.contains(screen.trim().lowercase())
    }

    fun isRewardedAdAllowed(
        adsDisabledForPro: Boolean,
        adMobEnabled: Boolean,
        consentAllowsAds: Boolean,
        unitId: String?
    ): Boolean {
        if (adsDisabledForPro || !adMobEnabled || !consentAllowsAds) return false
        return isValidAdUnitId(unitId)
    }

    fun isInterstitialAllowed(
        placement: String?,
        adsDisabledForPro: Boolean,
        adMobEnabled: Boolean,
        consentAllowsAds: Boolean,
        unitId: String?,
        lastShownAtMs: Long,
        nowMs: Long
    ): Boolean {
        if (adsDisabledForPro || !adMobEnabled || !consentAllowsAds) return false
        if (!isValidAdUnitId(unitId)) return false
        if (placement == null || !ALLOWED_INTERSTITIAL_PLACEMENTS.contains(placement.trim().lowercase())) {
            return false
        }
        if (lastShownAtMs > 0L && (nowMs - lastShownAtMs) < INTERSTITIAL_COOLDOWN_MS) {
            return false
        }
        return true
    }

    fun isValidAdUnitId(unitId: String?): Boolean {
        val clean = unitId?.trim() ?: return false
        return clean.startsWith("ca-app-pub-") && clean.contains("/") && clean.length >= 25
    }

    fun isTestAdUnitId(unitId: String?): Boolean {
        val clean = unitId?.trim() ?: return false
        return clean.startsWith("ca-app-pub-3940256099942544/")
    }
}
