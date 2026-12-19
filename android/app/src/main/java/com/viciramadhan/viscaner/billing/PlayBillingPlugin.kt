package com.viciramadhan.viscaner.billing

import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.util.Log
import com.android.billingclient.api.AcknowledgePurchaseParams
import com.android.billingclient.api.BillingClient
import com.android.billingclient.api.BillingClientStateListener
import com.android.billingclient.api.BillingFlowParams
import com.android.billingclient.api.BillingResult
import com.android.billingclient.api.PendingPurchasesParams
import com.android.billingclient.api.ProductDetails
import com.android.billingclient.api.Purchase
import com.android.billingclient.api.PurchasesUpdatedListener
import com.android.billingclient.api.QueryProductDetailsParams
import com.android.billingclient.api.QueryPurchasesParams
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/**
 * VISCANER Native Android Google Play Billing Plugin (WP-08).
 *
 * Security & Policy Guarantees:
 * - Queries live subscription prices directly from Google Play ProductDetails (never hardcoded).
 * - Never grants Pro entitlement locally; passes purchaseToken to JS -> backend verifier.
 * - Never acknowledges a purchase automatically before backend verification confirms validity.
 * - Never prints purchaseToken or orderId to Logcat.
 */
@CapacitorPlugin(name = "PlayBilling")
class PlayBillingPlugin : Plugin() {

    companion object {
        private const val TAG = "ViscanPlayBilling"
    }

    private var billingClient: BillingClient? = null
    private val isConnecting = AtomicBoolean(false)
    private val pendingPurchaseCall = AtomicReference<PluginCall?>(null)
    private val cachedProductDetails = AtomicReference<ProductDetails?>(null)
    private val pendingBasePlanId = AtomicReference<String?>(null)

    private val purchasesUpdatedListener = PurchasesUpdatedListener { billingResult, purchases ->
        val activeCall = pendingPurchaseCall.getAndSet(null)
        val requestedBasePlan = pendingBasePlanId.getAndSet(null)

        val status = PlayBillingLogic.mapBillingResponseStatus(billingResult.responseCode)
        val eventPayload = JSObject().apply {
            put("status", status)
            put("responseCode", billingResult.responseCode)
            put("debugMessage", PlayBillingLogic.redactForLog(billingResult.debugMessage))
        }

        if (billingResult.responseCode == BillingClient.BillingResponseCode.OK && !purchases.isNullOrEmpty()) {
            val mapped = JSArray()
            for (purchase in purchases) {
                if (purchase.products.contains(PlayBillingLogic.PRODUCT_ID)) {
                    mapped.put(serializePurchase(purchase, requestedBasePlan))
                }
            }
            eventPayload.put("purchases", mapped)
            val first = purchases.firstOrNull { it.products.contains(PlayBillingLogic.PRODUCT_ID) }
            if (first != null) {
                eventPayload.put("purchase", serializePurchase(first, requestedBasePlan))
                eventPayload.put("pending", first.purchaseState == Purchase.PurchaseState.PENDING)
            }
        }

        notifyListeners("purchasesUpdated", eventPayload)

        if (activeCall != null) {
            activeCall.resolve(eventPayload)
        }
    }

    private fun isPlayStoreInstalled(): Boolean {
        return try {
            context.packageManager.getPackageInfo("com.android.vending", 0)
            true
        } catch (_: PackageManager.NameNotFoundException) {
            false
        } catch (_: Throwable) {
            false
        }
    }

    @Synchronized
    private fun getOrCreateBillingClient(): BillingClient {
        val existing = billingClient
        if (existing != null) return existing

        val pendingParams = PendingPurchasesParams.newBuilder()
            .enableOneTimeProducts()
            .enablePrepaidPlans()
            .build()

        val created = BillingClient.newBuilder(context.applicationContext)
            .setListener(purchasesUpdatedListener)
            .enablePendingPurchases(pendingParams)
            .enableAutoServiceReconnection()
            .build()
        billingClient = created
        return created
    }

