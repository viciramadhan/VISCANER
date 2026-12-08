package com.viciramadhan.viscaner.ocr

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.net.Uri
import android.util.Base64
import android.util.Log
import androidx.exifinterface.media.ExifInterface
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.google.android.gms.tasks.Tasks
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.text.Text
import com.google.mlkit.vision.text.TextRecognition
import com.google.mlkit.vision.text.TextRecognizer
import com.google.mlkit.vision.text.latin.TextRecognizerOptions
import java.io.ByteArrayInputStream
import java.io.File
import java.io.FileInputStream
import java.util.Collections
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import kotlin.math.max
import kotlin.math.min

/**
 * VISCANER WP-03 Native Google ML Kit Text Recognition Plugin (Offline OCR Engine).
 *
 * Uses the official bundled Latin model (`com.google.mlkit:text-recognition:16.0.1`):
 * - Runs 100% offline on-device without waiting for Play Services model downloads.
 * - Prioritizes fileUri/filePath inputs (app-private cache/files or content:// URI) to avoid
 *   sending huge Base64 payloads over the Capacitor bridge.
 * - Decodes bounded bitmaps (`inJustDecodeBounds` + `inSampleSize` <= 2400px longest side) on a
 *   dedicated background thread and recycles every bitmap immediately in `finally`.
 * - Supports mid-flight cancellation via `cancelRecognition(requestId)`.
 */
@CapacitorPlugin(name = "MlKitTextRecognition")
class MlKitTextRecognitionPlugin : Plugin() {

    companion object {
        private const val TAG = "ViscanMlKitOcr"
        private const val MAX_OCR_SIDE_PX = 2400
        private const val MAX_BASE64_CHARS = 14_000_000
        private const val RECOGNITION_TIMEOUT_SEC = 25L
    }

    private val ocrExecutor: ExecutorService = Executors.newSingleThreadExecutor { r ->
        Thread(r, "viscaner-mlkit-ocr").apply { isDaemon = true }
    }

    @Volatile
    private var recognizer: TextRecognizer? = null

    @Volatile
    private var isDestroyed: Boolean = false

    private val activeRequestId = AtomicReference<String?>(null)
    private val cancelledRequestIds = Collections.synchronizedSet(HashSet<String>())

