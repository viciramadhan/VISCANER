import React, { useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { Download, Share, X } from 'lucide-react';
import { usePWAInstall } from '../hooks/usePWAInstall';

interface PWAInstallButtonProps {
  variant?: 'sidebar' | 'card' | 'compact';
}

export const PWAInstallButton: React.FC<PWAInstallButtonProps> = ({ variant = 'compact' }) => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showIOSGuide, setShowIOSGuide] = useState(false);

  if (Capacitor.isNativePlatform() || isInstalled) {
    return null;
  }

  if (isInstallable) {
    if (variant === 'sidebar') {
      return (
        <button
          type="button"
          onClick={() => void install()}
          className="btn-press w-full flex items-center justify-center gap-2 rounded-2xl bg-[#EAF3FF] hover:bg-[#dcebff] px-4 py-2.5 text-xs font-semibold text-[#287FF5] transition-colors min-h-[42px] whitespace-nowrap"
        >
          <Download className="w-4 h-4 shrink-0" />
          Instal Aplikasi PWA
        </button>
      );
    }

    if (variant === 'card') {
      return (
        <button
          type="button"
          onClick={() => void install()}
          className="btn-press inline-flex items-center gap-2 rounded-xl bg-[#287FF5] px-4 py-2.5 text-sm font-semibold text-white hover:bg-[#1C6FE0] transition-colors min-h-[44px] whitespace-nowrap"
        >
          <Download className="w-4 h-4 shrink-0" />
          Instal Aplikasi PWA
        </button>
      );
    }

    return (
      <button
        type="button"
        onClick={() => void install()}
        className="btn-press inline-flex items-center gap-1.5 rounded-full bg-[#EAF3FF] px-3 py-1.5 text-xs font-semibold text-[#287FF5] hover:bg-[#dcebff] transition-colors min-h-[38px] whitespace-nowrap shrink-0"
      >
        <Download className="w-3.5 h-3.5 shrink-0" />
        Instal
      </button>
    );
  }

  if (isIOS) {
    return (
      <>
        <button
          type="button"
          onClick={() => setShowIOSGuide(true)}
          className={
            variant === 'sidebar'
              ? 'btn-press w-full flex items-center justify-center gap-2 rounded-2xl border border-[#E8EDF4] bg-white px-4 py-2.5 text-xs font-semibold text-[#172033] hover:bg-[#F7F9FC] transition-colors min-h-[42px] whitespace-nowrap'
              : 'btn-press inline-flex items-center gap-1.5 rounded-full border border-[#E8EDF4] bg-white px-3 py-1.5 text-xs font-medium text-[#172033] hover:bg-[#F7F9FC] transition-colors min-h-[38px] whitespace-nowrap shrink-0'
          }
        >
          <Share className="w-3.5 h-3.5 shrink-0 text-[#287FF5]" />
          Instal di iOS
        </button>

        {showIOSGuide && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#172033]/45 backdrop-blur-xs p-4">
            <div className="animate-sheet-up w-full max-w-sm rounded-3xl bg-white p-6 shadow-xl border border-[#E8EDF4]">
              <div className="flex items-center justify-between">
                <h3 className="font-display text-base font-bold text-[#172033]">
                  Instal di iPhone / iPad
                </h3>
                <button
                  type="button"
                  onClick={() => setShowIOSGuide(false)}
                  className="min-w-[40px] min-h-[40px] flex items-center justify-center rounded-xl text-[#7A8495] hover:bg-[#F7F9FC]"
                  aria-label="Tutup panduan instalasi"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <ol className="mt-3 space-y-2 text-sm text-[#7A8495] list-decimal list-inside">
                <li>
                  Ketuk tombol <strong className="text-[#172033]">Bagikan (Share)</strong> pada bilah Safari.
                </li>
                <li>
                  Gulir ke bawah dan pilih <strong className="text-[#172033]">Tambah ke Layar Utama</strong>.
                </li>
                <li>
                  Ketuk <strong className="text-[#172033]">Tambah</strong> untuk meluncurkan aplikasi layar penuh.
                </li>
              </ol>
              <button
                type="button"
                onClick={() => setShowIOSGuide(false)}
                className="btn-press mt-5 w-full rounded-xl bg-[#287FF5] py-2.5 text-sm font-semibold text-white hover:bg-[#1C6FE0] min-h-[44px]"
              >
                Mengerti
              </button>
            </div>
          </div>
        )}
      </>
    );
  }

  return null;
};
