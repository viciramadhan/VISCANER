import React from 'react';
import {
  Camera,
  Check,
  ImagePlus,
  Loader2,
  Trash2,
} from 'lucide-react';
import type { CornerPoints, DocumentPage, FilterMode } from '../../types/document';

export const FILTER_PRESETS: Array<{ id: FilterMode; label: string; cssFilter: string }> = [
  { id: 'original', label: 'Original', cssFilter: 'none' },
  { id: 'magic', label: 'Document Color', cssFilter: 'contrast(1.22) saturate(1.18) brightness(1.06)' },
  { id: 'enhance', label: 'Clean Document', cssFilter: 'contrast(1.36) brightness(1.1)' },
  { id: 'bw', label: 'Black & White', cssFilter: 'grayscale(1) contrast(1.95) brightness(1.12)' },
  { id: 'grayscale', label: 'Grayscale', cssFilter: 'grayscale(1) contrast(1.18)' },
  { id: 'receipt', label: 'Receipt', cssFilter: 'grayscale(1) contrast(1.65) brightness(1.08)' },
];

interface FilterSelectorProps {
  activeFilter: FilterMode;
  previewImage?: string;
  onSelect: (filter: FilterMode) => void;
}

export const FilterSelector: React.FC<FilterSelectorProps> = ({
  activeFilter,
  previewImage,
  onSelect,
}) => {
  return (
    <div className="flex items-center gap-2.5 overflow-x-auto no-scrollbar py-1">
      {FILTER_PRESETS.map((f) => {
        const isActive = activeFilter === f.id;
        return (
          <button
            key={f.id}
            type="button"
            onClick={() => onSelect(f.id)}
            className={`btn-press shrink-0 flex flex-col items-center gap-1.5 rounded-2xl p-1.5 transition-all min-w-[76px] ${
              isActive
                ? 'bg-[#EAF3FF] ring-2 ring-[#287FF5]'
                : 'bg-white border border-[#E8EDF4] hover:border-[#4B9BFF]'
            }`}
          >
            <div className="w-16 h-16 rounded-xl overflow-hidden bg-[#F7F9FC] flex items-center justify-center">
              {previewImage ? (
                <img
                  src={previewImage}
                  alt={f.label}
                  referrerPolicy="no-referrer"
                  style={{ filter: f.cssFilter }}
                  className="w-full h-full object-cover transition-[filter] duration-150"
                />
              ) : (
                <span className="text-[10px] font-medium text-[#7A8495]">{f.label}</span>
              )}
            </div>
            <span
              className={`text-[11px] font-semibold whitespace-nowrap ${
                isActive ? 'text-[#287FF5]' : 'text-[#172033]'
              }`}
            >
              {f.label}
            </span>
          </button>
        );
      })}
    </div>
  );
};

interface PageThumbnailProps {
  page: DocumentPage;
  index: number;
  active: boolean;
  onSelect: () => void;
  onDelete?: () => void;
  canDelete?: boolean;
}

export const PageThumbnail: React.FC<PageThumbnailProps> = ({
  page,
  index,
  active,
  onSelect,
  onDelete,
  canDelete = false,
}) => {
  return (
    <div
      className={`relative group shrink-0 rounded-2xl border-2 transition-all overflow-hidden bg-white ${
        active
          ? 'border-[#287FF5] shadow-soft'
          : 'border-[#E8EDF4] hover:border-[#4B9BFF]'
      }`}
    >
      <button
        type="button"
        onClick={onSelect}
        className="block w-[68px] h-[90px] sm:w-[76px] sm:h-[100px] overflow-hidden bg-[#F7F9FC]"
      >
        <img
          src={page.thumbnailImage || page.processedImage}
          alt={`Halaman ${index + 1}`}
          referrerPolicy="no-referrer"
          className="w-full h-full object-cover"
        />
      </button>
      <span
        className={`absolute bottom-1 left-1.5 font-mono text-[10px] font-semibold px-1.5 py-0.5 rounded-md ${
          active ? 'bg-[#287FF5] text-white' : 'bg-[#172033]/75 text-white'
        }`}
      >
        {index + 1}
      </span>
      {canDelete && onDelete && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onDelete();
          }}
          aria-label={`Hapus halaman ${index + 1}`}
          className="absolute top-1 right-1 w-6 h-6 rounded-full bg-white/95 text-[#EB6464] hover:bg-[#EB6464] hover:text-white flex items-center justify-center shadow-xs transition-colors"
        >
          <Trash2 className="w-3 h-3" />
        </button>
      )}
    </div>
  );
};

