package com.viciramadhan.viscaner.billing

/**
 * Pure Kotlin domain helpers for VISCANER Google Play Billing.
 * Keeps subscription product validation, purchase state normalization, and token redaction
 * unit-testable under standard JUnit 4 without Android framework dependencies.
 */
object PlayBillingLogic {
    const val PACKAGE_NAME = "com.viciramadhan.viscaner"
    const val PRODUCT_ID = "viscaner_pro"
    const val BASE_PLAN_MONTHLY = "monthly"
    const val BASE_PLAN_YEARLY = "yearly"
    const val MANAGE_SUBSCRIPTIONS_URL =
        "https://play.google.com/store/account/subscriptions?sku=viscaner_pro&package=com.viciramadhan.viscaner"

    val ALLOWED_BASE_PLANS = setOf(BASE_PLAN_MONTHLY, BASE_PLAN_YEARLY)

    fun isSupportedProduct(productId: String?): Boolean {
        return productId?.trim() == PRODUCT_ID
    }

    fun isSupportedBasePlan(basePlanId: String?): Boolean {
        return basePlanId != null && ALLOWED_BASE_PLANS.contains(basePlanId.trim())
    }

    fun mapPurchaseState(state: Int): String {
        return when (state) {
            1 -> "PURCHASED" // Purchase.PurchaseState.PURCHASED
            2 -> "PENDING"   // Purchase.PurchaseState.PENDING
            else -> "UNSPECIFIED"
        }
    }

    fun mapBillingResponseStatus(responseCode: Int): String {
        return when (responseCode) {
            0 -> "ok"               // BillingResponseCode.OK
            1 -> "cancelled"        // BillingResponseCode.USER_CANCELED
            2 -> "unavailable"      // BillingResponseCode.SERVICE_UNAVAILABLE
            3 -> "unavailable"      // BillingResponseCode.BILLING_UNAVAILABLE
            4 -> "item_unavailable" // BillingResponseCode.ITEM_UNAVAILABLE
            5 -> "developer_error"  // BillingResponseCode.DEVELOPER_ERROR
            6 -> "error"            // BillingResponseCode.ERROR
            7 -> "already_owned"    // BillingResponseCode.ITEM_ALREADY_OWNED
            8 -> "not_owned"        // BillingResponseCode.ITEM_NOT_OWNED
            12 -> "network_error"   // BillingResponseCode.NETWORK_ERROR
            -1 -> "disconnected"    // BillingResponseCode.SERVICE_DISCONNECTED
            -2 -> "feature_not_supported"
            else -> "error"
        }
    }

    fun isValidPurchaseToken(token: String?): Boolean {
        val clean = token?.trim() ?: return false
        return clean.length in 16..512
    }

    /**
     * Redacts purchase tokens so they are NEVER printed to Logcat.
     */
    fun redactForLog(raw: String?): String {
        if (raw.isNullOrBlank()) return ""
        return raw
            .replace(Regex("GPA\\.\\d{4}-\\d{4}-\\d{4}-\\d{5,}"), "[REDACTED_ORDER]")
            .replace(Regex("[A-Za-z0-9._~+/=-]{28,}"), "[REDACTED_TOKEN]")
    }
}
