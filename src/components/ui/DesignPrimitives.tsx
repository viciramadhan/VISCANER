import React from 'react';
import { AlertCircle, Loader2, Search, X } from 'lucide-react';

interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  loading?: boolean;
  fullWidth?: boolean;
  size?: 'sm' | 'md' | 'lg';
}

export const PrimaryButton: React.FC<ButtonProps> = ({
  children,
  className = '',
  loading = false,
  fullWidth = false,
  size = 'md',
  disabled,
  type = 'button',
  ...rest
}) => {
  const sizeCls =
    size === 'sm'
      ? 'px-3.5 py-2 text-xs min-h-[38px] rounded-xl'
      : size === 'lg'
        ? 'px-6 py-3.5 text-sm min-h-[50px] rounded-2xl'
        : 'px-4 py-2.5 text-sm min-h-[44px] rounded-xl';

  return (
    <button
      type={type}
      disabled={disabled || loading}
      className={`btn-press inline-flex items-center justify-center gap-2 font-semibold bg-[#287FF5] hover:bg-[#1C6FE0] text-white disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap shrink-0 ${sizeCls} ${
        fullWidth ? 'w-full' : ''
      } ${className}`}
      {...rest}
    >
      {loading && <Loader2 className="w-4 h-4 animate-spin shrink-0" />}
      {children}
    </button>
  );
};

export const SecondaryButton: React.FC<ButtonProps> = ({
  children,
  className = '',
  loading = false,
  fullWidth = false,
  size = 'md',
  disabled,
  type = 'button',
  ...rest
}) => {
  const sizeCls =
    size === 'sm'
      ? 'px-3.5 py-2 text-xs min-h-[38px] rounded-xl'
      : size === 'lg'
        ? 'px-6 py-3.5 text-sm min-h-[50px] rounded-2xl'
        : 'px-4 py-2.5 text-sm min-h-[44px] rounded-xl';

  return (
    <button
      type={type}
      disabled={disabled || loading}
      className={`btn-press inline-flex items-center justify-center gap-2 font-medium bg-white hover:bg-[#F7F9FC] text-[#172033] border border-[#E8EDF4] disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap shrink-0 ${sizeCls} ${
        fullWidth ? 'w-full' : ''
      } ${className}`}
      {...rest}
    >
      {loading && <Loader2 className="w-4 h-4 animate-spin shrink-0 text-[#287FF5]" />}
      {children}
    </button>
  );
};

interface SearchBarProps {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  inputRef?: React.RefObject<HTMLInputElement | null>;
  className?: string;
}

export const SearchBar: React.FC<SearchBarProps> = ({
  value,
  onChange,
  placeholder = 'Cari dokumen atau teks OCR...',
  inputRef,
  className = '',
}) => {
  return (
    <div className={`relative flex items-center ${className}`}>
      <Search className="w-4 h-4 text-[#7A8495] absolute left-4 pointer-events-none" />
      <input
        ref={inputRef}
        type="search"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="w-full rounded-2xl bg-[#F2F5FA] border border-transparent focus:bg-white focus:border-[#287FF5]/50 pl-11 pr-10 py-2.5 text-sm text-[#172033] placeholder:text-[#7A8495] transition-colors min-h-[44px]"
      />
      {value && (
        <button
          type="button"
          onClick={() => onChange('')}
          aria-label="Bersihkan pencarian"
          className="absolute right-2.5 p-1.5 rounded-full text-[#7A8495] hover:text-[#172033] hover:bg-[#E8EDF4]/60 min-w-[32px] min-h-[32px] flex items-center justify-center"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      )}
    </div>
  );
};

interface BottomSheetProps {
  open: boolean;
  onClose: () => void;
  title?: string;
  children: React.ReactNode;
}

