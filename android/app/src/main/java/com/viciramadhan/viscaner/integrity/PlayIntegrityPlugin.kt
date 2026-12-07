package com.viciramadhan.viscaner.integrity

import android.content.pm.PackageManager
import android.util.Log
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.google.android.play.core.integrity.IntegrityManagerFactory
import com.google.android.play.core.integrity.IntegrityTokenRequest

/**
 * VISCANER Native Android Google Play Integrity Plugin (WP-01.2).
 * Requests a cryptographic Play Integrity token bound to a server-verified requestHash nonce.
 * Never embeds Google Cloud credentials in the APK; gracefully reports unavailable on
 * non-Play sideload devices so the backend controlled fallback policy can handle them.
 */
@CapacitorPlugin(name = "PlayIntegrity")
class PlayIntegrityPlugin : Plugin() {

    companion object {
        private const val TAG = "ViscanPlayIntegrity"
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

    @PluginMethod
    fun isAvailable(call: PluginCall) {
        val playAvailable = isPlayStoreInstalled()
        val result = JSObject().apply {
            put("available", playAvailable)
            put("playServicesAvailable", playAvailable)
        }
        call.resolve(result)
    }

    @PluginMethod
    fun requestIntegrityToken(call: PluginCall) {
        val requestHash = call.getString("requestHash")?.trim()
        if (requestHash.isNullOrBlank()) {
            call.resolve(
                JSObject().apply {
                    put("available", false)
                    put("reason", "requestHash is required")
                }
            )
            return
        }

        if (!isPlayStoreInstalled()) {
            call.resolve(
                JSObject().apply {
                    put("available", false)
                    put("reason", "Google Play Store not available on device")
                }
            )
            return
        }

        try {
            val integrityManager = IntegrityManagerFactory.create(context.applicationContext)
            val requestBuilder = IntegrityTokenRequest.builder().setNonce(requestHash)

            val rawProjectNumber = call.getString("cloudProjectNumber")?.trim()
            if (!rawProjectNumber.isNullOrBlank()) {
                val parsedNumber = rawProjectNumber.toLongOrNull()
                if (parsedNumber != null && parsedNumber > 0L) {
                    requestBuilder.setCloudProjectNumber(parsedNumber)
                }
            }

            integrityManager
                .requestIntegrityToken(requestBuilder.build())
                .addOnSuccessListener { response ->
                    val token = response.token()
                    if (!token.isNullOrBlank()) {
                        call.resolve(
                            JSObject().apply {
                                put("available", true)
                                put("token", token)
                            }
                        )
                    } else {
                        call.resolve(
                            JSObject().apply {
                                put("available", false)
                                put("reason", "Empty integrity token returned")
                            }
                        )
                    }
                }
                .addOnFailureListener { err ->
                    Log.w(TAG, "Play Integrity token request fallback: ${err.message}")
                    call.resolve(
                        JSObject().apply {
                            put("available", false)
                            put("reason", err.message ?: "Play Integrity unavailable")
                        }
                    )
                }
        } catch (err: Throwable) {
            Log.w(TAG, "Play Integrity init fallback: ${err.message}")
            call.resolve(
                JSObject().apply {
                    put("available", false)
                    put("reason", err.message ?: "Play Integrity exception")
                }
            )
        }
    }
}