    private fun ensureConnected(onResult: (Boolean, Int, String) -> Unit) {
        if (!isPlayStoreInstalled()) {
            onResult(false, BillingClient.BillingResponseCode.BILLING_UNAVAILABLE, "Google Play Store tidak tersedia pada perangkat ini.")
            return
        }

        val client = getOrCreateBillingClient()
        if (client.isReady) {
            onResult(true, BillingClient.BillingResponseCode.OK, "")
            return
        }

        if (!isConnecting.compareAndSet(false, true)) {
            onResult(false, BillingClient.BillingResponseCode.SERVICE_UNAVAILABLE, "Koneksi Google Play Billing sedang diproses.")
            return
        }

        try {
            client.startConnection(object : BillingClientStateListener {
                override fun onBillingSetupFinished(billingResult: BillingResult) {
                    isConnecting.set(false)
                    if (billingResult.responseCode == BillingClient.BillingResponseCode.OK) {
                        onResult(true, BillingClient.BillingResponseCode.OK, "")
                    } else {
                        Log.w(TAG, "Billing setup failed code=${billingResult.responseCode}")
                        onResult(
                            false,
                            billingResult.responseCode,
                            PlayBillingLogic.redactForLog(billingResult.debugMessage)
                        )
                    }
                }

                override fun onBillingServiceDisconnected() {
                    isConnecting.set(false)
                    Log.w(TAG, "Billing service disconnected")
                }
            })
        } catch (err: Throwable) {
            isConnecting.set(false)
            Log.w(TAG, "Billing startConnection error: ${PlayBillingLogic.redactForLog(err.message)}")
            onResult(false, BillingClient.BillingResponseCode.ERROR, "Gagal menghubungkan ke Google Play Billing.")
        }
    }

    private fun serializePurchase(purchase: Purchase, fallbackBasePlanId: String? = null): JSObject {
        val productId = purchase.products.firstOrNull() ?: PlayBillingLogic.PRODUCT_ID
        return JSObject().apply {
            put("packageName", purchase.packageName.ifBlank { context.packageName })
            put("productId", productId)
            if (!fallbackBasePlanId.isNullOrBlank()) {
                put("basePlanId", fallbackBasePlanId)
            }
            put("purchaseToken", purchase.purchaseToken)
            put("orderId", purchase.orderId ?: "")
            put("purchaseTime", purchase.purchaseTime)
            put("purchaseState", PlayBillingLogic.mapPurchaseState(purchase.purchaseState))
            put("isAcknowledged", purchase.isAcknowledged)
            put("isAutoRenewing", purchase.isAutoRenewing)
        }
    }

    @PluginMethod
    fun isAvailable(call: PluginCall) {
        val available = isPlayStoreInstalled()
        call.resolve(
            JSObject().apply {
                put("available", available)
                put("packageName", context.packageName)
                put("productId", PlayBillingLogic.PRODUCT_ID)
            }
        )
    }

    @PluginMethod
    fun querySubscriptionProducts(call: PluginCall) {
        ensureConnected { connected, code, message ->
            if (!connected) {
                call.resolve(
                    JSObject().apply {
                        put("available", false)
                        put("status", PlayBillingLogic.mapBillingResponseStatus(code))
                        put("message", message.ifBlank { "Google Play Billing tidak tersedia saat ini." })
                        put("offers", JSArray())
                    }
                )
                return@ensureConnected
            }

            val client = getOrCreateBillingClient()
            val product = QueryProductDetailsParams.Product.newBuilder()
                .setProductId(PlayBillingLogic.PRODUCT_ID)
                .setProductType(BillingClient.ProductType.SUBS)
                .build()
            val params = QueryProductDetailsParams.newBuilder()
                .setProductList(listOf(product))
                .build()

            client.queryProductDetailsAsync(params) { billingResult, queryProductDetailsResult ->
                if (billingResult.responseCode != BillingClient.BillingResponseCode.OK) {
                    call.resolve(
                        JSObject().apply {
                            put("available", false)
                            put("status", PlayBillingLogic.mapBillingResponseStatus(billingResult.responseCode))
                            put("message", "Gagal memuat paket langganan dari Google Play.")
                            put("offers", JSArray())
                        }
                    )
                    return@queryProductDetailsAsync
                }

                val productDetailsList = queryProductDetailsResult.productDetailsList
                val details = productDetailsList.firstOrNull { it.productId == PlayBillingLogic.PRODUCT_ID }
                cachedProductDetails.set(details)

                val offersArray = JSArray()
                val seenPlans = mutableSetOf<String>()
                if (details != null) {
                    val offerList = details.subscriptionOfferDetails.orEmpty()
                    for (offer in offerList) {
                        val basePlanId = offer.basePlanId
                        if (!PlayBillingLogic.isSupportedBasePlan(basePlanId)) continue
                        if (!seenPlans.add(basePlanId)) continue

                        val recurringPhase = offer.pricingPhases.pricingPhaseList.lastOrNull() ?: continue
                        offersArray.put(
                            JSObject().apply {
                                put("productId", details.productId)
                                put("basePlanId", basePlanId)
                                put("offerToken", offer.offerToken)
                                put("title", details.name)
                                put("description", details.description)
                                put("formattedPrice", recurringPhase.formattedPrice)
                                put("priceAmountMicros", recurringPhase.priceAmountMicros)
                                put("priceCurrencyCode", recurringPhase.priceCurrencyCode)
                                put("billingPeriod", recurringPhase.billingPeriod)
                            }
                        )
                    }
                }

                call.resolve(
                    JSObject().apply {
                        put("available", offersArray.length() > 0)
                        put("status", if (offersArray.length() > 0) "ok" else "item_unavailable")
                        put("offers", offersArray)
                    }
                )
            }
        }
    }

