package com.viciramadhan.viscaner.ads

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class AdMobPolicyTest {

    @Test
    fun bannerAllowedOnlyOnHomeAndDocumentsForConsentedFreeUsers() {
        val unitId = AdMobPolicy.GOOGLE_TEST_BANNER_ID

        assertTrue(
            AdMobPolicy.isBannerAllowed(
                screen = "home",
                adsDisabledForPro = false,
                adMobEnabled = true,
                consentAllowsAds = true,
                unitId = unitId
            )
        )
        assertTrue(
            AdMobPolicy.isBannerAllowed(
                screen = "documents",
                adsDisabledForPro = false,
                adMobEnabled = true,
                consentAllowsAds = true,
                unitId = unitId
            )
        )

        // NEVER allowed on camera or document editor
        assertFalse(
            AdMobPolicy.isBannerAllowed("camera", false, true, true, unitId)
        )
        assertFalse(
            AdMobPolicy.isBannerAllowed("editor", false, true, true, unitId)
        )

        // NEVER allowed for Pro users or without UMP consent
        assertFalse(
            AdMobPolicy.isBannerAllowed("home", true, true, true, unitId)
        )
        assertFalse(
            AdMobPolicy.isBannerAllowed("home", false, true, false, unitId)
        )
        assertFalse(
            AdMobPolicy.isBannerAllowed("home", false, false, true, unitId)
        )
    }

    @Test
    fun interstitialRespectsProSuppressionPlacementAndCooldown() {
        val unitId = AdMobPolicy.GOOGLE_TEST_INTERSTITIAL_ID
        val now = 1_000_000L

        assertTrue(
            AdMobPolicy.isInterstitialAllowed(
                placement = "post_export",
                adsDisabledForPro = false,
                adMobEnabled = true,
                consentAllowsAds = true,
                unitId = unitId,
                lastShownAtMs = 0L,
                nowMs = now
            )
        )

        // Blocked inside 3-minute cooldown window
        assertFalse(
            AdMobPolicy.isInterstitialAllowed(
                placement = "post_export",
                adsDisabledForPro = false,
                adMobEnabled = true,
                consentAllowsAds = true,
                unitId = unitId,
                lastShownAtMs = now - 60_000L,
                nowMs = now
            )
        )

        // Allowed again once cooldown elapsed
        assertTrue(
            AdMobPolicy.isInterstitialAllowed(
                placement = "post_export",
                adsDisabledForPro = false,
                adMobEnabled = true,
                consentAllowsAds = true,
                unitId = unitId,
                lastShownAtMs = now - AdMobPolicy.INTERSTITIAL_COOLDOWN_MS,
                nowMs = now
            )
        )

        // Blocked during scan or for Pro users
        assertFalse(
            AdMobPolicy.isInterstitialAllowed("camera", false, true, true, unitId, 0L, now)
        )
        assertFalse(
            AdMobPolicy.isInterstitialAllowed("post_export", true, true, true, unitId, 0L, now)
        )
    }

    @Test
    fun rewardedAdBlockedForProAndInvalidUnitIds() {
        assertTrue(AdMobPolicy.isRewardedAdAllowed(false, true, true, AdMobPolicy.GOOGLE_TEST_REWARDED_ID))
        assertFalse(AdMobPolicy.isRewardedAdAllowed(true, true, true, AdMobPolicy.GOOGLE_TEST_REWARDED_ID))
        assertFalse(AdMobPolicy.isRewardedAdAllowed(false, true, true, ""))
        assertTrue(AdMobPolicy.isTestAdUnitId(AdMobPolicy.GOOGLE_TEST_REWARDED_ID))
    }
}
