import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  Eraser,
  Loader2,
  PenTool,
  Trash2,
  Undo2,
  Upload,
  X,
} from 'lucide-react';
import {
  deleteSignaturePreset,
  extractTransparentSignatureFromImage,
  listSavedSignatures,
  saveSignaturePreset,
  trimTransparentCanvas,
} from '../services/signatureService';
import type { SavedSignature } from '../types/document';

interface SignaturePadModalProps {
  open: boolean;
  onClose: () => void;
  onSelectSignature: (signatureDataUrl: string, label?: string) => void;
  onToast?: (message: string, tone?: 'info' | 'success' | 'error') => void;
}

interface StrokePoint {
  x: number;
  y: number;
}

interface DrawnStroke {
  color: string;
  width: number;
  points: StrokePoint[];
}

const INK_COLORS = [
  { id: 'black', label: 'Hitam', hex: '#111827' },
  { id: 'blue', label: 'Biru Pena', hex: '#1D4ED8' },
  { id: 'red', label: 'Merah', hex: '#DC2626' },
] as const;

export const SignaturePadModal: React.FC<SignaturePadModalProps> = ({
  open,
  onClose,
  onSelectSignature,
  onToast,
}) => {
  const [mode, setMode] = useState<'draw' | 'upload'>('draw');
  const [inkColor, setInkColor] = useState<string>(INK_COLORS[0].hex);
  const [strokeWidth, setStrokeWidth] = useState<number>(3.5);
  const [strokes, setStrokes] = useState<DrawnStroke[]>([]);
  const [label, setLabel] = useState('');
  const [saveToCollection, setSaveToCollection] = useState(true);
  const [savedSignatures, setSavedSignatures] = useState<SavedSignature[]>([]);

  // Upload photo signature extraction state
  const [extracting, setExtracting] = useState(false);
  const [extractedDataUrl, setExtractedDataUrl] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const drawingRef = useRef(false);
  const activeStrokeRef = useRef<DrawnStroke | null>(null);

  useEffect(() => {
    if (open) {
      setSavedSignatures(listSavedSignatures());
      setUploadError(null);
    }
  }, [open]);

  const redrawCanvas = useCallback((strokeList: DrawnStroke[]) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.clearRect(0, 0, canvas.width, canvas.height);

    for (const stroke of strokeList) {
      if (stroke.points.length === 0) continue;
      ctx.save();
      ctx.strokeStyle = stroke.color;
      ctx.fillStyle = stroke.color;
      ctx.lineWidth = stroke.width;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';

      if (stroke.points.length === 1) {
        const pt = stroke.points[0];
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, stroke.width / 2, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.beginPath();
        ctx.moveTo(stroke.points[0].x, stroke.points[0].y);
        for (let i = 1; i < stroke.points.length - 1; i++) {
          const midX = (stroke.points[i].x + stroke.points[i + 1].x) / 2;
          const midY = (stroke.points[i].y + stroke.points[i + 1].y) / 2;
          ctx.quadraticCurveTo(stroke.points[i].x, stroke.points[i].y, midX, midY);
        }
        const last = stroke.points[stroke.points.length - 1];
        ctx.lineTo(last.x, last.y);
        ctx.stroke();
      }
      ctx.restore();
    }
  }, []);

  useEffect(() => {
    if (open && mode === 'draw') {
      redrawCanvas(strokes);
    }
  }, [open, mode, strokes, redrawCanvas]);

  const getCanvasPoint = (clientX: number, clientY: number): StrokePoint | null => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return null;
    return {
      x: ((clientX - rect.left) / rect.width) * canvas.width,
      y: ((clientY - rect.top) / rect.height) * canvas.height,
    };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore unsupported pointer capture
    }
    const pt = getCanvasPoint(e.clientX, e.clientY);
    if (!pt) return;
    drawingRef.current = true;
    const newStroke: DrawnStroke = {
      color: inkColor,
      width: strokeWidth * 2, // HiDPI internal canvas scale
      points: [pt],
    };
    activeStrokeRef.current = newStroke;
    redrawCanvas([...strokes, newStroke]);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current || !activeStrokeRef.current) return;
    e.preventDefault();
    const pt = getCanvasPoint(e.clientX, e.clientY);
    if (!pt) return;
    const pts = activeStrokeRef.current.points;
    const prev = pts[pts.length - 1];
    if (prev && Math.hypot(pt.x - prev.x, pt.y - prev.y) < 1.5) return;
    pts.push(pt);
    redrawCanvas([...strokes, activeStrokeRef.current]);
  };

  const finishStroke = () => {
    if (!drawingRef.current || !activeStrokeRef.current) return;
    const finished = activeStrokeRef.current;
    drawingRef.current = false;
    activeStrokeRef.current = null;
    setStrokes((prev) => [...prev, finished]);
  };

  const handleUndoStroke = () => {
    setStrokes((prev) => prev.slice(0, -1));
  };

  const handleClearCanvas = () => {
    setStrokes([]);
    activeStrokeRef.current = null;
    drawingRef.current = false;
  };

  const handleUploadSignaturePhoto = async (file: File) => {
    setExtracting(true);
    setUploadError(null);
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error('Gagal membaca file foto tanda tangan.'));
        reader.readAsDataURL(file);
      });
      const transparentPng = await extractTransparentSignatureFromImage(dataUrl);
      setExtractedDataUrl(transparentPng);
      onToast?.('Latar kertas dihapus otomatis — TTD transparan siap dipakai.', 'success');
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Gagal mengekstrak tanda tangan dari gambar.';
      setUploadError(msg);
      onToast?.(msg, 'error');
    } finally {
      setExtracting(false);
    }
  };

  const handleConfirmUseSignature = () => {
    let finalDataUrl = '';
    if (mode === 'draw') {
      const canvas = canvasRef.current;
      if (!canvas || strokes.length === 0) {
        onToast?.('Gambar tanda tangan terlebih dahulu di area kanvas.', 'error');
        return;
      }
      redrawCanvas(strokes);
      finalDataUrl = trimTransparentCanvas(canvas, 12);
      if (!finalDataUrl) {
        onToast?.('Area tanda tangan masih kosong.', 'error');
        return;
      }
    } else {
      if (!extractedDataUrl) {
        onToast?.('Unggah foto tanda tangan terlebih dahulu.', 'error');
        return;
      }
      finalDataUrl = extractedDataUrl;
    }

    if (saveToCollection) {
      const updated = saveSignaturePreset(finalDataUrl, label);
      setSavedSignatures(updated);
    }

    onSelectSignature(finalDataUrl, label.trim() || undefined);
    setStrokes([]);
    setExtractedDataUrl(null);
    setLabel('');
    onClose();
  };

  const handleDeleteSaved = (id: string) => {
    setSavedSignatures(deleteSignaturePreset(id));
  };

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[70] bg-[#172033]/55 backdrop-blur-[2px] flex items-end sm:items-center justify-center p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Buat atau Pilih Tanda Tangan"
    >
      <div className="w-full sm:max-w-lg max-h-[92dvh] bg-white rounded-t-3xl sm:rounded-3xl shadow-2xl border border-[#E8EDF4] flex flex-col overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-[#E8EDF4]">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-[#EAF3FF] text-[#287FF5] flex items-center justify-center">
              <PenTool className="w-4 h-4" />
            </div>
            <div>
              <h2 className="font-display text-base font-bold text-[#172033]">
                Tanda Tangan Digital (TTD)
              </h2>
              <p className="text-xs text-[#7A8495]">
                Gambar langsung atau unggah foto TTD di kertas putih
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Tutup"
            className="min-w-[38px] min-h-[38px] flex items-center justify-center rounded-xl text-[#7A8495] hover:bg-[#F7F9FC] hover:text-[#172033]"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 space-y-4 overflow-y-auto flex-1">
          {/* Saved Signatures Quick Strip */}
          {savedSignatures.length > 0 && (
            <div className="space-y-2">
              <p className="text-xs font-semibold text-[#7A8495]">
                Koleksi TTD Tersimpan ({savedSignatures.length})
              </p>
              <div className="flex items-center gap-2.5 overflow-x-auto pb-1 no-scrollbar">
                {savedSignatures.map((sig) => (
                  <div
                    key={sig.id}
                    className="group relative shrink-0 w-28 rounded-2xl border border-[#E8EDF4] bg-[#F7F9FC] hover:border-[#287FF5] p-2 flex flex-col items-center gap-1"
                  >
                    <button
                      type="button"
                      onClick={() => {
                        onSelectSignature(sig.dataUrl, sig.label);
                        onClose();
                      }}
                      className="w-full h-12 flex items-center justify-center"
                    >
                      <img
                        src={sig.dataUrl}
                        alt={sig.label}
                        className="max-w-full max-h-full object-contain"
                      />
                    </button>
                    <span className="text-[10px] font-medium text-[#7A8495] truncate w-full text-center">
                      {sig.label}
                    </span>
                    <button
                      type="button"
                      onClick={() => handleDeleteSaved(sig.id)}
                      aria-label={`Hapus ${sig.label}`}
                      className="absolute -top-1.5 -right-1.5 w-6 h-6 rounded-full bg-white border border-[#E8EDF4] shadow-xs flex items-center justify-center text-[#7A8495] hover:text-[#EB6464]"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Mode Toggle */}
          <div className="grid grid-cols-2 gap-1.5 p-1 rounded-2xl bg-[#F2F5FA]">
            <button
              type="button"
              onClick={() => setMode('draw')}
              className={`rounded-xl py-2 text-xs font-semibold min-h-[38px] transition-colors ${
                mode === 'draw'
                  ? 'bg-white text-[#287FF5] shadow-xs'
                  : 'text-[#7A8495] hover:text-[#172033]'
              }`}
            >
              Gambar TTD
            </button>
            <button
              type="button"
              onClick={() => setMode('upload')}
              className={`rounded-xl py-2 text-xs font-semibold min-h-[38px] transition-colors ${
                mode === 'upload'
                  ? 'bg-white text-[#287FF5] shadow-xs'
                  : 'text-[#7A8495] hover:text-[#172033]'
              }`}
            >
              Unggah Foto TTD
            </button>
          </div>

          {mode === 'draw' ? (
            <div className="space-y-3">
              {/* Drawing Canvas */}
              <div className="relative rounded-2xl border-2 border-dashed border-[#CBD5E1] bg-[#FAFBFD] overflow-hidden">
                <canvas
                  ref={canvasRef}
                  width={900}
                  height={380}
                  onPointerDown={handlePointerDown}
                  onPointerMove={handlePointerMove}
                  onPointerUp={finishStroke}
                  onPointerCancel={finishStroke}
                  onPointerLeave={finishStroke}
                  className="w-full h-44 sm:h-48 touch-none cursor-crosshair block"
                />
                {strokes.length === 0 && (
                  <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-[#94A3B8] gap-1">
                    <PenTool className="w-5 h-5 opacity-60" />
                    <span className="text-xs font-medium">
                      Tanda tangani di area ini dengan jari atau mouse
                    </span>
                  </div>
                )}
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute bottom-7 inset-x-8 border-b border-[#E2E8F0]"
                />
              </div>

              {/* Color, Thickness, Undo, Clear */}
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  {INK_COLORS.map((c) => {
                    const active = inkColor === c.hex;
                    return (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() => setInkColor(c.hex)}
                        title={c.label}
                        aria-label={`Tinta ${c.label}`}
                        className={`w-8 h-8 rounded-full flex items-center justify-center border-2 transition-transform ${
                          active ? 'border-[#287FF5] scale-110' : 'border-transparent'
                        }`}
                      >
                        <span
                          className="w-6 h-6 rounded-full block border border-black/10"
                          style={{ backgroundColor: c.hex }}
                        />
                      </button>
                    );
                  })}
                </div>

                <label className="flex items-center gap-2 text-xs text-[#7A8495]">
                  <span>Tebal</span>
                  <input
                    type="range"
                    min={1.5}
                    max={7}
                    step={0.5}
                    value={strokeWidth}
                    onChange={(e) => setStrokeWidth(Number(e.target.value))}
                    className="w-24 accent-[#287FF5]"
                  />
                </label>

                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={strokes.length === 0}
                    onClick={handleUndoStroke}
                    aria-label="Undo goresan"
                    className="min-w-[36px] min-h-[36px] rounded-xl border border-[#E8EDF4] bg-white hover:bg-[#F7F9FC] flex items-center justify-center text-[#172033] disabled:opacity-35"
                  >
                    <Undo2 className="w-4 h-4" />
                  </button>
                  <button
                    type="button"
                    disabled={strokes.length === 0}
                    onClick={handleClearCanvas}
                    aria-label="Hapus semua"
                    className="min-w-[36px] min-h-[36px] rounded-xl border border-[#E8EDF4] bg-white hover:bg-[#FFF1F1] hover:text-[#EB6464] flex items-center justify-center text-[#7A8495] disabled:opacity-35"
                  >
                    <Eraser className="w-4 h-4" />
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void handleUploadSignaturePhoto(file);
                  e.target.value = '';
                }}
                className="sr-only"
              />
              <button
                type="button"
                disabled={extracting}
                onClick={() => fileInputRef.current?.click()}
                className="w-full rounded-2xl border-2 border-dashed border-[#CBD5E1] hover:border-[#287FF5] bg-[#FAFBFD] p-5 flex flex-col items-center justify-center gap-2 text-center min-h-[140px]"
              >
                {extracting ? (
                  <>
                    <Loader2 className="w-6 h-6 text-[#287FF5] animate-spin" />
                    <span className="text-xs font-semibold text-[#172033]">
                      Menghapus latar kertas otomatis...
                    </span>
                  </>
                ) : extractedDataUrl ? (
                  <div className="space-y-2 w-full flex flex-col items-center">
                    <div
                      className="rounded-xl p-3 border border-[#E8EDF4] max-w-full"
                      style={{
                        backgroundImage:
                          'linear-gradient(45deg, #f1f5f9 25%, transparent 25%), linear-gradient(-45deg, #f1f5f9 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #f1f5f9 75%), linear-gradient(-45deg, transparent 75%, #f1f5f9 75%)',
                        backgroundSize: '12px 12px',
                        backgroundPosition: '0 0, 0 6px, 6px -6px, -6px 0px',
                      }}
                    >
                      <img
                        src={extractedDataUrl}
                        alt="Pratinjau tanda tangan transparan"
                        className="max-h-24 max-w-full object-contain"
                      />
                    </div>
                    <span className="text-[11px] font-medium text-[#287FF5]">
                      Ketuk untuk ganti foto TTD
                    </span>
                  </div>
                ) : (
                  <>
                    <Upload className="w-6 h-6 text-[#287FF5]" />
                    <span className="text-xs font-semibold text-[#172033]">
                      Pilih Foto Tanda Tangan di Kertas Putih
                    </span>
                    <span className="text-[11px] text-[#7A8495]">
                      Latar kertas dihapus otomatis sehingga hanya goresan tinta yang tersisa
                    </span>
                  </>
                )}
              </button>
              {uploadError && <p className="text-xs text-[#EB6464]">{uploadError}</p>}
            </div>
          )}

          {/* Label & Save preset option */}
          <div className="flex flex-col sm:flex-row sm:items-center gap-3 pt-1">
            <input
              type="text"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder="Nama TTD (opsional, mis. Paraf / Resmi)"
              className="flex-1 rounded-xl border border-[#E8EDF4] bg-[#F7F9FC] focus:bg-white focus:border-[#287FF5] px-3 py-2 text-xs text-[#172033] min-h-[38px]"
            />
            <label className="inline-flex items-center gap-2 text-xs text-[#172033] cursor-pointer shrink-0">
              <input
                type="checkbox"
                checked={saveToCollection}
                onChange={(e) => setSaveToCollection(e.target.checked)}
                className="w-4 h-4 accent-[#287FF5]"
              />
              Simpan ke Koleksi
            </label>
          </div>
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 border-t border-[#E8EDF4] bg-[#F7F9FC] flex items-center justify-end gap-2.5 pb-safe">
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl border border-[#E8EDF4] bg-white hover:bg-[#F2F5FA] px-4 py-2 text-xs font-semibold text-[#7A8495] min-h-[42px]"
          >
            Batal
          </button>
          <button
            type="button"
            disabled={
              (mode === 'draw' && strokes.length === 0) ||
              (mode === 'upload' && !extractedDataUrl) ||
              extracting
            }
            onClick={handleConfirmUseSignature}
            className="btn-press inline-flex items-center gap-1.5 rounded-xl bg-[#287FF5] hover:bg-[#1C6FE0] disabled:opacity-45 px-5 py-2 text-xs font-semibold text-white min-h-[42px]"
          >
            <Check className="w-4 h-4" />
            Gunakan TTD
          </button>
        </div>
      </div>
    </div>
  );
};
