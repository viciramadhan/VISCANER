package com.viciramadhan.viscaner.ads

import android.util.Log
import android.view.Gravity
import android.view.ViewGroup
import android.widget.FrameLayout
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.google.android.gms.ads.AdError
import com.google.android.gms.ads.AdListener
import com.google.android.gms.ads.AdRequest
import com.google.android.gms.ads.AdSize
import com.google.android.gms.ads.AdView
import com.google.android.gms.ads.FullScreenContentCallback
import com.google.android.gms.ads.LoadAdError
import com.google.android.gms.ads.MobileAds
import com.google.android.gms.ads.interstitial.InterstitialAd
import com.google.android.gms.ads.interstitial.InterstitialAdLoadCallback
import com.google.android.gms.ads.rewarded.RewardedAd
import com.google.android.gms.ads.rewarded.RewardedAdLoadCallback
import com.google.android.gms.ads.rewarded.ServerSideVerificationOptions
import com.google.android.ump.ConsentInformation
import com.google.android.ump.ConsentRequestParameters
import com.google.android.ump.UserMessagingPlatform
import com.viciramadhan.viscaner.BuildConfig
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/**
 * VISCANER Native Android Google AdMob + UMP Privacy Consent Plugin (WP-08).
 *
 * Guarantees:
 * - Requests UMP consent before initializing or requesting ads.
 * - Immediately suppresses and destroys all ads when VISCANER Pro is active.
 * - Never renders banners on Camera or Document Editor screens.
 * - Never awards Rewarded Ad credits unless OnUserEarnedRewardListener fires.
 * - Never crashes if AdMob SDK fails, has no fill, or production IDs are not configured yet.
 */
@CapacitorPlugin(name = "AdMob")
class AdMobPlugin : Plugin() {

    companion object {
        private const val TAG = "ViscanAdMob"
    }

    private val sdkInitialized = AtomicBoolean(false)
    private val adsDisabledForPro = AtomicBoolean(false)
    private val consentAllowsAds = AtomicBoolean(false)
    private val lastInterstitialShownAt = AtomicLong(0L)

    private var bannerAdView: AdView? = null
    private var bannerContainer: FrameLayout? = null
    private var preloadedInterstitial: InterstitialAd? = null
    private var consentInformation: ConsentInformation? = null

    @PluginMethod
    fun getConfiguration(call: PluginCall) {
        call.resolve(
            JSObject().apply {
                put("enabled", BuildConfig.ADMOB_ENABLED)
                put("testMode", BuildConfig.ADMOB_TEST_MODE)
                put("hasBannerUnit", AdMobPolicy.isValidAdUnitId(BuildConfig.ADMOB_BANNER_UNIT_ID))
                put("hasRewardedUnit", AdMobPolicy.isValidAdUnitId(BuildConfig.ADMOB_REWARDED_UNIT_ID))
                put("hasInterstitialUnit", AdMobPolicy.isValidAdUnitId(BuildConfig.ADMOB_INTERSTITIAL_UNIT_ID))
                put("adsDisabledForPro", adsDisabledForPro.get())
            }
        )
    }

