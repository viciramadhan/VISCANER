import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  Camera,
  Crosshair,
  Loader2,
  RefreshCw,
  Sparkles,
  SunMedium,
  Trash2,
  Upload,
  Video,
  Zap,
  ZapOff,
  ZoomIn,
} from 'lucide-react';
import {
  attachStreamToVideo,
  captureVideoFrame,
  decodeDataUrlImage,
  formatCameraErrorMessage,
  processUploadedImageFile,
  setCameraTorch,
  setCameraZoom,
  startCameraStream,
  stopCameraStream,
  triggerCameraFocus,
  type CameraCapabilitiesInfo,
} from '../services/cameraService';
import {
  CameraXScanner,
  isCameraXNativeAvailable,
  loadCameraXCaptureAsDraftImage,
  normalizeCameraXError,
  selectScannerVisionEngine,
  type CameraXFrameAnalysisEvent,
  type CameraXSessionState,
} from '../services/cameraXBridge';
import { generateId } from '../services/dbService';
import {
  checkMlKitDocumentScannerAvailability,
  isMlKitScannerPluginPresent,
  launchMlKitDocumentScanner,
} from '../services/mlKitScannerBridge';
import {
  captureNativeAndroidPhoto,
  isNativeAndroid,
  pickNativeAndroidGalleryImages,
  subscribeAppVisibility,
} from '../services/nativeBridge';
import { detectDocumentCorners } from '../services/visionService';
import {
  detectPaperSize,
  FULL_FRAME_CORNERS,
  type CameraGuidanceStatus,
  type CaptureResolutionPreset,
  type CornerPoints,
  type DraftCapturePage,
} from '../types/document';
import { CameraControls } from './ui/EditorAndCameraParts';

export { detectPaperSize };

interface CameraScannerViewProps {
  autoCaptureDefault: boolean;
  defaultResolution?: CaptureResolutionPreset;
  onCancel: () => void;
  onCompleteCapture: (pages: DraftCapturePage[]) => void;
  onToast: (message: string, tone?: 'info' | 'success' | 'error') => void;
}

type CameraEngineMode = 'mlkit' | 'camerax' | 'live' | 'native';

function cornersDistance(a: CornerPoints, b: CornerPoints): number {
  const d1 = Math.hypot(a.topLeft.x - b.topLeft.x, a.topLeft.y - b.topLeft.y);
  const d2 = Math.hypot(a.topRight.x - b.topRight.x, a.topRight.y - b.topRight.y);
  const d3 = Math.hypot(a.bottomRight.x - b.bottomRight.x, a.bottomRight.y - b.bottomRight.y);
  const d4 = Math.hypot(a.bottomLeft.x - b.bottomLeft.x, a.bottomLeft.y - b.bottomLeft.y);
  return (d1 + d2 + d3 + d4) / 4;
}

function setDocumentCameraXTransparent(active: boolean) {
  if (typeof document === 'undefined') return;
  document.documentElement.classList.toggle('camerax-preview-active', active);
}

