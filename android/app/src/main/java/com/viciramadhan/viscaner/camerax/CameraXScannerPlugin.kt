package com.viciramadhan.viscaner.camerax

import android.Manifest
import android.content.pm.PackageManager
import android.graphics.BitmapFactory
import android.graphics.Color
import android.net.Uri
import android.util.Size
import android.view.Gravity
import android.view.Surface
import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.camera.core.Camera
import androidx.camera.core.CameraSelector
import androidx.camera.core.FocusMeteringAction
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageCapture
import androidx.camera.core.ImageCaptureException
import androidx.camera.core.Preview
import androidx.camera.core.TorchState
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.core.resolutionselector.ResolutionStrategy
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.coordinatorlayout.widget.CoordinatorLayout
import androidx.core.content.ContextCompat
import androidx.exifinterface.media.ExifInterface
import com.getcapacitor.JSObject
import com.getcapacitor.PermissionState
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import java.io.File
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.math.roundToInt

/**
 * VISCANER Native Android CameraX Capacitor Plugin.
 * Embeds a live CameraX PreviewView directly behind the transparent Capacitor WebView stage,
 * runs background YUV_420_888 document corner detection via ImageAnalysis, and captures
 * high-resolution photos directly to private cache URIs without large Base64 bridge transfers.
 */
@CapacitorPlugin(
    name = "CameraXScanner",
    permissions = [
        Permission(
            strings = [Manifest.permission.CAMERA],
            alias = "camera"
        )
    ]
)
class CameraXScannerPlugin : Plugin() {

    private var cameraProvider: ProcessCameraProvider? = null
    private var camera: Camera? = null
    private var previewUseCase: Preview? = null
    private var imageCaptureUseCase: ImageCapture? = null
    private var imageAnalysisUseCase: ImageAnalysis? = null
    private var frameAnalyzer: CameraXFrameAnalyzer? = null

    private var previewContainer: FrameLayout? = null
    private var previewView: PreviewView? = null
    private var analysisExecutor: ExecutorService? = null
    private var captureExecutor: ExecutorService? = null

    @Volatile
    private var isPreviewActive = false

    @Volatile
    private var wasActiveBeforePause = false

    @Volatile
    private var currentFacing = "environment"

    @Volatile
    private var currentResolution = "hd"

    @Volatile
    private var analysisEnabled = true

    @Volatile
    private var analysisIntervalMs = 380L

    @Volatile
    private var latestDetection: DocumentDetectionOutput? = null

    private var currentBounds: PreviewBounds? = null

    private data class PreviewBounds(
        val x: Double,
        val y: Double,
        val width: Double,
        val height: Double
    )

    override fun load() {
        super.load()
        ensureExecutors()
    }

    private fun ensureExecutors() {
        if (analysisExecutor == null || analysisExecutor!!.isShutdown) {
            analysisExecutor = Executors.newSingleThreadExecutor { r ->
                Thread(r, "viscaner-camerax-analysis").apply { isDaemon = true }
            }
        }
        if (captureExecutor == null || captureExecutor!!.isShutdown) {
            captureExecutor = Executors.newSingleThreadExecutor { r ->
                Thread(r, "viscaner-camerax-capture").apply { isDaemon = true }
            }
        }
    }