type CornerKey = keyof CornerPoints;

interface CropCanvasProps {
  imageSrc: string;
  corners: CornerPoints;
  zoom: number;
  pan: { x: number; y: number };
  quadValid: boolean;
  draggingCorner?: CornerKey | null;
  containerRef: React.RefObject<HTMLDivElement | null>;
  onPointerDownCorner: (key: CornerKey) => (e: React.PointerEvent) => void;
  onTouchStartCorner?: (key: CornerKey) => (e: React.TouchEvent) => void;
  onPointerMove: (e: React.PointerEvent) => void;
  onPointerUp: () => void;
  onPanStart: (e: React.PointerEvent) => void;
}

export const CropCanvas: React.FC<CropCanvasProps> = ({
  imageSrc,
  corners,
  zoom,
  pan,
  quadValid,
  draggingCorner = null,
  containerRef,
  onPointerDownCorner,
  onTouchStartCorner,
  onPointerMove,
  onPointerUp,
  onPanStart,
}) => {
  const strokeColor = quadValid ? '#287FF5' : '#EB6464';
  const fillColor = quadValid ? 'rgba(40, 127, 245, 0.14)' : 'rgba(235, 100, 100, 0.16)';

  const polygonPoints = [
    `${corners.topLeft.x * 100},${corners.topLeft.y * 100}`,
    `${corners.topRight.x * 100},${corners.topRight.y * 100}`,
    `${corners.bottomRight.x * 100},${corners.bottomRight.y * 100}`,
    `${corners.bottomLeft.x * 100},${corners.bottomLeft.y * 100}`,
  ].join(' ');

  const cornerEntries: Array<{ key: CornerKey; label: string }> = [
    { key: 'topLeft', label: 'Sudut kiri atas' },
    { key: 'topRight', label: 'Sudut kanan atas' },
    { key: 'bottomRight', label: 'Sudut kanan bawah' },
    { key: 'bottomLeft', label: 'Sudut kiri bawah' },
  ];

  const lockStageTouch = Boolean(draggingCorner) || zoom > 1;

  return (
    <div
      className={`relative flex items-center justify-center w-full px-5 py-3 sm:p-6 select-none ${
        lockStageTouch ? 'touch-none overflow-hidden' : 'touch-pan-y overflow-visible'
      }`}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onPointerDown={onPanStart}
    >
      <div
        ref={containerRef}
        className="relative inline-block max-w-full shadow-soft rounded-xl overflow-visible"
        style={{
          transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
          transformOrigin: 'center center',
        }}
      >
        <img
          src={imageSrc}
          alt="Pratinjau crop dokumen"
          referrerPolicy="no-referrer"
          draggable={false}
          className="block max-w-full max-h-[44vh] sm:max-h-[56vh] object-contain rounded-xl bg-white pointer-events-none select-none"
        />

        <svg
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          className="absolute inset-0 w-full h-full pointer-events-none"
        >
          <polygon
            points={polygonPoints}
            fill={fillColor}
            stroke={strokeColor}
            strokeWidth="0.65"
            vectorEffect="non-scaling-stroke"
          />
        </svg>

        {cornerEntries.map(({ key, label }) => {
          const pt = corners[key];
          const isActive = draggingCorner === key;
          return (
            <button
              key={key}
              type="button"
              onPointerDown={onPointerDownCorner(key)}
              onTouchStart={onTouchStartCorner ? onTouchStartCorner(key) : undefined}
              aria-label={label}
              style={{
                left: `${pt.x * 100}%`,
                top: `${pt.y * 100}%`,
                touchAction: 'none',
              }}
              className="absolute -translate-x-1/2 -translate-y-1/2 w-12 h-12 flex items-center justify-center touch-none cursor-grab active:cursor-grabbing z-20"
            >
              <span
                className={`w-6 h-6 rounded-full bg-white border-[3px] shadow-md transition-transform ${
                  isActive ? 'scale-125 ring-4 ring-[#287FF5]/25' : ''
                } ${quadValid ? 'border-[#287FF5]' : 'border-[#EB6464]'}`}
              />
            </button>
          );
        })}
      </div>
    </div>
  );
};

