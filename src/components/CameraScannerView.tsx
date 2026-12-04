import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  Camera,
  Crosshair,
  RefreshCw,
  Sparkles,
  Trash2,
  Upload,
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
import { generateId } from '../services/dbService';
import {
  captureNativeAndroidPhoto,
  isNativeAndroid,
  pickNativeAndroidGalleryImages,
  subscribeAppVisibility,
} from '../services/nativeBridge';
import { loadOpenCV } from '../services/opencvLoader';
import { detectDocumentCorners } from '../services/visionService';
import type {
  CameraGuidanceStatus,
  CaptureResolutionPreset,
  CornerPoints,
  DraftCapturePage,
} from '../types/document';
import { CameraControls } from './ui/EditorAndCameraParts';

interface CameraScannerViewProps {
  autoCaptureDefault: boolean;
  defaultResolution?: CaptureResolutionPreset;
  onCancel: () => void;
  onCompleteCapture: (pages: DraftCapturePage[]) => void;
  onToast: (message: string, tone?: 'info' | 'success' | 'error') => void;
}

function cornersDistance(a: CornerPoints, b: CornerPoints): number {
  const d1 = Math.hypot(a.topLeft.x - b.topLeft.x, a.topLeft.y - b.topLeft.y);
  const d2 = Math.hypot(a.topRight.x - b.topRight.x, a.topRight.y - b.topRight.y);
  const d3 = Math.hypot(a.bottomRight.x - b.bottomRight.x, a.bottomRight.y - b.bottomRight.y);
  const d4 = Math.hypot(a.bottomLeft.x - b.bottomLeft.x, a.bottomLeft.y - b.bottomLeft.y);
  return (d1 + d2 + d3 + d4) / 4;
}

