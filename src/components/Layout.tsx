import React from 'react';
import {
  AlertTriangle,
  Camera,
  Check,
  Loader2,
  ScanLine,
} from 'lucide-react';
import type { LocalUserProfile, NavTab, SaveStatus } from '../types/document';
import { PWAInstallButton } from './PWAInstallButton';
import { AppHeader } from './ui/AppHeader';
import { BottomNavigation, PRIMARY_NAV_ITEMS } from './ui/BottomNavigation';

interface LayoutProps {
  activeTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  onStartScan: () => void;
  onTriggerSearch: () => void;
  profile: LocalUserProfile;
  documentCount: number;
  favoriteCount: number;
  saveStatus: SaveStatus;
  children: React.ReactNode;
}

export const Layout: React.FC<LayoutProps> = ({
  activeTab,
  onSelectTab,
  onStartScan,
  onTriggerSearch,
  profile,
  documentCount,
  favoriteCount,
  saveStatus,
  children,
}) => {
  const initials =
    profile.displayName
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((p) => p[0]?.toUpperCase() ?? '')
      .join('') || 'VS';

  const renderSaveStatus = () => {
    if (saveStatus === 'idle') return null;
    if (saveStatus === 'saving') {
      return (
        <span className="inline-flex items-center gap-1.5 text-xs text-[#7A8495]">
          <Loader2 className="w-3.5 h-3.5 animate-spin text-[#287FF5]" />
          Menyimpan lokal...
        </span>
      );
    }
    if (saveStatus === 'saved') {
      return (
        <span className="inline-flex items-center gap-1.5 text-xs text-[#38B87C]">
          <Check className="w-3.5 h-3.5" />
          Tersimpan di perangkat
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1.5 text-xs text-[#EB6464]">
        <AlertTriangle className="w-3.5 h-3.5" />
        Gagal menyimpan
      </span>
    );
  };

  return (
    <div className="min-h-screen bg-[#F7F9FC] text-[#172033] flex flex-col lg:flex-row">
      {/* Desktop Minimalist White & Blue Navigation Rail */}
      <aside className="hidden lg:flex lg:flex-col lg:w-[252px] lg:shrink-0 lg:fixed lg:inset-y-0 bg-white border-r border-[#E8EDF4] z-30">
        <div className="px-5 pt-6 pb-5 flex items-center gap-3">
          <div className="w-10 h-10 rounded-2xl bg-[#287FF5] shadow-sm flex items-center justify-center shrink-0">
            <ScanLine className="w-5 h-5 text-white" />
          </div>
          <div className="min-w-0">
            <span className="block font-display text-[15px] font-bold tracking-tight text-[#172033] truncate">
              AI Document Scanner
            </span>
          </div>
        </div>

        <div className="px-4 mb-5">
          <button
            type="button"
            onClick={onStartScan}
            className="btn-press w-full flex items-center justify-center gap-2 rounded-2xl bg-[#287FF5] hover:bg-[#1C6FE0] text-white shadow-fab px-4 py-3 text-sm font-semibold min-h-[48px] whitespace-nowrap"
          >
            <Camera className="w-4 h-4 shrink-0" />
            Smart Scan
          </button>
        </div>

        <nav className="flex-1 px-3 space-y-1" aria-label="Navigasi utama">
          {PRIMARY_NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const isActive = activeTab === item.id;
            const badgeCount =
              item.id === 'documents'
                ? documentCount
                : item.id === 'favorites'
                  ? favoriteCount
                  : null;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectTab(item.id)}
                className={`btn-press w-full flex items-center justify-between rounded-2xl px-3.5 py-2.5 text-sm font-medium transition-colors min-h-[44px] whitespace-nowrap ${
                  isActive
                    ? 'bg-[#EAF3FF] text-[#287FF5] font-semibold'
                    : 'text-[#7A8495] hover:bg-[#F7F9FC] hover:text-[#172033]'
                }`}
              >
                <span className="flex items-center gap-3">
                  <Icon
                    className={`w-[18px] h-[18px] shrink-0 ${
                      isActive ? 'text-[#287FF5]' : 'text-[#7A8495]'
                    }`}
                  />
                  {item.label}
                </span>
                {badgeCount !== null && badgeCount > 0 && (
                  <span
                    className={`font-mono text-xs tabular-nums ${
                      isActive ? 'text-[#287FF5]' : 'text-[#7A8495]'
                    }`}
                  >
                    {badgeCount}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        {saveStatus !== 'idle' && (
          <div className="px-5 py-2">{renderSaveStatus()}</div>
        )}

        <div className="px-4 pb-3">
          <PWAInstallButton variant="sidebar" />
        </div>

        {/* Local User Identity Footer */}
        <div className="p-3.5 border-t border-[#E8EDF4]">
          <button
            type="button"
            onClick={() => onSelectTab('settings')}
            className="btn-press w-full flex items-center gap-3 rounded-2xl p-2 hover:bg-[#F7F9FC] transition-colors text-left"
          >
            <div className="w-9 h-9 rounded-full bg-[#EAF3FF] flex items-center justify-center font-display text-xs font-bold text-[#287FF5] shrink-0">
              {initials}
            </div>
            <div className="min-w-0 flex-1">
              <p className="text-sm font-semibold text-[#172033] truncate">
                {profile.displayName}
              </p>
              <p className="text-xs text-[#7A8495] truncate">{profile.workspaceLabel}</p>
            </div>
          </button>
        </div>
      </aside>

      {/* Mobile Compact White Header */}
      <AppHeader
        profile={profile}
        saveStatus={saveStatus}
        onOpenSearch={onTriggerSearch}
        onOpenSettings={() => onSelectTab('settings')}
      />

      {/* Centered Proportional Main Workspace */}
      <main className="flex-1 lg:pl-[252px] pb-28 lg:pb-10 min-w-0">
        <div className="max-w-[1160px] mx-auto px-4 sm:px-6 lg:px-8 py-4 sm:py-6 lg:py-7 animate-view-in">
          {children}
        </div>
      </main>

      {/* Mobile 5-Tab Bottom Navigation + Floating Blue Camera FAB */}
      <BottomNavigation
        activeTab={activeTab}
        onSelectTab={onSelectTab}
        onStartScan={onStartScan}
        showFab={activeTab !== 'settings'}
      />
    </div>
  );
};