    @PluginMethod
    fun purchaseSubscription(call: PluginCall) {
        val basePlanId = call.getString("basePlanId")?.trim()
        val requestedOfferToken = call.getString("offerToken")?.trim()

        if (!PlayBillingLogic.isSupportedBasePlan(basePlanId)) {
            call.resolve(
                JSObject().apply {
                    put("status", "developer_error")
                    put("message", "Paket langganan harus monthly atau yearly.")
                }
            )
            return
        }

        val currentActivity = activity
        if (currentActivity == null || currentActivity.isFinishing) {
            call.resolve(
                JSObject().apply {
                    put("status", "unavailable")
                    put("message", "Activity aplikasi tidak aktif.")
                }
            )
            return
        }

        if (pendingPurchaseCall.get() != null) {
            call.resolve(
                JSObject().apply {
                    put("status", "busy")
                    put("message", "Proses pembayaran lain sedang berlangsung.")
                }
            )
            return
        }

        ensureConnected { connected, code, message ->
            if (!connected) {
                call.resolve(
                    JSObject().apply {
                        put("status", PlayBillingLogic.mapBillingResponseStatus(code))
                        put("message", message.ifBlank { "Google Play Billing tidak tersedia saat ini." })
                    }
                )
                return@ensureConnected
            }

            val launchWithDetails: (ProductDetails) -> Unit = { details ->
                val matchingOffer = details.subscriptionOfferDetails.orEmpty().firstOrNull { offer ->
                    offer.basePlanId == basePlanId &&
                        (requestedOfferToken.isNullOrBlank() || offer.offerToken == requestedOfferToken)
                } ?: details.subscriptionOfferDetails.orEmpty().firstOrNull { it.basePlanId == basePlanId }

                if (matchingOffer == null) {
                    call.resolve(
                        JSObject().apply {
                            put("status", "item_unavailable")
                            put("message", "Paket langganan belum tersedia di Google Play.")
                        }
                    )
                } else {
                    pendingPurchaseCall.set(call)
                    pendingBasePlanId.set(basePlanId)

                    val productParams = BillingFlowParams.ProductDetailsParams.newBuilder()
                        .setProductDetails(details)
                        .setOfferToken(matchingOffer.offerToken)
                        .build()

                    val flowParams = BillingFlowParams.newBuilder()
                        .setProductDetailsParamsList(listOf(productParams))
                        .build()

                    currentActivity.runOnUiThread {
                        val launchResult = getOrCreateBillingClient().launchBillingFlow(currentActivity, flowParams)
                        if (launchResult.responseCode != BillingClient.BillingResponseCode.OK) {
                            val active = pendingPurchaseCall.getAndSet(null)
                            pendingBasePlanId.set(null)
                            active?.resolve(
                                JSObject().apply {
                                    put("status", PlayBillingLogic.mapBillingResponseStatus(launchResult.responseCode))
                                    put("responseCode", launchResult.responseCode)
                                    put("message", PlayBillingLogic.redactForLog(launchResult.debugMessage))
                                }
                            )
                        }
                    }
                }
            }

            val cached = cachedProductDetails.get()
            if (cached != null && cached.productId == PlayBillingLogic.PRODUCT_ID) {
                launchWithDetails(cached)
            } else {
                val product = QueryProductDetailsParams.Product.newBuilder()
                    .setProductId(PlayBillingLogic.PRODUCT_ID)
                    .setProductType(BillingClient.ProductType.SUBS)
                    .build()
                val params = QueryProductDetailsParams.newBuilder()
                    .setProductList(listOf(product))
                    .build()
                getOrCreateBillingClient().queryProductDetailsAsync(params) { res, queryProductDetailsResult ->
                    val found = queryProductDetailsResult.productDetailsList.firstOrNull { it.productId == PlayBillingLogic.PRODUCT_ID }
                    if (res.responseCode == BillingClient.BillingResponseCode.OK && found != null) {
                        cachedProductDetails.set(found)
                        launchWithDetails(found)
                    } else {
                        call.resolve(
                            JSObject().apply {
                                put("status", "item_unavailable")
                                put("message", "Produk langganan VISCANER Pro belum tersedia di Google Play.")
                            }
                        )
                    }
                }
            }
        }
    }