export const BottomSheet: React.FC<BottomSheetProps> = ({
  open,
  onClose,
  title,
  children,
}) => {
  if (!open) return null;
  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-[#172033]/40 backdrop-blur-xs p-0 sm:p-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
    >
      <div
        className="animate-sheet-up w-full sm:max-w-md rounded-t-3xl sm:rounded-3xl bg-white border border-[#E8EDF4] shadow-xl overflow-hidden pb-safe"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="sm:hidden flex justify-center pt-2.5 pb-1">
          <div className="w-10 h-1.5 rounded-full bg-[#E8EDF4]" />
        </div>
        {title && (
          <div className="flex items-center justify-between gap-3 px-5 py-3.5 border-b border-[#E8EDF4]">
            <h3 className="font-display text-base font-bold text-[#172033] truncate">{title}</h3>
            <button
              type="button"
              onClick={onClose}
              aria-label="Tutup"
              className="p-2 rounded-xl text-[#7A8495] hover:bg-[#F7F9FC] hover:text-[#172033] min-w-[38px] min-h-[38px] flex items-center justify-center"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}
        <div className="p-5 max-h-[82vh] overflow-y-auto">{children}</div>
      </div>
    </div>
  );
};

interface ConfirmationDialogProps {
  open: boolean;
  title: string;
  description: React.ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: 'danger' | 'primary';
  onConfirm: () => void;
  onCancel: () => void;
}

export const ConfirmationDialog: React.FC<ConfirmationDialogProps> = ({
  open,
  title,
  description,
  confirmLabel = 'Konfirmasi',
  cancelLabel = 'Batal',
  tone = 'primary',
  onConfirm,
  onCancel,
}) => {
  if (!open) return null;
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#172033]/45 backdrop-blur-xs p-4"
      onClick={onCancel}
      role="dialog"
      aria-modal="true"
    >
      <div
        className="animate-sheet-up w-full max-w-sm rounded-3xl bg-white border border-[#E8EDF4] p-6 shadow-xl space-y-4"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="font-display text-base font-bold text-[#172033]">{title}</h2>
        <div className="text-sm text-[#7A8495] leading-relaxed">{description}</div>
        <div className="flex items-center justify-end gap-2.5 pt-1">
          <SecondaryButton onClick={onCancel} size="sm">
            {cancelLabel}
          </SecondaryButton>
          <button
            type="button"
            onClick={onConfirm}
            className={`btn-press rounded-xl px-4 py-2 text-xs font-semibold text-white min-h-[38px] whitespace-nowrap ${
              tone === 'danger'
                ? 'bg-[#EB6464] hover:bg-[#D95151]'
                : 'bg-[#287FF5] hover:bg-[#1C6FE0]'
            }`}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
};

interface EmptyStateProps {
  icon: React.ReactNode;
  title: string;
  description: string;
  action?: React.ReactNode;
}

export const EmptyState: React.FC<EmptyStateProps> = ({
  icon,
  title,
  description,
  action,
}) => (
  <div className="rounded-3xl bg-white border border-[#E8EDF4] p-8 sm:p-10 text-center flex flex-col items-center justify-center">
    <div className="w-14 h-14 rounded-2xl bg-[#EAF3FF] text-[#287FF5] flex items-center justify-center mb-4">
      {icon}
    </div>
    <h3 className="font-display text-base font-bold text-[#172033]">{title}</h3>
    <p className="mt-1.5 text-sm text-[#7A8495] max-w-md leading-relaxed">{description}</p>
    {action && <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">{action}</div>}
  </div>
);

export const LoadingState: React.FC<{ label?: string }> = ({
  label = 'Memuat dokumen lokal...',
}) => (
  <div className="rounded-3xl bg-white border border-[#E8EDF4] p-10 flex flex-col items-center justify-center gap-3">
    <Loader2 className="w-6 h-6 animate-spin text-[#287FF5]" />
    <p className="text-sm text-[#7A8495]">{label}</p>
  </div>
);

export const ErrorState: React.FC<{
  title?: string;
  message: string;
  action?: React.ReactNode;
}> = ({ title = 'Terjadi Kendala', message, action }) => (
  <div className="rounded-3xl bg-white border border-[#EB6464]/30 p-8 text-center flex flex-col items-center justify-center">
    <div className="w-12 h-12 rounded-2xl bg-[#EB6464]/10 text-[#EB6464] flex items-center justify-center mb-3">
      <AlertCircle className="w-6 h-6" />
    </div>
    <h3 className="font-display text-base font-bold text-[#172033]">{title}</h3>
    <p className="mt-1 text-sm text-[#7A8495] max-w-md">{message}</p>
    {action && <div className="mt-4">{action}</div>}
  </div>
);