export const CameraScannerView: React.FC<CameraScannerViewProps> = ({
  autoCaptureDefault,
  defaultResolution = 'hd',
  onCancel,
  onCompleteCapture,
  onToast,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const lastCornersRef = useRef<CornerPoints | null>(null);
  const stableSinceRef = useRef<number | null>(null);
  const lastCaptureAtRef = useRef<number>(0);
  const mountedRef = useRef(true);
  const initRequestIdRef = useRef(0);
  const nativeActionActiveRef = useRef(false);

  const [facingMode, setFacingMode] = useState<'environment' | 'user'>('environment');
  const [resolution, setResolution] = useState<CaptureResolutionPreset>(defaultResolution);
  const [capabilities, setCapabilities] = useState<CameraCapabilitiesInfo | null>(null);
  const [torchOn, setTorchOn] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [autoCapture, setAutoCapture] = useState(autoCaptureDefault);
  const [captureMode, setCaptureMode] = useState<'single' | 'multi' | 'batch'>('single');
  const [capturedPages, setCapturedPages] = useState<DraftCapturePage[]>([]);
  const [detectedCorners, setDetectedCorners] = useState<CornerPoints | null>(null);
  const [guidanceStatus, setGuidanceStatus] = useState<CameraGuidanceStatus>('SEARCHING');
  const [alignmentMessage, setAlignmentMessage] = useState(
    'Arahkan kamera ke dokumen di atas permukaan kontras.'
  );
  const [stabilityProgress, setStabilityProgress] = useState(0);
  const [initializing, setInitializing] = useState(true);
  const [slowInit, setSlowInit] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [nativeBusy, setNativeBusy] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [shutterFlash, setShutterFlash] = useState(false);

  const nativeAndroid = isNativeAndroid();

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

  const initCamera = useCallback(
    async (mode: 'environment' | 'user', resPreset: CaptureResolutionPreset) => {
      const requestId = ++initRequestIdRef.current;
      setInitializing(true);
      setSlowInit(false);
      setCameraError(null);
      setTorchOn(false);

      stopActiveStream();

      const slowTimer = window.setTimeout(() => {
        if (mountedRef.current && requestId === initRequestIdRef.current) {
          setSlowInit(true);
        }
      }, 2400);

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
        window.clearTimeout(slowTimer);
        if (mountedRef.current && requestId === initRequestIdRef.current) {
          setInitializing(false);
          setSlowInit(false);
        }
      }
    },
    [stopActiveStream]
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      initRequestIdRef.current += 1;
      stopActiveStream();
    };
  }, [stopActiveStream]);

  useEffect(() => {
    void loadOpenCV();
    void initCamera(facingMode, resolution);
    return () => {
      initRequestIdRef.current += 1;
      stopActiveStream();
    };
  }, [facingMode, initCamera, resolution, stopActiveStream]);

  // Release camera stream when Android sends app to background; restore on foreground
  useEffect(() => {
    return subscribeAppVisibility(
      () => {
        if (!nativeActionActiveRef.current) {
          initRequestIdRef.current += 1;
          stopActiveStream();
        }
      },
      () => {
        if (
          mountedRef.current &&
          !nativeActionActiveRef.current &&
          !streamRef.current &&
          !cameraError
        ) {
          void initCamera(facingMode, resolution);
        }
      }
    );
  }, [cameraError, facingMode, initCamera, resolution, stopActiveStream]);

  const appendCapturedDraft = useCallback(
    (newDraft: DraftCapturePage) => {
      if (captureMode === 'single') {
        initRequestIdRef.current += 1;
        stopActiveStream();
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
    [captureMode, onCompleteCapture, onToast, stopActiveStream]
  );

  const handleCapture = useCallback(() => {
    const video = videoRef.current;
    if (!video || video.readyState < 2 || video.videoWidth === 0 || capturing) return;

    const now = Date.now();
    if (now - lastCaptureAtRef.current < 450) return;
    lastCaptureAtRef.current = now;

    setCapturing(true);
    try {
      const frame = captureVideoFrame(video, resolution);
      setShutterFlash(true);
      window.setTimeout(() => setShutterFlash(false), 140);

      const newDraft: DraftCapturePage = {
        id: generateId('page'),
        originalImage: frame.dataUrl,
        width: frame.width,
        height: frame.height,
        settings: detectedCorners
          ? { corners: detectedCorners, applyPerspective: true }
          : undefined,
      };

      appendCapturedDraft(newDraft);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal mengambil gambar kamera.', 'error');
    } finally {
      setCapturing(false);
    }
  }, [appendCapturedDraft, capturing, detectedCorners, onToast, resolution]);

  /**
   * Opens the native Android Camera app via @capacitor/camera.
   * Releases WebView MediaStream first so Android Camera HAL never conflicts.
   */
  const handleNativeAndroidCapture = useCallback(async () => {
    if (nativeBusy) return;
    setNativeBusy(true);
    nativeActionActiveRef.current = true;
    initRequestIdRef.current += 1;
    stopActiveStream();

    try {
      const result = await captureNativeAndroidPhoto();
      if (!mountedRef.current) return;

      if (result.status === 'ok' && result.dataUrl) {
        const decoded = await decodeDataUrlImage(result.dataUrl, resolution);
        const newDraft: DraftCapturePage = {
          id: generateId('page'),
          originalImage: decoded.dataUrl,
          width: decoded.width,
          height: decoded.height,
        };
        appendCapturedDraft(newDraft);
        if (captureMode !== 'single') {
          void initCamera(facingMode, resolution);
        }
      } else if (result.status === 'error') {
        onToast(result.message || 'Gagal membuka kamera native Android.', 'error');
        if (!cameraError) {
          void initCamera(facingMode, resolution);
        }
      } else {
        // User cancelled native camera: restore live preview if previously active
        if (!cameraError) {
          void initCamera(facingMode, resolution);
        }
      }
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : 'Gagal memproses foto dari kamera native.',
        'error'
      );
    } finally {
      nativeActionActiveRef.current = false;
      if (mountedRef.current) {
        setNativeBusy(false);
      }
    }
  }, [
    appendCapturedDraft,
    cameraError,
    captureMode,
    facingMode,
    initCamera,
    nativeBusy,
    onToast,
    resolution,
    stopActiveStream,
  ]);

  // Live document edge detection + real guidance loop
  useEffect(() => {
    if (initializing || cameraError || nativeBusy) return;

    const timer = window.setInterval(() => {
      const video = videoRef.current;
      if (!video || video.readyState < 2 || video.videoWidth === 0) return;

      try {
        const result = detectDocumentCorners(video);
        setAlignmentMessage(result.message);

        if (result.detected && result.corners) {
          setDetectedCorners(result.corners);

          if (result.guidance === 'DOCUMENT DETECTED') {
            const prev = lastCornersRef.current;
            if (prev && cornersDistance(prev, result.corners) < 0.032) {
              if (!stableSinceRef.current) {
                stableSinceRef.current = Date.now();
              }
              const elapsed = Date.now() - stableSinceRef.current;
              const pct = Math.min(100, Math.round((elapsed / 1200) * 100));
              setStabilityProgress(pct);
              setGuidanceStatus(pct >= 65 ? 'READY TO CAPTURE' : 'HOLD STEADY');

              if ((autoCapture || captureMode === 'batch') && elapsed >= 1200) {
                handleCapture();
              }
            } else {
              stableSinceRef.current = Date.now();
              setStabilityProgress(15);
              setGuidanceStatus('HOLD STEADY');
            }
            lastCornersRef.current = result.corners;
          } else {
            setGuidanceStatus(result.guidance);
            stableSinceRef.current = null;
            setStabilityProgress(0);
            lastCornersRef.current = result.corners;
          }
        } else {
          setDetectedCorners(null);
          setGuidanceStatus(result.guidance);
          lastCornersRef.current = null;
          stableSinceRef.current = null;
          setStabilityProgress(0);
        }
      } catch {
        // Skip noisy frame
      }
    }, 320);

    return () => window.clearInterval(timer);
  }, [autoCapture, cameraError, captureMode, handleCapture, initializing, nativeBusy]);

  const handleToggleTorch = async () => {
    const next = !torchOn;
    const ok = await setCameraTorch(streamRef.current, next);
    if (ok) {
      setTorchOn(next);
    } else {
      onToast('Perangkat ini tidak mendukung kontrol flash melalui pratinjau live.', 'info');
    }
  };

  const handleTapFocus = async () => {
    const ok = await triggerCameraFocus(streamRef.current);
    if (ok) {
      onToast('Fokus kamera diperbarui.', 'info');
    } else {
      onToast('Fokus manual tidak didukung oleh kamera ini.', 'info');
    }
  };

  const handleZoomChange = async (nextZoom: number) => {
    setZoom(nextZoom);
    await setCameraZoom(streamRef.current, nextZoom);
  };

  const handleOpenGallery = useCallback(async () => {
    if (nativeAndroid) {
      if (nativeBusy) return;
      setNativeBusy(true);
      nativeActionActiveRef.current = true;
      initRequestIdRef.current += 1;
      stopActiveStream();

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
        } else if (!cameraError) {
          void initCamera(facingMode, resolution);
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
    capturedPages,
    facingMode,
    initCamera,
    nativeAndroid,
    nativeBusy,
    onCompleteCapture,
    onToast,
    resolution,
    stopActiveStream,
  ]);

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
      initRequestIdRef.current += 1;
      stopActiveStream();
      onCompleteCapture([...capturedPages, ...uploaded]);
    }
  };

  const handleFinishSession = () => {
    if (capturedPages.length === 0) return;
    initRequestIdRef.current += 1;
    stopActiveStream();
    onCompleteCapture(capturedPages);
  };

  const cycleResolution = () => {
    setResolution((curr) => (curr === 'sd' ? 'hd' : curr === 'hd' ? 'full' : 'sd'));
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

  return (
    <div className="fixed inset-0 z-40 bg-[#172033] flex flex-col">
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        multiple
        onChange={(e) => void handleGalleryUpload(e)}
        className="sr-only"
      />

      {/* Minimalist White Top Camera Navigation Bar */}
      <header className="shrink-0 bg-white border-b border-[#E8EDF4] px-3 sm:px-4 min-h-[56px] flex items-center justify-between gap-2 pt-safe z-20 text-[#172033]">
        <button
          type="button"
          onClick={() => {
            initRequestIdRef.current += 1;
            stopActiveStream();
            onCancel();
          }}
          className="btn-press min-w-[44px] min-h-[44px] flex items-center justify-center rounded-xl text-[#172033] hover:bg-[#F7F9FC]"
          aria-label="Kembali"
        >
          <ArrowLeft className="w-5 h-5" />
        </button>

        <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar">
          {nativeAndroid && (
            <button
              type="button"
              disabled={nativeBusy}
              onClick={() => void handleNativeAndroidCapture()}
              title="Buka kamera bawaan Android"
              className="btn-press inline-flex items-center gap-1 rounded-xl border border-[#287FF5]/30 bg-[#EAF3FF] px-2.5 py-1.5 text-xs font-semibold text-[#287FF5] min-h-[38px] whitespace-nowrap"
            >
              <Camera className="w-3.5 h-3.5" />
              Native
            </button>
          )}

          {capabilities?.hasTorch && (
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

          {capabilities?.hasFocusMode && (
            <button
              type="button"
              onClick={() => void handleTapFocus()}
              aria-label="Fokus kamera"
              className="btn-press min-w-[40px] min-h-[40px] flex items-center justify-center rounded-xl text-[#172033] hover:bg-[#F7F9FC]"
            >
              <Crosshair className="w-4 h-4" />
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
            onClick={() => setFacingMode((m) => (m === 'environment' ? 'user' : 'environment'))}
            aria-label="Ganti kamera depan atau belakang"
            className="btn-press min-w-[40px] min-h-[40px] flex items-center justify-center rounded-xl text-[#172033] hover:bg-[#F7F9FC]"
          >
            <RefreshCw className="w-4 h-4" />
          </button>
        </div>
      </header>

      {/* Full-Screen Live Viewfinder */}
      <div className="relative flex-1 bg-[#0E1624] overflow-hidden flex items-center justify-center">
        {cameraError ? (
          <div className="max-w-md mx-4 rounded-3xl bg-white border border-[#E8EDF4] p-6 sm:p-7 text-center space-y-4 shadow-xl overflow-y-auto max-h-[82%]">
            <div className="w-12 h-12 mx-auto rounded-2xl bg-[#FDEFEF] text-[#EB6464] flex items-center justify-center">
              <AlertCircle className="w-6 h-6" />
            </div>
            <h2 className="font-display text-lg font-bold text-[#172033]">
              Kamera Live Tidak Tersedia
            </h2>
            <p className="text-sm text-[#7A8495] leading-relaxed">{cameraError}</p>
            <div className="pt-2 flex flex-col gap-2.5">
              {nativeAndroid && (
                <button
                  type="button"
                  disabled={nativeBusy}
                  onClick={() => void handleNativeAndroidCapture()}
                  className="btn-press inline-flex items-center justify-center gap-2 rounded-2xl bg-[#287FF5] hover:bg-[#1C6FE0] px-5 py-3 text-sm font-semibold text-white min-h-[48px]"
                >
                  <Camera className="w-4 h-4" />
                  {nativeBusy ? 'Membuka Kamera...' : 'Gunakan Kamera Native Android'}
                </button>
              )}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <button
                  type="button"
                  onClick={() => void handleOpenGallery()}
                  className={`btn-press inline-flex items-center justify-center gap-2 rounded-2xl px-4 py-3 text-sm font-semibold min-h-[46px] ${
                    nativeAndroid
                      ? 'border border-[#E8EDF4] bg-[#F7F9FC] text-[#172033] hover:bg-[#EAF3FF]'
                      : 'bg-[#287FF5] hover:bg-[#1C6FE0] text-white'
                  }`}
                >
                  <Upload className="w-4 h-4" />
                  Pilih dari Galeri
                </button>
                <button
                  type="button"
                  onClick={() => void initCamera(facingMode, resolution)}
                  className="btn-press inline-flex items-center justify-center gap-2 rounded-2xl border border-[#E8EDF4] bg-white hover:bg-[#F7F9FC] px-4 py-3 text-sm font-medium text-[#172033] min-h-[46px]"
                >
                  <RefreshCw className="w-4 h-4 text-[#287FF5]" />
                  Coba Lagi
                </button>
              </div>
            </div>
          </div>
        ) : (
          <>
            <video
              ref={videoRef}
              playsInline
              muted
              autoPlay
              onClick={() => capabilities?.hasFocusMode && void handleTapFocus()}
              className="w-full h-full object-contain"
            />

            {shutterFlash && (
              <div className="pointer-events-none absolute inset-0 bg-white/80 transition-opacity" />
            )}

            {/* Blue Document Detection Overlay */}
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
                      r="1.2"
                      fill="#FFFFFF"
                      stroke={guidanceStatus === 'READY TO CAPTURE' ? '#38B87C' : '#287FF5'}
                      strokeWidth="0.45"
                    />
                  ))}
                </>
              )}
            </svg>

            {/* Clean White Floating Guidance Card */}
            <div className="absolute top-4 inset-x-4 flex flex-col items-center gap-2 pointer-events-none">
              <div className="rounded-2xl bg-white border border-[#E8EDF4] shadow-soft px-4 py-2 text-center max-w-sm">
                <p className={`font-mono text-[11px] font-bold tracking-wide ${guidanceColor}`}>
                  {initializing ? 'MENYALAKAN KAMERA...' : guidanceStatus}
                </p>
                <p className="text-xs text-[#172033] mt-0.5">
                  {initializing
                    ? 'Meminta akses kamera & menyiapkan pratinjau langsung...'
                    : alignmentMessage}
                </p>
                {stabilityProgress > 0 && !initializing && (
                  <div className="mt-1.5 h-1.5 w-full bg-[#EAF3FF] rounded-full overflow-hidden">
                    <div
                      className="h-full bg-[#287FF5] transition-all duration-200"
                      style={{ width: `${stabilityProgress}%` }}
                    />
                  </div>
                )}
              </div>

              {/* Non-blocking escape hatch if camera takes > 2.4s to initialize */}
              {initializing && slowInit && (
                <div className="pointer-events-auto flex flex-wrap items-center justify-center gap-2 rounded-2xl bg-white border border-[#E8EDF4] px-3 py-2 shadow-lg">
                  {nativeAndroid && (
                    <button
                      type="button"
                      onClick={() => void handleNativeAndroidCapture()}
                      className="btn-press inline-flex items-center gap-1.5 rounded-xl bg-[#287FF5] px-3 py-2 text-xs font-semibold text-white min-h-[38px]"
                    >
                      <Camera className="w-3.5 h-3.5" />
                      Kamera Native
                    </button>
                  )}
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

            {/* Hardware Zoom Control */}
            {capabilities?.hasZoom && !initializing && (
              <div className="absolute bottom-4 left-1/2 -translate-x-1/2 flex items-center gap-3 rounded-2xl bg-white border border-[#E8EDF4] px-4 py-2 shadow-soft">
                <ZoomIn className="w-4 h-4 text-[#287FF5] shrink-0" />
                <input
                  type="range"
                  min={capabilities.zoomMin}
                  max={capabilities.zoomMax}
                  step={capabilities.zoomStep}
                  value={zoom}
                  onChange={(e) => void handleZoomChange(Number(e.target.value))}
                  aria-label="Zoom kamera"
                  className="w-32 accent-[#287FF5]"
                />
                <span className="font-mono text-xs tabular-nums font-semibold text-[#172033] w-9 text-right">
                  {zoom.toFixed(1)}×
                </span>
              </div>
            )}
          </>
        )}
      </div>

      {/* Multi-Page / Batch Captured Strip */}
      {capturedPages.length > 0 && (
        <div className="shrink-0 bg-[#F7F9FC] border-t border-[#E8EDF4] px-4 py-2.5 flex items-center gap-2.5 overflow-x-auto no-scrollbar">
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
          if (mode === 'batch') setAutoCapture(true);
        }}
        capturedCount={capturedPages.length}
        lastThumbnail={capturedPages[capturedPages.length - 1]?.originalImage}
        capturing={capturing || nativeBusy}
        cameraReady={!cameraError && !initializing}
        onShutter={handleCapture}
        onOpenGallery={() => void handleOpenGallery()}
        onFinishSession={handleFinishSession}
      />
    </div>
  );
};
