package com.viciramadhan.viscaner.restoration

import ai.onnxruntime.OnnxTensor
import ai.onnxruntime.OrtEnvironment
import ai.onnxruntime.OrtSession
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.os.Build
import android.os.SystemClock
import android.util.Base64
import android.util.Log
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.nio.FloatBuffer
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.max
import kotlin.math.min

/**
 * VISCANER Native Android ONNX Runtime Mobile Document Restoration Engine.
 *
 * Strictly validates that a real, non-empty .onnx model file exists inside APK assets
 * (minimum 1024 bytes) before reporting modelAvailable=true or attempting session creation.
 * When no model file is bundled, checkCapabilities() honestly returns modelAvailable=false
 * so the UI hides ONNX controls and skips inference cleanly.
 */
@CapacitorPlugin(name = "OnnxDocumentRestoration")
class OnnxDocumentRestorationPlugin : Plugin() {

    companion object {
        private const val TAG = "ViscanOnnxRestore"
        private const val DEFAULT_MODEL_ASSET = "models/nafnet_doc_int8.onnx"
        private const val MIN_VALID_MODEL_BYTES = 1024L
        private const val DEFAULT_TILE_SIZE = 256
        private const val DEFAULT_OVERLAP = 32
        private const val MAX_INPUT_PIXELS = 4_800_000
    }

