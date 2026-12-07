package com.viciramadhan.viscaner.picker

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.net.Uri
import android.util.Base64
import android.util.Log
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.exifinterface.media.ExifInterface
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import kotlin.math.max
import kotlin.math.min

/**
 * VISCANER Native Android System Photo Picker Plugin (WP-01.5).
 *
 * Uses AndroidX ActivityResultContracts.PickVisualMedia / PickMultipleVisualMedia:
 * - Requires ZERO broad gallery permissions (no READ_MEDIA_IMAGES needed!).
 * - Streams selected content:// URIs on a background IO thread into bounded EXIF-corrected
 *   JPEG/PNG copies inside app-private cache so access survives background/resume cleanly
 *   and prevents OutOfMemoryError on 12MP–50MP Android photos.
 */
@CapacitorPlugin(name = "PhotoPicker")
class PhotoPickerPlugin : Plugin() {

    companion object {
        private const val TAG = "ViscanPhotoPicker"
        private const val DEFAULT_MAX_ITEMS = 10
        private const val MAX_DECODED_SIDE = 2400
        private const val JPEG_QUALITY = 92
    }

    private var singleLauncher: ActivityResultLauncher<PickVisualMediaRequest>? = null
    private var multiLauncher: ActivityResultLauncher<PickVisualMediaRequest>? = null

    @Volatile
    private var pendingCall: PluginCall? = null

    private val ioExecutor: ExecutorService = Executors.newSingleThreadExecutor { r ->
        Thread(r, "viscaner-photo-picker-io").apply { isDaemon = true }
    }

    override fun load() {
        super.load()
        val act = activity ?: return
        singleLauncher = act.registerForActivityResult(
            ActivityResultContracts.PickVisualMedia()
        ) { uri ->
            handlePickedUris(if (uri != null) listOf(uri) else emptyList())
        }

        multiLauncher = act.registerForActivityResult(
            ActivityResultContracts.PickMultipleVisualMedia(DEFAULT_MAX_ITEMS)
        ) { uris ->
            handlePickedUris(uris ?: emptyList())
        }
    }

    @PluginMethod
    fun isAvailable(call: PluginCall) {
        val available = ActivityResultContracts.PickVisualMedia.isPhotoPickerAvailable(context)
        call.resolve(
            JSObject().apply {
                put("available", true)
                put("systemPhotoPickerAvailable", available)
            }
        )
    }

    @PluginMethod
    fun pickImages(call: PluginCall) {
        if (pendingCall != null) {
            call.reject("Photo Picker sudah aktif.", "PICKER_BUSY")
            return
        }

        val multiple = call.getBoolean("multiple", true) ?: true
        val launcher = if (multiple) multiLauncher else singleLauncher
        if (launcher == null) {
            call.reject("Android Photo Picker tidak tersedia pada aktivitas saat ini.", "UNAVAILABLE")
            return
        }

        pendingCall = call
        val request = PickVisualMediaRequest.Builder()
            .setMediaType(ActivityResultContracts.PickVisualMedia.ImageOnly)
            .build()

        activity.runOnUiThread {
            try {
                launcher.launch(request)
            } catch (ex: Throwable) {
                pendingCall = null
                call.reject(
                    ex.localizedMessage ?: "Gagal membuka Android Photo Picker.",
                    "LAUNCH_FAILED"
                )
            }
        }
    }

