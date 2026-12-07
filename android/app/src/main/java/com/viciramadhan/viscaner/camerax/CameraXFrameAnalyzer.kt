package com.viciramadhan.viscaner.camerax

import android.graphics.ImageFormat
import android.os.SystemClock
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Background CameraX ImageAnalysis.Analyzer with strict non-overlapping execution,
 * frame-rate throttling, YUV_420_888 cropRect/rotation handling, and guaranteed ImageProxy.close().
 */
class CameraXFrameAnalyzer(
    @Volatile var enabled: Boolean = true,
    @Volatile var minIntervalMs: Long = 380L,
    @Volatile var mirrorHorizontal: Boolean = false,
    private val maxAnalysisSide: Int = 160,
    private val onResult: (DocumentDetectionOutput) -> Unit
) : ImageAnalysis.Analyzer {

    private val isProcessing = AtomicBoolean(false)
    private val lastAnalyzedAtMs = AtomicLong(0L)

    // Reusable analysis buffers to prevent GC pressure during continuous live preview
    private var reusableGray = IntArray(0)
    private var reusableChroma = IntArray(0)

    override fun analyze(imageProxy: ImageProxy) {
        try {
            if (!enabled) return

            val nowMs = SystemClock.elapsedRealtime()
            val prevMs = lastAnalyzedAtMs.get()
            if (nowMs - prevMs < minIntervalMs) return

            // Drop overlapping frames immediately rather than accumulating buffers
            if (!isProcessing.compareAndSet(false, true)) return

            try {
                lastAnalyzedAtMs.set(nowMs)
                if (imageProxy.format != ImageFormat.YUV_420_888 || imageProxy.planes.size < 3) {
                    return
                }

                val crop = imageProxy.cropRect
                val cropW = crop.width().coerceAtLeast(1)
                val cropH = crop.height().coerceAtLeast(1)
                val scale = min(1.0, maxAnalysisSide.toDouble() / max(cropW, cropH).toDouble())
                val outW = max(32, (cropW * scale).roundToInt())
                val outH = max(32, (cropH * scale).roundToInt())
                val total = outW * outH

                if (reusableGray.size < total) {
                    reusableGray = IntArray(total)
                    reusableChroma = IntArray(total)
                }

                extractDownsampledYuv(
                    imageProxy = imageProxy,
                    cropLeft = crop.left,
                    cropTop = crop.top,
                    cropW = cropW,
                    cropH = cropH,
                    outW = outW,
                    outH = outH,
                    grayOut = reusableGray,
                    chromaOut = reusableChroma
                )

                val rotation = imageProxy.imageInfo.rotationDegrees
                val result = DocumentEdgeDetector.analyzeLuminanceChroma(
                    gray = reusableGray,
                    chroma = reusableChroma,
                    width = outW,
                    height = outH,
                    rotationDegrees = rotation,
                    mirrorHorizontal = mirrorHorizontal
                )
                onResult(result)
            } finally {
                isProcessing.set(false)
            }
        } catch (_: Throwable) {
            // Never crash background analyzer thread on malformed hardware frames
        } finally {
            // CRITICAL: Always close ImageProxy so CameraX KEEP_ONLY_LATEST never stalls
            imageProxy.close()
        }
    }

    fun reset() {
        lastAnalyzedAtMs.set(0L)
        isProcessing.set(false)
    }

    private fun extractDownsampledYuv(
        imageProxy: ImageProxy,
        cropLeft: Int,
        cropTop: Int,
        cropW: Int,
        cropH: Int,
        outW: Int,
        outH: Int,
        grayOut: IntArray,
        chromaOut: IntArray
    ) {
        val yPlane = imageProxy.planes[0]
        val uPlane = imageProxy.planes[1]
        val vPlane = imageProxy.planes[2]

        val yBuf = yPlane.buffer
        val uBuf = uPlane.buffer
        val vBuf = vPlane.buffer

        val yRowStride = yPlane.rowStride
        val yPixelStride = yPlane.pixelStride
        val uRowStride = uPlane.rowStride
        val uPixelStride = uPlane.pixelStride
        val vRowStride = vPlane.rowStride
        val vPixelStride = vPlane.pixelStride

        val imgW = imageProxy.width
        val imgH = imageProxy.height
        val yLimit = yBuf.limit()
        val uLimit = uBuf.limit()
        val vLimit = vBuf.limit()

        for (dy in 0 until outH) {
            val srcY = (cropTop + (dy * cropH) / outH).coerceIn(0, imgH - 1)
            val uvY = srcY shr 1
            val yRowOffset = srcY * yRowStride
            val uRowOffset = uvY * uRowStride
            val vRowOffset = uvY * vRowStride
            val outRow = dy * outW

            for (dx in 0 until outW) {
                val srcX = (cropLeft + (dx * cropW) / outW).coerceIn(0, imgW - 1)
                val uvX = srcX shr 1

                val yIdx = yRowOffset + srcX * yPixelStride
                val yVal = if (yIdx in 0 until yLimit) (yBuf.get(yIdx).toInt() and 0xFF) else 0

                val uIdx = uRowOffset + uvX * uPixelStride
                val vIdx = vRowOffset + uvX * vPixelStride
                val uVal = if (uIdx in 0 until uLimit) (uBuf.get(uIdx).toInt() and 0xFF) else 128
                val vVal = if (vIdx in 0 until vLimit) (vBuf.get(vIdx).toInt() and 0xFF) else 128

                // Chroma magnitude in [0..255] derived directly from U/V planes
                val chroma = min(255, max(abs(uVal - 128), abs(vVal - 128)) * 2)

                val outIdx = outRow + dx
                grayOut[outIdx] = yVal
                chromaOut[outIdx] = chroma
            }
        }
    }
}
