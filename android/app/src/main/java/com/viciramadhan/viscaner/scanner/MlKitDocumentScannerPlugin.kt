package com.viciramadhan.viscaner.scanner

import android.app.Activity
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.net.Uri
import android.util.Log
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.IntentSenderRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.exifinterface.media.ExifInterface
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.google.android.gms.common.ConnectionResult
import com.google.android.gms.common.GoogleApiAvailability
import com.google.mlkit.vision.documentscanner.GmsDocumentScannerOptions
import com.google.mlkit.vision.documentscanner.GmsDocumentScanning
import com.google.mlkit.vision.documentscanner.GmsDocumentScanningResult
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import kotlin.math.max
import kotlin.math.min

/**
 * VISCANER Native Google ML Kit Document Scanner Plugin (WP-02.1).
 *
 * Uses the official Google ML Kit Document Scanner API
 * (`com.google.android.gms:play-services-mlkit-document-scanner:16.0.0`):
 * - Supports single-page and multi-page scanning with CamScanner-grade boundary detection
 *   and automatic perspective rectification.
 * - Defaults to SCANNER_MODE_BASE so VISCANER receives clean perspective-rectified pages
 *   without destructive third-party filter baking, preserving full compatibility with
 *   VISCANER's CamScanner RGB Cleanup, 6 scan modes, originalImage, Before/After, and Reprocess.
 * - Checks Google Play Services availability safely and returns structured fallback hints
 *   (`fallbackRecommended: true`) without ever crashing on non-GMS devices.
 * - Persists output JPEG pages into app-private cache and returns fileUri/filePath
 *   instead of giant Base64 bridge payloads.
 */
@CapacitorPlugin(name = "MlKitDocumentScanner")
class MlKitDocumentScannerPlugin : Plugin() {

    companion object {
        private const val TAG = "ViscanMlKitScanner"
        private const val DEFAULT_PAGE_LIMIT = 10
        private const val MAX_PAGE_LIMIT = 20
        private const val MAX_OUTPUT_SIDE = 2600
        private const val JPEG_QUALITY = 94
        private const val MAX_CACHED_FILES = 30
    }

    private var scannerLauncher: ActivityResultLauncher<IntentSenderRequest>? = null

    @Volatile
    private var pendingCall: PluginCall? = null

    private val ioExecutor: ExecutorService = Executors.newSingleThreadExecutor { r ->
        Thread(r, "viscaner-mlkit-scanner-io").apply { isDaemon = true }
    }

    override fun load() {
        super.load()
        val act = activity ?: return
        try {
            scannerLauncher = act.registerForActivityResult(
                ActivityResultContracts.StartIntentSenderForResult()
            ) { result ->
                handleScannerActivityResult(result.resultCode, result.data)
            }
        } catch (ex: Throwable) {
            Log.w(TAG, "Failed registering ML Kit Document Scanner launcher: ${ex.message}")
            scannerLauncher = null
        }
    }

    private fun checkPlayServicesStatus(): Pair<Boolean, String> {
        return try {
            val gms = GoogleApiAvailability.getInstance()
            val statusCode = gms.isGooglePlayServicesAvailable(context)
            if (statusCode == ConnectionResult.SUCCESS) {
                Pair(true, "Google Play Services tersedia untuk ML Kit Document Scanner.")
            } else {
                val reason = gms.getErrorString(statusCode)
                Pair(false, "Google Play Services tidak tersedia ($reason).")
            }
        } catch (ex: Throwable) {
            Pair(false, ex.localizedMessage ?: "Google Play Services tidak tersedia pada perangkat ini.")
        }
    }

    @PluginMethod
    fun isAvailable(call: PluginCall) {
        val (gmsReady, reason) = checkPlayServicesStatus()
        val hasLauncher = scannerLauncher != null && activity != null
        val available = gmsReady && hasLauncher
        call.resolve(
            JSObject().apply {
                put("available", available)
                put("googlePlayServicesAvailable", gmsReady)
                put("launcherReady", hasLauncher)
                put("engine", "mlkit-document-scanner")
                put("reason", if (available) "ready" else reason)
            }
        )
    }