    @PluginMethod
    fun requestConsentInfo(call: PluginCall) {
        if (!BuildConfig.ADMOB_ENABLED || adsDisabledForPro.get()) {
            call.resolve(
                JSObject().apply {
                    put("status", "not_required")
                    put("canRequestAds", false)
                    put("privacyOptionsRequired", false)
                }
            )
            return
        }

        val currentActivity = activity
        if (currentActivity == null || currentActivity.isFinishing) {
            call.resolve(
                JSObject().apply {
                    put("status", "unavailable")
                    put("canRequestAds", false)
                    put("privacyOptionsRequired", false)
                }
            )
            return
        }

        currentActivity.runOnUiThread {
            try {
                val consentInfo = UserMessagingPlatform.getConsentInformation(currentActivity)
                consentInformation = consentInfo
                val params = ConsentRequestParameters.Builder()
                    .setTagForUnderAgeOfConsent(false)
                    .build()

                consentInfo.requestConsentInfoUpdate(
                    currentActivity,
                    params,
                    {
                        UserMessagingPlatform.loadAndShowConsentFormIfRequired(currentActivity) { formError ->
                            if (formError != null) {
                                Log.w(TAG, "UMP consent form warning: ${formError.message}")
                            }
                            val canRequest = consentInfo.canRequestAds()
                            consentAllowsAds.set(canRequest)
                            val privacyRequired =
                                consentInfo.privacyOptionsRequirementStatus ==
                                    ConsentInformation.PrivacyOptionsRequirementStatus.REQUIRED

                            if (canRequest) {
                                ensureMobileAdsInitialized()
                            }

                            call.resolve(
                                JSObject().apply {
                                    put("status", if (canRequest) "obtained" else "required")
                                    put("canRequestAds", canRequest)
                                    put("privacyOptionsRequired", privacyRequired)
                                }
                            )
                        }
                    },
                    { requestError ->
                        Log.w(TAG, "UMP consent info error: ${requestError.message}")
                        val canRequest = consentInfo.canRequestAds()
                        consentAllowsAds.set(canRequest)
                        if (canRequest) {
                            ensureMobileAdsInitialized()
                        }
                        call.resolve(
                            JSObject().apply {
                                put("status", if (canRequest) "obtained" else "unavailable")
                                put("canRequestAds", canRequest)
                                put("privacyOptionsRequired", false)
                                put("error", requestError.message ?: "Consent unavailable")
                            }
                        )
                    }
                )
            } catch (err: Throwable) {
                Log.w(TAG, "UMP exception: ${err.message}")
                call.resolve(
                    JSObject().apply {
                        put("status", "unavailable")
                        put("canRequestAds", false)
                        put("privacyOptionsRequired", false)
                        put("error", err.message ?: "UMP exception")
                    }
                )
            }
        }
    }

    @PluginMethod
    fun showPrivacyOptionsForm(call: PluginCall) {
        val currentActivity = activity
        if (currentActivity == null || currentActivity.isFinishing) {
            call.resolve(JSObject().apply { put("shown", false) })
            return
        }

        currentActivity.runOnUiThread {
            try {
                UserMessagingPlatform.showPrivacyOptionsForm(currentActivity) { formError ->
                    val info = consentInformation ?: UserMessagingPlatform.getConsentInformation(currentActivity)
                    val canRequest = info.canRequestAds()
                    consentAllowsAds.set(canRequest)
                    if (!canRequest) {
                        destroyBannerInternal()
                    }
                    call.resolve(
                        JSObject().apply {
                            put("shown", formError == null)
                            put("canRequestAds", canRequest)
                            if (formError != null) {
                                put("error", formError.message ?: "Unable to show privacy options")
                            }
                        }
                    )
                }
            } catch (err: Throwable) {
                call.resolve(
                    JSObject().apply {
                        put("shown", false)
                        put("error", err.message ?: "Privacy form error")
                    }
                )
            }
        }
    }

    @PluginMethod
    fun setAdsDisabled(call: PluginCall) {
        val disabled = call.getBoolean("disabled", false) ?: false
        adsDisabledForPro.set(disabled)
        if (disabled) {
            activity?.runOnUiThread {
                destroyBannerInternal()
                preloadedInterstitial = null
            }
        }
        call.resolve(
            JSObject().apply {
                put("adsDisabledForPro", disabled)
            }
        )
    }