export const CameraScannerView: React.FC<CameraScannerViewProps> = ({
  autoCaptureDefault,
  defaultResolution = 'hd',
  onCancel,
  onCompleteCapture,
  onToast,
}) => {
  const nativeAndroid = isNativeAndroid();
  const cameraXAvailable = isCameraXNativeAvailable();
  const activeVisionEngine = selectScannerVisionEngine(cameraXAvailable);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const cameraXStageRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const cameraCaptureInputRef = useRef<HTMLInputElement | null>(null);
  const lastCornersRef = useRef<CornerPoints | null>(null);
  const stableSinceRef = useRef<number | null>(null);
  const lastCaptureAtRef = useRef<number>(0);
  const mountedRef = useRef(true);
  const initRequestIdRef = useRef(0);
  const nativeActionActiveRef = useRef(false);
  const detectedCornersRef = useRef<CornerPoints | null>(null);
  const handleLiveCaptureRef = useRef<() => void>(() => {});
  const autoCaptureEnabledRef = useRef<boolean>(autoCaptureDefault);
  const focusIndicatorTimerRef = useRef<number | null>(null);

  const isInIframe = (() => {
    try {
      return typeof window !== 'undefined' && window.self !== window.top;
    } catch {
      return true;
    }
  })();

  // Explicit engine selection:
  // - Android APK with ML Kit Document Scanner plugin -> ML Kit Document Scanner first (auto-launched)
  // - Android without ML Kit plugin (or non-GMS) -> embedded native CameraX Preview + ImageAnalysis
  // - Android without CameraX plugin -> @capacitor/camera native capture fallback
  // - Browser / PWA / Preview -> Web getUserMedia + fast 160px Canvas-CV fallback
  const mlKitPluginPresent = isMlKitScannerPluginPresent();
  const [engineMode, setEngineMode] = useState<CameraEngineMode>(
    mlKitPluginPresent ? 'mlkit' : cameraXAvailable ? 'camerax' : nativeAndroid ? 'native' : 'live'
  );
  const [mlKitAvailable, setMlKitAvailable] = useState<boolean>(() => mlKitPluginPresent);
  const [mlKitBusy, setMlKitBusy] = useState(false);
  const [mlKitError, setMlKitError] = useState<string | null>(null);
  const [facingMode, setFacingMode] = useState<'environment' | 'user'>('environment');
  const [resolution, setResolution] = useState<CaptureResolutionPreset>(defaultResolution);
  const [capabilities, setCapabilities] = useState<CameraCapabilitiesInfo | null>(null);
  const [cameraXState, setCameraXState] = useState<CameraXSessionState | null>(null);
  const [torchOn, setTorchOn] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [exposure, setExposure] = useState(0);
  const [autoCapture, setAutoCapture] = useState(autoCaptureDefault);
  const [captureMode, setCaptureMode] = useState<'single' | 'multi' | 'batch'>('single');
  const [capturedPages, setCapturedPages] = useState<DraftCapturePage[]>([]);
  const [detectedCorners, setDetectedCorners] = useState<CornerPoints | null>(null);
  const [guidanceStatus, setGuidanceStatus] = useState<CameraGuidanceStatus>('SEARCHING');
  const [alignmentMessage, setAlignmentMessage] = useState(
    'Arahkan kamera ke dokumen di atas permukaan kontras.'
  );
  const [stabilityProgress, setStabilityProgress] = useState(0);
  const [videoAspect, setVideoAspect] = useState<number>(3 / 4);
  const [initializing, setInitializing] = useState(
    !mlKitPluginPresent && (cameraXAvailable || !nativeAndroid)
  );
  const [capturing, setCapturing] = useState(false);
  const [nativeBusy, setNativeBusy] = useState(false);
  const [nativeError, setNativeError] = useState<string | null>(null);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [shutterFlash, setShutterFlash] = useState(false);
  const [focusReticle, setFocusReticle] = useState<{ x: number; y: number } | null>(null);

  autoCaptureEnabledRef.current = autoCapture || captureMode === 'batch';

  const stopActiveStream = useCallback(() => {
    if (videoRef.current) {
      try {
        videoRef.current.pause();
        videoRef.current.srcObject = null;
      } catch {
        // Ignore cleanup errors on unmounted video element
      }
    }
    stopCameraStream(streamRef.current);
    streamRef.current = null;
  }, []);

  const stopCameraXSession = useCallback(async () => {
    setDocumentCameraXTransparent(false);
    if (!cameraXAvailable) return;
    try {
      await CameraXScanner.stopPreview();
    } catch {
      // Ignore stop errors if already released
    }
    if (mountedRef.current) {
      setCameraXState(null);
      setTorchOn(false);
    }
  }, [cameraXAvailable]);

  const stopAllCameraEngines = useCallback(() => {
    initRequestIdRef.current += 1;
    stopActiveStream();
    void stopCameraXSession();
  }, [stopActiveStream, stopCameraXSession]);

  const readCameraXStageBounds = useCallback(() => {
    const el = cameraXStageRef.current;
    if (!el) return undefined;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return undefined;
    return {
      x: Math.round(rect.left),
      y: Math.round(rect.top),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    };
  }, []);

  const applyFrameDetectionResult = useCallback(
    (result: {
      detected: boolean;
      corners: CornerPoints | null;
      guidance: CameraGuidanceStatus;
      message: string;
    }) => {
      const autoEnabled = autoCaptureEnabledRef.current;

      if (result.detected && result.corners) {
        detectedCornersRef.current = result.corners;
        setDetectedCorners(result.corners);

        if (result.guidance === 'DOCUMENT DETECTED') {
          if (!autoEnabled) {
            stableSinceRef.current = null;
            setStabilityProgress(0);
            setGuidanceStatus('READY TO CAPTURE');
            setAlignmentMessage('Dokumen terdeteksi — ketuk tombol kamera biru untuk memotret.');
            lastCornersRef.current = result.corners;
          } else {
            setAlignmentMessage(result.message);
            const prev = lastCornersRef.current;
            if (prev && cornersDistance(prev, result.corners) < 0.032) {
              if (!stableSinceRef.current) {
                stableSinceRef.current = Date.now();
              }
              const elapsedStable = Date.now() - stableSinceRef.current;
              const pct = Math.min(100, Math.round((elapsedStable / 1200) * 100));
              setStabilityProgress(pct);
              setGuidanceStatus(pct >= 65 ? 'READY TO CAPTURE' : 'HOLD STEADY');
              if (elapsedStable >= 1200) {
                handleLiveCaptureRef.current();
              }
            } else {
              stableSinceRef.current = Date.now();
              setStabilityProgress(15);
              setGuidanceStatus('HOLD STEADY');
            }
            lastCornersRef.current = result.corners;
          }
        } else {
          setAlignmentMessage(result.message);
          setGuidanceStatus(result.guidance);
          stableSinceRef.current = null;
          setStabilityProgress(0);
          lastCornersRef.current = result.corners;
        }
      } else {
        detectedCornersRef.current = null;
        setDetectedCorners(null);
        setAlignmentMessage(result.message);
        setGuidanceStatus(result.guidance);
        lastCornersRef.current = null;
        stableSinceRef.current = null;
        setStabilityProgress(0);
      }
    },
    []
  );

  // Start embedded native CameraX Preview + Background ImageAnalysis
  const initCameraXPreview = useCallback(
    async (mode: 'environment' | 'user', resPreset: CaptureResolutionPreset) => {
      if (!cameraXAvailable) return;
      const requestId = ++initRequestIdRef.current;
      setInitializing(true);
      setCameraError(null);
      setTorchOn(false);
      stopActiveStream();

      try {
        const bounds = readCameraXStageBounds();
        const session = await CameraXScanner.startPreview({
          facing: mode,
          resolution: resPreset,
          enableAnalysis: true,
          analysisIntervalMs: autoCaptureEnabledRef.current ? 360 : 520,
          bounds,
        });

        if (!mountedRef.current || requestId !== initRequestIdRef.current) {
          void CameraXScanner.stopPreview().catch(() => {});
          return;
        }

        setDocumentCameraXTransparent(true);
        setCameraXState(session);
        setTorchOn(session.torchEnabled);
        setZoom(session.zoomRatio || session.minZoomRatio || 1);
        setExposure(session.exposureCompensation || 0);
        setCapabilities({
          hasTorch: session.hasTorch,
          zoomMin: session.minZoomRatio,
          zoomMax: Math.min(session.maxZoomRatio, 6),
          zoomStep: 0.1,
          hasZoom: session.maxZoomRatio > session.minZoomRatio,
          hasFocusMode: true,
          facingMode: session.facing,
          hasMultipleCameras: session.hasMultipleCameras,
        });
      } catch (err) {
        setDocumentCameraXTransparent(false);
        if (mountedRef.current && requestId === initRequestIdRef.current) {
          const normalized = normalizeCameraXError(err);
          setCameraError(normalized.message);
        }
      } finally {
        if (mountedRef.current && requestId === initRequestIdRef.current) {
          setInitializing(false);
        }
      }
    },
    [cameraXAvailable, readCameraXStageBounds, stopActiveStream]
  );

  // Start Web getUserMedia Live Preview (Browser / PWA fallback)
  const initLiveCamera = useCallback(
    async (mode: 'environment' | 'user', resPreset: CaptureResolutionPreset) => {
      const requestId = ++initRequestIdRef.current;
      setInitializing(true);
      setCameraError(null);
      setTorchOn(false);
      setDocumentCameraXTransparent(false);
      stopActiveStream();

      try {
        const { stream, capabilities: caps } = await startCameraStream(mode, resPreset);

        if (!mountedRef.current || requestId !== initRequestIdRef.current) {
          stopCameraStream(stream);
          return;
        }

        streamRef.current = stream;
        setCapabilities(caps);
        setZoom(caps.zoomMin);

        if (videoRef.current) {
          await attachStreamToVideo(videoRef.current, stream);
          if (videoRef.current.videoWidth > 0 && videoRef.current.videoHeight > 0) {
            setVideoAspect(videoRef.current.videoWidth / videoRef.current.videoHeight);
          }
        }

        if (!mountedRef.current || requestId !== initRequestIdRef.current) {
          stopActiveStream();
          return;
        }
      } catch (err) {
        stopActiveStream();
        if (mountedRef.current && requestId === initRequestIdRef.current) {
          setCameraError(formatCameraErrorMessage(err));
        }
      } finally {
        if (mountedRef.current && requestId === initRequestIdRef.current) {
          setInitializing(false);
        }
      }
    },
    [stopActiveStream]
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (focusIndicatorTimerRef.current !== null) {
        window.clearTimeout(focusIndicatorTimerRef.current);
      }
      stopAllCameraEngines();
    };
  }, [stopAllCameraEngines]);

  // Embedded Native CameraX lifecycle + frameAnalysis / cameraState event listeners
  useEffect(() => {
    if (engineMode !== 'camerax' || !cameraXAvailable) {
      if (cameraXAvailable) {
        void stopCameraXSession();
      }
      return;
    }

    let cancelled = false;
    const handles: Array<{ remove: () => Promise<void> }> = [];

    void CameraXScanner.addListener('frameAnalysis', (ev: CameraXFrameAnalysisEvent) => {
      if (cancelled || !mountedRef.current) return;
      applyFrameDetectionResult({
        detected: Boolean(ev.detected && ev.corners),
        corners: ev.corners ?? null,
        guidance: ev.guidance || 'SEARCHING',
        message: ev.message || 'Arahkan kamera ke dokumen.',
      });
    })
      .then((h) => {
        if (cancelled) void h.remove();
        else handles.push(h);
      })
      .catch(() => {});

    void CameraXScanner.addListener('cameraState', (state: CameraXSessionState) => {
      if (cancelled || !mountedRef.current) return;
      setCameraXState(state);
      if (state.state === 'error' && state.errorMessage) {
        setDocumentCameraXTransparent(false);
        setCameraError(state.errorMessage);
      }
    })
      .then((h) => {
        if (cancelled) void h.remove();
        else handles.push(h);
      })
      .catch(() => {});

    // Wait one animation frame so cameraXStageRef layout bounds are measured before attaching PreviewView
    const rafId = window.requestAnimationFrame(() => {
      if (!cancelled) {
        void initCameraXPreview(facingMode, resolution);
      }
    });

    return () => {
      cancelled = true;
      window.cancelAnimationFrame(rafId);
      handles.forEach((h) => {
        void h.remove().catch(() => {});
      });
      initRequestIdRef.current += 1;
      void stopCameraXSession();
    };
  }, [
    applyFrameDetectionResult,
    cameraXAvailable,
    engineMode,
    facingMode,
    initCameraXPreview,
    resolution,
    stopCameraXSession,
  ]);

  // Keep native CameraX PreviewView bounds synced with the exact viewfinder stage container
  useEffect(() => {
    if (engineMode !== 'camerax' || !cameraXAvailable || initializing || cameraError) return;
    const stageEl = cameraXStageRef.current;
    if (!stageEl) return;

    const syncBounds = () => {
      const bounds = readCameraXStageBounds();
      if (bounds) {
        void CameraXScanner.updatePreviewBounds(bounds).catch(() => {});
      }
    };

    syncBounds();
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(syncBounds);
      observer.observe(stageEl);
    }
    window.addEventListener('resize', syncBounds);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', syncBounds);
    };
  }, [
    cameraError,
    cameraXAvailable,
    capturedPages.length,
    engineMode,
    initializing,
    readCameraXStageBounds,
  ]);

  // Adjust CameraX background analysis throttle when Auto ON/OFF toggles
  useEffect(() => {
    if (engineMode !== 'camerax' || !cameraXAvailable || initializing || cameraError) return;
    void CameraXScanner.setAnalysisEnabled({
      enabled: true,
      intervalMs: autoCapture || captureMode === 'batch' ? 360 : 520,
    }).catch(() => {});
  }, [autoCapture, cameraError, cameraXAvailable, captureMode, engineMode, initializing]);

  // Probe real Google Play Services / ML Kit Document Scanner availability on Android
  useEffect(() => {
    if (!nativeAndroid) return;
    let cancelled = false;
    void checkMlKitDocumentScannerAvailability().then((status) => {
      if (cancelled) return;
      setMlKitAvailable(status.available);
      if (!status.available) {
        setEngineMode((prev) =>
          prev === 'mlkit' ? (cameraXAvailable ? 'camerax' : 'native') : prev
        );
      }
    });
    return () => {
      cancelled = true;
    };
  }, [cameraXAvailable, nativeAndroid]);

  // Run WebView getUserMedia live stream ONLY when engineMode === 'live'
  useEffect(() => {
    if (engineMode !== 'live') {
      stopActiveStream();
      if (engineMode === 'native' || engineMode === 'mlkit') {
        setInitializing(false);
        setCameraError(null);
      }
      return;
    }

    void initLiveCamera(facingMode, resolution);
    return () => {
      initRequestIdRef.current += 1;
      stopActiveStream();
    };
  }, [engineMode, facingMode, initLiveCamera, resolution, stopActiveStream]);

  // Release Web live stream when app goes to background (CameraX plugin handles its own native pause/resume)
  useEffect(() => {
    return subscribeAppVisibility(
      () => {
        if (engineMode === 'live' && !nativeActionActiveRef.current) {
          initRequestIdRef.current += 1;
          stopActiveStream();
        }
      },
      () => {
        if (
          mountedRef.current &&
          engineMode === 'live' &&
          !nativeActionActiveRef.current &&
          !streamRef.current &&
          !cameraError
        ) {
          void initLiveCamera(facingMode, resolution);
        }
      }
    );
  }, [cameraError, engineMode, facingMode, initLiveCamera, resolution, stopActiveStream]);

  const appendCapturedDraft = useCallback(
    (newDraft: DraftCapturePage) => {
      if (captureMode === 'single') {
        stopAllCameraEngines();
        onCompleteCapture([newDraft]);
      } else {
        setCapturedPages((prev) => {
          const next = [...prev, newDraft];
          onToast(
            captureMode === 'batch'
              ? `Batch Scan: Halaman ${next.length} ditambahkan.`
              : `Halaman ${next.length} berhasil ditangkap.`,
            'success'
          );
          return next;
        });
        stableSinceRef.current = null;
        setStabilityProgress(0);
      }
    },
    [captureMode, onCompleteCapture, onToast, stopAllCameraEngines]
  );

  // Capture via embedded native CameraX ImageCapture (file URI -> Blob, no large Base64 bridge transfer)
  const handleCameraXCapture = useCallback(async () => {
    if (capturing || !cameraXAvailable) return;
    const now = Date.now();
    if (now - lastCaptureAtRef.current < 450) return;
    lastCaptureAtRef.current = now;

    setCapturing(true);
    try {
      const captured = await CameraXScanner.capturePhoto();
      if (!mountedRef.current) return;

      setShutterFlash(true);
      window.setTimeout(() => setShutterFlash(false), 140);

      const loaded = await loadCameraXCaptureAsDraftImage(captured, resolution);
      if (!mountedRef.current) return;

      const corners = captured.corners ?? detectedCornersRef.current ?? undefined;
      const newDraft: DraftCapturePage = {
        id: generateId('page'),
        originalImage: loaded.dataUrl,
        width: loaded.width,
        height: loaded.height,
        settings: corners ? { corners, applyPerspective: true } : undefined,
      };
      appendCapturedDraft(newDraft);
    } catch (err) {
      const normalized = normalizeCameraXError(err);
      onToast(normalized.message, 'error');
    } finally {
      if (mountedRef.current) {
        setCapturing(false);
      }
    }
  }, [appendCapturedDraft, cameraXAvailable, capturing, onToast, resolution]);

  // Capture via Web getUserMedia <video> frame (Browser / PWA fallback)
  const handleLiveCapture = useCallback(() => {
    if (engineMode === 'camerax') {
      void handleCameraXCapture();
      return;
    }

    const video = videoRef.current;
    if (capturing) return;
    if (!video || video.videoWidth === 0 || video.videoHeight === 0) {
      onToast(
        'Kamera live belum siap menerima gambar. Ketuk tombol Kamera HP atau tunggu sebentar.',
        'info'
      );
      return;
    }

    const now = Date.now();
    if (now - lastCaptureAtRef.current < 450) return;
    lastCaptureAtRef.current = now;

    setCapturing(true);
    try {
      const frame = captureVideoFrame(video, resolution);
      setShutterFlash(true);
      window.setTimeout(() => setShutterFlash(false), 140);

      const latestCorners = detectedCornersRef.current;
      const newDraft: DraftCapturePage = {
        id: generateId('page'),
        originalImage: frame.dataUrl,
        width: frame.width,
        height: frame.height,
        settings: latestCorners
          ? { corners: latestCorners, applyPerspective: true }
          : undefined,
      };

      appendCapturedDraft(newDraft);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal mengambil gambar kamera.', 'error');
    } finally {
      setCapturing(false);
    }
  }, [appendCapturedDraft, capturing, engineMode, handleCameraXCapture, onToast, resolution]);

  handleLiveCaptureRef.current = handleLiveCapture;

  /**
   * Secondary fallback: captures a photo via @capacitor/camera system intent on Android.
   */
  const handleNativeAndroidCapture = useCallback(async () => {
    if (nativeBusy) return;

    setEngineMode('native');
    setInitializing(false);
    setCameraError(null);
    setNativeError(null);
    setNativeBusy(true);
    nativeActionActiveRef.current = true;
    stopAllCameraEngines();

    try {
      const result = await captureNativeAndroidPhoto();
      if (!mountedRef.current) return;

      if (result.status === 'ok' && result.dataUrl) {
        const decoded = await decodeDataUrlImage(result.dataUrl, resolution);
        if (!mountedRef.current) return;

        const newDraft: DraftCapturePage = {
          id: generateId('page'),
          originalImage: decoded.dataUrl,
          width: decoded.width,
          height: decoded.height,
        };
        appendCapturedDraft(newDraft);
      } else if (result.status === 'error') {
        const errMsg =
          result.message ||
          'Gagal membuka kamera sistem Android. Ketuk Coba Lagi atau pilih foto dari Galeri.';
        setNativeError(errMsg);
        onToast(errMsg, 'error');
      } else {
        onToast('Pengambilan foto dibatalkan. Ketuk tombol kamera untuk mencoba lagi.', 'info');
      }
    } catch (err) {
      if (!mountedRef.current) return;
      const errMsg =
        err instanceof Error ? err.message : 'Gagal memproses foto dari kamera sistem.';
      setNativeError(errMsg);
      onToast(errMsg, 'error');
    } finally {
      nativeActionActiveRef.current = false;
      if (mountedRef.current) {
        setNativeBusy(false);
      }
    }
  }, [appendCapturedDraft, nativeBusy, onToast, resolution, stopAllCameraEngines]);

  /**
   * WP-02.1: Launches official Google ML Kit Document Scanner (single or multi-page).
   * Releases CameraX before launch to avoid camera contention, passes clean perspective-rectified
   * pages directly into VISCANER's CamScanner RGB Cleanup & DocumentEditor pipeline,
   * and automatically falls back to CameraX if Google Play Services / ML Kit module is unavailable.
   */
  const handleMlKitDocumentScan = useCallback(async () => {
    if (mlKitBusy || nativeBusy) return;

    setEngineMode('mlkit');
    setInitializing(false);
    setCameraError(null);
    setMlKitError(null);
    setMlKitBusy(true);
    nativeActionActiveRef.current = true;
    stopAllCameraEngines();

    try {
      const pageLimit = captureMode === 'single' ? 1 : 20;
      const result = await launchMlKitDocumentScanner({
        pageLimit,
        allowGalleryImport: true,
        scannerMode: 'full',
      });
      if (!mountedRef.current) return;

      if (result.status === 'ok' && result.pages.length > 0) {
        const drafts: DraftCapturePage[] = [];
        for (const pg of result.pages) {
          const decoded = await decodeDataUrlImage(pg.dataUrl, resolution);
          if (!mountedRef.current) return;
          const finalWidth = decoded.width || pg.width;
          const finalHeight = decoded.height || pg.height;
          const paperSize = detectPaperSize(finalWidth, finalHeight);
          drafts.push({
            id: generateId('page'),
            originalImage: decoded.dataUrl,
            width: finalWidth,
            height: finalHeight,
            captureSource: 'mlkit',
            perspectiveAlreadyCorrected: pg.perspectiveCorrected,
            detectedPaperSize: paperSize,
            settings: {
              // ML Kit full mode already applies stain/shadow cleanup & optional filters;
              // default VISCANER editor filter to 'original' to avoid double-processing.
              filter: 'original',
              corners: {
                topLeft: { ...FULL_FRAME_CORNERS.topLeft },
                topRight: { ...FULL_FRAME_CORNERS.topRight },
                bottomRight: { ...FULL_FRAME_CORNERS.bottomRight },
                bottomLeft: { ...FULL_FRAME_CORNERS.bottomLeft },
              },
              applyPerspective: false,
            },
          });
        }

        if (drafts.length > 0) {
          const detectedLabel = drafts[0]?.detectedPaperSize;
          if (captureMode === 'single') {
            stopAllCameraEngines();
            if (detectedLabel && detectedLabel !== 'Ukuran bebas') {
              onToast(`Halaman ML Kit terdeteksi (${detectedLabel}).`, 'success');
            }
            onCompleteCapture([...capturedPages, ...drafts]);
          } else {
            setCapturedPages((prev) => {
              const next = [...prev, ...drafts];
              onToast(
                `${drafts.length} halaman ML Kit siap diproses${
                  detectedLabel ? ` (${detectedLabel})` : ''
                } — total ${next.length} halaman.`,
                'success'
              );
              return next;
            });
          }
        }
      } else if (result.status === 'cancelled') {
        onToast('Pemindaian ML Kit dibatalkan. Anda dapat mencoba lagi atau pakai CameraX.', 'info');
      } else {
        const msg =
          result.message ||
          'ML Kit Document Scanner tidak tersedia pada perangkat ini. Beralih ke CameraX.';
        setMlKitError(msg);
        if (result.fallbackRecommended) {
          setMlKitAvailable(false);
          onToast(msg, 'info');
          setEngineMode(cameraXAvailable ? 'camerax' : 'native');
        } else {
          onToast(msg, 'error');
        }
      }
    } catch (err) {
      if (!mountedRef.current) return;
      const errMsg =
        err instanceof Error
          ? err.message
          : 'Gagal menjalankan ML Kit Document Scanner. Beralih ke CameraX.';
      setMlKitError(errMsg);
      onToast(errMsg, 'info');
      setEngineMode(cameraXAvailable ? 'camerax' : 'native');
    } finally {
      nativeActionActiveRef.current = false;
      if (mountedRef.current) {
        setMlKitBusy(false);
      }
    }
  }, [
    cameraXAvailable,
    captureMode,
    capturedPages,
    mlKitBusy,
    nativeBusy,
    onCompleteCapture,
    onToast,
    resolution,
    stopAllCameraEngines,
  ]);

  const autoLaunched = useRef(false);
  useEffect(() => {
    if (mlKitAvailable && !autoLaunched.current) {
      autoLaunched.current = true;
      void handleMlKitDocumentScan();
    }
  }, [mlKitAvailable, handleMlKitDocumentScan]);

  // Browser Canvas-CV live document edge detection loop:
  // Runs STRICTLY when engineMode === 'live' (never runs simultaneously with CameraX on Android).
  // Uses a non-overlapping self-scheduling setTimeout with adaptive backoff and deduplicated state updates.
  useEffect(() => {
    if (engineMode !== 'live' || initializing || cameraError || nativeBusy) return;

    let cancelled = false;
    let timerId: number | null = null;
    const autoEnabled = autoCapture || captureMode === 'batch';
    const baseDelayMs = autoEnabled ? 420 : 750;

    let prevGuidance: CameraGuidanceStatus | null = null;
    let prevMessage = '';
    let prevProgress = -1;
    let prevHasCorners = false;

    const scheduleNext = (delayMs: number) => {
      if (cancelled) return;
      timerId = window.setTimeout(runTick, delayMs);
    };

    const runTick = () => {
      if (cancelled) return;

      const video = videoRef.current;
      if (
        (typeof document !== 'undefined' && document.hidden) ||
        !video ||
        video.paused ||
        video.readyState < 2 ||
        video.videoWidth === 0 ||
        video.videoHeight === 0
      ) {
        scheduleNext(baseDelayMs);
        return;
      }

      const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
      try {
        const result = detectDocumentCorners(video);
        if (cancelled) return;

        if (result.detected && result.corners) {
          detectedCornersRef.current = result.corners;
          prevHasCorners = true;
          setDetectedCorners(result.corners);

          if (result.guidance === 'DOCUMENT DETECTED') {
            if (!autoEnabled) {
              stableSinceRef.current = null;
              if (prevProgress !== 0) {
                prevProgress = 0;
                setStabilityProgress(0);
              }
              if (prevGuidance !== 'READY TO CAPTURE') {
                prevGuidance = 'READY TO CAPTURE';
                setGuidanceStatus('READY TO CAPTURE');
              }
              const nextMsg = 'Dokumen terdeteksi — ketuk tombol kamera biru untuk memotret.';
              if (prevMessage !== nextMsg) {
                prevMessage = nextMsg;
                setAlignmentMessage(nextMsg);
              }
              lastCornersRef.current = result.corners;
            } else {
              if (prevMessage !== result.message) {
                prevMessage = result.message;
                setAlignmentMessage(result.message);
              }
              const prev = lastCornersRef.current;
              if (prev && cornersDistance(prev, result.corners) < 0.032) {
                if (!stableSinceRef.current) {
                  stableSinceRef.current = Date.now();
                }
                const elapsedStable = Date.now() - stableSinceRef.current;
                const pct = Math.min(100, Math.round((elapsedStable / 1200) * 100));
                if (prevProgress !== pct) {
                  prevProgress = pct;
                  setStabilityProgress(pct);
                }
                const nextGuidance: CameraGuidanceStatus =
                  pct >= 65 ? 'READY TO CAPTURE' : 'HOLD STEADY';
                if (prevGuidance !== nextGuidance) {
                  prevGuidance = nextGuidance;
                  setGuidanceStatus(nextGuidance);
                }

                if (elapsedStable >= 1200) {
                  handleLiveCaptureRef.current();
                }
              } else {
                stableSinceRef.current = Date.now();
                if (prevProgress !== 15) {
                  prevProgress = 15;
                  setStabilityProgress(15);
                }
                if (prevGuidance !== 'HOLD STEADY') {
                  prevGuidance = 'HOLD STEADY';
                  setGuidanceStatus('HOLD STEADY');
                }
              }
              lastCornersRef.current = result.corners;
            }
          } else {
            if (prevMessage !== result.message) {
              prevMessage = result.message;
              setAlignmentMessage(result.message);
            }
            if (prevGuidance !== result.guidance) {
              prevGuidance = result.guidance;
              setGuidanceStatus(result.guidance);
            }
            stableSinceRef.current = null;
            if (prevProgress !== 0) {
              prevProgress = 0;
              setStabilityProgress(0);
            }
            lastCornersRef.current = result.corners;
          }
        } else {
          detectedCornersRef.current = null;
          if (prevHasCorners) {
            prevHasCorners = false;
            setDetectedCorners(null);
          }
          if (prevMessage !== result.message) {
            prevMessage = result.message;
            setAlignmentMessage(result.message);
          }
          if (prevGuidance !== result.guidance) {
            prevGuidance = result.guidance;
            setGuidanceStatus(result.guidance);
          }
          lastCornersRef.current = null;
          stableSinceRef.current = null;
          if (prevProgress !== 0) {
            prevProgress = 0;
            setStabilityProgress(0);
          }
        }
      } catch {
        // Skip noisy frame
      }

      const elapsedMs =
        (typeof performance !== 'undefined' ? performance.now() : Date.now()) - startedAt;
      const adaptiveDelay = Math.max(baseDelayMs, Math.min(2000, Math.round(elapsedMs * 8)));
      scheduleNext(adaptiveDelay);
    };

    scheduleNext(baseDelayMs);

    return () => {
      cancelled = true;
      if (timerId !== null) {
        window.clearTimeout(timerId);
      }
    };
  }, [autoCapture, cameraError, captureMode, engineMode, initializing, nativeBusy]);

  const handleToggleTorch = async () => {
    const next = !torchOn;
    if (engineMode === 'camerax' && cameraXAvailable) {
      try {
        const res = await CameraXScanner.setTorch({ enabled: next });
        if (res.supported) {
          setTorchOn(res.torchEnabled);
        } else {
          onToast('Perangkat ini tidak memiliki lampu flash kamera.', 'info');
        }
      } catch {
        onToast('Gagal mengatur lampu flash kamera.', 'info');
      }
      return;
    }

    const ok = await setCameraTorch(streamRef.current, next);
    if (ok) {
      setTorchOn(next);
    } else {
      onToast('Perangkat ini tidak mendukung kontrol flash melalui pratinjau live.', 'info');
    }
  };

  const handleTapFocus = async (normX = 0.5, normY = 0.5) => {
    if (engineMode === 'camerax' && cameraXAvailable) {
      setFocusReticle({ x: normX, y: normY });
      if (focusIndicatorTimerRef.current !== null) {
        window.clearTimeout(focusIndicatorTimerRef.current);
      }
      focusIndicatorTimerRef.current = window.setTimeout(() => {
        setFocusReticle(null);
      }, 900);
      try {
        await CameraXScanner.focusAtPoint({ x: normX, y: normY });
      } catch {
        // Ignore focus errors if camera busy
      }
      return;
    }

    const ok = await triggerCameraFocus(streamRef.current);
    if (ok) {
      onToast('Fokus kamera diperbarui.', 'info');
    } else {
      onToast('Fokus manual tidak didukung oleh kamera ini.', 'info');
    }
  };

  const handleCameraXStageClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (engineMode !== 'camerax' || initializing || cameraError) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    void handleTapFocus(nx, ny);
  };

  const handleZoomChange = async (nextZoom: number) => {
    setZoom(nextZoom);
    if (engineMode === 'camerax' && cameraXAvailable) {
      try {
        const res = await CameraXScanner.setZoom({ zoomRatio: nextZoom });
        setZoom(res.zoomRatio);
      } catch {
        // Ignore transient zoom error
      }
      return;
    }
    await setCameraZoom(streamRef.current, nextZoom);
  };

  const handleExposureChange = async (nextIndex: number) => {
    setExposure(nextIndex);
    if (engineMode === 'camerax' && cameraXAvailable) {
      try {
        const res = await CameraXScanner.setExposure({ exposureIndex: nextIndex });
        if (res.supported) {
          setExposure(res.exposureCompensation);
        }
      } catch {
        // Ignore unsupported exposure
      }
    }
  };

  const handleSwitchFacing = () => {
    const nextFacing = facingMode === 'environment' ? 'user' : 'environment';
    setFacingMode(nextFacing);
  };

  const handleOpenGallery = useCallback(async () => {
    if (nativeAndroid) {
      if (nativeBusy) return;
      setNativeBusy(true);
      setNativeError(null);
      nativeActionActiveRef.current = true;
      stopAllCameraEngines();

      try {
        const res = await pickNativeAndroidGalleryImages(true);
        if (!mountedRef.current) return;

        if (res.status === 'ok' && res.dataUrls.length > 0) {
          const uploaded: DraftCapturePage[] = [];
          for (const url of res.dataUrls) {
            try {
              const decoded = await decodeDataUrlImage(url, 'full');
              uploaded.push({
                id: generateId('page'),
                originalImage: decoded.dataUrl,
                width: decoded.width,
                height: decoded.height,
              });
            } catch {
              // Skip unreadable item
            }
          }
          if (uploaded.length > 0) {
            onCompleteCapture([...capturedPages, ...uploaded]);
            return;
          }
        } else if (res.status === 'error') {
          onToast(res.message || 'Gagal membuka galeri Android. Membuka pemilih file...', 'info');
          fileInputRef.current?.click();
        } else if (engineMode === 'camerax' && cameraXAvailable && !cameraError) {
          void initCameraXPreview(facingMode, resolution);
        } else if (engineMode === 'live' && !cameraError) {
          void initLiveCamera(facingMode, resolution);
        }
      } finally {
        nativeActionActiveRef.current = false;
        if (mountedRef.current) setNativeBusy(false);
      }
      return;
    }

    fileInputRef.current?.click();
  }, [
    cameraError,
    cameraXAvailable,
    capturedPages,
    engineMode,
    facingMode,
    initCameraXPreview,
    initLiveCamera,
    nativeAndroid,
    nativeBusy,
    onCompleteCapture,
    onToast,
    resolution,
    stopAllCameraEngines,
  ]);

  const handleOpenDeviceCamera = useCallback(() => {
    if (nativeAndroid) {
      void handleNativeAndroidCapture();
      return;
    }
    if (initializing) {
      stopAllCameraEngines();
      setInitializing(false);
      setCameraError(
        'Mode Kamera HP aktif. Ketuk tombol di bawah untuk memotret dokumen atau ketuk Coba Lagi untuk pratinjau langsung.'
      );
    }
    cameraCaptureInputRef.current?.click();
  }, [handleNativeAndroidCapture, initializing, nativeAndroid, stopAllCameraEngines]);

  const handleSystemCameraCapture = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;

    setCapturing(true);
    try {
      const file = files[0];
      const res = await processUploadedImageFile(file, resolution);
      if (!mountedRef.current) return;

      const newDraft: DraftCapturePage = {
        id: generateId('page'),
        originalImage: res.dataUrl,
        width: res.width,
        height: res.height,
      };
      appendCapturedDraft(newDraft);
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : 'Gagal membaca foto dari kamera perangkat.',
        'error'
      );
    } finally {
      e.target.value = '';
      if (mountedRef.current) {
        setCapturing(false);
      }
    }
  };

  const handleGalleryUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;

    const uploaded: DraftCapturePage[] = [];
    for (let i = 0; i < files.length; i++) {
      try {
        const res = await processUploadedImageFile(files[i]);
        uploaded.push({
          id: generateId('page'),
          originalImage: res.dataUrl,
          width: res.width,
          height: res.height,
        });
      } catch (err) {
        onToast(err instanceof Error ? err.message : 'Gagal membaca file gambar.', 'error');
      }
    }
    e.target.value = '';

    if (uploaded.length > 0) {
      stopAllCameraEngines();
      onCompleteCapture([...capturedPages, ...uploaded]);
    }
  };

  const handleFinishSession = () => {
    if (capturedPages.length === 0) return;
    stopAllCameraEngines();
    onCompleteCapture(capturedPages);
  };

  const cycleResolution = () => {
    setResolution((curr) => (curr === 'sd' ? 'hd' : curr === 'hd' ? 'full' : 'sd'));
  };

  const handleSwitchEngine = (nextMode: CameraEngineMode) => {
    if (nextMode === engineMode) return;
    setNativeError(null);
    setMlKitError(null);
    setCameraError(null);
    setDetectedCorners(null);
    detectedCornersRef.current = null;
    if (nextMode === 'native' || nextMode === 'mlkit') {
      stopAllCameraEngines();
      setInitializing(false);
    }
    setEngineMode(nextMode);
  };

  const polygonPoints = detectedCorners
    ? `${detectedCorners.topLeft.x * 100},${detectedCorners.topLeft.y * 100} ${
        detectedCorners.topRight.x * 100
      },${detectedCorners.topRight.y * 100} ${detectedCorners.bottomRight.x * 100},${
        detectedCorners.bottomRight.y * 100
      } ${detectedCorners.bottomLeft.x * 100},${detectedCorners.bottomLeft.y * 100}`
    : '';

  const guidanceColor =
    guidanceStatus === 'READY TO CAPTURE'
      ? 'text-[#38B87C]'
      : guidanceStatus === 'IMPROVE LIGHTING' || guidanceStatus === 'MOVE AWAY'
        ? 'text-[#F2B94B]'
        : 'text-[#287FF5]';

  const isLiveOrCameraX = engineMode === 'camerax' || engineMode === 'live';
  const isTransparentCameraXStage =
    engineMode === 'camerax' && !cameraError && !initializing;

  const shutterReady = !capturing && !nativeBusy && !mlKitBusy;
  const handleShutterPress =
    engineMode === 'mlkit'
      ? () => void handleMlKitDocumentScan()
      : engineMode === 'native'
        ? () => void handleNativeAndroidCapture()
        : engineMode === 'camerax'
          ? cameraError || initializing
            ? handleOpenDeviceCamera
            : () => void handleCameraXCapture()
          : cameraError || initializing
            ? handleOpenDeviceCamera
            : handleLiveCapture;

  return (
    <div
      data-vision-engine={engineMode === 'mlkit' ? 'mlkit-document-scanner' : activeVisionEngine}
      className={`fixed inset-0 z-40 flex flex-col ${
        isTransparentCameraXStage ? 'bg-transparent' : 'bg-[#172033]'
      }`}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        multiple
        onChange={(e) => void handleGalleryUpload(e)}
        className="sr-only"
      />
      <input
        ref={cameraCaptureInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        onChange={(e) => void handleSystemCameraCapture(e)}
        className="sr-only"
      />

      {/* Minimalist White Top Camera Navigation Bar (Always opaque & interactive above CameraX preview) */}
      <header className="shrink-0 bg-white border-b border-[#E8EDF4] px-3 sm:px-4 min-h-[56px] flex items-center justify-between gap-2 pt-safe z-20 text-[#172033]">
        <button
          type="button"
          onClick={() => {
            stopAllCameraEngines();
            onCancel();
          }}
          className="btn-press min-w-[44px] min-h-[44px] flex items-center justify-center rounded-xl text-[#172033] hover:bg-[#F7F9FC]"
          aria-label="Kembali"
        >
          <ArrowLeft className="w-5 h-5" />
        </button>

        <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar">
          {/* Android Engine Switcher: ML Kit Smart Scanner | CameraX Live Preview | System Camera fallback */}
          {nativeAndroid && (
            <div className="inline-flex items-center gap-0.5 p-0.5 rounded-xl bg-[#F2F5FA] border border-[#E8EDF4]">
              {mlKitAvailable && (
                <button
                  type="button"
                  disabled={nativeBusy || mlKitBusy}
                  onClick={() => handleSwitchEngine('mlkit')}
                  className={`btn-press inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-semibold min-h-[34px] whitespace-nowrap transition-colors ${
                    engineMode === 'mlkit'
                      ? 'bg-[#287FF5] text-white shadow-xs'
                      : 'text-[#7A8495] hover:text-[#172033]'
                  }`}
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  ML Kit
                </button>
              )}
              {cameraXAvailable && (
                <button
                  type="button"
                  disabled={nativeBusy || mlKitBusy}
                  onClick={() => handleSwitchEngine('camerax')}
                  className={`btn-press inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-semibold min-h-[34px] whitespace-nowrap transition-colors ${
                    engineMode === 'camerax'
                      ? 'bg-[#287FF5] text-white shadow-xs'
                      : 'text-[#7A8495] hover:text-[#172033]'
                  }`}
                >
                  <Video className="w-3.5 h-3.5" />
                  Live
                </button>
              )}
              <button
                type="button"
                disabled={nativeBusy || mlKitBusy}
                onClick={() => handleSwitchEngine('native')}
                className={`btn-press inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-semibold min-h-[34px] whitespace-nowrap transition-colors ${
                  engineMode === 'native'
                    ? 'bg-[#287FF5] text-white shadow-xs'
                    : 'text-[#7A8495] hover:text-[#172033]'
                }`}
              >
                <Camera className="w-3.5 h-3.5" />
                Sistem
              </button>
            </div>
          )}

          {isLiveOrCameraX && capabilities?.hasTorch && (
            <button
              type="button"
              onClick={() => void handleToggleTorch()}
              aria-label="Flash"
              title="Flash"
              className={`btn-press min-w-[40px] min-h-[40px] flex items-center justify-center rounded-xl transition-colors ${
                torchOn
                  ? 'bg-[#FFF6E4] text-[#E6A024]'
                  : 'text-[#172033] hover:bg-[#F7F9FC]'
              }`}
            >
              {torchOn ? <Zap className="w-4 h-4" /> : <ZapOff className="w-4 h-4" />}
            </button>
          )}

          <button
            type="button"
            onClick={cycleResolution}
            title="Ubah resolusi kamera"
            className="btn-press rounded-xl border border-[#E8EDF4] bg-[#F7F9FC] hover:border-[#287FF5] px-2.5 py-1.5 font-mono text-[11px] font-bold text-[#172033] min-h-[38px] uppercase"
          >
            {resolution}
          </button>

          {isLiveOrCameraX && capabilities?.hasFocusMode && (
            <button
              type="button"
              onClick={() => void handleTapFocus(0.5, 0.5)}
              aria-label="Fokus kamera"
              className="btn-press min-w-[40px] min-h-[40px] flex items-center justify-center rounded-xl text-[#172033] hover:bg-[#F7F9FC]"
            >
              <Crosshair className="w-4 h-4" />
            </button>
          )}

          {isLiveOrCameraX && (
            <>
              {!nativeAndroid && (
                <button
                  type="button"
                  onClick={handleOpenDeviceCamera}
                  className="btn-press inline-flex items-center gap-1 rounded-xl bg-[#EAF3FF] hover:bg-[#dcebff] px-2.5 py-1.5 text-xs font-semibold text-[#287FF5] min-h-[38px] whitespace-nowrap"
                  title="Buka aplikasi kamera bawaan HP"
                >
                  <Camera className="w-3.5 h-3.5" />
                  Kamera HP
                </button>
              )}

              <button
                type="button"
                onClick={() => setAutoCapture((v) => !v)}
                className={`btn-press inline-flex items-center gap-1 rounded-xl px-2.5 py-1.5 text-xs font-semibold min-h-[38px] transition-colors whitespace-nowrap ${
                  autoCapture
                    ? 'bg-[#EAF3FF] text-[#287FF5]'
                    : 'bg-[#F7F9FC] text-[#7A8495] hover:text-[#172033]'
                }`}
              >
                <Sparkles className="w-3.5 h-3.5" />
                Auto {autoCapture ? 'ON' : 'OFF'}
              </button>

              <button
                type="button"
                onClick={handleSwitchFacing}
                aria-label="Ganti kamera depan atau belakang"
                className="btn-press min-w-[40px] min-h-[40px] flex items-center justify-center rounded-xl text-[#172033] hover:bg-[#F7F9FC]"
              >
                <RefreshCw className="w-4 h-4" />
              </button>
            </>
          )}
        </div>
      </header>

      {/* Main Viewfinder Stage: Transparent when native CameraX PreviewView is mounted behind */}
      <div
        ref={cameraXStageRef}
        onClick={handleCameraXStageClick}
        className={`relative flex-1 flex items-center justify-center ${
          isTransparentCameraXStage
            ? 'bg-transparent overflow-hidden p-0'
            : isLiveOrCameraX && !cameraError
              ? 'bg-[#0E1624] overflow-hidden p-0'
              : 'bg-[#0E1624] overflow-y-auto p-4'
        }`}
      >
        {engineMode === 'mlkit' ? (
          <div className="max-w-md w-full rounded-3xl bg-white border border-[#E8EDF4] p-6 sm:p-7 text-center space-y-4 shadow-xl">
            <div
              className={`w-14 h-14 mx-auto rounded-2xl flex items-center justify-center ${
                mlKitError
                  ? 'bg-[#FDEFEF] text-[#EB6464]'
                  : 'bg-[#EAF3FF] text-[#287FF5]'
              }`}
            >
              {mlKitBusy ? (
                <Loader2 className="w-7 h-7 animate-spin" />
              ) : mlKitError ? (
                <AlertCircle className="w-7 h-7" />
              ) : (
                <Sparkles className="w-7 h-7" />
              )}
            </div>

            <div className="space-y-1.5">
              <h2 className="font-display text-lg font-bold text-[#172033]">
                {mlKitBusy
                  ? 'Membuka Google ML Kit Scanner...'
                  : mlKitError
                    ? 'ML Kit Scanner Tidak Tersedia'
                    : 'ML Kit Document Scanner Siap'}
              </h2>
              <p className="text-sm text-[#7A8495] leading-relaxed">
                {mlKitBusy
                  ? 'Deteksi otomatis 4 sudut kertas & koreksi perspektif presisi sedang berjalan.'
                  : mlKitError
                    ? mlKitError
                    : capturedPages.length > 0
                      ? `${capturedPages.length} halaman sudah dipindai. Pindai halaman tambahan atau tekan centang untuk masuk ke editor VISCANER.`
                      : 'Deteksi kertas otomatis, koreksi perspektif akurat untuk foto miring, lalu langsung masuk ke pembersihan RGB CamScanner & 6 mode VISCANER.'}
              </p>
            </div>

            <div className="pt-2 flex flex-col gap-2.5">
              <button
                type="button"
                disabled={mlKitBusy}
                onClick={() => void handleMlKitDocumentScan()}
                className="btn-press inline-flex items-center justify-center gap-2 rounded-2xl bg-[#287FF5] hover:bg-[#1C6FE0] disabled:opacity-55 px-5 py-3.5 text-sm font-semibold text-white min-h-[48px]"
              >
                {mlKitBusy ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    Memindai dengan ML Kit...
                  </>
                ) : (
                  <>
                    <Sparkles className="w-4 h-4" />
                    {captureMode === 'single'
                      ? 'Mulai Scan ML Kit (1 Halaman)'
                      : 'Mulai Scan ML Kit (Multi-Halaman)'}
                  </>
                )}
              </button>

              <div className="grid grid-cols-2 gap-2.5">
                <button
                  type="button"
                  disabled={mlKitBusy}
                  onClick={() => void handleOpenGallery()}
                  className="btn-press inline-flex items-center justify-center gap-2 rounded-2xl border border-[#E8EDF4] bg-[#F7F9FC] hover:bg-[#EAF3FF] px-4 py-3 text-xs font-semibold text-[#172033] min-h-[46px]"
                >
                  <Upload className="w-4 h-4 text-[#287FF5]" />
                  Pilih Galeri
                </button>
                <button
                  type="button"
                  disabled={mlKitBusy}
                  onClick={() => handleSwitchEngine(cameraXAvailable ? 'camerax' : 'native')}
                  className="btn-press inline-flex items-center justify-center gap-2 rounded-2xl border border-[#E8EDF4] bg-white hover:bg-[#F7F9FC] px-4 py-3 text-xs font-semibold text-[#172033] min-h-[46px]"
                >
                  <Video className="w-4 h-4 text-[#287FF5]" />
                  CameraX Live
                </button>
              </div>
            </div>
          </div>
        ) : engineMode === 'native' ? (
          <div className="max-w-md w-full rounded-3xl bg-white border border-[#E8EDF4] p-6 sm:p-7 text-center space-y-4 shadow-xl">
            <div
              className={`w-14 h-14 mx-auto rounded-2xl flex items-center justify-center ${
                nativeError
                  ? 'bg-[#FDEFEF] text-[#EB6464]'
                  : 'bg-[#EAF3FF] text-[#287FF5]'
              }`}
            >
              {nativeBusy ? (
                <Loader2 className="w-7 h-7 animate-spin" />
              ) : nativeError ? (
                <AlertCircle className="w-7 h-7" />
              ) : (
                <Camera className="w-7 h-7" />
              )}
            </div>

            <div className="space-y-1.5">
              <h2 className="font-display text-lg font-bold text-[#172033]">
                {nativeBusy
                  ? 'Membuka Kamera Perangkat...'
                  : nativeError
                    ? 'Kamera Sistem Gagal Dibuka'
                    : 'Kamera Sistem Android Siap'}
              </h2>
              <p className="text-sm text-[#7A8495] leading-relaxed">
                {nativeBusy
                  ? 'Ambil foto dokumen pada aplikasi kamera Android lalu konfirmasi hasil foto untuk melanjutkan ke pemotongan sudut.'
                  : nativeError
                    ? nativeError
                    : capturedPages.length > 0
                      ? `${capturedPages.length} halaman sudah ditangkap. Ketuk tombol di bawah untuk memotret halaman berikutnya atau tekan centang untuk lanjut edit.`
                      : 'Ketuk tombol di bawah atau tombol rana biru untuk memotret dokumen dengan kamera bawaan perangkat secara langsung.'}
              </p>
            </div>

            <div className="pt-2 flex flex-col gap-2.5">
              <button
                type="button"
                disabled={nativeBusy}
                onClick={() => void handleNativeAndroidCapture()}
                className="btn-press inline-flex items-center justify-center gap-2 rounded-2xl bg-[#287FF5] hover:bg-[#1C6FE0] disabled:opacity-55 px-5 py-3.5 text-sm font-semibold text-white min-h-[48px]"
              >
                {nativeBusy ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    Menunggu Foto Kamera...
                  </>
                ) : (
                  <>
                    <Camera className="w-4 h-4" />
                    {nativeError ? 'Coba Buka Kamera Lagi' : 'Ambil Foto dengan Kamera'}
                  </>
                )}
              </button>

              <div className="grid grid-cols-2 gap-2.5">
                <button
                  type="button"
                  disabled={nativeBusy}
                  onClick={() => void handleOpenGallery()}
                  className="btn-press inline-flex items-center justify-center gap-2 rounded-2xl border border-[#E8EDF4] bg-[#F7F9FC] hover:bg-[#EAF3FF] px-4 py-3 text-xs font-semibold text-[#172033] min-h-[46px]"
                >
                  <Upload className="w-4 h-4 text-[#287FF5]" />
                  Pilih Galeri
                </button>
                <button
                  type="button"
                  disabled={nativeBusy}
                  onClick={() => handleSwitchEngine(cameraXAvailable ? 'camerax' : 'live')}
                  className="btn-press inline-flex items-center justify-center gap-2 rounded-2xl border border-[#E8EDF4] bg-white hover:bg-[#F7F9FC] px-4 py-3 text-xs font-semibold text-[#172033] min-h-[46px]"
                >
                  <Video className="w-4 h-4 text-[#287FF5]" />
                  Pratinjau Live
                </button>
              </div>
            </div>
          </div>
        ) : cameraError ? (
          <div className="max-w-md w-full rounded-3xl bg-white border border-[#E8EDF4] p-6 sm:p-7 text-center space-y-4 shadow-xl">
            <div className="w-12 h-12 mx-auto rounded-2xl bg-[#FDEFEF] text-[#EB6464] flex items-center justify-center">
              <AlertCircle className="w-6 h-6" />
            </div>
            <h2 className="font-display text-lg font-bold text-[#172033]">
              Kamera Live Tidak Tersedia
            </h2>
            <p className="text-sm text-[#7A8495] leading-relaxed">{cameraError}</p>
            {!nativeAndroid && isInIframe && (
              <p className="text-xs text-[#4F6380] bg-[#F7F9FC] border border-[#E8EDF4] rounded-2xl px-3.5 py-2.5 leading-relaxed">
                Pratinjau kamera langsung dibatasi di dalam bingkai Preview browser. Gunakan tombol{' '}
                <span className="font-semibold text-[#172033]">Ambil Foto dengan Kamera HP</span> di
                bawah atau buka aplikasi di tab baru / APK Android.
              </p>
            )}
            <div className="pt-1 flex flex-col gap-2.5">
              <button
                type="button"
                disabled={nativeBusy || capturing}
                onClick={handleOpenDeviceCamera}
                className="btn-press inline-flex items-center justify-center gap-2 rounded-2xl bg-[#287FF5] hover:bg-[#1C6FE0] disabled:opacity-55 px-5 py-3.5 text-sm font-semibold text-white min-h-[48px]"
              >
                <Camera className="w-4 h-4" />
                {nativeAndroid ? 'Gunakan Kamera Sistem Android' : 'Ambil Foto dengan Kamera HP'}
              </button>
              <div className="grid grid-cols-2 gap-2.5">
                <button
                  type="button"
                  onClick={() => void handleOpenGallery()}
                  className="btn-press inline-flex items-center justify-center gap-2 rounded-2xl border border-[#E8EDF4] bg-[#F7F9FC] text-[#172033] hover:bg-[#EAF3FF] px-4 py-3 text-sm font-semibold min-h-[46px]"
                >
                  <Upload className="w-4 h-4 text-[#287FF5]" />
                  Galeri
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (engineMode === 'camerax') {
                      void initCameraXPreview(facingMode, resolution);
                    } else {
                      void initLiveCamera(facingMode, resolution);
                    }
                  }}
                  className="btn-press inline-flex items-center justify-center gap-2 rounded-2xl border border-[#E8EDF4] bg-white hover:bg-[#F7F9FC] px-4 py-3 text-sm font-medium text-[#172033] min-h-[46px]"
                >
                  <RefreshCw className="w-4 h-4 text-[#287FF5]" />
                  Coba Lagi
                </button>
              </div>
            </div>
          </div>
        ) : (
          <div className="relative w-full h-full flex items-center justify-center overflow-hidden [container-type:size]">
            {/* Native CameraX Overlay Stage (Video renders directly in native PreviewView behind WebView) */}
            {engineMode === 'camerax' ? (
              <div className="relative w-full h-full pointer-events-none">
                {shutterFlash && (
                  <div className="pointer-events-none absolute inset-0 bg-white/80 transition-opacity" />
                )}

                {focusReticle && (
                  <div
                    className="pointer-events-none absolute w-14 h-14 -translate-x-1/2 -translate-y-1/2 rounded-2xl border-2 border-[#287FF5] shadow-md transition-opacity"
                    style={{
                      left: `${focusReticle.x * 100}%`,
                      top: `${focusReticle.y * 100}%`,
                    }}
                  />
                )}

                <svg
                  viewBox="0 0 100 100"
                  preserveAspectRatio="none"
                  className="pointer-events-none absolute inset-0 w-full h-full"
                >
                  {!detectedCorners && (
                    <g stroke="rgba(255,255,255,0.65)" strokeWidth="0.45" fill="none">
                      <path d="M12 20 V12 H20" />
                      <path d="M80 12 H88 V20" />
                      <path d="M12 80 V88 H20" />
                      <path d="M88 80 V88 H80" />
                    </g>
                  )}

                  {detectedCorners && (
                    <>
                      <polygon
                        points={polygonPoints}
                        fill={
                          guidanceStatus === 'READY TO CAPTURE'
                            ? 'rgba(56, 184, 124, 0.18)'
                            : 'rgba(40, 127, 245, 0.18)'
                        }
                        stroke={guidanceStatus === 'READY TO CAPTURE' ? '#38B87C' : '#287FF5'}
                        strokeWidth="0.65"
                      />
                      {[
                        detectedCorners.topLeft,
                        detectedCorners.topRight,
                        detectedCorners.bottomRight,
                        detectedCorners.bottomLeft,
                      ].map((pt, idx) => (
                        <circle
                          key={idx}
                          cx={pt.x * 100}
                          cy={pt.y * 100}
                          r="1.3"
                          fill="#FFFFFF"
                          stroke={guidanceStatus === 'READY TO CAPTURE' ? '#38B87C' : '#287FF5'}
                          strokeWidth="0.45"
                        />
                      ))}
                    </>
                  )}
                </svg>
              </div>
            ) : (
              /* Browser / PWA WebView fallback: Aspect-matched <video> + SVG overlay */
              <div
                className="relative flex items-center justify-center"
                style={{
                  aspectRatio: String(videoAspect),
                  width: `min(100cqw, calc(100cqh * ${videoAspect}))`,
                  height: `min(100cqh, calc(100cqw / ${videoAspect}))`,
                }}
              >
                <video
                  ref={videoRef}
                  playsInline
                  muted
                  autoPlay
                  onLoadedMetadata={(e) => {
                    const v = e.currentTarget;
                    if (v.videoWidth > 0 && v.videoHeight > 0) {
                      setVideoAspect(v.videoWidth / v.videoHeight);
                    }
                  }}
                  onClick={() => capabilities?.hasFocusMode && void handleTapFocus(0.5, 0.5)}
                  className="w-full h-full object-contain"
                />

                {shutterFlash && (
                  <div className="pointer-events-none absolute inset-0 bg-white/80 transition-opacity" />
                )}

                <svg
                  viewBox="0 0 100 100"
                  preserveAspectRatio="none"
                  className="pointer-events-none absolute inset-0 w-full h-full"
                >
                  {!detectedCorners && (
                    <g stroke="rgba(255,255,255,0.55)" strokeWidth="0.45" fill="none">
                      <path d="M12 20 V12 H20" />
                      <path d="M80 12 H88 V20" />
                      <path d="M12 80 V88 H20" />
                      <path d="M88 80 V88 H80" />
                    </g>
                  )}

                  {detectedCorners && (
                    <>
                      <polygon
                        points={polygonPoints}
                        fill={
                          guidanceStatus === 'READY TO CAPTURE'
                            ? 'rgba(56, 184, 124, 0.18)'
                            : 'rgba(40, 127, 245, 0.18)'
                        }
                        stroke={guidanceStatus === 'READY TO CAPTURE' ? '#38B87C' : '#287FF5'}
                        strokeWidth="0.65"
                      />
                      {[
                        detectedCorners.topLeft,
                        detectedCorners.topRight,
                        detectedCorners.bottomRight,
                        detectedCorners.bottomLeft,
                      ].map((pt, idx) => (
                        <circle
                          key={idx}
                          cx={pt.x * 100}
                          cy={pt.y * 100}
                          r="1.3"
                          fill="#FFFFFF"
                          stroke={guidanceStatus === 'READY TO CAPTURE' ? '#38B87C' : '#287FF5'}
                          strokeWidth="0.45"
                        />
                      ))}
                    </>
                  )}
                </svg>
              </div>
            )}

            {/* Clean White Floating Guidance Card */}
            <div className="absolute top-3 inset-x-3 flex flex-col items-center gap-2 pointer-events-none">
              <div className="rounded-2xl bg-white border border-[#E8EDF4] shadow-soft px-4 py-2 text-center max-w-sm">
                <p className={`font-mono text-[11px] font-bold tracking-wide ${guidanceColor}`}>
                  {initializing
                    ? 'MENYALAKAN KAMERA...'
                    : guidanceStatus === 'READY TO CAPTURE' && !autoCapture && captureMode !== 'batch'
                      ? 'SIAP DIPINDAI'
                      : guidanceStatus}
                </p>
                <p className="text-xs text-[#172033] mt-0.5">
                  {initializing
                    ? 'Meminta akses kamera & menyiapkan pratinjau langsung...'
                    : alignmentMessage}
                </p>
                {stabilityProgress > 0 && (autoCapture || captureMode === 'batch') && !initializing && (
                  <div className="mt-1.5 h-1.5 w-full bg-[#EAF3FF] rounded-full overflow-hidden">
                    <div
                      className="h-full bg-[#287FF5] transition-all duration-200"
                      style={{ width: `${stabilityProgress}%` }}
                    />
                  </div>
                )}
              </div>

              {/* Immediate non-blocking fallback controls while camera initializes */}
              {initializing && (
                <div className="pointer-events-auto flex flex-wrap items-center justify-center gap-2 rounded-2xl bg-white border border-[#E8EDF4] px-3 py-2 shadow-lg">
                  <button
                    type="button"
                    onClick={handleOpenDeviceCamera}
                    className="btn-press inline-flex items-center gap-1.5 rounded-xl bg-[#287FF5] hover:bg-[#1C6FE0] px-3.5 py-2 text-xs font-semibold text-white min-h-[38px]"
                  >
                    <Camera className="w-3.5 h-3.5" />
                    {nativeAndroid ? 'Kamera Sistem' : 'Buka Kamera HP'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleOpenGallery()}
                    className="btn-press inline-flex items-center gap-1.5 rounded-xl bg-[#F7F9FC] border border-[#E8EDF4] px-3 py-2 text-xs font-semibold text-[#172033] min-h-[38px]"
                  >
                    <Upload className="w-3.5 h-3.5 text-[#287FF5]" />
                    Pilih Galeri
                  </button>
                </div>
              )}
            </div>

            {/* Hardware Zoom & Exposure Controls (stopPropagation so dragging sliders never triggers tap-to-focus) */}
            {(capabilities?.hasZoom || (engineMode === 'camerax' && cameraXState?.hasExposure)) &&
              !initializing && (
                <div
                  onClick={(e) => e.stopPropagation()}
                  className="absolute bottom-3 left-1/2 -translate-x-1/2 flex flex-wrap items-center justify-center gap-3 rounded-2xl bg-white/95 border border-[#E8EDF4] px-3.5 py-2 shadow-soft max-w-[92%]"
                >
                  {capabilities?.hasZoom && (
                    <div className="flex items-center gap-2">
                      <ZoomIn className="w-4 h-4 text-[#287FF5] shrink-0" />
                      <input
                        type="range"
                        min={capabilities.zoomMin}
                        max={capabilities.zoomMax}
                        step={capabilities.zoomStep}
                        value={zoom}
                        onChange={(e) => void handleZoomChange(Number(e.target.value))}
                        aria-label="Zoom kamera"
                        className="w-24 sm:w-28 accent-[#287FF5]"
                      />
                      <span className="font-mono text-xs tabular-nums font-semibold text-[#172033] w-8 text-right">
                        {zoom.toFixed(1)}×
                      </span>
                    </div>
                  )}

                  {engineMode === 'camerax' &&
                    cameraXState?.hasExposure &&
                    cameraXState.maxExposure > cameraXState.minExposure && (
                      <div className="flex items-center gap-2 border-l border-[#E8EDF4] pl-3">
                        <SunMedium className="w-4 h-4 text-[#F2B94B] shrink-0" />
                        <input
                          type="range"
                          min={cameraXState.minExposure}
                          max={cameraXState.maxExposure}
                          step={1}
                          value={exposure}
                          onChange={(e) => void handleExposureChange(Number(e.target.value))}
                          aria-label="Eksposur kamera"
                          className="w-20 accent-[#F2B94B]"
                        />
                      </div>
                    )}
                </div>
              )}
          </div>
        )}
      </div>

      {/* Multi-Page / Batch Captured Strip (Always opaque white/off-white) */}
      {capturedPages.length > 0 && (
        <div className="shrink-0 bg-[#F7F9FC] border-t border-[#E8EDF4] px-4 py-2.5 flex items-center gap-2.5 overflow-x-auto no-scrollbar z-20">
          {capturedPages.map((pg, index) => (
            <div key={pg.id} className="relative shrink-0">
              <img
                src={pg.originalImage}
                alt={`Halaman ${index + 1}`}
                className="w-12 h-16 object-cover rounded-xl border border-[#E8EDF4] shadow-xs"
              />
              <span className="absolute bottom-0.5 left-0.5 bg-[#172033]/80 text-[10px] font-mono px-1.5 rounded text-white">
                {index + 1}
              </span>
              <button
                type="button"
                onClick={() =>
                  setCapturedPages((prev) => prev.filter((item) => item.id !== pg.id))
                }
                aria-label={`Hapus halaman ${index + 1}`}
                className="absolute -top-1.5 -right-1.5 w-6 h-6 rounded-full bg-[#EB6464] text-white flex items-center justify-center shadow-xs"
              >
                <Trash2 className="w-3 h-3" />
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Minimalist White Bottom Controls with Large Blue-Ring Circular Shutter */}
      <CameraControls
        captureMode={captureMode}
        onChangeMode={(mode) => {
          setCaptureMode(mode);
          if (mode === 'batch' && isLiveOrCameraX) setAutoCapture(true);
        }}
        capturedCount={capturedPages.length}
        lastThumbnail={capturedPages[capturedPages.length - 1]?.originalImage}
        capturing={capturing || nativeBusy || mlKitBusy}
        cameraReady={shutterReady}
        onShutter={handleShutterPress}
        onOpenGallery={() => void handleOpenGallery()}
        onFinishSession={handleFinishSession}
      />
    </div>
  );
};
