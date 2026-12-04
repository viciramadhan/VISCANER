import React from 'react';
import { Loader2, ScanLine, Search, Settings } from 'lucide-react';
import type { LocalUserProfile, SaveStatus } from '../../types/document';
import { PWAInstallButton } from '../PWAInstallButton';

interface AppHeaderProps {
  profile: LocalUserProfile;
  saveStatus: SaveStatus;
  onOpenSearch: () => void;
  onOpenSettings: () => void;
}

export const AppHeader: React.FC<AppHeaderProps> = ({
  profile,
  saveStatus,
  onOpenSearch,
  onOpenSettings,
}) => {
  const initials =
    profile.displayName
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((p) => p[0]?.toUpperCase() ?? '')
      .join('') || 'VS';

  return (
    <header className="lg:hidden sticky top-0 z-30 min-h-[56px] bg-white/95 backdrop-blur-md border-b border-[#E8EDF4] px-4 py-1.5 flex items-center justify-between gap-3 pt-safe">
      <div className="flex items-center gap-2.5 min-w-0">
        <div className="w-8 h-8 rounded-xl bg-[#287FF5] flex items-center justify-center shrink-0">
          <ScanLine className="w-4 h-4 text-white" />
        </div>
        <span className="font-display text-[15px] font-bold tracking-tight text-[#172033] truncate">
          AI Document Scanner
        </span>
        {saveStatus === 'saving' && (
          <Loader2 className="w-3.5 h-3.5 animate-spin text-[#287FF5] shrink-0" />
        )}
      </div>

      <div className="flex items-center gap-1.5 shrink-0">
        <PWAInstallButton variant="compact" />
        <button
          type="button"
          onClick={onOpenSearch}
          aria-label="Cari dokumen"
          className="btn-press w-10 h-10 rounded-full bg-[#F7F9FC] hover:bg-[#EAF3FF] text-[#172033] hover:text-[#287FF5] flex items-center justify-center"
        >
          <Search className="w-[18px] h-[18px]" />
        </button>
        <button
          type="button"
          onClick={onOpenSettings}
          aria-label={`Profil ${profile.displayName}`}
          title={profile.displayName}
          className="btn-press w-10 h-10 rounded-full bg-[#EAF3FF] text-[#287FF5] font-display text-xs font-bold flex items-center justify-center"
        >
          {initials ? initials : <Settings className="w-4 h-4" />}
        </button>
      </div>
    </header>
  );
};
