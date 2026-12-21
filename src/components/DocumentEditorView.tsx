import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  Columns2,
  Copy,
  Crop,
  FlipHorizontal2,
  Loader2,
  PenTool,
  Plus,
  Redo2,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Scan,
  ScanText,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Undo2,
  Wand2,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  assessImageQuality,
  createThumbnailDataUrl,
  loadImageElement,
} from '../services/cameraService';
import { generateDefaultDocName, generateId } from '../services/dbService';
import { detectPageOrientationFromCanvas } from '../services/documentGeometryService';
import {
  runHybridDocumentScan,
  type HybridProgressUpdate,
} from '../services/hybridScanOrchestrator';
import { renderProcessedDocument } from '../services/imageProcessor';
import { isOcrCancelledError, ocrService } from '../services/ocrService';
import {
  detectDocumentCorners,
  validateQuadCorners,
  warpPerspectiveDocument,
} from '../services/visionService';
import {
  createDefaultPageSettings,
  DEFAULT_ADJUSTMENTS,
  detectPaperSize,
  FULL_FRAME_CORNERS,
  type CornerPoints,
  type DocumentPage,
  type DraftCapturePage,
  type FilterMode,
  type GeometryReconstructionReport,
  type HybridScanResult,
  type ImageQualityReport,
  type OcrEnginePreference,
  type PageEditSettings,
  type PageOcrResult,
  type PlacedSignature,
  type SmartEnhancePreset,
} from '../types/document';
import { SignaturePadModal } from './SignaturePadModal';
import { CropCanvas, FilterSelector } from './ui/EditorAndCameraParts';

interface DocumentEditorViewProps {
  draftPages: DraftCapturePage[];
  defaultFilter: FilterMode;
  fileNamePrefix?: string;
  initialDocName?: string;
  isUpdatingSinglePage?: boolean;
  onCancel: () => void;
  onSavePages: (pages: DocumentPage[], docName: string) => Promise<void>;
  onToast: (message: string, tone?: 'info' | 'success' | 'error') => void;
}

type CornerKey = keyof CornerPoints;
type EditorToolTab = 'crop' | 'rotate' | 'filters' | 'adjust' | 'enhance' | 'sign' | 'ocr';

function cloneSettings(s: PageEditSettings): PageEditSettings {
  return {
    ...s,
    corners: {
      topLeft: { ...s.corners.topLeft },
      topRight: { ...s.corners.topRight },
      bottomRight: { ...s.corners.bottomRight },
      bottomLeft: { ...s.corners.bottomLeft },
    },
    adjustments: { ...s.adjustments },
    adaptiveParams: s.adaptiveParams ? { ...s.adaptiveParams } : undefined,
    signatures: s.signatures ? s.signatures.map((sig) => ({ ...sig })) : undefined,
    dewarp: s.dewarp ? { ...s.dewarp } : undefined,
    smartCrop: s.smartCrop
      ? {
          ...s.smartCrop,
          manualInsets: s.smartCrop.manualInsets ? { ...s.smartCrop.manualInsets } : undefined,
        }
      : undefined,
  };
}

