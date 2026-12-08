import React, { useState } from 'react';
import {
  Check,
  CopyPlus,
  ExternalLink,
  FileText,
  MoreVertical,
  Pencil,
  RotateCcw,
  Share2,
  Star,
  Trash2,
  X,
} from 'lucide-react';
import { getActiveDocumentOcrText } from '../services/documentIntelligenceService';
import type { ScannedDocument } from '../types/document';
import { formatBytes, formatDocumentDate } from '../utils/formatters';
import { BottomSheet } from './ui/DesignPrimitives';

export interface DocumentCardProps {
  doc: ScannedDocument;
  viewMode?: 'grid' | 'list';
  folderName?: string;
  searchMatchHint?: string;
  onOpen: (doc: ScannedDocument) => void;
  onRename: (id: string, newName: string) => Promise<void>;
  onDuplicate: (doc: ScannedDocument) => Promise<void>;
  onToggleFavorite: (doc: ScannedDocument) => Promise<void>;
  onDelete: (doc: ScannedDocument) => void;
  onRestore?: (doc: ScannedDocument) => Promise<void>;
  onShare: (doc: ScannedDocument) => Promise<void>;
  selectable?: boolean;
  selected?: boolean;
  onToggleSelect?: (id: string) => void;
}

export const DocumentCard: React.FC<DocumentCardProps> = ({
  doc,
  viewMode = 'grid',
  folderName,
  searchMatchHint,
  onOpen,
  onRename,
  onDuplicate,
  onToggleFavorite,
  onDelete,
  onRestore,
  onShare,
  selectable = false,
  selected = false,
  onToggleSelect,
}) => {
  const [menuOpen, setMenuOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [draftName, setDraftName] = useState(doc.name);
  const [busyShare, setBusyShare] = useState(false);

  const thumb = doc.pages[0]?.thumbnailImage || doc.pages[0]?.processedImage;
  const hasOcr = Boolean(getActiveDocumentOcrText(doc).trim().length > 0);
  const needsReview = Boolean(doc.intelligence?.needsReview && !doc.ocrReviewedAt && hasOcr);

  const handleRenameSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = draftName.trim();
    if (!trimmed) return;
    await onRename(doc.id, trimmed);
    setRenaming(false);
  };

  const handleShareClick = async () => {
    setMenuOpen(false);
    setBusyShare(true);
    try {
      await onShare(doc);
    } finally {
      setBusyShare(false);
    }
  };

  const handlePrimaryClick = () => {
    if (selectable && onToggleSelect) {
      onToggleSelect(doc.id);
    } else if (!renaming) {
      onOpen(doc);
    }
  };

  const renderActionSheet = () => (
    <BottomSheet
      open={menuOpen}
      onClose={() => setMenuOpen(false)}
      title={doc.name}
    >
      <div className="space-y-1">
        <button
          type="button"
          onClick={() => {
            setMenuOpen(false);
            onOpen(doc);
          }}
          className="w-full flex items-center gap-3 px-3.5 py-3 rounded-2xl text-sm font-medium text-[#172033] hover:bg-[#F7F9FC] min-h-[46px]"
        >
          <ExternalLink className="w-4 h-4 text-[#287FF5]" />
          Buka Dokumen
        </button>

        {!doc.isTrashed && (
          <>
            <button
              type="button"
              onClick={() => {
                setMenuOpen(false);
                void onToggleFavorite(doc);
              }}
              className="w-full flex items-center gap-3 px-3.5 py-3 rounded-2xl text-sm font-medium text-[#172033] hover:bg-[#F7F9FC] min-h-[46px]"
            >
              <Star
                className={`w-4 h-4 ${
                  doc.isFavorite ? 'fill-[#F2B94B] text-[#F2B94B]' : 'text-[#7A8495]'
                }`}
              />
              {doc.isFavorite ? 'Hapus dari Favorit' : 'Tandai Favorit'}
            </button>

            <button
              type="button"
              onClick={() => {
                setMenuOpen(false);
                setDraftName(doc.name);
                setRenaming(true);
              }}
              className="w-full flex items-center gap-3 px-3.5 py-3 rounded-2xl text-sm font-medium text-[#172033] hover:bg-[#F7F9FC] min-h-[46px]"
            >
              <Pencil className="w-4 h-4 text-[#7A8495]" />
              Ganti Nama
            </button>

            <button
              type="button"
              onClick={() => {
                setMenuOpen(false);
                void onDuplicate(doc);
              }}
              className="w-full flex items-center gap-3 px-3.5 py-3 rounded-2xl text-sm font-medium text-[#172033] hover:bg-[#F7F9FC] min-h-[46px]"
            >
              <CopyPlus className="w-4 h-4 text-[#7A8495]" />
              Duplikasi Dokumen
            </button>

            <button
              type="button"
              disabled={busyShare}
              onClick={() => void handleShareClick()}
              className="w-full flex items-center gap-3 px-3.5 py-3 rounded-2xl text-sm font-medium text-[#172033] hover:bg-[#F7F9FC] disabled:opacity-50 min-h-[46px]"
            >
              <Share2 className="w-4 h-4 text-[#287FF5]" />
              {busyShare ? 'Menyiapkan PDF...' : 'Bagikan / Unduh PDF'}
            </button>
          </>
        )}

        {doc.isTrashed && onRestore && (
          <button
            type="button"
            onClick={() => {
              setMenuOpen(false);
              void onRestore(doc);
            }}
            className="w-full flex items-center gap-3 px-3.5 py-3 rounded-2xl text-sm font-semibold text-[#38B87C] hover:bg-[#EAF8F1] min-h-[46px]"
          >
            <RotateCcw className="w-4 h-4" />
            Pulihkan Dokumen
          </button>
        )}

        <div className="my-1.5 border-t border-[#E8EDF4]" />

        <button
          type="button"
          onClick={() => {
            setMenuOpen(false);
            onDelete(doc);
          }}
          className="w-full flex items-center gap-3 px-3.5 py-3 rounded-2xl text-sm font-semibold text-[#EB6464] hover:bg-[#FDEFEF] min-h-[46px]"
        >
          <Trash2 className="w-4 h-4" />
          {doc.isTrashed ? 'Hapus Permanen' : 'Pindahkan ke Sampah'}
        </button>
      </div>
    </BottomSheet>
  );

  // Minimalist List Item (matches visual reference Recent Docs rows)
  if (viewMode === 'list') {
    return (
      <>
        <article
          className={`group rounded-2xl bg-white border transition-all px-3.5 py-3 flex items-center gap-3.5 ${
            selected
              ? 'border-[#287FF5] ring-2 ring-[#287FF5]/15'
              : 'border-[#E8EDF4] hover:border-[#4B9BFF]/60 shadow-soft'
          }`}
        >
          {selectable && (
            <button
              type="button"
              onClick={() => onToggleSelect?.(doc.id)}
              aria-label={`Pilih ${doc.name}`}
              className={`w-6 h-6 rounded-lg border-2 flex items-center justify-center shrink-0 transition-colors ${
                selected
                  ? 'bg-[#287FF5] border-[#287FF5] text-white'
                  : 'bg-white border-[#CBD5E1]'
              }`}
            >
              {selected && <Check className="w-3.5 h-3.5" />}
            </button>
          )}

          {/* Crisp Framed Document Thumbnail */}
          <button
            type="button"
            onClick={handlePrimaryClick}
            className="w-[52px] h-[66px] rounded-xl bg-[#F7F9FC] border border-[#E8EDF4] overflow-hidden shrink-0 flex items-center justify-center"
          >
            {thumb ? (
              <img
                src={thumb}
                alt={`Pratinjau ${doc.name}`}
                referrerPolicy="no-referrer"
                loading="lazy"
                className="w-full h-full object-cover transition-transform duration-200 group-hover:scale-[1.03]"
              />
            ) : (
              <FileText className="w-6 h-6 text-[#287FF5]/70" />
            )}
          </button>

          {/* Document Details */}
          <div className="min-w-0 flex-1">
            {renaming ? (
              <form
                onSubmit={(e) => void handleRenameSubmit(e)}
                className="flex items-center gap-1.5"
              >
                <input
                  type="text"
                  value={draftName}
                  onChange={(e) => setDraftName(e.target.value)}
                  autoFocus
                  maxLength={120}
                  className="flex-1 min-w-0 rounded-xl border border-[#287FF5] bg-white px-2.5 py-1.5 text-sm text-[#172033] min-h-[36px]"
                />
                <button
                  type="submit"
                  className="p-2 rounded-xl bg-[#287FF5] text-white min-w-[36px] min-h-[36px] flex items-center justify-center"
                  aria-label="Simpan nama"
                >
                  <Check className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={() => setRenaming(false)}
                  className="p-2 rounded-xl bg-[#F7F9FC] text-[#7A8495] min-w-[36px] min-h-[36px] flex items-center justify-center"
                  aria-label="Batal"
                >
                  <X className="w-4 h-4" />
                </button>
              </form>
            ) : (
              <button
                type="button"
                onClick={handlePrimaryClick}
                className="text-left w-full block"
              >
                <h3 className="font-display text-sm font-semibold text-[#172033] truncate group-hover:text-[#287FF5] transition-colors">
                  {doc.name}
                </h3>
                <p className="mt-0.5 text-xs text-[#7A8495] truncate">
                  {formatDocumentDate(doc.updatedAt || doc.createdAt)}
                </p>
                <div className="mt-1 flex items-center flex-wrap gap-x-2 gap-y-0.5 text-xs text-[#7A8495]">
                  <span className="inline-flex items-center gap-1 font-mono tabular-nums text-[#172033]/80">
                    <FileText className="w-3.5 h-3.5 text-[#7A8495]" />
                    {doc.pageCount}
                  </span>
                  {doc.category && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>{doc.category}</span>
                    </>
                  )}
                  {folderName && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>{folderName}</span>
                    </>
                  )}
                  {hasOcr && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="text-[#287FF5] font-medium">OCR</span>
                    </>
                  )}
                  {needsReview && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="text-[#B4690E] font-medium">Perlu Cek</span>
                    </>
                  )}
                </div>
                {searchMatchHint && (
                  <p className="mt-1 text-[11px] text-[#287FF5] font-medium truncate">
                    {searchMatchHint}
                  </p>
                )}
              </button>
            )}
          </div>

          {/* Right Quick Actions */}
          <div className="flex items-center gap-0.5 shrink-0">
            {!doc.isTrashed && (
              <button
                type="button"
                onClick={() => void onToggleFavorite(doc)}
                aria-label={doc.isFavorite ? 'Hapus dari favorit' : 'Tambah ke favorit'}
                className="btn-press w-10 h-10 rounded-xl hover:bg-[#F7F9FC] flex items-center justify-center"
              >
                <Star
                  className={`w-4 h-4 ${
                    doc.isFavorite
                      ? 'fill-[#F2B94B] text-[#F2B94B]'
                      : 'text-[#7A8495]/70 hover:text-[#F2B94B]'
                  }`}
                />
              </button>
            )}
            <button
              type="button"
              onClick={() => setMenuOpen(true)}
              aria-label={`Opsi untuk ${doc.name}`}
              className="btn-press w-10 h-10 rounded-xl text-[#7A8495] hover:bg-[#F7F9FC] hover:text-[#172033] flex items-center justify-center"
            >
              <MoreVertical className="w-4 h-4" />
            </button>
          </div>
        </article>
        {renderActionSheet()}
      </>
    );
  }

  // Minimalist Grid Card
  return (
    <>
      <article
        className={`group rounded-3xl bg-white border transition-all overflow-hidden flex flex-col ${
          selected
            ? 'border-[#287FF5] ring-2 ring-[#287FF5]/15'
            : 'border-[#E8EDF4] hover:border-[#4B9BFF]/70 shadow-soft'
        }`}
      >
        <div
          onClick={handlePrimaryClick}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              handlePrimaryClick();
            }
          }}
          className="relative aspect-[4/4.6] bg-[#F7F9FC] overflow-hidden cursor-pointer flex items-center justify-center p-3"
        >
          {thumb ? (
            <img
              src={thumb}
              alt={`Pratinjau ${doc.name}`}
              referrerPolicy="no-referrer"
              loading="lazy"
              className="w-full h-full object-cover rounded-2xl border border-[#E8EDF4] transition-transform duration-200 group-hover:scale-[1.02]"
            />
          ) : (
            <div className="w-full h-full rounded-2xl border border-[#E8EDF4] bg-white flex flex-col items-center justify-center gap-2 text-[#287FF5]/70">
              <FileText className="w-10 h-10" />
              <span className="text-xs font-medium text-[#7A8495]">PDF</span>
            </div>
          )}

          {selectable && (
            <div
              className={`absolute top-4 left-4 w-6 h-6 rounded-lg border-2 flex items-center justify-center transition-colors ${
                selected
                  ? 'bg-[#287FF5] border-[#287FF5] text-white'
                  : 'bg-white/95 border-[#CBD5E1]'
              }`}
            >
              {selected && <Check className="w-3.5 h-3.5" />}
            </div>
          )}

          {!doc.isTrashed && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                void onToggleFavorite(doc);
              }}
              aria-label={doc.isFavorite ? 'Hapus favorit' : 'Tandai favorit'}
              className="btn-press absolute top-4 right-4 w-9 h-9 rounded-full bg-white/92 backdrop-blur-xs border border-[#E8EDF4] flex items-center justify-center shadow-xs"
            >
              <Star
                className={`w-4 h-4 ${
                  doc.isFavorite ? 'fill-[#F2B94B] text-[#F2B94B]' : 'text-[#7A8495]'
                }`}
              />
            </button>
          )}
        </div>

        <div className="px-4 py-3.5 flex items-start justify-between gap-2 bg-white">
          <div className="min-w-0 flex-1">
            {renaming ? (
              <form
                onSubmit={(e) => void handleRenameSubmit(e)}
                className="flex items-center gap-1"
              >
                <input
                  type="text"
                  value={draftName}
                  onChange={(e) => setDraftName(e.target.value)}
                  autoFocus
                  maxLength={120}
                  className="flex-1 min-w-0 rounded-lg border border-[#287FF5] px-2 py-1 text-xs text-[#172033] min-h-[34px]"
                />
                <button
                  type="submit"
                  className="p-1.5 rounded-lg bg-[#287FF5] text-white min-w-[32px] min-h-[32px] flex items-center justify-center"
                  aria-label="Simpan"
                >
                  <Check className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setRenaming(false)}
                  className="p-1.5 rounded-lg bg-[#F7F9FC] text-[#7A8495] min-w-[32px] min-h-[32px] flex items-center justify-center"
                  aria-label="Batal"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </form>
            ) : (
              <button
                type="button"
                onClick={handlePrimaryClick}
                className="text-left w-full block"
              >
                <h3 className="font-display text-sm font-semibold text-[#172033] truncate group-hover:text-[#287FF5] transition-colors">
                  {doc.name}
                </h3>
                <div className="mt-1 flex items-center flex-wrap gap-x-1.5 gap-y-0.5 text-[11px] text-[#7A8495]">
                  <span className="font-mono tabular-nums">{doc.pageCount} hal</span>
                  <span aria-hidden="true">·</span>
                  <span>{formatBytes(doc.fileSizeBytes || 0)}</span>
                  {hasOcr && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="text-[#287FF5] font-medium">OCR</span>
                    </>
                  )}
                  {needsReview && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="text-[#B4690E] font-medium">Cek</span>
                    </>
                  )}
                </div>
                <p className="mt-0.5 text-[11px] text-[#7A8495] truncate">
                  {formatDocumentDate(doc.updatedAt || doc.createdAt)}
                </p>
                {searchMatchHint && (
                  <p className="mt-1 text-[11px] text-[#287FF5] font-medium truncate">
                    {searchMatchHint}
                  </p>
                )}
              </button>
            )}
          </div>

          <button
            type="button"
            onClick={() => setMenuOpen(true)}
            aria-label={`Opsi untuk ${doc.name}`}
            className="btn-press w-9 h-9 -mr-1.5 rounded-xl text-[#7A8495] hover:bg-[#F7F9FC] hover:text-[#172033] flex items-center justify-center shrink-0"
          >
            <MoreVertical className="w-4 h-4" />
          </button>
        </div>
      </article>
      {renderActionSheet()}
    </>
  );
};

export const DocumentListItem: React.FC<Omit<DocumentCardProps, 'viewMode'>> = (props) => (
  <DocumentCard {...props} viewMode="list" />
);