    private fun getOrCreateRecognizer(): TextRecognizer {
        val existing = recognizer
        if (existing != null) return existing
        synchronized(this) {
            val secondCheck = recognizer
            if (secondCheck != null) return secondCheck
            val created = TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS)
            recognizer = created
            return created
        }
    }

    @PluginMethod
    fun isAvailable(call: PluginCall) {
        try {
            // Confirm bundled recognizer initializes without network or Play Services download
            getOrCreateRecognizer()
            call.resolve(
                JSObject().apply {
                    put("available", true)
                    put("bundledOffline", true)
                    put("script", "latin")
                    put("engine", "mlkit-text-recognition")
                    put("reason", "ready")
                }
            )
        } catch (ex: Throwable) {
            Log.w(TAG, "ML Kit Text Recognition initialization check failed: ${ex.message}")
            call.resolve(
                JSObject().apply {
                    put("available", false)
                    put("bundledOffline", false)
                    put("script", "latin")
                    put("engine", "mlkit-text-recognition")
                    put("reason", ex.localizedMessage ?: "ML Kit Text Recognition tidak tersedia.")
                }
            )
        }
    }

    @PluginMethod
    fun cancelRecognition(call: PluginCall) {
        val targetId = call.getString("requestId")?.trim()
        val current = activeRequestId.get()
        if (cancelledRequestIds.size > 100) {
            cancelledRequestIds.clear()
        }
        if (!targetId.isNullOrEmpty()) {
            cancelledRequestIds.add(targetId)
        } else if (!current.isNullOrEmpty()) {
            cancelledRequestIds.add(current)
        }
        call.resolve(
            JSObject().apply {
                put("cancelled", true)
                put("requestId", targetId ?: current ?: "")
            }
        )
    }

    @PluginMethod
    fun recognizeText(call: PluginCall) {
        val fileUri = call.getString("fileUri")?.trim()
        val filePath = call.getString("filePath")?.trim()
        val base64Image = call.getString("base64Image")?.trim()
        val requestId = call.getString("requestId")?.trim()?.takeIf { it.isNotEmpty() }
            ?: "ocr_${System.currentTimeMillis()}"

        if (fileUri.isNullOrEmpty() && filePath.isNullOrEmpty() && base64Image.isNullOrEmpty()) {
            call.resolve(
                JSObject().apply {
                    put("status", "error")
                    put("engine", "mlkit-local")
                    put("message", "Sumber gambar untuk OCR lokal tidak ditemukan.")
                }
            )
            return
        }

        if (base64Image != null && base64Image.length > MAX_BASE64_CHARS) {
            call.resolve(
                JSObject().apply {
                    put("status", "error")
                    put("engine", "mlkit-local")
                    put("message", "Ukuran gambar terlalu besar untuk jembatan Base64; gunakan file sementara.")
                }
            )
            return
        }

        if (isDestroyed || ocrExecutor.isShutdown) {
            resolveCancelled(call, requestId)
            return
        }

        activeRequestId.set(requestId)
        cancelledRequestIds.remove(requestId)

        ocrExecutor.execute {
            val startedMs = System.currentTimeMillis()
            var bitmap: Bitmap? = null
            try {
                if (isDestroyed || isCancelled(requestId)) {
                    resolveCancelled(call, requestId)
                    return@execute
                }

                val decoded = decodeBoundedBitmap(fileUri, filePath, base64Image)
                    ?: throw IllegalArgumentException("Gambar tidak valid atau rusak sehingga tidak dapat dibaca oleh OCR lokal.")
                bitmap = decoded

                if (isDestroyed || isCancelled(requestId)) {
                    resolveCancelled(call, requestId)
                    return@execute
                }

                val imgW = decoded.width
                val imgH = decoded.height
                val inputImage = InputImage.fromBitmap(decoded, 0)
                val client = getOrCreateRecognizer()
                val visionText: Text = Tasks.await(
                    client.process(inputImage),
                    RECOGNITION_TIMEOUT_SEC,
                    TimeUnit.SECONDS
                )

                if (isDestroyed || isCancelled(requestId)) {
                    resolveCancelled(call, requestId)
                    return@execute
                }

                val blocksInput = extractBlocks(visionText)
                val structured = OcrLayoutEngine.analyze(blocksInput, imgW, imgH)
                val elapsedMs = System.currentTimeMillis() - startedMs

                if (isDestroyed || isCancelled(requestId)) {
                    resolveCancelled(call, requestId)
                    return@execute
                }

                call.resolve(buildSuccessPayload(structured, blocksInput, imgW, imgH, elapsedMs, requestId))
            } catch (ex: Throwable) {
                if (isDestroyed || isCancelled(requestId)) {
                    resolveCancelled(call, requestId)
                } else {
                    Log.w(TAG, "ML Kit OCR failed: ${ex.message}")
                    call.resolve(
                        JSObject().apply {
                            put("status", "error")
                            put("engine", "mlkit-local")
                            put("requestId", requestId)
                            put("message", ex.localizedMessage ?: "Gagal mengenali teks dengan ML Kit lokal.")
                        }
                    )
                }
            } finally {
                val bmp = bitmap
                if (bmp != null && !bmp.isRecycled) {
                    bmp.recycle()
                }
                activeRequestId.compareAndSet(requestId, null)
                cancelledRequestIds.remove(requestId)
            }
        }
    }

    private fun isCancelled(requestId: String): Boolean {
        return cancelledRequestIds.contains(requestId) || Thread.currentThread().isInterrupted
    }

    private fun resolveCancelled(call: PluginCall, requestId: String) {
        call.resolve(
            JSObject().apply {
                put("status", "cancelled")
                put("engine", "mlkit-local")
                put("requestId", requestId)
                put("message", "Proses OCR lokal dibatalkan.")
            }
        )
    }

    /**
     * Safely resolves app-private files or content URIs and decodes a memory-bounded ARGB_8888 Bitmap.
     * Prevents arbitrary filesystem reads outside app cache/files directories.
     */
    private fun decodeBoundedBitmap(
        fileUri: String?,
        filePath: String?,
        base64Image: String?
    ): Bitmap? {
        // Primary path: fileUri or filePath (zero giant Base64 over bridge)
        val pathCandidate = fileUri?.takeIf { it.isNotEmpty() } ?: filePath?.takeIf { it.isNotEmpty() }
        if (pathCandidate != null) {
            val parsedUri = Uri.parse(pathCandidate)
            return if (parsedUri.scheme.equals("content", ignoreCase = true)) {
                val authority = parsedUri.authority.orEmpty()
                val pkg = context.packageName
                val isAppOwnedContentUri =
                    authority == pkg || authority.startsWith("$pkg.")
                if (!isAppOwnedContentUri) {
                    throw SecurityException("URI konten OCR tidak berasal dari penyedia file aplikasi VISCANER.")
                }
                decodeFromContentUri(parsedUri)
            } else {
                val rawPath = if (parsedUri.scheme.equals("file", ignoreCase = true)) {
                    parsedUri.path ?: ""
                } else {
                    pathCandidate
                }
                val resolvedFile = validateAppPrivateFile(rawPath)
                    ?: throw SecurityException("Jalur file OCR tidak berada di direktori privat aplikasi.")
                decodeFromFile(resolvedFile)
            }
        }

        // Secondary fallback: bounded Base64 string
        if (!base64Image.isNullOrEmpty()) {
            val cleanBase64 = base64Image.substringAfter("base64,", base64Image)
            val bytes = Base64.decode(cleanBase64, Base64.DEFAULT)
            if (bytes.isEmpty()) return null
            return decodeFromBytes(bytes)
        }
        return null
    }

    private fun validateAppPrivateFile(rawPath: String): File? {
        if (rawPath.isBlank()) return null
        val file = File(rawPath).canonicalFile
        if (!file.exists() || !file.isFile) return null
        val allowedRoots = listOfNotNull(
            context.cacheDir?.canonicalPath,
            context.filesDir?.canonicalPath,
            context.externalCacheDir?.canonicalPath
        )
        val canonicalPath = file.path
        val isAllowed = allowedRoots.any { root ->
            canonicalPath == root || canonicalPath.startsWith(root + File.separator)
        }
        return if (isAllowed) file else null
    }

    private fun decodeFromFile(file: File): Bitmap? {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        FileInputStream(file).use { BitmapFactory.decodeStream(it, null, bounds) }
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null

        val sampleSize = computeSampleSize(bounds.outWidth, bounds.outHeight)
        val rotation = readExifRotationFromFile(file)
        val opts = BitmapFactory.Options().apply {
            inSampleSize = sampleSize
            inPreferredConfig = Bitmap.Config.ARGB_8888
        }
        val decoded = FileInputStream(file).use { BitmapFactory.decodeStream(it, null, opts) }
            ?: return null
        return normalizeBitmapOrientationAndSize(decoded, rotation)
    }

    private fun decodeFromContentUri(uri: Uri): Bitmap? {
        val resolver = context.contentResolver
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        resolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, bounds) }
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null

        val sampleSize = computeSampleSize(bounds.outWidth, bounds.outHeight)
        var rotation = 0
        try {
            resolver.openInputStream(uri)?.use { exifStream ->
                rotation = exifToDegrees(ExifInterface(exifStream))
            }
        } catch (_: Throwable) {
            rotation = 0
        }

        val opts = BitmapFactory.Options().apply {
            inSampleSize = sampleSize
            inPreferredConfig = Bitmap.Config.ARGB_8888
        }
        val decoded = resolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, opts) }
            ?: return null
        return normalizeBitmapOrientationAndSize(decoded, rotation)
    }

    private fun decodeFromBytes(bytes: ByteArray): Bitmap? {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null

        val sampleSize = computeSampleSize(bounds.outWidth, bounds.outHeight)
        var rotation = 0
        try {
            ByteArrayInputStream(bytes).use { stream ->
                rotation = exifToDegrees(ExifInterface(stream))
            }
        } catch (_: Throwable) {
            rotation = 0
        }

        val opts = BitmapFactory.Options().apply {
            inSampleSize = sampleSize
            inPreferredConfig = Bitmap.Config.ARGB_8888
        }
        val decoded = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts) ?: return null
        return normalizeBitmapOrientationAndSize(decoded, rotation)
    }

    private fun computeSampleSize(width: Int, height: Int): Int {
        var sample = 1
        val longest = max(width, height)
        while (longest / (sample * 2) >= MAX_OCR_SIDE_PX) {
            sample *= 2
        }
        return sample
    }

    private fun readExifRotationFromFile(file: File): Int {
        return try {
            exifToDegrees(ExifInterface(file.absolutePath))
        } catch (_: Throwable) {
            0
        }
    }

    private fun exifToDegrees(exif: ExifInterface): Int {
        return when (exif.getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL)) {
            ExifInterface.ORIENTATION_ROTATE_90 -> 90
            ExifInterface.ORIENTATION_ROTATE_180 -> 180
            ExifInterface.ORIENTATION_ROTATE_270 -> 270
            else -> 0
        }
    }

    private fun normalizeBitmapOrientationAndSize(source: Bitmap, rotationDegrees: Int): Bitmap {
        val w = source.width
        val h = source.height
        val scale = min(1.0f, MAX_OCR_SIDE_PX.toFloat() / max(w, h).toFloat())
        if (rotationDegrees == 0 && scale >= 0.99f) {
            return source
        }
        val matrix = Matrix()
        if (scale < 0.99f) {
            matrix.postScale(scale, scale)
        }
        if (rotationDegrees != 0) {
            matrix.postRotate(rotationDegrees.toFloat())
        }
        return try {
            val transformed = Bitmap.createBitmap(source, 0, 0, w, h, matrix, true)
            if (transformed !== source && !source.isRecycled) {
                source.recycle()
            }
            transformed
        } catch (ex: Throwable) {
            if (!source.isRecycled) {
                source.recycle()
            }
            throw ex
        }
    }

    private fun extractBlocks(visionText: Text): List<OcrBlockInput> {
        return visionText.textBlocks.map { block ->
            val blockBox = block.boundingBox
            val bRect = if (blockBox != null) {
                OcrRect(blockBox.left, blockBox.top, blockBox.right, blockBox.bottom)
            } else {
                OcrRect(0, 0, 0, 0)
            }
            val lines = block.lines.map { line ->
                val lBox = line.boundingBox
                val lRect = if (lBox != null) {
                    OcrRect(lBox.left, lBox.top, lBox.right, lBox.bottom)
                } else {
                    bRect
                }
                val lineConf: Float? = try {
                    val rawConf: Float? = line.confidence
                    rawConf?.takeIf { !it.isNaN() && it >= 0f && it <= 1f }
                } catch (_: Throwable) {
                    null
                }
                OcrLineInput(
                    text = line.text,
                    box = lRect,
                    confidence = lineConf,
                    language = line.recognizedLanguage
                )
            }
            OcrBlockInput(
                text = block.text,
                box = bRect,
                lines = lines
            )
        }
    }

    private fun buildSuccessPayload(
        result: OcrStructuredResult,
        blocksInput: List<OcrBlockInput>,
        imageWidth: Int,
        imageHeight: Int,
        elapsedMs: Long,
        requestId: String
    ): JSObject {
        val blocksJson = JSArray()
        for (blk in blocksInput) {
            val linesJson = JSArray()
            for (ln in blk.lines) {
                linesJson.put(
                    JSObject().apply {
                        put("text", ln.text)
                        put("confidence", ln.confidence?.toDouble() ?: JSONObjectNullFallback.NONE)
                        put("language", ln.language ?: "")
                        put(
                            "boundingBox",
                            JSObject().apply {
                                put("left", ln.box.left)
                                put("top", ln.box.top)
                                put("right", ln.box.right)
                                put("bottom", ln.box.bottom)
                            }
                        )
                    }
                )
            }
            blocksJson.put(
                JSObject().apply {
                    put("text", blk.text)
                    put(
                        "boundingBox",
                        JSObject().apply {
                            put("left", blk.box.left)
                            put("top", blk.box.top)
                            put("right", blk.box.right)
                            put("bottom", blk.box.bottom)
                        }
                    )
                    put("lines", linesJson)
                }
            )
        }

        val headingsJson = JSArray().apply { result.headings.forEach { put(it) } }
        val keyFieldsJson = JSArray().apply {
            result.keyFields.forEach { kf ->
                put(JSObject().apply {
                    put("label", kf.label)
                    put("value", kf.value)
                })
            }
        }
        val tablesJson = JSArray().apply {
            result.tables.forEach { tbl ->
                val rowsArr = JSArray()
                tbl.rows.forEach { r ->
                    val rArr = JSArray()
                    r.forEach { cell -> rArr.put(cell) }
                    rowsArr.put(rArr)
                }
                put(JSObject().apply {
                    put("title", tbl.title)
                    put("rows", rowsArr)
                })
            }
        }
        val smartJson = JSObject().apply {
            result.smartFields.name?.let { put("name", it) }
            result.smartFields.date?.let { put("date", it) }
            result.smartFields.documentNumber?.let { put("documentNumber", it) }
            result.smartFields.referenceNumber?.let { put("referenceNumber", it) }
            result.smartFields.amount?.let { put("amount", it) }
            result.smartFields.companyName?.let { put("companyName", it) }
            result.smartFields.address?.let { put("address", it) }
            result.smartFields.total?.let { put("total", it) }
        }

        val structuredContentJson = JSObject().apply {
            put("headings", headingsJson)
            put("keyFields", keyFieldsJson)
            put("tables", tablesJson)
            put("smartFields", smartJson)
        }

        return JSObject().apply {
            put("status", "ok")
            put("engine", "mlkit-local")
            put("bundledOffline", true)
            put("requestId", requestId)
            put("elapsedMs", elapsedMs)
            put("imageWidth", imageWidth)
            put("imageHeight", imageHeight)
            put("rawText", result.rawText)
            put("structuredText", result.structuredText)
            put("extractedText", result.structuredText)
            put("structuredContent", structuredContentJson)
            put("documentType", result.documentType)
            put("ocrStatus", result.ocrStatus)
            put("confidence", result.confidenceLevel)
            put("confidenceScore", result.confidenceScore)
            put("confidenceNote", result.confidenceNote)
            put("detectedLanguage", result.detectedLanguage)
            put("blocks", blocksJson)
        }
    }

    private object JSONObjectNullFallback {
        const val NONE = -1.0
    }

    override fun handleOnDestroy() {
        isDestroyed = true
        activeRequestId.get()?.let { cancelledRequestIds.add(it) }
        ocrExecutor.shutdownNow()
        try {
            ocrExecutor.awaitTermination(400, TimeUnit.MILLISECONDS)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        }
        synchronized(this) {
            try {
                recognizer?.close()
            } catch (_: Throwable) {
                // Best-effort cleanup
            }
            recognizer = null
        }
        cancelledRequestIds.clear()
        super.handleOnDestroy()
    }
}