    @PluginMethod
    fun scanDocument(call: PluginCall) {
        if (pendingCall != null) {
            call.resolve(
                JSObject().apply {
                    put("status", "error")
                    put("fallbackRecommended", false)
                    put("pages", JSArray())
                    put("message", "Sesi ML Kit Document Scanner sedang berjalan.")
                }
            )
            return
        }

        val act = activity
        val launcher = scannerLauncher
        if (act == null || launcher == null) {
            call.resolve(
                JSObject().apply {
                    put("status", "unavailable")
                    put("fallbackRecommended", true)
                    put("pages", JSArray())
                    put("message", "ML Kit Document Scanner tidak siap pada aktivitas saat ini. Beralih ke CameraX.")
                }
            )
            return
        }

        val (gmsReady, gmsReason) = checkPlayServicesStatus()
        if (!gmsReady) {
            call.resolve(
                JSObject().apply {
                    put("status", "unavailable")
                    put("fallbackRecommended", true)
                    put("pages", JSArray())
                    put("message", "$gmsReason Beralih ke CameraX VISCANER.")
                }
            )
            return
        }

        val pageLimit = (call.getInt("pageLimit") ?: DEFAULT_PAGE_LIMIT).coerceIn(1, MAX_PAGE_LIMIT)
        val allowGalleryImport = call.getBoolean("allowGalleryImport", true) ?: true
        val modeArg = (call.getString("scannerMode") ?: "base").lowercase().trim()
        val scannerMode = when (modeArg) {
            "full" -> GmsDocumentScannerOptions.SCANNER_MODE_FULL
            "base_with_filter" -> GmsDocumentScannerOptions.SCANNER_MODE_BASE_WITH_FILTER
            else -> GmsDocumentScannerOptions.SCANNER_MODE_BASE
        }

        val options = try {
            GmsDocumentScannerOptions.Builder()
                .setGalleryImportAllowed(allowGalleryImport)
                .setPageLimit(pageLimit)
                .setResultFormats(GmsDocumentScannerOptions.RESULT_FORMAT_JPEG)
                .setScannerMode(scannerMode)
                .build()
        } catch (ex: Throwable) {
            Log.w(TAG, "Failed building ML Kit scanner options: ${ex.message}")
            call.resolve(
                JSObject().apply {
                    put("status", "unavailable")
                    put("fallbackRecommended", true)
                    put("pages", JSArray())
                    put("message", "Konfigurasi ML Kit Document Scanner gagal. Beralih ke CameraX.")
                }
            )
            return
        }

        pendingCall = call
        try {
            val scanner = GmsDocumentScanning.getClient(options)
            scanner.getStartScanIntent(act)
                .addOnSuccessListener { intentSender ->
                    act.runOnUiThread {
                        try {
                            val request = IntentSenderRequest.Builder(intentSender).build()
                            launcher.launch(request)
                        } catch (launchEx: Throwable) {
                            val activeCall = pendingCall
                            pendingCall = null
                            Log.w(TAG, "Failed launching ML Kit IntentSender: ${launchEx.message}")
                            activeCall?.resolve(
                                JSObject().apply {
                                    put("status", "unavailable")
                                    put("fallbackRecommended", true)
                                    put("pages", JSArray())
                                    put(
                                        "message",
                                        launchEx.localizedMessage
                                            ?: "Gagal membuka ML Kit Document Scanner. Beralih ke CameraX."
                                    )
                                }
                            )
                        }
                    }
                }
                .addOnFailureListener { failEx ->
                    val activeCall = pendingCall
                    pendingCall = null
                    Log.w(TAG, "ML Kit getStartScanIntent failed: ${failEx.message}")
                    activeCall?.resolve(
                        JSObject().apply {
                            put("status", "unavailable")
                            put("fallbackRecommended", true)
                            put("pages", JSArray())
                            put(
                                "message",
                                failEx.localizedMessage
                                    ?: "Modul ML Kit Document Scanner belum tersedia di perangkat ini. Beralih ke CameraX."
                            )
                        }
                    )
                }
        } catch (ex: Throwable) {
            pendingCall = null
            Log.w(TAG, "Unexpected error invoking ML Kit Document Scanner: ${ex.message}")
            call.resolve(
                JSObject().apply {
                    put("status", "unavailable")
                    put("fallbackRecommended", true)
                    put("pages", JSArray())
                    put(
                        "message",
                        ex.localizedMessage ?: "ML Kit Document Scanner tidak dapat dijalankan. Beralih ke CameraX."
                    )
                }
            )
        }
    }

    private fun handleScannerActivityResult(resultCode: Int, data: Intent?) {
        val call = pendingCall
        pendingCall = null
        if (call == null) return

        if (resultCode == Activity.RESULT_CANCELED) {
            call.resolve(
                JSObject().apply {
                    put("status", "cancelled")
                    put("fallbackRecommended", false)
                    put("engine", "mlkit-document-scanner")
                    put("pages", JSArray())
                }
            )
            return
        }

        if (resultCode != Activity.RESULT_OK || data == null) {
            call.resolve(
                JSObject().apply {
                    put("status", "error")
                    put("fallbackRecommended", true)
                    put("engine", "mlkit-document-scanner")
                    put("pages", JSArray())
                    put("message", "ML Kit Document Scanner tidak mengembalikan hasil pindaian.")
                }
            )
            return
        }

        val scanResult = try {
            GmsDocumentScanningResult.fromActivityResultIntent(data)
        } catch (ex: Throwable) {
            Log.w(TAG, "Failed parsing ML Kit scan result: ${ex.message}")
            null
        }

        val pageUris: List<Uri> = scanResult?.pages?.map { it.imageUri } ?: emptyList()
        if (pageUris.isEmpty()) {
            call.resolve(
                JSObject().apply {
                    put("status", "cancelled")
                    put("fallbackRecommended", false)
                    put("engine", "mlkit-document-scanner")
                    put("pages", JSArray())
                }
            )
            return
        }

        ioExecutor.execute {
            try {
                val cacheDir = File(context.cacheDir, "viscaner_mlkit")
                if (!cacheDir.exists()) cacheDir.mkdirs()
                pruneScannerCache(cacheDir)

                val pagesArray = JSArray()
                for ((idx, uri) in pageUris.withIndex()) {
                    val savedPage = persistScannedPageUri(uri, cacheDir, idx)
                    if (savedPage != null) {
                        pagesArray.put(savedPage)
                    }
                }

                if (pagesArray.length() == 0) {
                    call.resolve(
                        JSObject().apply {
                            put("status", "error")
                            put("fallbackRecommended", true)
                            put("engine", "mlkit-document-scanner")
                            put("pages", JSArray())
                            put("message", "Halaman hasil pindaian ML Kit tidak dapat dibaca.")
                        }
                    )
                } else {
                    call.resolve(
                        JSObject().apply {
                            put("status", "ok")
                            put("fallbackRecommended", false)
                            put("engine", "mlkit-document-scanner")
                            put("pageCount", pagesArray.length())
                            put("pages", pagesArray)
                        }
                    )
                }
            } catch (ex: Throwable) {
                Log.w(TAG, "Failed persisting ML Kit scanned pages: ${ex.message}")
                call.resolve(
                    JSObject().apply {
                        put("status", "error")
                        put("fallbackRecommended", true)
                        put("engine", "mlkit-document-scanner")
                        put("pages", JSArray())
                        put("message", ex.localizedMessage ?: "Gagal memproses hasil pindaian ML Kit.")
                    }
                )
            }
        }
    }

