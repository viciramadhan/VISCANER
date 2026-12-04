import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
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
  captureVideoFrame,
  formatCameraErrorMessage,
  processUploadedImageFile,
  RESOLUTION_PRESETS,
  setCameraTorch,
  setCameraZoom,
  startCameraStream,
  stopCameraStream,
  triggerCameraFocus,
  type CameraCapabilitiesInfo,
} from '../services/cameraService';
import { generateId } from '../services/dbService';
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
  const [capturing, setCapturing] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [shutterFlash, setShutterFlash] = useState(false);

  const initCamera = useCallback(
    async (mode: 'environment' | 'user', resPreset: CaptureResolutionPreset) => {
      const requestId = ++initRequestIdRef.current;
      setInitializing(true);
      setCameraError(null);
      setTorchOn(false);

      stopCameraStream(streamRef.current);
      streamRef.current = null;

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
          videoRef.current.srcObject = stream;
          await videoRef.current.play();
        }
      } catch (err) {
        if (mountedRef.current && requestId === initRequestIdRef.current) {
          setCameraError(formatCameraErrorMessage(err));
        }
      } finally {
        if (mountedRef.current && requestId === initRequestIdRef.current) {
          setInitializing(false);
        }
      }
    },
    []
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      initRequestIdRef.current += 1;
      stopCameraStream(streamRef.current);
      streamRef.current = null;
    };
  }, []);

  useEffect(() => {
    void loadOpenCV();
    void initCamera(facingMode, resolution);
    return () => {
      initRequestIdRef.current += 1;
      stopCameraStream(streamRef.current);
      streamRef.current = null;
    };
  }, [facingMode, initCamera, resolution]);

  const handleCapture = useCallback(() => {
    const video = videoRef.current;
    if (!video || video.readyState < 2 || capturing) return;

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

      if (captureMode === 'single') {
        stopCameraStream(streamRef.current);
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
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gagal mengambil gambar kamera.', 'error');
    } finally {
      setCapturing(false);
    }
  }, [captureMode, capturing, detectedCorners, onCompleteCapture, onToast, resolution]);

  // Live document edge detection + real guidance loop
  useEffect(() => {
    if (initializing || cameraError) return;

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
  }, [autoCapture, cameraError, captureMode, handleCapture, initializing]);

  const handleToggleTorch = async () => {
    const next = !torchOn;
    const ok = await setCameraTorch(streamRef.current, next);
    if (ok) {
      setTorchOn(next);
    } else {
      onToast('Perangkat ini tidak mendukung kontrol flash melalui browser.', 'info');
    }
  };

  const handleTapFocus = async () => {
    const ok = await triggerCameraFocus(streamRef.current);
    if (ok) onToast('Fokus kamera diperbarui.', 'info');
  };

  const handleZoomChange = async (nextZoom: number) => {
    setZoom(nextZoom);
    await setCameraZoom(streamRef.current, nextZoom);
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
      stopCameraStream(streamRef.current);
      onCompleteCapture([...capturedPages, ...uploaded]);
    }
  };

  const handleFinishSession = () => {
    if (capturedPages.length === 0) return;
    stopCameraStream(streamRef.current);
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
        accept="image/jpeg,image/jpg,image/png,image/webp"
        multiple
        onChange={(e) => void handleGalleryUpload(e)}
        className="hidden"
      />

      {/* Minimalist White Top Camera Navigation Bar (matches visual reference right phones) */}
      <header className="shrink-0 bg-white/95 backdrop-blur-md border-b border-[#E8EDF4] px-3 sm:px-4 h-[56px] flex items-center justify-between gap-2 pt-safe z-20 text-[#172033]">
        <button
          type="button"
          onClick={() => {
            stopCameraStream(streamRef.current);
            onCancel();
          }}
          className="btn-press min-w-[42px] min-h-[42px] flex items-center justify-center rounded-xl text-[#172033] hover:bg-[#F7F9FC]"
          aria-label="Kembali"
        >
          <ArrowLeft className="w-5 h-5" />
        </button>

        <div className="flex items-center gap-1.5">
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
            className="btn-press rounded-xl border border-[#E8EDF4] bg-[#F7F9FC] hover:border-[#287FF5] px-2.5 py-1.5 font-mono text-[11px] font-bold text-[#172033] min-h-[36px] uppercase"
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
            className={`btn-press inline-flex items-center gap-1 rounded-xl px-2.5 py-1.5 text-xs font-semibold min-h-[36px] transition-colors whitespace-nowrap ${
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
          <div className="max-w-md mx-4 rounded-3xl bg-white border border-[#E8EDF4] p-7 text-center space-y-4 shadow-xl">
            <div className="w-12 h-12 mx-auto rounded-2xl bg-[#FDEFEF] text-[#EB6464] flex items-center justify-center">
              <AlertCircle className="w-6 h-6" />
            </div>
            <h2 className="font-display text-lg font-bold text-[#172033]">
              Kamera Tidak Tersedia
            </h2>
            <p className="text-sm text-[#7A8495] leading-relaxed">{cameraError}</p>
            <div className="pt-2 flex flex-col sm:flex-row items-stretch sm:items-center justify-center gap-2.5">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="btn-press inline-flex items-center justify-center gap-2 rounded-2xl bg-[#287FF5] hover:bg-[#1C6FE0] px-5 py-3 text-sm font-semibold text-white min-h-[46px]"
              >
                <Upload className="w-4 h-4" />
                Unggah Gambar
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

            {/* Clean White Floating Guidance Pill-Free Card */}
            <div className="pointer-events-none absolute top-4 inset-x-4 flex justify-center">
              <div className="rounded-2xl bg-white/92 backdrop-blur-md border border-[#E8EDF4] shadow-soft px-4 py-2 text-center max-w-sm">
                <p className={`font-mono text-[11px] font-bold tracking-wide ${guidanceColor}`}>
                  {initializing ? 'MENYALAKAN KAMERA...' : guidanceStatus}
                </p>
                <p className="text-xs text-[#172033] mt-0.5">{alignmentMessage}</p>
                {stabilityProgress > 0 && (
                  <div className="mt-1.5 h-1.5 w-full bg-[#EAF3FF] rounded-full overflow-hidden">
                    <div
                      className="h-full bg-[#287FF5] transition-all duration-200"
                      style={{ width: `${stabilityProgress}%` }}
                    />
                  </div>
                )}
              </div>
            </div>

            {/* Hardware Zoom Control */}
            {capabilities?.hasZoom && (
              <div className="absolute bottom-4 left-1/2 -translate-x-1/2 flex items-center gap-3 rounded-2xl bg-white/92 backdrop-blur-md border border-[#E8EDF4] px-4 py-2 shadow-soft">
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
                className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-[#EB6464] text-white flex items-center justify-center shadow-xs"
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
        capturing={capturing}
        cameraReady={!cameraError && !initializing}
        onShutter={handleCapture}
        onOpenGallery={() => fileInputRef.current?.click()}
        onFinishSession={handleFinishSession}
      />
    </div>
  );
};