    private val inferenceExecutor: ExecutorService = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "viscaner-onnx-worker").apply {
            priority = Thread.NORM_PRIORITY - 1
            isDaemon = true
        }
    }

    private val cancelRequested = AtomicBoolean(false)
    private val sessionLock = Any()

    @Volatile
    private var ortEnv: OrtEnvironment? = null

    @Volatile
    private var ortSession: OrtSession? = null

    @Volatile
    private var loadedModelKey: String? = null

    @Volatile
    private var activeProviderName: String = "CPU"

    @PluginMethod
    fun checkCapabilities(call: PluginCall) {
        val modelAsset = call.getString("modelAsset") ?: DEFAULT_MODEL_ASSET
        val modelSizeBytes = measureBundledModelBytes(modelAsset)
        val assetValid = modelSizeBytes >= MIN_VALID_MODEL_BYTES
        val nnapiSupported = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P

        val result = JSObject().apply {
            put("supported", true)
            put("modelAvailable", assetValid)
            put("modelSizeBytes", modelSizeBytes)
            put("modelAsset", modelAsset)
            put("sessionLoaded", assetValid && ortSession != null && loadedModelKey == modelAsset)
            put("nnapiSupported", nnapiSupported)
            put("activeExecutionProvider", if (assetValid) activeProviderName else "Unavailable")
            put("cpuCores", Runtime.getRuntime().availableProcessors())
            put("sdkInt", Build.VERSION.SDK_INT)
        }
        call.resolve(result)
    }

    @PluginMethod
    fun cancelRestoration(call: PluginCall) {
        cancelRequested.set(true)
        call.resolve(JSObject().put("cancelled", true))
    }

    @PluginMethod
    fun releaseSession(call: PluginCall) {
        inferenceExecutor.execute {
            closeSessionInternal()
            call.resolve(JSObject().put("released", true))
        }
    }

    @PluginMethod
    fun restoreImage(call: PluginCall) {
        val imageBase64 = call.getString("imageBase64")
        if (imageBase64.isNullOrBlank()) {
            call.reject("imageBase64 is required.")
            return
        }

        val modelAsset = call.getString("modelAsset") ?: DEFAULT_MODEL_ASSET
        val tileSize = (call.getInt("tileSize") ?: DEFAULT_TILE_SIZE).coerceIn(128, 512)
        val overlap = (call.getInt("overlap") ?: DEFAULT_OVERLAP).coerceIn(8, tileSize / 4)
        val useNnapi = call.getBoolean("useNnapi", true) ?: true

        if (measureBundledModelBytes(modelAsset) < MIN_VALID_MODEL_BYTES) {
            call.resolve(
                JSObject().apply {
                    put("ok", false)
                    put("modelAvailable", false)
                    put("reason", "On-device ONNX model weights not bundled ($modelAsset).")
                }
            )
            return
        }

        cancelRequested.set(false)

        inferenceExecutor.execute {
            val startedMs = SystemClock.elapsedRealtime()
            var sourceBitmap: Bitmap? = null
            var outBitmap: Bitmap? = null

            try {
                val envAndSession = getOrCreateSession(modelAsset, useNnapi)
                val env = envAndSession.first
                val session = envAndSession.second

                if (cancelRequested.get()) {
                    call.resolve(JSObject().put("ok", false).put("cancelled", true))
                    return@execute
                }

                val decodedBytes = Base64.decode(imageBase64, Base64.DEFAULT)
                sourceBitmap = decodeBoundedBitmap(decodedBytes)
                    ?: throw IllegalStateException("Gagal mendekode gambar masukan.")

                val width = sourceBitmap.width
                val height = sourceBitmap.height
                val inputName = session.inputNames.iterator().next()

                val restoredPixels = runTiledInference(
                    env = env,
                    session = session,
                    inputName = inputName,
                    bitmap = sourceBitmap,
                    tileSize = tileSize,
                    overlap = overlap
                )

                if (restoredPixels == null || cancelRequested.get()) {
                    call.resolve(JSObject().put("ok", false).put("cancelled", true))
                    return@execute
                }

                sourceBitmap.recycle()
                sourceBitmap = null

                outBitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
                outBitmap.setPixels(restoredPixels, 0, width, 0, 0, width, height)

                val baos = ByteArrayOutputStream()
                outBitmap.compress(Bitmap.CompressFormat.JPEG, 92, baos)
                val encodedOut = Base64.encodeToString(baos.toByteArray(), Base64.NO_WRAP)

                val elapsedMs = SystemClock.elapsedRealtime() - startedMs
                val runtime = Runtime.getRuntime()
                val usedMemMb = ((runtime.totalMemory() - runtime.freeMemory()).toDouble() / (1024.0 * 1024.0))

                call.resolve(
                    JSObject().apply {
                        put("ok", true)
                        put("modelAvailable", true)
                        put("imageBase64", encodedOut)
                        put("mimeType", "image/jpeg")
                        put("width", width)
                        put("height", height)
                        put("elapsedMs", elapsedMs)
                        put("executionProvider", activeProviderName)
                        put("estimatedMemoryMB", Math.round(usedMemMb * 10.0) / 10.0)
                    }
                )
            } catch (err: Throwable) {
                Log.w(TAG, "ONNX restoration failed: ${err.message}")
                call.resolve(
                    JSObject().apply {
                        put("ok", false)
                        put("modelAvailable", true)
                        put("reason", err.message ?: "Gagal menjalankan inferensi ONNX pada perangkat.")
                    }
                )
            } finally {
                sourceBitmap?.let { if (!it.isRecycled) it.recycle() }
                outBitmap?.let { if (!it.isRecycled) it.recycle() }
            }
        }
    }

    /**
     * Checks real asset existence AND non-empty size (>= MIN_VALID_MODEL_BYTES) without loading the model into RAM.
     */
    private fun measureBundledModelBytes(assetPath: String): Long {
        if (!assetPath.endsWith(".onnx", ignoreCase = true)) return 0L
        return try {
            try {
                context.assets.openFd(assetPath).use { fd ->
                    return fd.length
                }
            } catch (_: Throwable) {
                // Compressed assets cannot use openFd; read up to MIN_VALID_MODEL_BYTES to confirm valid non-empty file
                context.assets.open(assetPath).use { input ->
                    val buffer = ByteArray(4096)
                    var total = 0L
                    while (total < MIN_VALID_MODEL_BYTES) {
                        val n = input.read(buffer)
                        if (n <= 0) break
                        total += n
                    }
                    total
                }
            }
        } catch (_: Throwable) {
            0L
        }
    }

    private fun getOrCreateSession(modelAsset: String, useNnapi: Boolean): Pair<OrtEnvironment, OrtSession> {
        synchronized(sessionLock) {
            val existingEnv = ortEnv
            val existingSession = ortSession
            if (existingEnv != null && existingSession != null && loadedModelKey == modelAsset) {
                return Pair(existingEnv, existingSession)
            }

            closeSessionInternal()

            val modelFile = materializeAssetToCache(modelAsset)
            val env = OrtEnvironment.getEnvironment()
            val cores = Runtime.getRuntime().availableProcessors()
            val intraThreads = min(4, max(2, cores / 2))

            var session: OrtSession? = null
            if (useNnapi && Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                try {
                    val nnapiOpts = OrtSession.SessionOptions().apply {
                        setOptimizationLevel(OrtSession.SessionOptions.OptLevel.ALL_OPT)
                        setIntraOpNumThreads(intraThreads)
                        addNnapi()
                    }
                    session = env.createSession(modelFile.absolutePath, nnapiOpts)
                    nnapiOpts.close()
                    activeProviderName = "NNAPI+CPU"
                } catch (nnapiErr: Throwable) {
                    Log.w(TAG, "NNAPI EP unavailable for model, falling back to CPU/XNNPACK: ${nnapiErr.message}")
                }
            }

            if (session == null) {
                val cpuOpts = OrtSession.SessionOptions().apply {
                    setOptimizationLevel(OrtSession.SessionOptions.OptLevel.ALL_OPT)
                    setIntraOpNumThreads(intraThreads)
                }
                session = env.createSession(modelFile.absolutePath, cpuOpts)
                cpuOpts.close()
                activeProviderName = "CPU-XNNPACK"
            }

            ortEnv = env
            ortSession = session
            loadedModelKey = modelAsset
            return Pair(env, session)
        }
    }

    private fun materializeAssetToCache(assetPath: String): File {
        val safeName = assetPath.replace('/', '_')
        val cachedFile = File(context.cacheDir, "onnx_$safeName")
        if (cachedFile.exists() && cachedFile.length() >= MIN_VALID_MODEL_BYTES) {
            return cachedFile
        }
        context.assets.open(assetPath).use { input ->
            FileOutputStream(cachedFile).use { output ->
                input.copyTo(output, bufferSize = 64 * 1024)
            }
        }
        return cachedFile
    }

    private fun decodeBoundedBitmap(bytes: ByteArray): Bitmap? {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        val rawPixels = bounds.outWidth.toLong() * bounds.outHeight.toLong()
        var sampleSize = 1
        while (rawPixels / (sampleSize.toLong() * sampleSize.toLong()) > MAX_INPUT_PIXELS) {
            sampleSize *= 2
        }
        val decodeOpts = BitmapFactory.Options().apply {
            inSampleSize = sampleSize
            inPreferredConfig = Bitmap.Config.ARGB_8888
        }
        return BitmapFactory.decodeByteArray(bytes, 0, bytes.size, decodeOpts)
    }

    private fun runTiledInference(
        env: OrtEnvironment,
        session: OrtSession,
        inputName: String,
        bitmap: Bitmap,
        tileSize: Int,
        overlap: Int
    ): IntArray? {
        val width = bitmap.width
        val height = bitmap.height
        val totalPixels = width * height

        val accumR = FloatArray(totalPixels)
        val accumG = FloatArray(totalPixels)
        val accumB = FloatArray(totalPixels)
        val weightSum = FloatArray(totalPixels)

        val step = max(1, tileSize - overlap)
        val tilePixels = IntArray(tileSize * tileSize)
        val inputFloats = FloatArray(3 * tileSize * tileSize)

        var yStart = 0
        while (yStart < height) {
            val yEnd = min(height, yStart + tileSize)
            val actualH = yEnd - yStart
            val tileTop = max(0, yEnd - tileSize)
            val curTileH = min(tileSize, height)

            var xStart = 0
            while (xStart < width) {
                if (cancelRequested.get()) return null

                val xEnd = min(width, xStart + tileSize)
                val tileLeft = max(0, xEnd - tileSize)
                val curTileW = min(tileSize, width)
                val planeSize = curTileW * curTileH

                bitmap.getPixels(tilePixels, 0, curTileW, tileLeft, tileTop, curTileW, curTileH)

                for (i in 0 until planeSize) {
                    val px = tilePixels[i]
                    inputFloats[i] = ((px shr 16) and 0xFF) / 255.0f
                    inputFloats[planeSize + i] = ((px shr 8) and 0xFF) / 255.0f
                    inputFloats[2 * planeSize + i] = (px and 0xFF) / 255.0f
                }

                val shape = longArrayOf(1, 3, curTileH.toLong(), curTileW.toLong())
                val floatBuffer = FloatBuffer.wrap(inputFloats, 0, 3 * planeSize)

                OnnxTensor.createTensor(env, floatBuffer, shape).use { inputTensor ->
                    session.run(mapOf(inputName to inputTensor)).use { outputs ->
                        val outTensor = outputs[0] as? OnnxTensor
                            ?: throw IllegalStateException("Output tensor ONNX tidak valid.")
                        val outBuffer = outTensor.floatBuffer

                        for (ty in 0 until curTileH) {
                            val wy = featherWeight(ty, curTileH, overlap, tileTop == 0, tileTop + curTileH >= height)
                            val gy = tileTop + ty
                            val rowOff = gy * width
                            val tileRow = ty * curTileW

                            for (tx in 0 until curTileW) {
                                val wx = featherWeight(tx, curTileW, overlap, tileLeft == 0, tileLeft + curTileW >= width)
                                val w = wx * wy
                                val localIdx = tileRow + tx
                                val dstIdx = rowOff + tileLeft + tx

                                accumR[dstIdx] += outBuffer.get(localIdx) * w
                                accumG[dstIdx] += outBuffer.get(planeSize + localIdx) * w
                                accumB[dstIdx] += outBuffer.get(2 * planeSize + localIdx) * w
                                weightSum[dstIdx] += w
                            }
                        }
                    }
                }

                if (xEnd >= width) break
                xStart += step
            }

            if (yEnd >= height || actualH <= 0) break
            yStart += step
        }

        val outPixels = IntArray(totalPixels)
        for (i in 0 until totalPixels) {
            val invW = if (weightSum[i] > 1e-5f) 1.0f / weightSum[i] else 1.0f
            val r = (accumR[i] * invW * 255.0f).toInt().coerceIn(0, 255)
            val g = (accumG[i] * invW * 255.0f).toInt().coerceIn(0, 255)
            val b = (accumB[i] * invW * 255.0f).toInt().coerceIn(0, 255)
            outPixels[i] = (0xFF shl 24) or (r shl 16) or (g shl 8) or b
        }

        return outPixels
    }

    private fun featherWeight(
        coord: Int,
        tileLen: Int,
        overlap: Int,
        atStartEdge: Boolean,
        atEndEdge: Boolean
    ): Float {
        var w = 1.0f
        if (!atStartEdge && coord < overlap) {
            w = min(w, (coord + 1).toFloat() / (overlap + 1).toFloat())
        }
        val distFromEnd = tileLen - 1 - coord
        if (!atEndEdge && distFromEnd < overlap) {
            w = min(w, (distFromEnd + 1).toFloat() / (overlap + 1).toFloat())
        }
        return max(0.05f, w)
    }

    private fun closeSessionInternal() {
        synchronized(sessionLock) {
            try {
                ortSession?.close()
            } catch (_: Throwable) {
            } finally {
                ortSession = null
                loadedModelKey = null
            }
        }
    }

    override fun handleOnDestroy() {
        cancelRequested.set(true)
        closeSessionInternal()
        inferenceExecutor.shutdownNow()
        super.handleOnDestroy()
    }
}
