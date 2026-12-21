import React from 'react';
import { Loader2, Search, User } from 'lucide-react';
import {
  getDisplayNameOrDefault,
  getUserAvatarInitials,
  type LocalUserProfile,
  type SaveStatus,
} from '../../types/document';
import { PWAInstallButton } from '../PWAInstallButton';
import { ViscanerLogo } from './ViscanerLogo';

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
  const displayName = getDisplayNameOrDefault(profile.displayName);
  const initials = getUserAvatarInitials(profile.displayName);

  return (
    <header className="lg:hidden sticky top-0 z-30 min-h-[56px] bg-white border-b border-[#E8EDF4] px-4 py-1.5 flex items-center justify-between gap-3 pt-safe">
      <div className="flex items-center gap-2.5 min-w-0">
        <ViscanerLogo size="sm" />
        <div className="min-w-0 leading-tight">
          <span className="block font-display text-[16px] font-extrabold tracking-tight text-[#172033] truncate">
            VISCANER
          </span>
        </div>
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
          className="btn-press w-11 h-11 rounded-full bg-[#F7F9FC] hover:bg-[#EAF3FF] text-[#172033] hover:text-[#287FF5] flex items-center justify-center"
        >
          <Search className="w-[18px] h-[18px]" />
        </button>
        <button
          type="button"
          onClick={onOpenSettings}
          aria-label={`Profil ${displayName}`}
          title={displayName}
          className="btn-press w-11 h-11 rounded-full bg-[#EAF3FF] text-[#287FF5] font-display text-xs font-bold flex items-center justify-center"
        >
          {initials ? initials : <User className="w-[18px] h-[18px]" />}
        </button>
      </div>
    </header>
  );
};
