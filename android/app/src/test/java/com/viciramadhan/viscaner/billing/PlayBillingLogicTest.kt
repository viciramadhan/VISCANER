package com.viciramadhan.viscaner.billing

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PlayBillingLogicTest {

    @Test
    fun validatesProductAndBasePlansStrictly() {
        assertTrue(PlayBillingLogic.isSupportedProduct("viscaner_pro"))
        assertFalse(PlayBillingLogic.isSupportedProduct("other_subscription"))
        assertFalse(PlayBillingLogic.isSupportedProduct(null))

        assertTrue(PlayBillingLogic.isSupportedBasePlan("monthly"))
        assertTrue(PlayBillingLogic.isSupportedBasePlan("yearly"))
        assertFalse(PlayBillingLogic.isSupportedBasePlan("weekly"))
        assertFalse(PlayBillingLogic.isSupportedBasePlan(""))
    }

    @Test
    fun mapsPurchaseStatesAndBillingResponseCodesAccurately() {
        assertEquals("PURCHASED", PlayBillingLogic.mapPurchaseState(1))
        assertEquals("PENDING", PlayBillingLogic.mapPurchaseState(2))
        assertEquals("UNSPECIFIED", PlayBillingLogic.mapPurchaseState(0))

        assertEquals("ok", PlayBillingLogic.mapBillingResponseStatus(0))
        assertEquals("cancelled", PlayBillingLogic.mapBillingResponseStatus(1))
        assertEquals("unavailable", PlayBillingLogic.mapBillingResponseStatus(3))
        assertEquals("already_owned", PlayBillingLogic.mapBillingResponseStatus(7))
        assertEquals("network_error", PlayBillingLogic.mapBillingResponseStatus(12))
    }

    @Test
    fun validatesTokenLengthAndRedactsSecretsFromLogs() {
        assertFalse(PlayBillingLogic.isValidPurchaseToken("short"))
        assertTrue(PlayBillingLogic.isValidPurchaseToken("valid_purchase_token_1234567890"))

        val redacted = PlayBillingLogic.redactForLog(
            "Error order GPA.1234-5678-9012-34567 token abcdefghijklmnopqrstuvwxyz1234567890"
        )
        assertFalse(redacted.contains("GPA.1234-5678-9012-34567"))
        assertFalse(redacted.contains("abcdefghijklmnopqrstuvwxyz1234567890"))
        assertTrue(redacted.contains("[REDACTED_ORDER]"))
        assertTrue(redacted.contains("[REDACTED_TOKEN]"))
    }
}