    @PluginMethod
    fun showBanner(call: PluginCall) {
        val screen = call.getString("screen")?.trim()
        val unitId = BuildConfig.ADMOB_BANNER_UNIT_ID

        if (!AdMobPolicy.isBannerAllowed(
                screen = screen,
                adsDisabledForPro = adsDisabledForPro.get(),
                adMobEnabled = BuildConfig.ADMOB_ENABLED,
                consentAllowsAds = consentAllowsAds.get(),
                unitId = unitId
            )
        ) {
            activity?.runOnUiThread { destroyBannerInternal() }
            call.resolve(
                JSObject().apply {
                    put("shown", false)
                    put("heightDp", 0)
                    put("reason", if (adsDisabledForPro.get()) "pro_active" else "not_allowed")
                }
            )
            return
        }

        val currentActivity = activity
        if (currentActivity == null || currentActivity.isFinishing) {
            call.resolve(JSObject().apply { put("shown", false); put("heightDp", 0) })
            return
        }

        ensureMobileAdsInitialized()

        currentActivity.runOnUiThread {
            try {
                destroyBannerInternal()

                val density = currentActivity.resources.displayMetrics.density
                val widthPx = currentActivity.resources.displayMetrics.widthPixels
                val widthDp = (widthPx / density).toInt().coerceAtLeast(320)
                val adSize = AdSize.getCurrentOrientationAnchoredAdaptiveBannerAdSize(currentActivity, widthDp)

                val adView = AdView(currentActivity).apply {
                    adUnitId = unitId
                    setAdSize(adSize)
                    adListener = object : AdListener() {
                        override fun onAdLoaded() {
                            if (adsDisabledForPro.get()) {
                                destroyBannerInternal()
                            }
                        }

                        override fun onAdFailedToLoad(error: LoadAdError) {
                            Log.w(TAG, "Banner failed to load code=${error.code}")
                            destroyBannerInternal()
                        }
                    }
                }

                // Bottom margin clears VISCANER mobile BottomNavigation bar safely (76dp)
                val bottomMarginPx = (76f * density).toInt()
                val container = FrameLayout(currentActivity).apply {
                    layoutParams = FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.WRAP_CONTENT,
                        Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL
                    ).apply {
                        bottomMargin = bottomMarginPx
                    }
                    addView(
                        adView,
                        FrameLayout.LayoutParams(
                            ViewGroup.LayoutParams.WRAP_CONTENT,
                            ViewGroup.LayoutParams.WRAP_CONTENT,
                            Gravity.CENTER_HORIZONTAL
                        )
                    )
                }

                val rootContent = currentActivity.findViewById<ViewGroup>(android.R.id.content)
                rootContent?.addView(container)
                bannerAdView = adView
                bannerContainer = container
                adView.loadAd(AdRequest.Builder().build())

                call.resolve(
                    JSObject().apply {
                        put("shown", true)
                        put("heightDp", adSize.height)
                    }
                )
            } catch (err: Throwable) {
                Log.w(TAG, "showBanner exception: ${err.message}")
                destroyBannerInternal()
                call.resolve(JSObject().apply { put("shown", false); put("heightDp", 0) })
            }
        }
    }

    @PluginMethod
    fun hideBanner(call: PluginCall) {
        activity?.runOnUiThread { destroyBannerInternal() }
        call.resolve(JSObject().apply { put("hidden", true) })
    }

    @PluginMethod
    fun showRewardedAd(call: PluginCall) {
        val unitId = BuildConfig.ADMOB_REWARDED_UNIT_ID
        if (!AdMobPolicy.isRewardedAdAllowed(
                adsDisabledForPro = adsDisabledForPro.get(),
                adMobEnabled = BuildConfig.ADMOB_ENABLED,
                consentAllowsAds = consentAllowsAds.get(),
                unitId = unitId
            )
        ) {
            call.resolve(
                JSObject().apply {
                    put("rewarded", false)
                    put("reason", if (adsDisabledForPro.get()) "pro_active" else "unavailable")
                }
            )
            return
        }

        val currentActivity = activity
        if (currentActivity == null || currentActivity.isFinishing) {
            call.resolve(JSObject().apply { put("rewarded", false); put("reason", "activity_unavailable") })
            return
        }

        ensureMobileAdsInitialized()

        currentActivity.runOnUiThread {
            try {
                RewardedAd.load(
                    currentActivity,
                    unitId,
                    AdRequest.Builder().build(),
                    object : RewardedAdLoadCallback() {
                        override fun onAdFailedToLoad(loadAdError: LoadAdError) {
                            Log.w(TAG, "Rewarded ad failed to load code=${loadAdError.code}")
                            call.resolve(
                                JSObject().apply {
                                    put("rewarded", false)
                                    put("reason", "no_fill")
                                }
                            )
                        }

                        override fun onAdLoaded(rewardedAd: RewardedAd) {
                            if (adsDisabledForPro.get()) {
                                call.resolve(JSObject().apply { put("rewarded", false); put("reason", "pro_active") })
                                return
                            }

                            val ssvUserId = call.getString("userId")?.trim()
                            val ssvCustomData = call.getString("customData")?.trim()
                            val requestedNonce = call.getString("rewardNonce")?.trim()
                            if (!ssvUserId.isNullOrEmpty() || !ssvCustomData.isNullOrEmpty()) {
                                val ssvBuilder = ServerSideVerificationOptions.Builder()
                                if (!ssvUserId.isNullOrEmpty()) {
                                    ssvBuilder.setUserId(ssvUserId)
                                }
                                if (!ssvCustomData.isNullOrEmpty()) {
                                    ssvBuilder.setCustomData(ssvCustomData)
                                }
                                rewardedAd.setServerSideVerificationOptions(ssvBuilder.build())
                            }

                            val earned = AtomicBoolean(false)
                            var rewardAmount = 0
                            var rewardType = ""

                            rewardedAd.fullScreenContentCallback = object : FullScreenContentCallback() {
                                override fun onAdDismissedFullScreenContent() {
                                    val didEarn = earned.get()
                                    val resolvedNonce =
                                        if (!requestedNonce.isNullOrEmpty()) requestedNonce
                                        else UUID.randomUUID().toString()
                                    call.resolve(
                                        JSObject().apply {
                                            put("rewarded", didEarn)
                                            put("amount", rewardAmount)
                                            put("type", rewardType)
                                            if (didEarn) {
                                                put("rewardNonce", resolvedNonce)
                                            } else {
                                                put("reason", "dismissed_early")
                                            }
                                        }
                                    )
                                }

                                override fun onAdFailedToShowFullScreenContent(adError: AdError) {
                                    Log.w(TAG, "Rewarded ad failed to show code=${adError.code}")
                                    call.resolve(
                                        JSObject().apply {
                                            put("rewarded", false)
                                            put("reason", "show_failed")
                                        }
                                    )
                                }
                            }

                            rewardedAd.show(currentActivity) { rewardItem ->
                                earned.set(true)
                                rewardAmount = rewardItem.amount
                                rewardType = rewardItem.type
                            }
                        }
                    }
                )
            } catch (err: Throwable) {
                Log.w(TAG, "showRewardedAd exception: ${err.message}")
                call.resolve(JSObject().apply { put("rewarded", false); put("reason", "exception") })
            }
        }
    }

    @PluginMethod
    fun showInterstitialAd(call: PluginCall) {
        val placement = call.getString("placement")?.trim()
        val unitId = BuildConfig.ADMOB_INTERSTITIAL_UNIT_ID
        val nowMs = System.currentTimeMillis()

        if (!AdMobPolicy.isInterstitialAllowed(
                placement = placement,
                adsDisabledForPro = adsDisabledForPro.get(),
                adMobEnabled = BuildConfig.ADMOB_ENABLED,
                consentAllowsAds = consentAllowsAds.get(),
                unitId = unitId,
                lastShownAtMs = lastInterstitialShownAt.get(),
                nowMs = nowMs
            )
        ) {
            call.resolve(
                JSObject().apply {
                    put("shown", false)
                    put("reason", if (adsDisabledForPro.get()) "pro_active" else "capped_or_not_allowed")
                }
            )
            return
        }

        val currentActivity = activity
        if (currentActivity == null || currentActivity.isFinishing) {
            call.resolve(JSObject().apply { put("shown", false); put("reason", "activity_unavailable") })
            return
        }

        ensureMobileAdsInitialized()

        currentActivity.runOnUiThread {
            val ready = preloadedInterstitial
            if (ready != null) {
                preloadedInterstitial = null
                presentInterstitial(ready, call)
                preloadNextInterstitial(currentActivity, unitId)
                return@runOnUiThread
            }

            try {
                InterstitialAd.load(
                    currentActivity,
                    unitId,
                    AdRequest.Builder().build(),
                    object : InterstitialAdLoadCallback() {
                        override fun onAdLoaded(interstitialAd: InterstitialAd) {
                            if (adsDisabledForPro.get()) {
                                call.resolve(JSObject().apply { put("shown", false); put("reason", "pro_active") })
                                return
                            }
                            presentInterstitial(interstitialAd, call)
                        }

                        override fun onAdFailedToLoad(error: LoadAdError) {
                            Log.w(TAG, "Interstitial failed to load code=${error.code}")
                            call.resolve(JSObject().apply { put("shown", false); put("reason", "no_fill") })
                        }
                    }
                )
            } catch (err: Throwable) {
                Log.w(TAG, "showInterstitialAd exception: ${err.message}")
                call.resolve(JSObject().apply { put("shown", false); put("reason", "exception") })
            }
        }
    }

    private fun presentInterstitial(ad: InterstitialAd, call: PluginCall) {
        val currentActivity = activity
        if (currentActivity == null || currentActivity.isFinishing) {
            call.resolve(JSObject().apply { put("shown", false); put("reason", "activity_unavailable") })
            return
        }
        ad.fullScreenContentCallback = object : FullScreenContentCallback() {
            override fun onAdDismissedFullScreenContent() {
                lastInterstitialShownAt.set(System.currentTimeMillis())
                call.resolve(JSObject().apply { put("shown", true) })
            }

            override fun onAdFailedToShowFullScreenContent(adError: AdError) {
                call.resolve(JSObject().apply { put("shown", false); put("reason", "show_failed") })
            }
        }
        ad.show(currentActivity)
    }

    private fun preloadNextInterstitial(currentActivity: android.app.Activity, unitId: String) {
        if (adsDisabledForPro.get() || !AdMobPolicy.isValidAdUnitId(unitId)) return
        InterstitialAd.load(
            currentActivity,
            unitId,
            AdRequest.Builder().build(),
            object : InterstitialAdLoadCallback() {
                override fun onAdLoaded(ad: InterstitialAd) {
                    if (!adsDisabledForPro.get()) {
                        preloadedInterstitial = ad
                    }
                }

                override fun onAdFailedToLoad(error: LoadAdError) {
                    preloadedInterstitial = null
                }
            }
        )
    }

    private fun ensureMobileAdsInitialized() {
        if (!BuildConfig.ADMOB_ENABLED || adsDisabledForPro.get()) return
        if (sdkInitialized.compareAndSet(false, true)) {
            try {
                MobileAds.initialize(context.applicationContext) {
                    Log.d(TAG, "Google Mobile Ads SDK initialized")
                }
            } catch (err: Throwable) {
                sdkInitialized.set(false)
                Log.w(TAG, "MobileAds.initialize failed: ${err.message}")
            }
        }
    }

    private fun destroyBannerInternal() {
        try {
            bannerAdView?.destroy()
        } catch (_: Throwable) {
            // Safe cleanup
        }
        bannerAdView = null
        val container = bannerContainer
        if (container != null) {
            (container.parent as? ViewGroup)?.removeView(container)
        }
        bannerContainer = null
    }

    override fun handleOnPause() {
        bannerAdView?.pause()
        super.handleOnPause()
    }

    override fun handleOnResume() {
        super.handleOnResume()
        if (!adsDisabledForPro.get()) {
            bannerAdView?.resume()
        }
    }

    override fun handleOnDestroy() {
        destroyBannerInternal()
        preloadedInterstitial = null
        super.handleOnDestroy()
    }
}
