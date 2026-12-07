import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  Download,
  Image as ImageIcon,
  Loader2,
  Share2,
  X,
} from 'lucide-react';
import {
  EXPORT_RESOLUTION_PRESETS,
  JPG_QUALITY_PRESETS,
  planLongImageChunks,
  renderLongImageChunksToJpegBlobs,
  renderLongImagePreviewDataUrl,
  saveLongImageArtifacts,
  shareLongImageArtifacts,
  type ExportResolutionPreset,
  type JpgQualityPreset,
} from '../services/longImageService';
import type { DocumentPage } from '../types/document';
import { PrimaryButton, SecondaryButton } from './ui/DesignPrimitives';

interface LongImageModalProps {
  open: boolean;
  docName: string;
  pages: DocumentPage[];
  onClose: () => void;
  onToast: (message: string, tone?: 'info' | 'success' | 'error') => void;
}

interface OrderedPageItem {
  page: DocumentPage;
  selected: boolean;
}

export const LongImageModal: React.FC<LongImageModalProps> = ({
  open,
  docName,
  pages,
  onClose,
  onToast,
}) => {
  const [items, setItems] = useState<OrderedPageItem[]>([]);
  const [gapPx, setGapPx] = useState<number>(20);
  const [qualityPreset, setQualityPreset] = useState<JpgQualityPreset>('standard');
  const [resolutionPreset, setResolutionPreset] = useState<ExportResolutionPreset>('hd');
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewTruncated, setPreviewTruncated] = useState(false);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [exportingMode, setExportingMode] = useState<'save' | 'share' | null>(null);
  const [progressLabel, setProgressLabel] = useState('');

  useEffect(() => {
    if (!open) return;
    setItems(pages.map((page) => ({ page, selected: true })));
  }, [open, pages]);

  const selectedPages = useMemo(
    () => items.filter((item) => item.selected).map((item) => item.page),
    [items]
  );

  const stitchPlan = useMemo(
    () =>
      planLongImageChunks(
        selectedPages.map((p) => ({ id: p.id, width: p.width, height: p.height })),
        {
          targetWidth: EXPORT_RESOLUTION_PRESETS[resolutionPreset].maxWidth,
          gapPx,
          paddingPx: 16,
        }
      ),
    [selectedPages, resolutionPreset, gapPx]
  );

  useEffect(() => {
    if (!open) return;
    if (selectedPages.length === 0) {
      setPreviewUrl(null);
      setPreviewTruncated(false);
      return;
    }

    let cancelled = false;
    setLoadingPreview(true);
    const timer = window.setTimeout(() => {
      void renderLongImagePreviewDataUrl(selectedPages, { gapPx, paddingPx: 16 })
        .then((res) => {
          if (!cancelled) {
            setPreviewUrl(res.dataUrl);
            setPreviewTruncated(res.truncated);
          }
        })
        .catch(() => {
          if (!cancelled) setPreviewUrl(null);
        })
        .finally(() => {
          if (!cancelled) setLoadingPreview(false);
        });
    }, 90);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, selectedPages, gapPx]);

  if (!open) return null;

  const toggleSelect = (pageId: string) => {
    setItems((prev) =>
      prev.map((it) => (it.page.id === pageId ? { ...it, selected: !it.selected } : it))
    );
  };

  const moveItem = (idx: number, delta: -1 | 1) => {
    const nextIdx = idx + delta;
    if (nextIdx < 0 || nextIdx >= items.length) return;
    setItems((prev) => {
      const next = [...prev];
      const [moved] = next.splice(idx, 1);
      next.splice(nextIdx, 0, moved);
      return next;
    });
  };

  const handleRunExport = async (mode: 'save' | 'share') => {
    if (selectedPages.length === 0) {
      onToast('Pilih minimal 1 halaman untuk membuat Long Image.', 'info');
      return;
    }

    setExportingMode(mode);
    setProgressLabel('Menyiapkan penggabungan vertikal...');
    try {
      const { artifacts } = await renderLongImageChunksToJpegBlobs(
        selectedPages,
        docName,
        {
          targetWidth: EXPORT_RESOLUTION_PRESETS[resolutionPreset].maxWidth,
          gapPx,
          paddingPx: 16,
          quality: JPG_QUALITY_PRESETS[qualityPreset].quality,
          backgroundColor: '#FFFFFF',
        },
        (label) => setProgressLabel(label)
      );

      if (mode === 'share') {
        const res = await shareLongImageArtifacts(artifacts, docName);
        onToast(
          artifacts.length > 1
            ? `Long Image (${artifacts.length} bagian JPG) siap ${res === 'shared' ? 'dibagikan' : 'diunduh'}.`
            : `Long Image JPG siap ${res === 'shared' ? 'dibagikan' : 'diunduh'}.`,
          'success'
        );
      } else {
        const res = await saveLongImageArtifacts(artifacts);
        onToast(
          artifacts.length > 1
            ? `${res.savedCount} bagian Long Image JPG berhasil disimpan.`
            : `Long Image "${artifacts[0].fileName}" berhasil disimpan.`,
          'success'
        );
      }
      onClose();
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : 'Gagal membuat Long Image JPG.',
        'error'
      );
    } finally {
      setExportingMode(null);
      setProgressLabel('');
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-[#172033]/50 backdrop-blur-xs p-0 sm:p-4"
      onClick={onClose}
    >
      <div
        className="animate-sheet-up w-full sm:max-w-3xl rounded-t-3xl sm:rounded-3xl bg-white border border-[#E8EDF4] shadow-xl overflow-hidden max-h-[92vh] flex flex-col pb-safe"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 py-4 border-b border-[#E8EDF4] flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-[#EAF3FF] text-[#287FF5] flex items-center justify-center shrink-0">
              <ImageIcon className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h2 className="font-display text-base font-bold text-[#172033] truncate">
                Gabungkan Long Image (Vertikal)
              </h2>
              <p className="text-[11px] text-[#7A8495]">
                Pilih &amp; urutkan halaman untuk digabungkan menjadi JPG panjang berkualitas tinggi.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Tutup Long Image"
            className="p-2 rounded-xl text-[#7A8495] hover:bg-[#F7F9FC]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 overflow-y-auto grid grid-cols-1 md:grid-cols-2 gap-5 flex-1">
          {/* Left: Page selection, reorder & export controls */}
          <div className="space-y-4">
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-[#172033]">
                  Halaman Dipilih ({selectedPages.length}/{items.length})
                </span>
                <button
                  type="button"
                  onClick={() => {
                    const allSelected = selectedPages.length === items.length;
                    setItems((prev) => prev.map((it) => ({ ...it, selected: !allSelected })));
                  }}
                  className="text-xs font-semibold text-[#287FF5] hover:underline"
                >
                  {selectedPages.length === items.length ? 'Batal Semua' : 'Pilih Semua'}
                </button>
              </div>

              <div className="max-h-52 overflow-y-auto space-y-1.5 pr-1">
                {items.map((item, idx) => (
                  <div
                    key={item.page.id}
                    className={`flex items-center justify-between gap-2 rounded-2xl border p-2 transition-colors ${
                      item.selected
                        ? 'border-[#287FF5]/45 bg-[#F7FAFF]'
                        : 'border-[#E8EDF4] bg-white opacity-65'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => toggleSelect(item.page.id)}
                      className="flex items-center gap-2.5 flex-1 min-w-0 text-left"
                    >
                      <span
                        className={`w-5 h-5 rounded-md border flex items-center justify-center shrink-0 ${
                          item.selected
                            ? 'bg-[#287FF5] border-[#287FF5] text-white'
                            : 'border-[#CBD5E1] bg-white'
                        }`}
                      >
                        {item.selected && <Check className="w-3.5 h-3.5" />}
                      </span>
                      <img
                        src={item.page.thumbnailImage || item.page.processedImage}
                        alt={`Halaman ${idx + 1}`}
                        className="w-9 h-11 rounded-lg object-cover border border-[#E8EDF4] shrink-0 bg-white"
                      />
                      <div className="min-w-0">
                        <p className="text-xs font-semibold text-[#172033] truncate">
                          Urutan #{idx + 1}
                        </p>
                        <p className="text-[10px] font-mono text-[#7A8495]">
                          {item.page.width} × {item.page.height} px
                        </p>
                      </div>
                    </button>

                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        disabled={idx === 0}
                        onClick={() => moveItem(idx, -1)}
                        aria-label={`Pindah halaman ${idx + 1} ke atas`}
                        className="p-1.5 rounded-lg border border-[#E8EDF4] bg-white hover:bg-[#F7F9FC] disabled:opacity-30"
                      >
                        <ArrowUp className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={idx === items.length - 1}
                        onClick={() => moveItem(idx, 1)}
                        aria-label={`Pindah halaman ${idx + 1} ke bawah`}
                        className="p-1.5 rounded-lg border border-[#E8EDF4] bg-white hover:bg-[#F7F9FC] disabled:opacity-30"
                      >
                        <ArrowDown className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Spacing & Export settings */}
            <div className="grid grid-cols-2 gap-3">
              <label className="space-y-1">
                <span className="text-xs font-medium text-[#7A8495]">Jarak Antar Halaman</span>
                <select
                  value={gapPx}
                  onChange={(e) => setGapPx(Number(e.target.value))}
                  className="w-full rounded-xl border border-[#E8EDF4] bg-white px-3 py-2 text-xs font-medium text-[#172033] min-h-[38px]"
                >
                  <option value={0}>Tanpa Jarak (0 px)</option>
                  <option value={12}>Rapat (12 px)</option>
                  <option value={20}>Standar (20 px)</option>
                  <option value={36}>Lebar (36 px)</option>
                </select>
              </label>

              <label className="space-y-1">
                <span className="text-xs font-medium text-[#7A8495]">Resolusi Lebar</span>
                <select
                  value={resolutionPreset}
                  onChange={(e) => setResolutionPreset(e.target.value as ExportResolutionPreset)}
                  className="w-full rounded-xl border border-[#E8EDF4] bg-white px-3 py-2 text-xs font-medium text-[#172033] min-h-[38px]"
                >
                  {(Object.keys(EXPORT_RESOLUTION_PRESETS) as ExportResolutionPreset[]).map((k) => (
                    <option key={k} value={k}>
                      {EXPORT_RESOLUTION_PRESETS[k].label}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div className="space-y-1.5">
              <span className="text-xs font-medium text-[#7A8495]">Kualitas JPG</span>
              <div className="grid grid-cols-3 gap-2">
                {(Object.keys(JPG_QUALITY_PRESETS) as JpgQualityPreset[]).map((k) => {
                  const preset = JPG_QUALITY_PRESETS[k];
                  const active = qualityPreset === k;
                  return (
                    <button
                      key={k}
                      type="button"
                      onClick={() => setQualityPreset(k)}
                      className={`rounded-xl border px-2.5 py-2 text-left transition-colors ${
                        active
                          ? 'border-[#287FF5] bg-[#EAF3FF] text-[#287FF5]'
                          : 'border-[#E8EDF4] bg-white text-[#172033]'
                      }`}
                    >
                      <p className="text-xs font-semibold">{preset.label}</p>
                      <p className="text-[10px] font-mono text-[#7A8495]">
                        {Math.round(preset.quality * 100)}%
                      </p>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Output dimension summary & memory-safety split warning */}
            {selectedPages.length > 0 && (
              <div className="rounded-2xl bg-[#F7F9FC] border border-[#E8EDF4] p-3 text-xs space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-[#7A8495]">Estimasi Output</span>
                  <span className="font-mono font-semibold text-[#172033]">
                    {stitchPlan.chunks.length > 1
                      ? `${stitchPlan.chunks.length} bagian · lebar ${stitchPlan.targetWidth} px`
                      : `${stitchPlan.targetWidth} × ${stitchPlan.unsplitHeight} px`}
                  </span>
                </div>
                {stitchPlan.exceedsSafeLimit && stitchPlan.warningMessage && (
                  <div className="flex items-start gap-2 rounded-xl bg-[#FFF8EB] border border-[#F5D08A] p-2.5 text-[11px] text-[#9A630A]">
                    <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                    <span>{stitchPlan.warningMessage}</span>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Right: Controlled Downsampled Vertical Preview */}
          <div className="flex flex-col space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-[#172033]">Pratinjau Vertikal</span>
              {loadingPreview && (
                <span className="inline-flex items-center gap-1 text-[11px] text-[#287FF5]">
                  <Loader2 className="w-3 h-3 animate-spin" />
                  Menyusun...
                </span>
              )}
            </div>
            <div className="flex-1 min-h-[240px] max-h-[420px] overflow-y-auto rounded-2xl border border-[#E8EDF4] bg-[#F2F5FA] p-3 flex flex-col items-center">
              {previewUrl ? (
                <>
                  <img
                    src={previewUrl}
                    alt="Pratinjau Long Image"
                    className="w-full max-w-[260px] rounded-xl bg-white shadow-soft border border-[#E8EDF4]"
                  />
                  {previewTruncated && (
                    <p className="mt-2 text-[11px] text-[#7A8495] text-center">
                      Pratinjau dibatasi agar ringan — seluruh {selectedPages.length} halaman tetap diekspor penuh.
                    </p>
                  )}
                </>
              ) : (
                <div className="my-auto text-center text-xs text-[#7A8495] p-6">
                  Pilih minimal 1 halaman untuk melihat pratinjau Long Image.
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Footer Actions */}
        <div className="px-5 py-3.5 border-t border-[#E8EDF4] bg-[#F7F9FC] flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-[#7A8495] truncate">
            {progressLabel ||
              (stitchPlan.chunks.length > 1
                ? `Siap mengekspor ${stitchPlan.chunks.length} file JPG aman memori`
                : 'Format JPG valid · latar putih bersih')}
          </span>
          <div className="flex items-center gap-2 ml-auto">
            <SecondaryButton
              size="sm"
              disabled={selectedPages.length === 0 || exportingMode !== null}
              loading={exportingMode === 'save'}
              onClick={() => void handleRunExport('save')}
            >
              <Download className="w-3.5 h-3.5 text-[#287FF5]" />
              Simpan JPG
            </SecondaryButton>
            <PrimaryButton
              size="sm"
              disabled={selectedPages.length === 0 || exportingMode !== null}
              loading={exportingMode === 'share'}
              onClick={() => void handleRunExport('share')}
            >
              <Share2 className="w-3.5 h-3.5" />
              Bagikan Long Image
            </PrimaryButton>
          </div>
        </div>
      </div>
    </div>
  );
};