    @PluginMethod
    fun queryExistingPurchases(call: PluginCall) {
        ensureConnected { connected, code, message ->
            if (!connected) {
                call.resolve(
                    JSObject().apply {
                        put("available", false)
                        put("status", PlayBillingLogic.mapBillingResponseStatus(code))
                        put("message", message.ifBlank { "Google Play Billing tidak tersedia saat ini." })
                        put("purchases", JSArray())
                    }
                )
                return@ensureConnected
            }

            val params = QueryPurchasesParams.newBuilder()
                .setProductType(BillingClient.ProductType.SUBS)
                .build()

            getOrCreateBillingClient().queryPurchasesAsync(params) { billingResult, purchases ->
                if (billingResult.responseCode != BillingClient.BillingResponseCode.OK) {
                    call.resolve(
                        JSObject().apply {
                            put("available", false)
                            put("status", PlayBillingLogic.mapBillingResponseStatus(billingResult.responseCode))
                            put("purchases", JSArray())
                        }
                    )
                    return@queryPurchasesAsync
                }

                val out = JSArray()
                for (purchase in purchases) {
                    if (purchase.products.contains(PlayBillingLogic.PRODUCT_ID)) {
                        out.put(serializePurchase(purchase))
                    }
                }

                call.resolve(
                    JSObject().apply {
                        put("available", true)
                        put("status", "ok")
                        put("purchases", out)
                    }
                )
            }
        }
    }

    @PluginMethod
    fun acknowledgePurchase(call: PluginCall) {
        val purchaseToken = call.getString("purchaseToken")?.trim()
        if (!PlayBillingLogic.isValidPurchaseToken(purchaseToken)) {
            call.resolve(
                JSObject().apply {
                    put("acknowledged", false)
                    put("status", "developer_error")
                }
            )
            return
        }

        ensureConnected { connected, code, _ ->
            if (!connected) {
                call.resolve(
                    JSObject().apply {
                        put("acknowledged", false)
                        put("status", PlayBillingLogic.mapBillingResponseStatus(code))
                    }
                )
                return@ensureConnected
            }

            val params = AcknowledgePurchaseParams.newBuilder()
                .setPurchaseToken(purchaseToken!!)
                .build()

            getOrCreateBillingClient().acknowledgePurchase(params) { result ->
                call.resolve(
                    JSObject().apply {
                        put("acknowledged", result.responseCode == BillingClient.BillingResponseCode.OK)
                        put("status", PlayBillingLogic.mapBillingResponseStatus(result.responseCode))
                    }
                )
            }
        }
    }

    @PluginMethod
    fun openManageSubscriptions(call: PluginCall) {
        val currentActivity = activity
        if (currentActivity == null) {
            call.resolve(JSObject().apply { put("opened", false) })
            return
        }
        try {
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(PlayBillingLogic.MANAGE_SUBSCRIPTIONS_URL))
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            currentActivity.startActivity(intent)
            call.resolve(JSObject().apply { put("opened", true) })
        } catch (err: Throwable) {
            Log.w(TAG, "Unable to open Google Play subscription management: ${PlayBillingLogic.redactForLog(err.message)}")
            call.resolve(JSObject().apply { put("opened", false) })
        }
    }

    override fun handleOnDestroy() {
        pendingPurchaseCall.set(null)
        try {
            billingClient?.endConnection()
        } catch (_: Throwable) {
            // Safe shutdown
        }
        billingClient = null
        super.handleOnDestroy()
    }
}