    private fun handlePickedUris(uris: List<Uri>) {
        val call = pendingCall
        pendingCall = null
        if (call == null) return

        if (uris.isEmpty()) {
            call.resolve(
                JSObject().apply {
                    put("status", "cancelled")
                    put("images", JSArray())
                }
            )
            return
        }

        val limit = (call.getInt("limit") ?: DEFAULT_MAX_ITEMS).coerceIn(1, 20)
        val selected = uris.take(limit)

        ioExecutor.execute {
            try {
                val cacheDir = File(context.cacheDir, "viscaner_picker")
                if (!cacheDir.exists()) cacheDir.mkdirs()
                prunePickerCache(cacheDir)

                val imagesArray = JSArray()
                for ((idx, uri) in selected.withIndex()) {
                    val processed = decodeAndPersistPickedUri(uri, cacheDir, idx)
                    if (processed != null) {
                        imagesArray.put(processed)
                    }
                }

                if (imagesArray.length() == 0) {
                    call.resolve(
                        JSObject().apply {
                            put("status", "error")
                            put("images", JSArray())
                            put("message", "Gambar yang dipilih tidak dapat dibaca.")
                        }
                    )
                } else {
                    call.resolve(
                        JSObject().apply {
                            put("status", "ok")
                            put("images", imagesArray)
                        }
                    )
                }
            } catch (ex: Throwable) {
                Log.w(TAG, "Failed processing picked images: ${ex.message}")
                call.resolve(
                    JSObject().apply {
                        put("status", "error")
                        put("images", JSArray())
                        put("message", ex.localizedMessage ?: "Gagal memuat gambar dari Photo Picker.")
                    }
                )
            }
        }
    }

    private fun decodeAndPersistPickedUri(uri: Uri, cacheDir: File, index: Int): JSObject? {
        val resolver = context.contentResolver
        val rawMime = resolver.getType(uri)?.lowercase() ?: "image/jpeg"
        val isPng = rawMime == "image/png"

        // Pass 1: Read image dimensions without allocating pixel buffer
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        resolver.openInputStream(uri)?.use { stream ->
            BitmapFactory.decodeStream(stream, null, bounds)
        }
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) {
            return null
        }

        // Compute power-of-two subsampling to bound peak memory on high-MP sensors
        var sampleSize = 1
        var maxSide = max(bounds.outWidth, bounds.outHeight)
        while (maxSide / (sampleSize * 2) >= MAX_DECODED_SIDE) {
            sampleSize *= 2
        }

        // Read EXIF orientation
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

        // Pass 2: Decode bounded bitmap
        val decodeOpts = BitmapFactory.Options().apply {
            inSampleSize = sampleSize
            inPreferredConfig = Bitmap.Config.ARGB_8888
        }
        var bitmap: Bitmap? = resolver.openInputStream(uri)?.use { stream ->
            BitmapFactory.decodeStream(stream, null, decodeOpts)
        } ?: return null

        try {
            // Apply EXIF rotation and final exact downscale if still above MAX_DECODED_SIDE
            val bw = bitmap.width
            val bh = bitmap.height
            val scale = min(1.0f, MAX_DECODED_SIDE.toFloat() / max(bw, bh).toFloat())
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

            val finalBitmap = bitmap!!
            val outMime = if (isPng) "image/png" else "image/jpeg"
            val ext = if (isPng) "png" else "jpg"
            val format = if (isPng) Bitmap.CompressFormat.PNG else Bitmap.CompressFormat.JPEG

            val baos = ByteArrayOutputStream()
            finalBitmap.compress(format, JPEG_QUALITY, baos)
            val encodedBytes = baos.toByteArray()

            // Persist a copy in private cache so URI survives backgrounding
            val cachedFile = File(cacheDir, "pick_${System.currentTimeMillis()}_${index}.$ext")
            FileOutputStream(cachedFile).use { fos ->
                fos.write(encodedBytes)
            }

            val base64 = Base64.encodeToString(encodedBytes, Base64.NO_WRAP)
            return JSObject().apply {
                put("dataUrl", "data:$outMime;base64,$base64")
                put("mimeType", outMime)
                put("width", finalBitmap.width)
                put("height", finalBitmap.height)
                put("filePath", cachedFile.absolutePath)
            }
        } finally {
            bitmap?.let { if (!it.isRecycled) it.recycle() }
        }
    }

    private fun prunePickerCache(dir: File) {
        try {
            val files = dir.listFiles()?.sortedByDescending { it.lastModified() } ?: return
            if (files.size > 20) {
                files.drop(20).forEach { it.delete() }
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