    @PluginMethod
    fun isAvailable(call: PluginCall) {
        val pm = context.packageManager
        val hasCamera =
            pm.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY) ||
                pm.hasSystemFeature(PackageManager.FEATURE_CAMERA)
        val result = JSObject()
        result.put("available", hasCamera)
        result.put("engine", "camerax-native")
        call.resolve(result)
    }

    @PluginMethod
    fun getState(call: PluginCall) {
        call.resolve(buildStateObject(if (isPreviewActive) "running" else "idle"))
    }

    @PluginMethod
    fun startPreview(call: PluginCall) {
        if (getPermissionState("camera") != PermissionState.GRANTED) {
            requestPermissionForAlias("camera", call, "startPreviewPermissionCallback")
            return
        }
        startPreviewInternal(call)
    }

    @PermissionCallback
    private fun startPreviewPermissionCallback(call: PluginCall) {
        if (getPermissionState("camera") != PermissionState.GRANTED) {
            emitCameraState("error", "PERMISSION_DENIED", "Izin kamera Android ditolak oleh pengguna.")
            call.reject(
                "Izin kamera Android ditolak. Aktifkan izin Kamera di Pengaturan Aplikasi VISCANER.",
                "PERMISSION_DENIED"
            )
            return
        }
        startPreviewInternal(call)
    }

    private fun startPreviewInternal(call: PluginCall) {
        currentFacing = if (call.getString("facing") == "user") "user" else "environment"
        currentResolution = call.getString("resolution") ?: "hd"
        analysisEnabled = call.getBoolean("enableAnalysis", true) ?: true
        analysisIntervalMs = (call.getInt("analysisIntervalMs", 380) ?: 380).toLong().coerceIn(200L, 2000L)
        currentBounds = parseBounds(call.getObject("bounds"))
        latestDetection = null

        ensureExecutors()
        emitCameraState("initializing")

        activity.runOnUiThread {
            try {
                attachPreviewViewLocked()
                val providerFuture = ProcessCameraProvider.getInstance(context)
                providerFuture.addListener(
                    {
                        try {
                            val provider = providerFuture.get()
                            cameraProvider = provider
                            bindCameraUseCases(provider)
                            isPreviewActive = true
                            wasActiveBeforePause = false
                            val stateObj = buildStateObject("running")
                            notifyListeners("cameraState", stateObj)
                            call.resolve(stateObj)
                        } catch (ex: Exception) {
                            cleanupPreviewViewOnMainThread()
                            isPreviewActive = false
                            val errMsg = ex.localizedMessage ?: "Gagal menginisialisasi CameraX."
                            emitCameraState("error", "INIT_FAILED", errMsg)
                            call.reject(errMsg, "INIT_FAILED", ex)
                        }
                    },
                    ContextCompat.getMainExecutor(context)
                )
            } catch (ex: Exception) {
                cleanupPreviewViewOnMainThread()
                isPreviewActive = false
                val errMsg = ex.localizedMessage ?: "Gagal menyiapkan pratinjau CameraX."
                emitCameraState("error", "INIT_FAILED", errMsg)
                call.reject(errMsg, "INIT_FAILED", ex)
            }
        }
    }

    @PluginMethod
    fun updatePreviewBounds(call: PluginCall) {
        val bounds = parseBounds(call.data)
        if (bounds == null) {
            call.reject("Parameter bounds tidak valid.", "INVALID_ARGUMENT")
            return
        }
        currentBounds = bounds
        activity.runOnUiThread {
            applyBoundsToContainer(bounds)
            val res = JSObject()
            res.put("updated", true)
            call.resolve(res)
        }
    }

    @PluginMethod
    fun stopPreview(call: PluginCall) {
        wasActiveBeforePause = false
        stopCameraInternal()
        val stateObj = buildStateObject("stopped")
        notifyListeners("cameraState", stateObj)
        call.resolve(stateObj)
    }

    @PluginMethod
    fun switchCamera(call: PluginCall) {
        val requested = call.getString("facing")
        val nextFacing = when (requested) {
            "user", "environment" -> requested
            else -> if (currentFacing == "environment") "user" else "environment"
        }

        val provider = cameraProvider
        if (!isPreviewActive || provider == null) {
            currentFacing = nextFacing
            call.resolve(buildStateObject("idle"))
            return
        }

        val nextSelector = selectorForFacing(nextFacing)
        try {
            if (!provider.hasCamera(nextSelector)) {
                call.reject("Kamera tujuan tidak tersedia pada perangkat ini.", "UNAVAILABLE")
                return
            }
        } catch (_: Exception) {
            // Proceed and let bindToLifecycle report concrete failure if unavailable
        }

        currentFacing = nextFacing
        latestDetection = null
        activity.runOnUiThread {
            try {
                bindCameraUseCases(provider)
                val stateObj = buildStateObject("running")
                notifyListeners("cameraState", stateObj)
                call.resolve(stateObj)
            } catch (ex: Exception) {
                val msg = ex.localizedMessage ?: "Gagal mengganti kamera."
                emitCameraState("error", "INIT_FAILED", msg)
                call.reject(msg, "INIT_FAILED", ex)
            }
        }
    }

    @PluginMethod
    fun setTorch(call: PluginCall) {
        val enabled = call.getBoolean("enabled", false) ?: false
        val cam = camera
        if (!isPreviewActive || cam == null) {
            call.reject("CameraX belum aktif.", "NOT_RUNNING")
            return
        }
        if (!cam.cameraInfo.hasFlashUnit()) {
            val res = JSObject()
            res.put("supported", false)
            res.put("torchEnabled", false)
            call.resolve(res)
            return
        }

        val future = cam.cameraControl.enableTorch(enabled)
        future.addListener(
            {
                try {
                    future.get()
                    val res = JSObject()
                    res.put("supported", true)
                    res.put("torchEnabled", enabled)
                    call.resolve(res)
                } catch (ex: Exception) {
                    call.reject("Gagal mengatur lampu flash.", "UNKNOWN", ex)
                }
            },
            ContextCompat.getMainExecutor(context)
        )
    }

    @PluginMethod
    fun setZoom(call: PluginCall) {
        val requested = call.getDouble("zoomRatio")
        val cam = camera
        if (!isPreviewActive || cam == null || requested == null) {
            call.reject("CameraX belum aktif atau zoomRatio tidak valid.", "NOT_RUNNING")
            return
        }
        val zoomState = cam.cameraInfo.zoomState.value
        val minZ = zoomState?.minZoomRatio ?: 1.0f
        val maxZ = zoomState?.maxZoomRatio ?: 1.0f
        val clamped = requested.toFloat().coerceIn(minZ, maxZ)

        val future = cam.cameraControl.setZoomRatio(clamped)
        future.addListener(
            {
                try {
                    future.get()
                    val res = JSObject()
                    res.put("zoomRatio", clamped.toDouble())
                    res.put("minZoomRatio", minZ.toDouble())
                    res.put("maxZoomRatio", maxZ.toDouble())
                    call.resolve(res)
                } catch (ex: Exception) {
                    call.reject("Gagal mengatur zoom kamera.", "UNKNOWN", ex)
                }
            },
            ContextCompat.getMainExecutor(context)
        )
    }

    @PluginMethod
    fun setExposure(call: PluginCall) {
        val requested = call.getInt("exposureIndex")
        val cam = camera
        if (!isPreviewActive || cam == null || requested == null) {
            call.reject("CameraX belum aktif atau exposureIndex tidak valid.", "NOT_RUNNING")
            return
        }
        val expState = cam.cameraInfo.exposureState
        if (!expState.isExposureCompensationSupported) {
            val res = JSObject()
            res.put("supported", false)
            res.put("exposureCompensation", 0)
            call.resolve(res)
            return
        }
        val range = expState.exposureCompensationRange
        val clamped = requested.coerceIn(range.lower, range.upper)
        val future = cam.cameraControl.setExposureCompensationIndex(clamped)
        future.addListener(
            {
                try {
                    future.get()
                    val res = JSObject()
                    res.put("supported", true)
                    res.put("exposureCompensation", clamped)
                    res.put("minExposure", range.lower)
                    res.put("maxExposure", range.upper)
                    call.resolve(res)
                } catch (ex: Exception) {
                    call.reject("Gagal mengatur eksposur kamera.", "UNKNOWN", ex)
                }
            },
            ContextCompat.getMainExecutor(context)
        )
    }

    @PluginMethod
    fun focusAtPoint(call: PluginCall) {
        val nx = (call.getDouble("x") ?: 0.5).coerceIn(0.0, 1.0)
        val ny = (call.getDouble("y") ?: 0.5).coerceIn(0.0, 1.0)
        val cam = camera
        val pv = previewView
        if (!isPreviewActive || cam == null || pv == null) {
            call.reject("CameraX belum aktif.", "NOT_RUNNING")
            return
        }

        activity.runOnUiThread {
            try {
                val px = (nx * pv.width.coerceAtLeast(1)).toFloat()
                val py = (ny * pv.height.coerceAtLeast(1)).toFloat()
                val meteringPoint = pv.meteringPointFactory.createPoint(px, py)
                val action = FocusMeteringAction.Builder(
                    meteringPoint,
                    FocusMeteringAction.FLAG_AF or FocusMeteringAction.FLAG_AE
                )
                    .setAutoCancelDuration(3, TimeUnit.SECONDS)
                    .build()

                val future = cam.cameraControl.startFocusAndMetering(action)
                future.addListener(
                    {
                        val res = JSObject()
                        res.put("focused", true)
                        res.put("x", nx)
                        res.put("y", ny)
                        call.resolve(res)
                    },
                    ContextCompat.getMainExecutor(context)
                )
            } catch (ex: Exception) {
                call.reject("Gagal memfokuskan kamera.", "UNKNOWN", ex)
            }
        }
    }

    @PluginMethod
    fun setAnalysisEnabled(call: PluginCall) {
        val enabled = call.getBoolean("enabled", true) ?: true
        val interval = call.getInt("intervalMs")?.toLong()?.coerceIn(200L, 2000L)
        analysisEnabled = enabled
        if (interval != null) {
            analysisIntervalMs = interval
        }
        frameAnalyzer?.let {
            it.enabled = enabled
            if (interval != null) it.minIntervalMs = interval
        }
        val res = JSObject()
        res.put("enabled", analysisEnabled)
        res.put("intervalMs", analysisIntervalMs)
        call.resolve(res)
    }

    @PluginMethod
    fun capturePhoto(call: PluginCall) {
        val capture = imageCaptureUseCase
        if (!isPreviewActive || capture == null) {
            call.reject("CameraX belum aktif untuk memotret.", "NOT_RUNNING")
            return
        }

        ensureExecutors()
        val startedNs = System.nanoTime()
        val capturesDir = File(context.cacheDir, "viscaner_captures")
        if (!capturesDir.exists()) {
            capturesDir.mkdirs()
        }
        cleanupOldCaptures(capturesDir)

        val outputFile = File(capturesDir, "viscaner_cap_${System.currentTimeMillis()}.jpg")
        val outputOptions = ImageCapture.OutputFileOptions.Builder(outputFile).build()
        val snapshotDetection = latestDetection

        capture.takePicture(
            outputOptions,
            captureExecutor!!,
            object : ImageCapture.OnImageSavedCallback {
                override fun onImageSaved(outputFileResults: ImageCapture.OutputFileResults) {
                    try {
                        val meta = readImageMetadata(outputFile)
                        val fileUri = Uri.fromFile(outputFile).toString()
                        val elapsedMs = (System.nanoTime() - startedNs) / 1_000_000.0

                        val res = JSObject()
                        res.put("filePath", outputFile.absolutePath)
                        res.put("fileUri", fileUri)
                        res.put("width", meta.width)
                        res.put("height", meta.height)
                        res.put("rotation", meta.rotationDegrees)
                        res.put("processingTimeMs", (elapsedMs * 10.0).roundToInt() / 10.0)
                        res.put("engine", "camerax-native")

                        if (snapshotDetection != null && snapshotDetection.detected && snapshotDetection.corners != null) {
                            res.put("corners", quadToJsObject(snapshotDetection.corners))
                            res.put("confidence", snapshotDetection.confidence)
                        } else {
                            res.put("confidence", 0.0)
                        }

                        call.resolve(res)
                    } catch (ex: Exception) {
                        call.reject(
                            ex.localizedMessage ?: "Gagal membaca metadata foto hasil CameraX.",
                            "CAPTURE_FAILED",
                            ex
                        )
                    }
                }

                override fun onError(exception: ImageCaptureException) {
                    call.reject(
                        exception.localizedMessage ?: "Gagal mengambil foto dari CameraX.",
                        "CAPTURE_FAILED",
                        exception
                    )
                }
            }
        )
    }

    override fun handleOnPause() {
        super.handleOnPause()
        if (isPreviewActive) {
            wasActiveBeforePause = true
            stopCameraInternal()
            emitCameraState("paused")
        }
    }

    override fun handleOnResume() {
        super.handleOnResume()
        if (wasActiveBeforePause && getPermissionState("camera") == PermissionState.GRANTED) {
            wasActiveBeforePause = false
            activity.runOnUiThread {
                val provider = cameraProvider
                if (provider != null) {
                    try {
                        attachPreviewViewLocked()
                        bindCameraUseCases(provider)
                        isPreviewActive = true
                        notifyListeners("cameraState", buildStateObject("running"))
                    } catch (ex: Exception) {
                        cleanupPreviewViewOnMainThread()
                        isPreviewActive = false
                        emitCameraState("error", "INIT_FAILED", ex.localizedMessage ?: "Gagal melanjutkan CameraX.")
                    }
                }
            }
        }
    }

    override fun handleOnDestroy() {
        wasActiveBeforePause = false
        stopCameraInternal()
        analysisExecutor?.shutdownNow()
        captureExecutor?.shutdownNow()
        analysisExecutor = null
        captureExecutor = null
        super.handleOnDestroy()
    }

    private fun bindCameraUseCases(provider: ProcessCameraProvider) {
        val pv = previewView ?: throw IllegalStateException("PreviewView belum siap.")
        val displayRotation = pv.display?.rotation ?: Surface.ROTATION_0
        val selector = selectorForFacing(currentFacing)

        provider.unbindAll()

        val preview = Preview.Builder()
            .setTargetRotation(displayRotation)
            .build()
            .also { it.setSurfaceProvider(pv.surfaceProvider) }

        val captureMode = if (currentResolution == "full") {
            ImageCapture.CAPTURE_MODE_MAXIMIZE_QUALITY
        } else {
            ImageCapture.CAPTURE_MODE_MINIMIZE_LATENCY
        }
        val targetCaptureSize = when (currentResolution) {
            "sd" -> Size(1280, 720)
            "full" -> Size(2560, 1440)
            else -> Size(1920, 1080)
        }
        val captureResSelector = ResolutionSelector.Builder()
            .setResolutionStrategy(
                ResolutionStrategy(
                    targetCaptureSize,
                    ResolutionStrategy.FALLBACK_RULE_CLOSEST_HIGHER_THEN_LOWER
                )
            )
            .build()

        val imageCapture = ImageCapture.Builder()
            .setCaptureMode(captureMode)
            .setTargetRotation(displayRotation)
            .setResolutionSelector(captureResSelector)
            .build()

        val analysisResSelector = ResolutionSelector.Builder()
            .setResolutionStrategy(
                ResolutionStrategy(
                    Size(640, 480),
                    ResolutionStrategy.FALLBACK_RULE_CLOSEST_HIGHER_THEN_LOWER
                )
            )
            .build()

        val imageAnalysis = ImageAnalysis.Builder()
            .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
            .setOutputImageFormat(ImageAnalysis.OUTPUT_IMAGE_FORMAT_YUV_420_888)
            .setTargetRotation(displayRotation)
            .setResolutionSelector(analysisResSelector)
            .build()

        val analyzer = CameraXFrameAnalyzer(
            enabled = analysisEnabled,
            minIntervalMs = analysisIntervalMs,
            mirrorHorizontal = currentFacing == "user",
            maxAnalysisSide = 160
        ) { output ->
            latestDetection = output
            if (isPreviewActive) {
                notifyListeners("frameAnalysis", detectionToJsObject(output))
            }
        }
        frameAnalyzer = analyzer
        imageAnalysis.setAnalyzer(analysisExecutor!!, analyzer)

        previewUseCase = preview
        imageCaptureUseCase = imageCapture
        imageAnalysisUseCase = imageAnalysis

        camera = provider.bindToLifecycle(
            activity,
            selector,
            preview,
            imageCapture,
            imageAnalysis
        )
    }

    private fun stopCameraInternal() {
        isPreviewActive = false
        latestDetection = null
        frameAnalyzer?.enabled = false
        frameAnalyzer?.reset()
        activity.runOnUiThread {
            try {
                imageAnalysisUseCase?.clearAnalyzer()
                cameraProvider?.unbindAll()
            } catch (_: Exception) {
                // Ignore unbind errors during teardown
            }
            camera = null
            previewUseCase = null
            imageCaptureUseCase = null
            imageAnalysisUseCase = null
            cleanupPreviewViewOnMainThread()
        }
    }

    private fun attachPreviewViewLocked() {
        val webView = bridge.webView ?: throw IllegalStateException("WebView tidak tersedia.")
        val parent = webView.parent as? ViewGroup
            ?: throw IllegalStateException("Parent ViewGroup WebView tidak ditemukan.")

        webView.setBackgroundColor(Color.TRANSPARENT)

        var container = previewContainer
        var pv = previewView
        if (container == null || pv == null) {
            container = FrameLayout(activity).apply {
                setBackgroundColor(Color.BLACK)
                isClickable = false
                isFocusable = false
            }
            pv = PreviewView(activity).apply {
                // TextureView mode avoids SurfaceView Z-order punch-through bugs behind transparent WebView
                implementationMode = PreviewView.ImplementationMode.COMPATIBLE
                scaleType = PreviewView.ScaleType.FILL_CENTER
                isClickable = false
                isFocusable = false
                layoutParams = FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.MATCH_PARENT
                )
            }
            container.addView(pv)
            previewContainer = container
            previewView = pv
        }

        if (container.parent != parent) {
            (container.parent as? ViewGroup)?.removeView(container)
            // Insert strictly at index 0 (behind WebView) so all React controls stay interactive above
            parent.addView(container, 0)
        }
        applyBoundsToContainer(currentBounds)
    }

    private fun applyBoundsToContainer(bounds: PreviewBounds?) {
        val container = previewContainer ?: return
        val parent = container.parent as? ViewGroup
        val density = activity.resources.displayMetrics.density
        val targetW =
            if (bounds != null && bounds.width > 0) (bounds.width * density).roundToInt()
            else ViewGroup.LayoutParams.MATCH_PARENT
        val targetH =
            if (bounds != null && bounds.height > 0) (bounds.height * density).roundToInt()
            else ViewGroup.LayoutParams.MATCH_PARENT
        val leftMargin =
            if (bounds != null && bounds.width > 0 && bounds.height > 0)
                (bounds.x * density).roundToInt().coerceAtLeast(0)
            else 0
        val topMargin =
            if (bounds != null && bounds.width > 0 && bounds.height > 0)
                (bounds.y * density).roundToInt().coerceAtLeast(0)
            else 0

        val lp: ViewGroup.MarginLayoutParams = when (parent) {
            is CoordinatorLayout -> CoordinatorLayout.LayoutParams(targetW, targetH).apply {
                gravity = Gravity.TOP or Gravity.START
            }
            is FrameLayout -> FrameLayout.LayoutParams(targetW, targetH).apply {
                gravity = Gravity.TOP or Gravity.START
            }
            else -> ViewGroup.MarginLayoutParams(targetW, targetH)
        }
        lp.leftMargin = leftMargin
        lp.topMargin = topMargin
        container.layoutParams = lp
        container.requestLayout()
    }

    private fun cleanupPreviewViewOnMainThread() {
        val container = previewContainer
        if (container != null) {
            (container.parent as? ViewGroup)?.removeView(container)
        }
        previewView = null
        previewContainer = null
        bridge?.webView?.setBackgroundColor(Color.parseColor("#F7F9FC"))
    }

    private fun selectorForFacing(facing: String): CameraSelector =
        if (facing == "user") CameraSelector.DEFAULT_FRONT_CAMERA else CameraSelector.DEFAULT_BACK_CAMERA

    private fun parseBounds(obj: JSObject?): PreviewBounds? {
        if (obj == null) return null
        val w = obj.getDouble("width") ?: return null
        val h = obj.getDouble("height") ?: return null
        if (w <= 0.0 || h <= 0.0) return null
        val x = obj.getDouble("x") ?: 0.0
        val y = obj.getDouble("y") ?: 0.0
        return PreviewBounds(x, y, w, h)
    }

    private fun buildStateObject(
        state: String,
        errorCode: String? = null,
        errorMessage: String? = null
    ): JSObject {
        val obj = JSObject()
        val cam = camera
        val info = cam?.cameraInfo
        val zoomState = info?.zoomState?.value
        val expState = info?.exposureState
        val provider = cameraProvider

        var hasMultiple = false
        if (provider != null) {
            try {
                hasMultiple =
                    provider.hasCamera(CameraSelector.DEFAULT_BACK_CAMERA) &&
                        provider.hasCamera(CameraSelector.DEFAULT_FRONT_CAMERA)
            } catch (_: Exception) {
                hasMultiple = false
            }
        }

        obj.put("active", isPreviewActive)
        obj.put("state", state)
        obj.put("facing", currentFacing)
        obj.put("hasTorch", info?.hasFlashUnit() == true)
        obj.put("torchEnabled", info?.torchState?.value == TorchState.ON)
        obj.put("zoomRatio", (zoomState?.zoomRatio ?: 1.0f).toDouble())
        obj.put("minZoomRatio", (zoomState?.minZoomRatio ?: 1.0f).toDouble())
        obj.put("maxZoomRatio", (zoomState?.maxZoomRatio ?: 1.0f).toDouble())
        obj.put("hasExposure", expState?.isExposureCompensationSupported == true)
        obj.put("exposureCompensation", expState?.exposureCompensationIndex ?: 0)
        obj.put("minExposure", expState?.exposureCompensationRange?.lower ?: 0)
        obj.put("maxExposure", expState?.exposureCompensationRange?.upper ?: 0)
        obj.put("hasMultipleCameras", hasMultiple)
        obj.put("engine", "camerax-native")
        if (errorCode != null) obj.put("errorCode", errorCode)
        if (errorMessage != null) obj.put("errorMessage", errorMessage)
        return obj
    }

    private fun emitCameraState(
        state: String,
        errorCode: String? = null,
        errorMessage: String? = null
    ) {
        notifyListeners("cameraState", buildStateObject(state, errorCode, errorMessage))
    }

    private fun detectionToJsObject(output: DocumentDetectionOutput): JSObject {
        val obj = JSObject()
        obj.put("detected", output.detected)
        if (output.corners != null) {
            obj.put("corners", quadToJsObject(output.corners))
        }
        obj.put("confidence", output.confidence)
        obj.put("areaRatio", output.areaRatio)
        obj.put("meanLuminance", output.meanLuminance)
        obj.put("blurScore", output.blurScore)
        obj.put("guidance", output.guidance)
        obj.put("message", output.message)
        obj.put("processingTimeMs", (output.processingTimeMs * 10.0).roundToInt() / 10.0)
        obj.put("rotation", output.rotation)
        obj.put("engine", "camerax-native")
        return obj
    }

    private fun quadToJsObject(quad: DocumentQuad): JSObject {
        fun pt(p: NormalizedPoint): JSObject = JSObject().apply {
            put("x", p.x)
            put("y", p.y)
        }
        return JSObject().apply {
            put("topLeft", pt(quad.topLeft))
            put("topRight", pt(quad.topRight))
            put("bottomRight", pt(quad.bottomRight))
            put("bottomLeft", pt(quad.bottomLeft))
        }
    }

    private data class ImageFileMetadata(
        val width: Int,
        val height: Int,
        val rotationDegrees: Int
    )

    private fun readImageMetadata(file: File): ImageFileMetadata {
        val opts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(file.absolutePath, opts)
        var w = opts.outWidth.coerceAtLeast(1)
        var h = opts.outHeight.coerceAtLeast(1)
        var rot = 0
        try {
            val exif = ExifInterface(file.absolutePath)
            val orientation = exif.getAttributeInt(
                ExifInterface.TAG_ORIENTATION,
                ExifInterface.ORIENTATION_NORMAL
            )
            rot = when (orientation) {
                ExifInterface.ORIENTATION_ROTATE_90 -> 90
                ExifInterface.ORIENTATION_ROTATE_180 -> 180
                ExifInterface.ORIENTATION_ROTATE_270 -> 270
                else -> 0
            }
            if (rot == 90 || rot == 270) {
                val tmp = w
                w = h
                h = tmp
            }
        } catch (_: Exception) {
            // Keep raw dimensions when EXIF cannot be read
        }
        return ImageFileMetadata(w, h, rot)
    }

    private fun cleanupOldCaptures(dir: File) {
        try {
            val files = dir.listFiles()?.sortedByDescending { it.lastModified() } ?: return
            if (files.size > 15) {
                files.drop(15).forEach { it.delete() }
            }
        } catch (_: Exception) {
            // Best-effort cache pruning
        }
    }
}