    private fun persistScannedPageUri(uri: Uri, cacheDir: File, index: Int): JSObject? {
        val resolver = context.contentResolver

        // Pass 1: Bounds check to protect memory on high-resolution scans
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        resolver.openInputStream(uri)?.use { stream ->
            BitmapFactory.decodeStream(stream, null, bounds)
        }
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) {
            return null
        }

        var sampleSize = 1
        val longestSide = max(bounds.outWidth, bounds.outHeight)
        while (longestSide / (sampleSize * 2) >= MAX_OUTPUT_SIDE) {
            sampleSize *= 2
        }

        // Read EXIF rotation so scanned page orientation is always upright
        var rotationDegrees = 0
        try {
            resolver.openInputStream(uri)?.use { exifStream ->
                val exif = ExifInterface(exifStream)
                rotationDegrees = when (
                    exif.getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL)
                ) {
                    ExifInterface.ORIENTATION_ROTATE_90 -> 90
                    ExifInterface.ORIENTATION_ROTATE_180 -> 180
                    ExifInterface.ORIENTATION_ROTATE_270 -> 270
                    else -> 0
                }
            }
        } catch (_: Throwable) {
            rotationDegrees = 0
        }

        // Pass 2: Decode bounded non-null ARGB_8888 bitmap
        val decodeOpts = BitmapFactory.Options().apply {
            inSampleSize = sampleSize
            inPreferredConfig = Bitmap.Config.ARGB_8888
        }
        var bitmap: Bitmap = resolver.openInputStream(uri)?.use { stream ->
            BitmapFactory.decodeStream(stream, null, decodeOpts)
        } ?: return null

        try {
            val bw = bitmap.width
            val bh = bitmap.height
            val scale = min(1.0f, MAX_OUTPUT_SIDE.toFloat() / max(bw, bh).toFloat())
            if (rotationDegrees != 0 || scale < 0.99f) {
                val matrix = Matrix()
                if (scale < 0.99f) {
                    matrix.postScale(scale, scale)
                }
                if (rotationDegrees != 0) {
                    matrix.postRotate(rotationDegrees.toFloat())
                }
                val transformed = Bitmap.createBitmap(bitmap, 0, 0, bw, bh, matrix, true)
                if (transformed !== bitmap) {
                    bitmap.recycle()
                    bitmap = transformed
                }
            }

            val finalBitmap = bitmap
            val outFile = File(cacheDir, "mlkit_${System.currentTimeMillis()}_${index}.jpg")
            FileOutputStream(outFile).use { fos ->
                finalBitmap.compress(Bitmap.CompressFormat.JPEG, JPEG_QUALITY, fos)
                fos.flush()
            }

            return JSObject().apply {
                put("fileUri", Uri.fromFile(outFile).toString())
                put("filePath", outFile.absolutePath)
                put("mimeType", "image/jpeg")
                put("width", finalBitmap.width)
                put("height", finalBitmap.height)
                put("perspectiveCorrected", true)
            }
        } finally {
            if (!bitmap.isRecycled) bitmap.recycle()
        }
    }

    private fun pruneScannerCache(dir: File) {
        try {
            val files = dir.listFiles()?.sortedByDescending { it.lastModified() } ?: return
            if (files.size > MAX_CACHED_FILES) {
                files.drop(MAX_CACHED_FILES).forEach { it.delete() }
            }
        } catch (_: Throwable) {
            // Best-effort cache cleanup
        }
    }

    override fun handleOnDestroy() {
        pendingCall = null
        ioExecutor.shutdownNow()
        super.handleOnDestroy()
    }
}