interface CameraControlsProps {
  captureMode: 'single' | 'multi' | 'batch';
  onChangeMode: (mode: 'single' | 'multi' | 'batch') => void;
  capturedCount: number;
  lastThumbnail?: string;
  capturing: boolean;
  cameraReady: boolean;
  onShutter: () => void;
  onOpenGallery: () => void;
  onFinishSession: () => void;
}

export const CameraControls: React.FC<CameraControlsProps> = ({
  captureMode,
  onChangeMode,
  capturedCount,
  lastThumbnail,
  capturing,
  cameraReady,
  onShutter,
  onOpenGallery,
  onFinishSession,
}) => {
  return (
    <div className="bg-white border-t border-[#E8EDF4] px-4 pt-3 pb-4 pb-safe space-y-3">
      {/* Single / Multi / Batch Mode Selector */}
      <div className="flex items-center justify-center">
        <div className="inline-flex items-center gap-1 p-1 rounded-full bg-[#F2F5FA]">
          {(
            [
              ['single', 'Single Page'],
              ['multi', 'Multi Page'],
              ['batch', 'Batch'],
            ] as const
          ).map(([mode, label]) => (
            <button
              key={mode}
              type="button"
              onClick={() => onChangeMode(mode)}
              className={`px-3.5 py-1.5 text-xs font-semibold rounded-full transition-colors whitespace-nowrap min-h-[34px] ${
                captureMode === mode
                  ? 'bg-[#287FF5] text-white shadow-xs'
                  : 'text-[#7A8495] hover:text-[#172033]'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* Gallery — Large Circular Blue-Ring Shutter — Done / Counter */}
      <div className="max-w-md mx-auto flex items-center justify-between gap-4 px-2">
        <button
          type="button"
          onClick={onOpenGallery}
          aria-label="Pilih foto dari galeri"
          className="btn-press w-12 h-12 rounded-2xl bg-[#F7F9FC] border border-[#E8EDF4] hover:border-[#287FF5] text-[#172033] flex flex-col items-center justify-center gap-0.5 shrink-0"
        >
          <ImagePlus className="w-5 h-5 text-[#287FF5]" />
          <span className="text-[9px] font-medium text-[#7A8495]">Galeri</span>
        </button>

        <button
          type="button"
          disabled={!cameraReady || capturing}
          onClick={onShutter}
          aria-label="Tangkap halaman"
          className="btn-press relative w-[74px] h-[74px] rounded-full bg-white border-[4px] border-[#287FF5] shadow-fab flex items-center justify-center disabled:opacity-50 shrink-0"
        >
          <span className="w-[56px] h-[56px] rounded-full bg-[#287FF5] hover:bg-[#1C6FE0] flex items-center justify-center text-white transition-colors">
            {capturing ? (
              <Loader2 className="w-6 h-6 animate-spin" />
            ) : (
              <Camera className="w-6 h-6" />
            )}
          </span>
        </button>

        {capturedCount > 0 ? (
          <button
            type="button"
            onClick={onFinishSession}
            className="btn-press relative h-12 min-w-[64px] px-3 rounded-2xl bg-[#287FF5] hover:bg-[#1C6FE0] text-white flex items-center justify-center gap-1.5 font-semibold text-xs shadow-xs shrink-0"
          >
            {lastThumbnail && (
              <img
                src={lastThumbnail}
                alt="Terakhir dipindai"
                className="w-7 h-7 rounded-lg object-cover border border-white/40"
              />
            )}
            <span className="font-mono tabular-nums">{capturedCount}</span>
            <Check className="w-4 h-4" />
          </button>
        ) : (
          <div className="w-12 h-12 shrink-0" aria-hidden="true" />
        )}
      </div>
    </div>
  );
};
