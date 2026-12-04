import React from 'react';
import { WifiOff } from 'lucide-react';
import { useOnlineStatus } from '../hooks/useOnlineStatus';

export const OfflineIndicator: React.FC = () => {
  const isOnline = useOnlineStatus();

  if (isOnline) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed bottom-[calc(80px+env(safe-area-inset-bottom,0px))] lg:bottom-5 left-4 z-40 flex items-center gap-2 rounded-2xl bg-[#172033] px-3.5 py-2.5 text-xs font-medium text-white shadow-lg border border-white/10"
    >
      <WifiOff className="w-3.5 h-3.5 text-[#F2B94B] shrink-0" />
      <span>Mode Offline — Scan, filter, PDF & penyimpanan lokal tetap aktif</span>
    </div>
  );
};