export const DocumentEditorView: React.FC<DocumentEditorViewProps> = ({
  draftPages,
  defaultFilter,
  fileNamePrefix,
  initialDocName,
  isUpdatingSinglePage = false,
  onCancel,
  onSavePages,
  onToast,
}) => {
  const [docName, setDocName] = useState(
    () => initialDocName || generateDefaultDocName(fileNamePrefix)
  );
  const [activeIndex, setActiveIndex] = useState(0);
  const [editorTab, setEditorTab] = useState<EditorToolTab>(() =>
    draftPages[0]?.perspectiveAlreadyCorrected ? 'filters' : 'crop'
  );
  const [settingsList, setSettingsList] = useState<PageEditSettings[]>(() =>
    draftPages.map((p) => {
      const base = createDefaultPageSettings(
        p.settings?.filter ?? defaultFilter,
        p.settings?.corners,
        Boolean(p.settings?.applyPerspective)
      );
      return {
        ...base,
        ...p.settings,
        adjustments: {
          ...DEFAULT_ADJUSTMENTS,
          ...(p.settings?.adjustments ?? {}),
        },
      };
    })
  );

  // Per-page Undo / Redo stacks
  const [undoStacks, setUndoStacks] = useState<Record<number, PageEditSettings[]>>({});
  const [redoStacks, setRedoStacks] = useState<Record<number, PageEditSettings[]>>({});
  const dragSnapshotRef = useRef<PageEditSettings | null>(null);

  // Zoom & Pan in Crop workspace
  const [zoomScale, setZoomScale] = useState(1);
  const [panOffset, setPanOffset] = useState({ x: 0, y: 0 });
  const [isPanning, setIsPanning] = useState(false);
  const panStartRef = useRef({ x: 0, y: 0, origX: 0, origY: 0 });

  // Preview, Before/After Comparison, Detection & Image Quality Control state
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [beforePreviewUrl, setBeforePreviewUrl] = useState<string | null>(null);
  const [compareMode, setCompareMode] = useState<'processed' | 'split' | 'original'>('processed');
  const [compareSplitPct, setCompareSplitPct] = useState(50);
  const [reprocessTick, setReprocessTick] = useState(0);
  const [renderingPreview, setRenderingPreview] = useState(false);
  const [detecting, setDetecting] = useState(false);
  const [detectionNote, setDetectionNote] = useState<string>('');
  const [qualityReports, setQualityReports] = useState<Record<string, ImageQualityReport>>({});
  const [geometryReports, setGeometryReports] = useState<
    Record<string, GeometryReconstructionReport>
  >({});
  const [deskewing, setDeskewing] = useState(false);
  const [hybridResults, setHybridResults] = useState<Record<string, HybridScanResult>>({});
  const [hybridRunning, setHybridRunning] = useState(false);
  const [hybridProgress, setHybridProgress] = useState<HybridProgressUpdate | null>(null);
  const [activeSmartPreset, setActiveSmartPreset] = useState<SmartEnhancePreset | null>(null);
  const [saving, setSaving] = useState(false);
  const [draggingCorner, setDraggingCorner] = useState<CornerKey | null>(null);

  // Digital signature (TTD) overlay state
  const [signatureModalOpen, setSignatureModalOpen] = useState(false);
  const [selectedSigId, setSelectedSigId] = useState<string | null>(null);
  const [draggingSigId, setDraggingSigId] = useState<string | null>(null);
  const signStageRef = useRef<HTMLDivElement | null>(null);
  const sigDragStartRef = useRef<{
    sigId: string;
    startClientX: number;
    startClientY: number;
    origX: number;
    origY: number;
  } | null>(null);

  const cropStageRef = useRef<HTMLDivElement | null>(null);
  const detectedOnceRef = useRef<Set<string>>(new Set());

  // WP-03 Hybrid OCR inside Editor (non-destructive; never mutates originalImage or processedImage)
  const [pageOcrResults, setPageOcrResults] = useState<Record<string, PageOcrResult>>({});
  const [editorOcrEngine, setEditorOcrEngine] = useState<OcrEnginePreference>('auto');
  const [editorOcrLoading, setEditorOcrLoading] = useState(false);
  const [editorOcrStage, setEditorOcrStage] = useState('');
  const [editorGeminiConsentOpen, setEditorGeminiConsentOpen] = useState(false);
  const editorOcrAbortRef = useRef<AbortController | null>(null);
  const localMlKitAvailable = ocrService.isLocalMlKitAvailable();

  useEffect(() => {
    return () => {
      if (editorOcrAbortRef.current) {
        editorOcrAbortRef.current.abort();
        editorOcrAbortRef.current = null;
        void ocrService.cancelActiveLocalOcr();
      }
    };
  }, []);

  const currentDraft = draftPages[activeIndex];
  const currentSettings = settingsList[activeIndex];
  const currentQuality = currentDraft ? qualityReports[currentDraft.id] : undefined;
  const currentGeometry = currentDraft ? geometryReports[currentDraft.id] : undefined;
  const currentHybrid = currentDraft ? hybridResults[currentDraft.id] : undefined;
  const currentPageOcr = currentDraft ? pageOcrResults[currentDraft.id] : undefined;
  const quadValidation = currentSettings
    ? validateQuadCorners(currentSettings.corners)
    : { valid: true };

  useEffect(() => {
    setZoomScale(1);
    setPanOffset({ x: 0, y: 0 });
  }, [activeIndex, editorTab]);

  const pushHistorySnapshot = useCallback(
    (snapshot: PageEditSettings) => {
      setUndoStacks((prev) => ({
        ...prev,
        [activeIndex]: [...(prev[activeIndex] ?? []).slice(-19), cloneSettings(snapshot)],
      }));
      setRedoStacks((prev) => ({ ...prev, [activeIndex]: [] }));
    },
    [activeIndex]
  );

  const updateCurrentSettings = useCallback(
    (updater: (prev: PageEditSettings) => PageEditSettings, recordHistory = true) => {
      setSettingsList((list) =>
        list.map((item, idx) => {
          if (idx !== activeIndex) return item;
          if (recordHistory) {
            pushHistorySnapshot(item);
          }
          return updater(item);
        })
      );
    },
    [activeIndex, pushHistorySnapshot]
  );

  const handleUndo = () => {
    const stack = undoStacks[activeIndex] ?? [];
    if (stack.length === 0 || !currentSettings) return;
    const previous = stack[stack.length - 1];
    setUndoStacks((prev) => ({ ...prev, [activeIndex]: stack.slice(0, -1) }));
    setRedoStacks((prev) => ({
      ...prev,
      [activeIndex]: [...(prev[activeIndex] ?? []), cloneSettings(currentSettings)],
    }));
    setSettingsList((list) => list.map((item, idx) => (idx === activeIndex ? previous : item)));
  };

  const handleRedo = () => {
    const stack = redoStacks[activeIndex] ?? [];
    if (stack.length === 0 || !currentSettings) return;
    const next = stack[stack.length - 1];
    setRedoStacks((prev) => ({ ...prev, [activeIndex]: stack.slice(0, -1) }));
    setUndoStacks((prev) => ({
      ...prev,
      [activeIndex]: [...(prev[activeIndex] ?? []), cloneSettings(currentSettings)],
    }));
    setSettingsList((list) => list.map((item, idx) => (idx === activeIndex ? next : item)));
  };

  // Run image quality assessment once per page
  useEffect(() => {
    if (!currentDraft || qualityReports[currentDraft.id]) return;
    let cancelled = false;
    void assessImageQuality(currentDraft.originalImage)
      .then((report) => {
        if (!cancelled) {
          setQualityReports((prev) => ({ ...prev, [currentDraft.id]: report }));
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [currentDraft, qualityReports]);

  const runAutoCornerDetection = useCallback(
    async (pageIdx: number, silent = false) => {
      const draft = draftPages[pageIdx];
      if (!draft) return;

      setDetecting(true);
      try {
        const img = await loadImageElement(draft.originalImage);
        const result = detectDocumentCorners(img);

        if (result.detected && result.corners) {
          setSettingsList((list) =>
            list.map((item, idx) =>
              idx === pageIdx
                ? { ...item, corners: result.corners!, applyPerspective: true }
                : item
            )
          );
          setDetectionNote('Sudut kertas terdeteksi otomatis. Geser titik biru jika perlu.');
          if (!silent) onToast('Sudut kertas berhasil dideteksi.', 'success');
        } else {
          setDetectionNote('Batas kertas belum terlihat jelas — geser 4 titik biru secara manual.');
          if (!silent) onToast('Geser 4 titik sudut secara manual untuk presisi terbaik.', 'info');
        }
      } catch {
        setDetectionNote('Deteksi otomatis dilewati — gunakan crop manual.');
      } finally {
        setDetecting(false);
      }
    },
    [draftPages, onToast]
  );

  useEffect(() => {
    if (!currentDraft) return;
    if (detectedOnceRef.current.has(currentDraft.id)) return;
    detectedOnceRef.current.add(currentDraft.id);
    if (currentDraft.perspectiveAlreadyCorrected) {
      setDetectionNote(
        'Tepi & perspektif diluruskan oleh ML Kit Document Scanner. Geser titik sudut jika ingin crop manual.'
      );
      return;
    }
    if (!currentDraft.settings?.corners) {
      void runAutoCornerDetection(activeIndex, true);
    }
  }, [activeIndex, currentDraft, runAutoCornerDetection]);

  // Debounced preview rendering when not on Crop tab (also builds aligned Original baseline for Before/After comparison)
  useEffect(() => {
    if (!currentDraft || !currentSettings || editorTab === 'crop') return;
    let cancelled = false;
    setRenderingPreview(true);

    const timer = window.setTimeout(async () => {
      try {
        const baseSafeSettings =
          currentSettings.applyPerspective && !validateQuadCorners(currentSettings.corners).valid
            ? { ...currentSettings, applyPerspective: false }
            : currentSettings;
        // On the 'sign' tab, render the base document without baked signatures so interactive
        // HTML overlays do not double-render on top of baked pixels.
        const safeSettings =
          editorTab === 'sign' ? { ...baseSafeSettings, signatures: [] } : baseSafeSettings;
        const rendered = await renderProcessedDocument(
          currentDraft.originalImage,
          safeSettings,
          { maxSide: 1200, quality: 0.86 }
        );
        if (!cancelled) {
          setPreviewUrl(rendered.dataUrl);
          if (rendered.geometryReport) {
            setGeometryReports((prev) => ({
              ...prev,
              [currentDraft.id]: rendered.geometryReport!,
            }));
          }
        }

        if (compareMode !== 'processed') {
          const baseline = await renderProcessedDocument(
            currentDraft.originalImage,
            {
              ...safeSettings,
              filter: 'original',
              adjustments: { ...DEFAULT_ADJUSTMENTS },
              adaptiveParams: undefined,
              dewarp: undefined,
              smartCrop: undefined,
            },
            { maxSide: 1200, quality: 0.84 }
          );
          if (!cancelled) setBeforePreviewUrl(baseline.dataUrl);
        }
      } catch (err) {
        if (!cancelled) {
          onToast(
            err instanceof Error ? err.message : 'Gagal memproses pratinjau dokumen.',
            'error'
          );
        }
      } finally {
        if (!cancelled) setRenderingPreview(false);
      }
    }, 85);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [currentDraft, currentSettings, editorTab, compareMode, reprocessTick, onToast]);

  const updateCornerFromPointer = useCallback(
    (clientX: number, clientY: number, key: CornerKey) => {
      const box = cropStageRef.current?.getBoundingClientRect();
      if (!box || box.width === 0 || box.height === 0) return;

      const x = Math.max(0, Math.min(1, (clientX - box.left) / box.width));
      const y = Math.max(0, Math.min(1, (clientY - box.top) / box.height));

      updateCurrentSettings(
        (prev) => ({
          ...prev,
          applyPerspective: true,
          corners: { ...prev.corners, [key]: { x, y } },
        }),
        false
      );
    },
    [updateCurrentSettings]
  );

  const handlePointerDownCorner = (key: CornerKey) => (e: React.PointerEvent) => {
    e.stopPropagation();
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore if pointer capture is unsupported in test/browser environment
    }
    if (currentSettings) {
      dragSnapshotRef.current = cloneSettings(currentSettings);
    }
    setDraggingCorner(key);
    updateCornerFromPointer(e.clientX, e.clientY, key);
  };

  const handleTouchStartCorner = (key: CornerKey) => (e: React.TouchEvent) => {
    e.stopPropagation();
    const touch = e.touches[0];
    if (!touch) return;
    if (currentSettings && !dragSnapshotRef.current) {
      dragSnapshotRef.current = cloneSettings(currentSettings);
    }
    setDraggingCorner(key);
    updateCornerFromPointer(touch.clientX, touch.clientY, key);
  };

  const finishCornerDrag = useCallback(() => {
    if (draggingCorner && dragSnapshotRef.current) {
      pushHistorySnapshot(dragSnapshotRef.current);
      dragSnapshotRef.current = null;
    }
    setDraggingCorner(null);
    setIsPanning(false);
  }, [draggingCorner, pushHistorySnapshot]);

  // Global window pointer + non-passive touch tracking during active corner drag
  // prevents Android WebView scroll/gesture cancellation when fingers move fast outside handles.
  useEffect(() => {
    if (!draggingCorner) return;

    const onWinPointerMove = (ev: PointerEvent) => {
      ev.preventDefault();
      updateCornerFromPointer(ev.clientX, ev.clientY, draggingCorner);
    };
    const onWinTouchMove = (ev: TouchEvent) => {
      const touch = ev.touches[0];
      if (!touch) return;
      ev.preventDefault();
      updateCornerFromPointer(touch.clientX, touch.clientY, draggingCorner);
    };
    const onWinEnd = () => {
      finishCornerDrag();
    };

    window.addEventListener('pointermove', onWinPointerMove, { passive: false });
    window.addEventListener('pointerup', onWinEnd);
    window.addEventListener('pointercancel', onWinEnd);
    window.addEventListener('touchmove', onWinTouchMove, { passive: false });
    window.addEventListener('touchend', onWinEnd);
    window.addEventListener('touchcancel', onWinEnd);

    return () => {
      window.removeEventListener('pointermove', onWinPointerMove);
      window.removeEventListener('pointerup', onWinEnd);
      window.removeEventListener('pointercancel', onWinEnd);
      window.removeEventListener('touchmove', onWinTouchMove);
      window.removeEventListener('touchend', onWinEnd);
      window.removeEventListener('touchcancel', onWinEnd);
    };
  }, [draggingCorner, finishCornerDrag, updateCornerFromPointer]);

  const handleStagePointerMove = (e: React.PointerEvent) => {
    if (draggingCorner) {
      e.preventDefault();
      updateCornerFromPointer(e.clientX, e.clientY, draggingCorner);
      return;
    }
    if (isPanning && zoomScale > 1) {
      setPanOffset({
        x: panStartRef.current.origX + (e.clientX - panStartRef.current.x),
        y: panStartRef.current.origY + (e.clientY - panStartRef.current.y),
      });
    }
  };

  const handleStagePointerUp = () => {
    finishCornerDrag();
  };

  const handlePanStart = (e: React.PointerEvent) => {
    if (zoomScale <= 1 || draggingCorner) return;
    setIsPanning(true);
    panStartRef.current = {
      x: e.clientX,
      y: e.clientY,
      origX: panOffset.x,
      origY: panOffset.y,
    };
  };

  const handleAutoDeskewOrientation = async () => {
    if (!currentDraft || !currentSettings || deskewing) return;
    setDeskewing(true);
    try {
      const img = await loadImageElement(currentDraft.originalImage);
      const scale = Math.min(1, 720 / Math.max(img.naturalWidth, img.naturalHeight));
      const baseCanvas = document.createElement('canvas');
      baseCanvas.width = Math.max(32, Math.round(img.naturalWidth * scale));
      baseCanvas.height = Math.max(32, Math.round(img.naturalHeight * scale));
      const ctx = baseCanvas.getContext('2d');
      if (!ctx) return;
      ctx.drawImage(img, 0, 0, baseCanvas.width, baseCanvas.height);

      let targetCanvas = baseCanvas;
      try {
        if (currentSettings.applyPerspective && validateQuadCorners(currentSettings.corners).valid) {
          targetCanvas = warpPerspectiveDocument(baseCanvas, currentSettings.corners, 720);
        }
        const est = detectPageOrientationFromCanvas(targetCanvas);
        if (est.suggestedRotation90 !== 0) {
          updateCurrentSettings((prev) => ({
            ...prev,
            rotation: (prev.rotation + est.suggestedRotation90) % 360,
          }));
          onToast('Orientasi teks vertikal terdeteksi — halaman diputar 90° otomatis.', 'success');
        } else if (Math.abs(est.fineSkewDeg) >= 0.4) {
          const clampedSkew = Math.max(-15, Math.min(15, Number(est.fineSkewDeg.toFixed(1))));
          updateCurrentSettings((prev) => ({
            ...prev,
            fineRotation: clampedSkew,
          }));
          onToast(
            `Kemiringan diluruskan otomatis (${clampedSkew > 0 ? '+' : ''}${clampedSkew}°).`,
            'success'
          );
        } else {
          onToast(est.reason || 'Halaman sudah lurus.', 'info');
        }
      } finally {
        if (targetCanvas !== baseCanvas) {
          targetCanvas.width = 0;
          targetCanvas.height = 0;
        }
        baseCanvas.width = 0;
        baseCanvas.height = 0;
      }
    } catch {
      onToast('Gagal menganalisis kemiringan halaman.', 'error');
    } finally {
      setDeskewing(false);
    }
  };

  const handleResetActiveTool = () => {
    if (editorTab === 'crop') {
      updateCurrentSettings((prev) => ({
        ...prev,
        corners: { ...FULL_FRAME_CORNERS },
        applyPerspective: false,
        dewarp: undefined,
        smartCrop: undefined,
      }));
      setZoomScale(1);
      setPanOffset({ x: 0, y: 0 });
      setDetectionNote('Crop, dewarping, dan smart crop direset ke batas penuh original.');
    } else if (editorTab === 'rotate') {
      updateCurrentSettings((prev) => ({
        ...prev,
        rotation: 0,
        fineRotation: 0,
        flipHorizontal: false,
      }));
    } else if (editorTab === 'filters') {
      updateCurrentSettings((prev) => ({
        ...prev,
        filter: 'original',
        adaptiveParams: undefined,
      }));
    } else if (editorTab === 'sign') {
      updateCurrentSettings((prev) => ({
        ...prev,
        signatures: [],
      }));
      setSelectedSigId(null);
    } else {
      updateCurrentSettings((prev) => ({
        ...prev,
        filter: defaultFilter,
        adjustments: { ...DEFAULT_ADJUSTMENTS },
        adaptiveParams: undefined,
      }));
      if (currentDraft) {
        setHybridResults((prev) => {
          const next = { ...prev };
          delete next[currentDraft.id];
          return next;
        });
      }
      setActiveSmartPreset(null);
    }
    onToast('Pengaturan alat direset.', 'info');
  };

  // Interactive signature drag/update handlers
  const handleAddSignatureOverlay = useCallback(
    (signatureDataUrl: string) => {
      const newSig: PlacedSignature = {
        id: generateId('sig'),
        signatureDataUrl,
        x: 0.72,
        y: 0.8,
        width: 0.28,
        rotation: 0,
        opacity: 1,
      };
      updateCurrentSettings((prev) => ({
        ...prev,
        signatures: [...(prev.signatures ?? []), newSig],
      }));
      setSelectedSigId(newSig.id);
      onToast('TTD ditambahkan — geser langsung di atas dokumen untuk mengatur posisi.', 'success');
    },
    [onToast, updateCurrentSettings]
  );

  const handleUpdateSignature = useCallback(
    (sigId: string, patch: Partial<PlacedSignature>, recordHistory = false) => {
      updateCurrentSettings(
        (prev) => ({
          ...prev,
          signatures: (prev.signatures ?? []).map((s) =>
            s.id === sigId ? { ...s, ...patch } : s
          ),
        }),
        recordHistory
      );
    },
    [updateCurrentSettings]
  );

  const handleRemoveSignature = useCallback(
    (sigId: string) => {
      updateCurrentSettings((prev) => ({
        ...prev,
        signatures: (prev.signatures ?? []).filter((s) => s.id !== sigId),
      }));
      setSelectedSigId((curr) => (curr === sigId ? null : curr));
    },
    [updateCurrentSettings]
  );

  const handleSigPointerDown = (sig: PlacedSignature) => (e: React.PointerEvent) => {
    e.stopPropagation();
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore unsupported capture
    }
    if (currentSettings) {
      dragSnapshotRef.current = cloneSettings(currentSettings);
    }
    setSelectedSigId(sig.id);
    setDraggingSigId(sig.id);
    sigDragStartRef.current = {
      sigId: sig.id,
      startClientX: e.clientX,
      startClientY: e.clientY,
      origX: sig.x,
      origY: sig.y,
    };
  };

  useEffect(() => {
    if (!draggingSigId) return;
    const onMove = (ev: PointerEvent) => {
      const start = sigDragStartRef.current;
      const box = signStageRef.current?.getBoundingClientRect();
      if (!start || !box || box.width === 0 || box.height === 0) return;
      ev.preventDefault();
      const dx = (ev.clientX - start.startClientX) / box.width;
      const dy = (ev.clientY - start.startClientY) / box.height;
      const nextX = Math.max(0.06, Math.min(0.94, start.origX + dx));
      const nextY = Math.max(0.06, Math.min(0.94, start.origY + dy));
      handleUpdateSignature(start.sigId, { x: nextX, y: nextY }, false);
    };
    const onUp = () => {
      if (dragSnapshotRef.current) {
        pushHistorySnapshot(dragSnapshotRef.current);
        dragSnapshotRef.current = null;
      }
      sigDragStartRef.current = null;
      setDraggingSigId(null);
    };
    window.addEventListener('pointermove', onMove, { passive: false });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, [draggingSigId, handleUpdateSignature, pushHistorySnapshot]);

  const handleRunSmartEnhance = useCallback(
    async (preset: SmartEnhancePreset) => {
      if (!currentDraft || !currentSettings || hybridRunning) return;
      const safeSettings =
        currentSettings.applyPerspective && !validateQuadCorners(currentSettings.corners).valid
          ? { ...currentSettings, applyPerspective: false }
          : currentSettings;

      setHybridRunning(true);
      setActiveSmartPreset(preset);
      setHybridProgress({
        stage: 'analyzing',
        label: 'Menganalisis kualitas dokumen...',
        progressPct: 10,
      });

      try {
        const result = await runHybridDocumentScan(currentDraft.originalImage, safeSettings, {
          preset,
          allowAi: true,
          workingMaxSide: 1150,
          onProgress: (update) => {
            setHybridProgress(update);
            if (update.previewDataUrl) {
              setPreviewUrl(update.previewDataUrl);
            }
          },
        });

        setHybridResults((prev) => ({ ...prev, [currentDraft.id]: result }));
        setPreviewUrl(result.winnerDataUrl);
        updateCurrentSettings((prev) => ({
          ...prev,
          filter: result.recommendedFilter,
          adjustments: { ...result.recommendedAdjustments },
          adaptiveParams: result.recommendedAdaptiveParams
            ? { ...result.recommendedAdaptiveParams }
            : undefined,
        }));

        const winner = result.candidates.find((c) => c.id === result.selectedCandidateId);
        onToast(
          `Restorasi selesai (${winner?.label ?? 'Optimal'} — Skor ${winner?.overallScore ?? 0}/100).`,
          'success'
        );
      } catch (err) {
        onToast(
          err instanceof Error ? err.message : 'Gagal menjalankan Hybrid AI Enhance.',
          'error'
        );
      } finally {
        setHybridRunning(false);
        setHybridProgress(null);
      }
    },
    [currentDraft, currentSettings, hybridRunning, onToast, updateCurrentSettings]
  );

  const handleSaveAll = async () => {
    for (let i = 0; i < settingsList.length; i++) {
      const cfg = settingsList[i];
      if (cfg.applyPerspective) {
        const check = validateQuadCorners(cfg.corners);
        if (!check.valid) {
          setActiveIndex(i);
          setEditorTab('crop');
          onToast(`Halaman ${i + 1}: ${check.reason}`, 'error');
          return;
        }
      }
    }

    setSaving(true);
    try {
      const processedPages: DocumentPage[] = [];
      const now = Date.now();

      for (let i = 0; i < draftPages.length; i++) {
        const draft = draftPages[i];
        const cfg = settingsList[i];
        const finalRender = await renderProcessedDocument(draft.originalImage, cfg, {
          maxSide: 2200,
          quality: 0.92,
        });
        const thumb = await createThumbnailDataUrl(finalRender.dataUrl, 480);

        processedPages.push({
          id: draft.id || generateId('page'),
          order: i,
          originalImage: draft.originalImage,
          processedImage: finalRender.dataUrl,
          thumbnailImage: thumb,
          width: finalRender.width,
          height: finalRender.height,
          settings: cfg,
          qualityReport: qualityReports[draft.id],
          ocr: pageOcrResults[draft.id],
          createdAt: now,
          updatedAt: now,
        });
      }

      await onSavePages(
        processedPages,
        docName.trim() || generateDefaultDocName(fileNamePrefix)
      );
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : 'Gagal menyimpan hasil pemrosesan dokumen.',
        'error'
      );
    } finally {
      setSaving(false);
    }
  };

  if (!currentDraft || !currentSettings) return null;

  const canUndo = (undoStacks[activeIndex]?.length ?? 0) > 0;
  const canRedo = (redoStacks[activeIndex]?.length ?? 0) > 0;

  return (
    <div className="min-h-[100dvh] lg:h-[100dvh] bg-[#F7F9FC] text-[#172033] flex flex-col">
      {/* Minimalist White Editor Header */}
      <header className="sticky top-0 z-30 bg-white border-b border-[#E8EDF4] px-3 sm:px-5 min-h-[60px] flex items-center justify-between gap-2 pt-safe">
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <button
            type="button"
            onClick={onCancel}
            className="btn-press min-w-[44px] min-h-[44px] flex items-center justify-center rounded-xl text-[#172033] hover:bg-[#F7F9FC] shrink-0"
            aria-label="Cancel"
          >
            <ArrowLeft className="w-5 h-5" />
          </button>

          {!isUpdatingSinglePage ? (
            <input
              type="text"
              value={docName}
              onChange={(e) => setDocName(e.target.value)}
              aria-label="Nama dokumen"
              className="w-full max-w-xs rounded-xl bg-[#F2F5FA] border border-transparent focus:bg-white focus:border-[#287FF5] px-3 py-2 text-sm font-semibold text-[#172033] focus:outline-none min-h-[40px]"
            />
          ) : (
            <span className="font-display text-sm sm:text-base font-bold text-[#172033] truncate">
              Edit Halaman
            </span>
          )}
          {(() => {
            const paperLabel =
              currentDraft.detectedPaperSize ||
              detectPaperSize(currentDraft.width, currentDraft.height);
            return paperLabel ? (
              <span
                title="Perkiraan ukuran kertas dari rasio sisi hasil crop"
                className="hidden md:inline-flex items-center rounded-lg bg-[#EAF3FF] px-2.5 py-1 text-[11px] font-semibold text-[#287FF5] whitespace-nowrap shrink-0"
              >
                {paperLabel}
              </span>
            ) : null;
          })()}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            disabled={!canUndo}
            onClick={handleUndo}
            aria-label="Undo"
            title="Undo"
            className="btn-press min-w-[38px] min-h-[38px] flex items-center justify-center rounded-xl text-[#172033] hover:bg-[#F7F9FC] disabled:opacity-30"
          >
            <Undo2 className="w-4 h-4" />
          </button>
          <button
            type="button"
            disabled={!canRedo}
            onClick={handleRedo}
            aria-label="Redo"
            title="Redo"
            className="btn-press min-w-[38px] min-h-[38px] flex items-center justify-center rounded-xl text-[#172033] hover:bg-[#F7F9FC] disabled:opacity-30"
          >
            <Redo2 className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={handleResetActiveTool}
            className="hidden sm:inline-flex items-center rounded-xl border border-[#E8EDF4] bg-white hover:bg-[#F7F9FC] px-3 py-2 text-xs font-medium text-[#7A8495] hover:text-[#172033] min-h-[38px]"
          >
            Reset
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={() => void handleSaveAll()}
            className="btn-press inline-flex items-center gap-1.5 rounded-xl bg-[#287FF5] hover:bg-[#1C6FE0] disabled:opacity-50 px-4 py-2 text-xs sm:text-sm font-semibold text-white min-h-[40px] whitespace-nowrap"
          >
            {saving ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                Menyimpan...
              </>
            ) : (
              <>
                <Check className="w-4 h-4" />
                Apply{draftPages.length > 1 ? ` (${draftPages.length})` : ''}
              </>
            )}
          </button>
        </div>
      </header>

      {/* Main White/Soft-Gray Document Workspace */}
      <div className="flex-1 flex flex-col lg:flex-row lg:overflow-hidden">
        {/* Central Large Document Preview Stage */}
        <div className="relative flex-1 bg-[#F7F9FC] px-3 py-3 sm:p-6 flex flex-col items-center justify-start lg:justify-center min-h-[300px] lg:overflow-hidden">
          {editorTab === 'crop' ? (
            <div className="w-full flex-1 flex flex-col items-center justify-start lg:justify-center gap-2.5">
              {/* Zoom & Auto-Detect Floating Controls */}
              <div className="flex flex-wrap items-center justify-center gap-1.5 rounded-2xl bg-white border border-[#E8EDF4] shadow-soft px-2.5 py-1.5 text-xs z-20">
                <button
                  type="button"
                  onClick={() => {
                    const next = Math.max(1, Number((zoomScale - 0.25).toFixed(2)));
                    setZoomScale(next);
                    if (next === 1) setPanOffset({ x: 0, y: 0 });
                  }}
                  aria-label="Perkecil"
                  className="p-1.5 rounded-lg text-[#172033] hover:bg-[#F7F9FC] min-w-[32px] min-h-[32px] flex items-center justify-center"
                >
                  <ZoomOut className="w-4 h-4" />
                </button>
                <span className="font-mono tabular-nums text-[#172033] w-11 text-center font-semibold">
                  {Math.round(zoomScale * 100)}%
                </span>
                <button
                  type="button"
                  onClick={() => setZoomScale((z) => Math.min(2.5, Number((z + 0.25).toFixed(2))))}
                  aria-label="Perbesar"
                  className="p-1.5 rounded-lg text-[#172033] hover:bg-[#F7F9FC] min-w-[32px] min-h-[32px] flex items-center justify-center"
                >
                  <ZoomIn className="w-4 h-4" />
                </button>
                <span className="w-px h-4 bg-[#E8EDF4] mx-0.5" aria-hidden="true" />
                <button
                  type="button"
                  disabled={detecting}
                  onClick={() => void runAutoCornerDetection(activeIndex, false)}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[#EAF3FF] hover:bg-[#dcebff] px-2.5 py-1.5 text-xs font-semibold text-[#287FF5] min-h-[32px]"
                >
                  <Scan className="w-3.5 h-3.5" />
                  {detecting ? 'Mendeteksi...' : 'Auto Detect'}
                </button>
              </div>

              <CropCanvas
                imageSrc={currentDraft.originalImage}
                corners={currentSettings.corners}
                zoom={zoomScale}
                pan={panOffset}
                quadValid={quadValidation.valid}
                draggingCorner={draggingCorner}
                containerRef={cropStageRef}
                onPointerDownCorner={handlePointerDownCorner}
                onTouchStartCorner={handleTouchStartCorner}
                onPointerMove={handleStagePointerMove}
                onPointerUp={handleStagePointerUp}
                onPanStart={handlePanStart}
              />

              {!quadValidation.valid ? (
                <p className="text-xs font-medium text-[#EB6464] flex items-center gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5" />
                  {quadValidation.reason}
                </p>
              ) : (
                detectionNote && <p className="text-xs text-[#7A8495]">{detectionNote}</p>
              )}
            </div>
          ) : (
            <div className="relative flex flex-col items-center justify-center w-full h-full gap-2.5">
              {/* Before / After Comparison & Reprocess Toolbar */}
              <div className="flex flex-wrap items-center justify-center gap-1.5 rounded-2xl bg-white border border-[#E8EDF4] shadow-soft px-2 py-1.5 text-xs z-20">
                <button
                  type="button"
                  onClick={() => setCompareMode('processed')}
                  className={`rounded-xl px-2.5 py-1.5 font-semibold min-h-[32px] transition-colors ${
                    compareMode === 'processed'
                      ? 'bg-[#287FF5] text-white'
                      : 'text-[#7A8495] hover:text-[#172033]'
                  }`}
                >
                  Hasil Scan
                </button>
                <button
                  type="button"
                  onClick={() => setCompareMode('split')}
                  className={`inline-flex items-center gap-1 rounded-xl px-2.5 py-1.5 font-semibold min-h-[32px] transition-colors ${
                    compareMode === 'split'
                      ? 'bg-[#287FF5] text-white'
                      : 'text-[#7A8495] hover:text-[#172033]'
                  }`}
                >
                  <Columns2 className="w-3.5 h-3.5" />
                  Bandingkan
                </button>
                <button
                  type="button"
                  onClick={() => setCompareMode('original')}
                  className={`rounded-xl px-2.5 py-1.5 font-semibold min-h-[32px] transition-colors ${
                    compareMode === 'original'
                      ? 'bg-[#287FF5] text-white'
                      : 'text-[#7A8495] hover:text-[#172033]'
                  }`}
                >
                  Original
                </button>
                <span className="w-px h-4 bg-[#E8EDF4] mx-0.5" aria-hidden="true" />
                <button
                  type="button"
                  disabled={renderingPreview}
                  onClick={() => {
                    setReprocessTick((t) => t + 1);
                    onToast('Memproses ulang gambar dokumen...', 'info');
                  }}
                  className="inline-flex items-center gap-1 rounded-xl bg-[#EAF3FF] hover:bg-[#dcebff] disabled:opacity-50 px-2.5 py-1.5 font-semibold text-[#287FF5] min-h-[32px]"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${renderingPreview ? 'animate-spin' : ''}`} />
                  Proses Ulang
                </button>
              </div>

              {compareMode === 'split' ? (
                <div className="w-full flex flex-col items-center gap-2">
                  <div className="relative inline-block max-w-full overflow-hidden rounded-2xl bg-white border border-[#E8EDF4] shadow-soft select-none">
                    <img
                      src={previewUrl || currentDraft.originalImage}
                      alt="Hasil pemrosesan dokumen"
                      referrerPolicy="no-referrer"
                      className="block max-w-full max-h-[52vh] sm:max-h-[58vh] object-contain"
                    />
                    <img
                      src={beforePreviewUrl || currentDraft.originalImage}
                      alt="Dokumen sebelum diproses"
                      referrerPolicy="no-referrer"
                      style={{ clipPath: `inset(0 ${100 - compareSplitPct}% 0 0)` }}
                      className="absolute inset-0 w-full h-full object-contain pointer-events-none"
                    />
                    <div
                      aria-hidden="true"
                      style={{ left: `${compareSplitPct}%` }}
                      className="absolute inset-y-0 w-0.5 bg-[#287FF5] shadow-md pointer-events-none"
                    >
                      <span className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-7 h-7 rounded-full bg-[#287FF5] text-white shadow-md flex items-center justify-center text-[10px] font-bold">
                        ↔
                      </span>
                    </div>
                    <span className="absolute top-2.5 left-2.5 rounded-lg bg-[#172033]/75 px-2 py-0.5 text-[10px] font-semibold text-white">
                      Original
                    </span>
                    <span className="absolute top-2.5 right-2.5 rounded-lg bg-[#287FF5]/90 px-2 py-0.5 text-[10px] font-semibold text-white">
                      Hasil Scan
                    </span>
                  </div>
                  <div className="w-full max-w-xs flex items-center gap-2 px-2">
                    <span className="text-[10px] font-semibold text-[#7A8495]">Before</span>
                    <input
                      type="range"
                      min={5}
                      max={95}
                      value={compareSplitPct}
                      onChange={(e) => setCompareSplitPct(Number(e.target.value))}
                      aria-label="Geser perbandingan sebelum dan sesudah"
                      className="flex-1 accent-[#287FF5]"
                    />
                    <span className="text-[10px] font-semibold text-[#287FF5]">After</span>
                  </div>
                </div>
              ) : (
                <div
                  ref={signStageRef}
                  className="relative inline-flex items-center justify-center select-none"
                >
                  <img
                    src={
                      compareMode === 'original'
                        ? beforePreviewUrl || currentDraft.originalImage
                        : previewUrl || currentDraft.originalImage
                    }
                    alt={compareMode === 'original' ? 'Pratinjau gambar asli' : 'Pratinjau hasil edit'}
                    referrerPolicy="no-referrer"
                    draggable={false}
                    className="max-w-full max-h-[54vh] sm:max-h-[60vh] object-contain rounded-2xl bg-white border border-[#E8EDF4] shadow-soft transition-opacity duration-150"
                  />
                  {compareMode === 'original' && (
                    <span className="absolute top-2.5 left-2.5 rounded-lg bg-[#172033]/80 px-2.5 py-1 text-[10px] font-semibold text-white">
                      Original (Tanpa Filter)
                    </span>
                  )}

                  {/* Interactive Draggable Signature Overlays when TTD tab is active */}
                  {editorTab === 'sign' &&
                    compareMode !== 'original' &&
                    (currentSettings.signatures ?? []).map((sig) => {
                      const isSelected = sig.id === selectedSigId;
                      return (
                        <div
                          key={sig.id}
                          onPointerDown={handleSigPointerDown(sig)}
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelectedSigId(sig.id);
                          }}
                          style={{
                            left: `${sig.x * 100}%`,
                            top: `${sig.y * 100}%`,
                            width: `${sig.width * 100}%`,
                            transform: `translate(-50%, -50%) rotate(${sig.rotation}deg)`,
                            opacity: sig.opacity ?? 1,
                          }}
                          className={`absolute touch-none cursor-grab active:cursor-grabbing rounded-lg p-1 transition-shadow ${
                            isSelected
                              ? 'ring-2 ring-[#287FF5] bg-[#287FF5]/5 shadow-md'
                              : 'ring-1 ring-dashed ring-[#287FF5]/50 hover:ring-[#287FF5]'
                          }`}
                        >
                          <img
                            src={sig.signatureDataUrl}
                            alt="Tanda tangan"
                            draggable={false}
                            className="w-full h-auto block pointer-events-none select-none"
                          />
                        </div>
                      );
                    })}
                </div>
              )}

              {renderingPreview && (
                <div className="absolute bottom-3 right-3 rounded-xl bg-white/95 border border-[#E8EDF4] shadow-soft px-3 py-1.5 flex items-center gap-2 text-xs text-[#172033]">
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-[#287FF5]" />
                  Memproses di latar belakang...
                </div>
              )}
            </div>
          )}

          {/* Multi-Page Switcher Strip */}
          {draftPages.length > 1 && (
            <div className="mt-4 flex items-center gap-2 overflow-x-auto max-w-full pb-1 no-scrollbar">
              {draftPages.map((pg, idx) => (
                <button
                  key={pg.id}
                  type="button"
                  onClick={() => setActiveIndex(idx)}
                  className={`relative shrink-0 rounded-xl border-2 overflow-hidden transition-all ${
                    idx === activeIndex ? 'border-[#287FF5] shadow-soft' : 'border-[#E8EDF4] opacity-75'
                  }`}
                >
                  <img
                    src={pg.originalImage}
                    alt={`Halaman ${idx + 1}`}
                    className="w-11 h-14 object-cover"
                  />
                  <span className="absolute bottom-0.5 left-0.5 rounded bg-[#172033]/80 px-1 font-mono text-[10px] text-white">
                    {idx + 1}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Clean White Controls Drawer (Right Rail on Desktop, Bottom Dock on Mobile) */}
        <aside className="lg:w-[340px] shrink-0 bg-white border-t lg:border-t-0 lg:border-l border-[#E8EDF4] flex flex-col justify-between pb-safe">
          {/* Active Tool Panel Content */}
          <div className="p-4 sm:p-5 space-y-4 overflow-y-auto max-h-[34vh] lg:max-h-none flex-1">
            {editorTab === 'crop' && (
              <div className="space-y-3.5">
                <p className="text-xs text-[#7A8495] leading-relaxed">
                  Geser keempat titik biru tepat ke sudut kertas untuk meluruskan perspektif,
                  lalu aktifkan Dewarp atau Smart Auto-Crop bila diperlukan.
                </p>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    disabled={detecting}
                    onClick={() => void runAutoCornerDetection(activeIndex, false)}
                    className="btn-press flex items-center justify-center gap-1.5 rounded-xl bg-[#EAF3FF] hover:bg-[#dcebff] px-3 py-2.5 text-xs font-semibold text-[#287FF5] min-h-[42px]"
                  >
                    <Scan className="w-4 h-4" />
                    Deteksi Sudut
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setCompareMode('split');
                      setEditorTab('filters');
                    }}
                    className="btn-press flex items-center justify-center gap-1.5 rounded-xl border border-[#287FF5]/25 bg-white hover:bg-[#F4F8FF] px-3 py-2.5 text-xs font-semibold text-[#287FF5] min-h-[42px]"
                  >
                    <Columns2 className="w-4 h-4" />
                    Pratinjau Hasil
                  </button>
                </div>

                {/* WP-05: Real Non-Linear Curved Page Dewarping */}
                <div className="rounded-2xl border border-[#E8EDF4] bg-[#F7F9FC] p-3 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-[#172033]">
                      Luruskan Lengkungan (Dewarp)
                    </span>
                    <span className="rounded-lg bg-white border border-[#E8EDF4] px-2 py-0.5 text-[10px] font-semibold text-[#287FF5]">
                      {currentSettings.dewarp?.enabled
                        ? currentSettings.dewarp.mode === 'manual'
                          ? 'Manual'
                          : 'Otomatis'
                        : 'Nonaktif'}
                    </span>
                  </div>
                  <div className="grid grid-cols-3 gap-1.5">
                    {(
                      [
                        ['off', 'Nonaktif'],
                        ['auto', 'Otomatis'],
                        ['manual', 'Manual'],
                      ] as const
                    ).map(([modeId, label]) => {
                      const active =
                        modeId === 'off'
                          ? !currentSettings.dewarp?.enabled
                          : Boolean(currentSettings.dewarp?.enabled) &&
                            currentSettings.dewarp?.mode === modeId;
                      return (
                        <button
                          key={modeId}
                          type="button"
                          onClick={() =>
                            updateCurrentSettings((prev) => ({
                              ...prev,
                              dewarp:
                                modeId === 'off'
                                  ? { enabled: false, mode: 'off', strength: 100 }
                                  : {
                                      enabled: true,
                                      mode: modeId,
                                      strength: prev.dewarp?.strength ?? 100,
                                      manualTopBow: prev.dewarp?.manualTopBow ?? 0.03,
                                      manualBottomBow: prev.dewarp?.manualBottomBow ?? -0.02,
                                    },
                            }))
                          }
                          className={`btn-press rounded-xl py-1.5 text-[11px] font-semibold border transition-colors ${
                            active
                              ? 'border-[#287FF5] bg-[#287FF5] text-white'
                              : 'border-[#E8EDF4] bg-white text-[#4B5565] hover:border-[#287FF5]/40'
                          }`}
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>

                  {currentSettings.dewarp?.enabled && (
                    <div className="space-y-2 pt-1">
                      <label className="block space-y-1">
                        <div className="flex justify-between text-[11px]">
                          <span className="text-[#7A8495]">Kekuatan Dewarp</span>
                          <span className="font-mono font-semibold text-[#172033]">
                            {currentSettings.dewarp.strength}%
                          </span>
                        </div>
                        <input
                          type="range"
                          min={20}
                          max={100}
                          step={5}
                          value={currentSettings.dewarp.strength}
                          onChange={(e) =>
                            updateCurrentSettings(
                              (prev) => ({
                                ...prev,
                                dewarp: {
                                  ...(prev.dewarp ?? { enabled: true, mode: 'auto', strength: 100 }),
                                  strength: Number(e.target.value),
                                },
                              }),
                              false
                            )
                          }
                          className="w-full accent-[#287FF5]"
                        />
                      </label>

                      {currentSettings.dewarp.mode === 'manual' && (
                        <>
                          <label className="block space-y-1">
                            <div className="flex justify-between text-[11px]">
                              <span className="text-[#7A8495]">Lengkungan Atas</span>
                              <span className="font-mono font-semibold text-[#172033]">
                                {Math.round((currentSettings.dewarp.manualTopBow ?? 0) * 100)}%
                              </span>
                            </div>
                            <input
                              type="range"
                              min={-10}
                              max={10}
                              step={1}
                              value={Math.round((currentSettings.dewarp.manualTopBow ?? 0) * 100)}
                              onChange={(e) =>
                                updateCurrentSettings(
                                  (prev) => ({
                                    ...prev,
                                    dewarp: {
                                      ...(prev.dewarp ?? {
                                        enabled: true,
                                        mode: 'manual',
                                        strength: 100,
                                      }),
                                      manualTopBow: Number(e.target.value) / 100,
                                    },
                                  }),
                                  false
                                )
                              }
                              className="w-full accent-[#287FF5]"
                            />
                          </label>
                          <label className="block space-y-1">
                            <div className="flex justify-between text-[11px]">
                              <span className="text-[#7A8495]">Lengkungan Bawah</span>
                              <span className="font-mono font-semibold text-[#172033]">
                                {Math.round((currentSettings.dewarp.manualBottomBow ?? 0) * 100)}%
                              </span>
                            </div>
                            <input
                              type="range"
                              min={-10}
                              max={10}
                              step={1}
                              value={Math.round((currentSettings.dewarp.manualBottomBow ?? 0) * 100)}
                              onChange={(e) =>
                                updateCurrentSettings(
                                  (prev) => ({
                                    ...prev,
                                    dewarp: {
                                      ...(prev.dewarp ?? {
                                        enabled: true,
                                        mode: 'manual',
                                        strength: 100,
                                      }),
                                      manualBottomBow: Number(e.target.value) / 100,
                                    },
                                  }),
                                  false
                                )
                              }
                              className="w-full accent-[#287FF5]"
                            />
                          </label>
                        </>
                      )}

                      {currentGeometry && currentGeometry.dewarpStatus !== 'off' && (
                        <p className="text-[11px] text-[#4B5565] leading-snug">
                          {currentGeometry.dewarpReason}
                        </p>
                      )}
                    </div>
                  )}
                </div>

                {/* WP-07: Content-Safe Smart Auto-Crop */}
                <div className="rounded-2xl border border-[#E8EDF4] bg-[#F7F9FC] p-3 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-[#172033]">
                      Smart Auto-Crop (Anti Potong Isi)
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        updateCurrentSettings((prev) => ({
                          ...prev,
                          smartCrop: prev.smartCrop?.enabled
                            ? { ...prev.smartCrop, enabled: false }
                            : {
                                enabled: true,
                                marginPct: prev.smartCrop?.marginPct ?? 2.5,
                                manualInsets: prev.smartCrop?.manualInsets,
                              },
                        }))
                      }
                      className={`btn-press rounded-lg px-2.5 py-1 text-[11px] font-semibold border ${
                        currentSettings.smartCrop?.enabled
                          ? 'border-[#25855A]/30 bg-[#EAF8F1] text-[#25855A]'
                          : 'border-[#E8EDF4] bg-white text-[#7A8495]'
                      }`}
                    >
                      {currentSettings.smartCrop?.enabled ? 'Aktif' : 'Nonaktif'}
                    </button>
                  </div>

                  {currentSettings.smartCrop?.enabled && (
                    <div className="space-y-2">
                      <label className="block space-y-1">
                        <div className="flex justify-between text-[11px]">
                          <span className="text-[#7A8495]">Margin Pelindung Teks/TTD</span>
                          <span className="font-mono font-semibold text-[#172033]">
                            {(currentSettings.smartCrop.marginPct ?? 2.5).toFixed(1)}%
                          </span>
                        </div>
                        <input
                          type="range"
                          min={1.5}
                          max={6}
                          step={0.5}
                          value={currentSettings.smartCrop.marginPct ?? 2.5}
                          onChange={(e) =>
                            updateCurrentSettings(
                              (prev) => ({
                                ...prev,
                                smartCrop: {
                                  ...(prev.smartCrop ?? { enabled: true, marginPct: 2.5 }),
                                  marginPct: Number(e.target.value),
                                },
                              }),
                              false
                            )
                          }
                          className="w-full accent-[#287FF5]"
                        />
                      </label>
                      {currentGeometry?.smartCropReason && (
                        <p className="text-[11px] text-[#4B5565] leading-snug">
                          {currentGeometry.smartCropReason}
                        </p>
                      )}
                    </div>
                  )}
                </div>

                <button
                  type="button"
                  onClick={handleResetActiveTool}
                  className="btn-press w-full flex items-center justify-center gap-2 rounded-xl border border-[#E8EDF4] bg-white hover:bg-[#F7F9FC] px-3 py-2 text-xs font-medium text-[#172033] min-h-[38px]"
                >
                  <RefreshCw className="w-3.5 h-3.5 text-[#7A8495]" />
                  Pulihkan Batas Original
                </button>
              </div>
            )}

            {editorTab === 'rotate' && (
              <div className="space-y-4">
                <div className="grid grid-cols-3 gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      updateCurrentSettings((prev) => ({
                        ...prev,
                        rotation: (prev.rotation + 270) % 360,
                      }))
                    }
                    className="btn-press flex flex-col items-center justify-center gap-1 rounded-2xl border border-[#E8EDF4] hover:border-[#287FF5] bg-[#F7F9FC] py-3 text-xs font-medium text-[#172033] min-h-[56px]"
                  >
                    <RotateCcw className="w-4 h-4 text-[#287FF5]" />
                    -90°
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      updateCurrentSettings((prev) => ({
                        ...prev,
                        rotation: (prev.rotation + 90) % 360,
                      }))
                    }
                    className="btn-press flex flex-col items-center justify-center gap-1 rounded-2xl border border-[#E8EDF4] hover:border-[#287FF5] bg-[#F7F9FC] py-3 text-xs font-medium text-[#172033] min-h-[56px]"
                  >
                    <RotateCw className="w-4 h-4 text-[#287FF5]" />
                    +90°
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      updateCurrentSettings((prev) => ({
                        ...prev,
                        flipHorizontal: !prev.flipHorizontal,
                      }))
                    }
                    className={`btn-press flex flex-col items-center justify-center gap-1 rounded-2xl border py-3 text-xs font-medium min-h-[56px] ${
                      currentSettings.flipHorizontal
                        ? 'border-[#287FF5] bg-[#EAF3FF] text-[#287FF5]'
                        : 'border-[#E8EDF4] bg-[#F7F9FC] text-[#172033]'
                    }`}
                  >
                    <FlipHorizontal2 className="w-4 h-4" />
                    Flip H
                  </button>
                </div>

                <button
                  type="button"
                  disabled={deskewing}
                  onClick={() => void handleAutoDeskewOrientation()}
                  className="btn-press w-full flex items-center justify-center gap-2 rounded-xl bg-[#EAF3FF] hover:bg-[#dcebff] px-3 py-2.5 text-xs font-semibold text-[#287FF5] min-h-[40px] disabled:opacity-50"
                >
                  {deskewing ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <Wand2 className="w-4 h-4" />
                  )}
                  Luruskan Kemiringan Otomatis
                </button>

                <label className="block space-y-1.5">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-medium text-[#7A8495]">Fine Rotation</span>
                    <span className="font-mono tabular-nums font-semibold text-[#172033]">
                      {currentSettings.fineRotation > 0 ? '+' : ''}
                      {currentSettings.fineRotation}°
                    </span>
                  </div>
                  <input
                    type="range"
                    min={-15}
                    max={15}
                    step={0.5}
                    value={currentSettings.fineRotation}
                    onChange={(e) =>
                      updateCurrentSettings(
                        (prev) => ({ ...prev, fineRotation: Number(e.target.value) }),
                        false
                      )
                    }
                    className="w-full accent-[#287FF5]"
                  />
                </label>
              </div>
            )}

            {editorTab === 'filters' && (
              <div className="space-y-2">
                <p className="text-xs font-semibold text-[#7A8495]">Pilih Filter Dokumen</p>
                <FilterSelector
                  activeFilter={currentSettings.filter}
                  previewImage={currentDraft.originalImage}
                  onSelect={(filter) =>
                    updateCurrentSettings((prev) => ({
                      ...prev,
                      filter,
                      adaptiveParams: undefined,
                    }))
                  }
                />
              </div>
            )}

            {editorTab === 'adjust' && (
              <div className="space-y-3">
                {(
                  [
                    ['brightness', 'Brightness', -60, 60],
                    ['contrast', 'Contrast', -50, 60],
                    ['exposure', 'Exposure', -50, 50],
                    ['shadowReduction', 'Shadow Reduction', 0, 100],
                    ['sharpness', 'Sharpness', 0, 100],
                    ['saturation', 'Saturation', -100, 100],
                  ] as const
                ).map(([key, label, min, max]) => (
                  <label key={key} className="block space-y-1">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-medium text-[#7A8495]">{label}</span>
                      <span className="font-mono tabular-nums font-semibold text-[#172033]">
                        {currentSettings.adjustments[key]}
                      </span>
                    </div>
                    <input
                      type="range"
                      min={min}
                      max={max}
                      value={currentSettings.adjustments[key]}
                      onChange={(e) =>
                        updateCurrentSettings(
                          (prev) => ({
                            ...prev,
                            adjustments: {
                              ...prev.adjustments,
                              [key]: Number(e.target.value),
                            },
                          }),
                          false
                        )
                      }
                      className="w-full accent-[#287FF5]"
                    />
                  </label>
                ))}
              </div>
            )}

            {editorTab === 'enhance' && (
              <div className="space-y-3.5">
                {/* Primary Default Mode: AI Auto Enhance */}
                <button
                  type="button"
                  disabled={hybridRunning}
                  onClick={() => void handleRunSmartEnhance('ai_auto')}
                  className="btn-press w-full flex items-center justify-center gap-2 rounded-2xl bg-[#287FF5] hover:bg-[#1C6FE0] disabled:opacity-60 px-4 py-3 text-xs font-semibold text-white shadow-soft min-h-[46px]"
                >
                  {hybridRunning && activeSmartPreset === 'ai_auto' ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      Memilih Pipeline Terbaik...
                    </>
                  ) : (
                    <>
                      <Sparkles className="w-4 h-4" />
                      AI Auto Enhance (Otomatis)
                    </>
                  )}
                </button>

                {/* Live Progressive Processing Indicator */}
                {hybridRunning && hybridProgress && (
                  <div className="rounded-2xl bg-[#EAF3FF] border border-[#CFE3FF] p-3 space-y-2">
                    <div className="flex items-center justify-between text-[11px] font-semibold text-[#1C6FE0]">
                      <span className="truncate pr-2">{hybridProgress.label}</span>
                      <span className="font-mono tabular-nums">{hybridProgress.progressPct}%</span>
                    </div>
                    <div className="h-1.5 w-full rounded-full bg-white overflow-hidden">
                      <div
                        className="h-full bg-[#287FF5] transition-all duration-200"
                        style={{ width: `${hybridProgress.progressPct}%` }}
                      />
                    </div>
                  </div>
                )}

                {/* Document-Specific Smart Presets */}
                <div className="grid grid-cols-3 gap-2">
                  {(
                    [
                      ['smart_restoration', 'Smart Restore'],
                      ['text_clarity', 'Text Clarity'],
                      ['shadow_recovery', 'Shadow Recovery'],
                    ] as const
                  ).map(([presetId, label]) => {
                    const isSelected = activeSmartPreset === presetId && Boolean(currentHybrid);
                    return (
                      <button
                        key={presetId}
                        type="button"
                        disabled={hybridRunning}
                        onClick={() => void handleRunSmartEnhance(presetId)}
                        className={`btn-press rounded-xl border px-2 py-2.5 text-[11px] font-semibold min-h-[42px] transition-colors ${
                          isSelected
                            ? 'border-[#287FF5] bg-[#EAF3FF] text-[#287FF5]'
                            : 'border-[#E8EDF4] bg-white hover:bg-[#F7F9FC] text-[#172033]'
                        } disabled:opacity-50`}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>

                {/* Adaptive Diagnosis & Candidate Comparison Card */}
                {currentHybrid && (
                  <div className="rounded-2xl bg-[#F7F9FC] border border-[#E8EDF4] p-3 space-y-2.5 text-xs">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <p className="font-semibold text-[#172033]">
                          {currentHybrid.metrics.documentClassLabel}
                        </p>
                        <p className="text-[11px] text-[#7A8495] mt-0.5 leading-snug">
                          {currentHybrid.diagnosisSummary}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => setCompareMode((m) => (m === 'split' ? 'processed' : 'split'))}
                        className="shrink-0 inline-flex items-center gap-1 rounded-lg bg-white border border-[#E8EDF4] px-2 py-1 text-[10px] font-semibold text-[#287FF5] hover:bg-[#EAF3FF]"
                      >
                        <Columns2 className="w-3 h-3" />
                        {compareMode === 'split' ? 'Tutup Split' : 'Original vs Restored'}
                      </button>
                    </div>

                    {/* Compact Candidate Score Comparison */}
                    <div className="space-y-1.5 pt-1 border-t border-[#E8EDF4]">
                      {currentHybrid.candidates.map((cand) => {
                        const isWinner = cand.id === currentHybrid.selectedCandidateId;
                        return (
                          <div
                            key={cand.id}
                            className={`flex items-center justify-between rounded-lg px-2.5 py-1.5 text-[11px] ${
                              isWinner
                                ? 'bg-[#EAF3FF] text-[#172033] font-semibold'
                                : 'bg-white text-[#7A8495]'
                            }`}
                          >
                            <span className="flex items-center gap-1.5 truncate">
                              {isWinner && <Check className="w-3 h-3 text-[#287FF5] shrink-0" />}
                              <span className="truncate">{cand.label}</span>
                              {!cand.valid && (
                                <span className="text-[10px] text-[#EB6464]">(Ditolak)</span>
                              )}
                            </span>
                            <span className="font-mono tabular-nums shrink-0 ml-2">
                              {cand.overallScore}/100
                            </span>
                          </div>
                        );
                      })}
                    </div>

                    {currentHybrid.metrics.warnings.length > 0 && (
                      <div className="rounded-xl bg-[#FFF8EB] border border-[#F5DFA8] px-2.5 py-2 text-[11px] text-[#8F600D] space-y-1">
                        <div className="flex items-center gap-1.5 font-semibold">
                          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                          Peringatan Kualitas
                        </div>
                        <ul className="list-disc list-inside space-y-0.5">
                          {currentHybrid.metrics.warnings.map((w, idx) => (
                            <li key={idx}>{w}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                )}

                {/* Initial Local Quality Report (before Smart Enhance runs) */}
                {!currentHybrid && currentQuality && (
                  <div className="rounded-2xl bg-[#F7F9FC] border border-[#E8EDF4] p-3.5 space-y-1.5 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-[#172033]">Kualitas Pindaian</span>
                      <span
                        className={`font-semibold ${
                          currentQuality.overallStatus === 'Good'
                            ? 'text-[#38B87C]'
                            : currentQuality.overallStatus === 'Fair'
                              ? 'text-[#E6A024]'
                              : 'text-[#EB6464]'
                        }`}
                      >
                        {currentQuality.overallStatus}
                      </span>
                    </div>
                    {currentQuality.warnings.length === 0 ? (
                      <p className="text-[#7A8495]">
                        Ketajaman dan pencahayaan baik untuk dibaca AI OCR.
                      </p>
                    ) : (
                      <ul className="space-y-1 text-[#7A8495] list-disc list-inside">
                        {currentQuality.warnings.map((w, i) => (
                          <li key={i}>{w}</li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}

                {/* Reprocess & Reset Row */}
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    disabled={hybridRunning || renderingPreview}
                    onClick={() => {
                      if (activeSmartPreset) {
                        void handleRunSmartEnhance(activeSmartPreset);
                      } else {
                        setReprocessTick((t) => t + 1);
                        onToast('Memproses ulang gambar dokumen...', 'info');
                      }
                    }}
                    className="btn-press inline-flex items-center justify-center gap-1.5 rounded-xl border border-[#E8EDF4] bg-white hover:bg-[#F7F9FC] px-3 py-2 text-xs font-medium text-[#172033] min-h-[38px]"
                  >
                    <RefreshCw className="w-3.5 h-3.5 text-[#287FF5]" />
                    Reprocess
                  </button>
                  <button
                    type="button"
                    disabled={hybridRunning}
                    onClick={handleResetActiveTool}
                    className="btn-press rounded-xl border border-[#E8EDF4] bg-white hover:bg-[#F7F9FC] px-3 py-2 text-xs font-medium text-[#7A8495] min-h-[38px]"
                  >
                    Reset
                  </button>
                </div>
              </div>
            )}
            {editorTab === 'sign' && (() => {
              const placedList = currentSettings.signatures ?? [];
              const activeSig =
                placedList.find((s) => s.id === selectedSigId) ?? placedList[placedList.length - 1];
              return (
                <div className="space-y-3.5">
                  <button
                    type="button"
                    onClick={() => setSignatureModalOpen(true)}
                    className="btn-press w-full flex items-center justify-center gap-2 rounded-2xl bg-[#287FF5] hover:bg-[#1C6FE0] px-4 py-3 text-xs font-semibold text-white shadow-soft min-h-[44px]"
                  >
                    <Plus className="w-4 h-4" />
                    Tambah / Pilih Tanda Tangan (TTD)
                  </button>

                  {placedList.length === 0 ? (
                    <p className="text-xs text-[#7A8495] leading-relaxed rounded-2xl bg-[#F7F9FC] border border-[#E8EDF4] p-3">
                      Ketuk tombol di atas untuk menggambar tanda tangan atau mengunggah foto TTD. Setelah ditambahkan, geser TTD langsung di atas dokumen.
                    </p>
                  ) : (
                    <div className="space-y-3">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-semibold text-[#172033]">
                          TTD Terpasang ({placedList.length})
                        </span>
                        {activeSig && (
                          <button
                            type="button"
                            onClick={() => handleRemoveSignature(activeSig.id)}
                            className="inline-flex items-center gap-1 text-[#EB6464] hover:underline font-medium"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                            Hapus TTD
                          </button>
                        )}
                      </div>

                      {placedList.length > 1 && (
                        <div className="flex flex-wrap gap-1.5">
                          {placedList.map((sig, idx) => (
                            <button
                              key={sig.id}
                              type="button"
                              onClick={() => setSelectedSigId(sig.id)}
                              className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border ${
                                activeSig?.id === sig.id
                                  ? 'border-[#287FF5] bg-[#EAF3FF] text-[#287FF5]'
                                  : 'border-[#E8EDF4] bg-white text-[#7A8495]'
                              }`}
                            >
                              TTD #{idx + 1}
                            </button>
                          ))}
                        </div>
                      )}

                      {activeSig && (
                        <div className="space-y-2.5 rounded-2xl bg-[#F7F9FC] border border-[#E8EDF4] p-3">
                          <label className="block space-y-1">
                            <div className="flex justify-between text-xs">
                              <span className="text-[#7A8495] font-medium">Ukuran TTD</span>
                              <span className="font-mono tabular-nums font-semibold text-[#172033]">
                                {Math.round(activeSig.width * 100)}%
                              </span>
                            </div>
                            <input
                              type="range"
                              min={0.1}
                              max={0.75}
                              step={0.01}
                              value={activeSig.width}
                              onChange={(e) =>
                                handleUpdateSignature(activeSig.id, {
                                  width: Number(e.target.value),
                                })
                              }
                              className="w-full accent-[#287FF5]"
                            />
                          </label>

                          <label className="block space-y-1">
                            <div className="flex justify-between text-xs">
                              <span className="text-[#7A8495] font-medium">Kemiringan</span>
                              <span className="font-mono tabular-nums font-semibold text-[#172033]">
                                {activeSig.rotation > 0 ? '+' : ''}
                                {activeSig.rotation}°
                              </span>
                            </div>
                            <input
                              type="range"
                              min={-30}
                              max={30}
                              step={1}
                              value={activeSig.rotation}
                              onChange={(e) =>
                                handleUpdateSignature(activeSig.id, {
                                  rotation: Number(e.target.value),
                                })
                              }
                              className="w-full accent-[#287FF5]"
                            />
                          </label>

                          <label className="block space-y-1">
                            <div className="flex justify-between text-xs">
                              <span className="text-[#7A8495] font-medium">Ketebalan Tinta</span>
                              <span className="font-mono tabular-nums font-semibold text-[#172033]">
                                {Math.round((activeSig.opacity ?? 1) * 100)}%
                              </span>
                            </div>
                            <input
                              type="range"
                              min={0.5}
                              max={1}
                              step={0.05}
                              value={activeSig.opacity ?? 1}
                              onChange={(e) =>
                                handleUpdateSignature(activeSig.id, {
                                  opacity: Number(e.target.value),
                                })
                              }
                              className="w-full accent-[#287FF5]"
                            />
                          </label>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })()}
            {editorTab === 'ocr' &&
              currentDraft &&
              (() => {
                const runEditorOcr = async (engineOverride?: OcrEnginePreference) => {
                  const targetEngine = engineOverride ?? editorOcrEngine;
                  editorOcrAbortRef.current?.abort();
                  const controller = new AbortController();
                  editorOcrAbortRef.current = controller;
                  setEditorGeminiConsentOpen(false);
                  setEditorOcrLoading(true);
                  setEditorOcrStage('Memulai pembacaan teks...');
                  try {
                    const targetSrc = previewUrl || currentDraft.originalImage;
                    const result = await ocrService.extractTextFromPage(
                      targetSrc,
                      activeIndex + 1,
                      {
                        engine: targetEngine,
                        allowGeminiFallback: targetEngine === 'gemini-ai',
                        signal: controller.signal,
                        onProgress: (stage) => setEditorOcrStage(stage),
                      }
                    );
                    if (controller.signal.aborted) {
                      return;
                    }
                    setPageOcrResults((prev) => ({ ...prev, [currentDraft.id]: result }));
                    onToast(
                      result.engineUsed === 'mlkit-local'
                        ? 'Teks halaman berhasil dibaca dengan ML Kit Lokal (Offline).'
                        : 'Teks halaman berhasil dibaca dengan Gemini AI.',
                      'success'
                    );
                  } catch (err) {
                    if (isOcrCancelledError(err) || controller.signal.aborted) {
                      onToast('Proses OCR dibatalkan.', 'info');
                    } else {
                      onToast(
                        err instanceof Error ? err.message : 'Gagal menjalankan OCR.',
                        'error'
                      );
                    }
                  } finally {
                    if (editorOcrAbortRef.current === controller) {
                      editorOcrAbortRef.current = null;
                    }
                    setEditorOcrLoading(false);
                    setEditorOcrStage('');
                  }
                };

                return (
                  <div className="space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-xs font-semibold text-[#172033]">
                        OCR Halaman {activeIndex + 1}
                      </p>
                      <span
                        className={`rounded-lg px-2 py-0.5 text-[10px] font-semibold ${
                          localMlKitAvailable
                            ? 'bg-[#EAF8F1] text-[#25855A]'
                            : 'bg-[#EAF3FF] text-[#287FF5]'
                        }`}
                      >
                        {localMlKitAvailable ? 'ML Kit Offline Siap' : 'Gemini AI (Atas Izin)'}
                      </span>
                    </div>

                    {localMlKitAvailable && (
                      <select
                        aria-label="Pilih mesin OCR di Editor"
                        value={editorOcrEngine}
                        disabled={editorOcrLoading}
                        onChange={(e) => setEditorOcrEngine(e.target.value as OcrEnginePreference)}
                        className="w-full rounded-xl border border-[#E8EDF4] bg-[#F7F9FC] px-3 py-2 text-xs font-medium text-[#172033] min-h-[38px]"
                      >
                        <option value="auto">Otomatis (ML Kit Lokal · AI Atas Izin)</option>
                        <option value="local-mlkit">ML Kit Lokal (100% Offline)</option>
                        <option value="gemini-ai">Gemini AI (Online)</option>
                      </select>
                    )}

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={editorOcrLoading}
                        onClick={() => {
                          if (editorOcrEngine === 'gemini-ai' || !localMlKitAvailable) {
                            setEditorGeminiConsentOpen(true);
                            return;
                          }
                          void runEditorOcr('local-mlkit');
                        }}
                        className="btn-press flex-1 flex items-center justify-center gap-2 rounded-xl bg-[#287FF5] hover:bg-[#1C6FE0] text-white px-3 py-2.5 text-xs font-semibold min-h-[42px] disabled:opacity-50"
                      >
                        {editorOcrLoading ? (
                          <Loader2 className="w-4 h-4 animate-spin" />
                        ) : (
                          <ScanText className="w-4 h-4" />
                        )}
                        {currentPageOcr ? 'Baca Ulang Teks' : 'Baca Teks (OCR)'}
                      </button>
                      {editorOcrLoading && (
                        <button
                          type="button"
                          onClick={() => {
                            editorOcrAbortRef.current?.abort();
                            void ocrService.cancelActiveLocalOcr();
                          }}
                          className="btn-press rounded-xl border border-[#EB6464]/30 bg-[#FDEFEF] px-3 py-2.5 text-xs font-semibold text-[#EB6464] min-h-[42px]"
                        >
                          Batal
                        </button>
                      )}
                    </div>

                    {editorGeminiConsentOpen && !editorOcrLoading && (
                      <div className="rounded-2xl border border-[#287FF5]/25 bg-[#F4F8FF] p-3 space-y-2 text-xs text-[#172033]">
                        <p className="font-semibold">Konfirmasi Kirim ke Gemini AI (Online)</p>
                        <p className="text-[11px] text-[#4B5565] leading-relaxed">
                          Gambar halaman ini akan dikirim ke layanan Gemini AI secara online untuk
                          pembacaan OCR. Tidak ada data yang dikirim sebelum Anda menyetujui.
                        </p>
                        <div className="flex items-center gap-2 pt-0.5">
                          <button
                            type="button"
                            onClick={() => void runEditorOcr('gemini-ai')}
                            className="btn-press inline-flex items-center gap-1.5 rounded-xl bg-[#287FF5] hover:bg-[#1C6FE0] text-white px-3 py-1.5 text-[11px] font-semibold min-h-[34px]"
                          >
                            <Sparkles className="w-3.5 h-3.5" />
                            Setuju &amp; Kirim ke Gemini
                          </button>
                          <button
                            type="button"
                            onClick={() => setEditorGeminiConsentOpen(false)}
                            className="btn-press rounded-xl border border-[#E8EDF4] bg-white px-3 py-1.5 text-[11px] font-semibold text-[#4B5565] min-h-[34px]"
                          >
                            Batal
                          </button>
                        </div>
                      </div>
                    )}

                    {editorOcrLoading && editorOcrStage && (
                      <p className="text-[11px] text-[#287FF5] font-medium">{editorOcrStage}</p>
                    )}

                {currentPageOcr && (
                  <div className="space-y-2 pt-1">
                    <div className="flex items-center justify-between text-[11px] text-[#7A8495]">
                      <span>
                        {currentPageOcr.engineUsed === 'mlkit-local'
                          ? 'ML Kit Lokal'
                          : 'Gemini AI'}{' '}
                        · Mutu: {currentPageOcr.confidence || 'Medium'}
                      </span>
                      <button
                        type="button"
                        onClick={async () => {
                          const txt = currentPageOcr.structuredText || currentPageOcr.rawText;
                          if (!txt) return;
                          await navigator.clipboard.writeText(txt);
                          onToast('Teks OCR disalin ke clipboard.', 'success');
                        }}
                        className="inline-flex items-center gap-1 font-semibold text-[#287FF5]"
                      >
                        <Copy className="w-3 h-3" />
                        Salin
                      </button>
                    </div>
                    <textarea
                      rows={5}
                      value={currentPageOcr.structuredText}
                      onChange={(e) => {
                        const nextText = e.target.value;
                        setPageOcrResults((prev) => ({
                          ...prev,
                          [currentDraft.id]: {
                            ...currentPageOcr,
                            structuredText: nextText,
                            extractedText: nextText,
                          },
                        }));
                      }}
                      placeholder="Hasil teks OCR dapat diedit langsung sebelum disimpan..."
                      className="w-full rounded-xl border border-[#E8EDF4] bg-[#F7F9FC] p-2.5 text-xs text-[#172033] leading-relaxed"
                    />
                    <p className="text-[10px] text-[#7A8495]">
                      Teks OCR akan ikut tersimpan ke arsip tanpa mengubah gambar asli maupun hasil scan.
                    </p>
                  </div>
                )}
                    </div>
                  );
                })()}
          </div>

          {/* 7-Tool Bottom Navigation Bar (Crop / Rotate / Filters / Adjust / Enhance / TTD / OCR) */}
          <div className="border-t border-[#E8EDF4] bg-white px-1 py-2">
            <div className="grid grid-cols-7 gap-0.5">
              {(
                [
                  ['crop', 'Crop', Crop],
                  ['rotate', 'Rotate', RotateCw],
                  ['filters', 'Filters', Wand2],
                  ['adjust', 'Adjust', SlidersHorizontal],
                  ['enhance', 'Enhance', Sparkles],
                  ['sign', 'TTD', PenTool],
                  ['ocr', 'OCR', ScanText],
                ] as const
              ).map(([id, label, Icon]) => {
                const isActive = editorTab === id;
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setEditorTab(id)}
                    className={`btn-press flex flex-col items-center justify-center gap-1 rounded-2xl py-2 min-h-[52px] transition-colors ${
                      isActive
                        ? 'bg-[#EAF3FF] text-[#287FF5]'
                        : 'text-[#7A8495] hover:bg-[#F7F9FC] hover:text-[#172033]'
                    }`}
                  >
                    <Icon className="w-[17px] h-[17px]" />
                    <span className="text-[10px] font-semibold leading-none">{label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </aside>
      </div>

      <SignaturePadModal
        open={signatureModalOpen}
        onClose={() => setSignatureModalOpen(false)}
        onSelectSignature={(dataUrl) => handleAddSignatureOverlay(dataUrl)}
        onToast={onToast}
      />
    </div>
  );
};
