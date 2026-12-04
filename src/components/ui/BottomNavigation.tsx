import React from 'react';
import {
  Camera,
  FileText,
  Home,
  LayoutGrid,
  Settings,
  Star,
} from 'lucide-react';
import type { AppLanguage, NavTab } from '../../types/document';
import { getTranslations } from '../../utils/i18n';

export const PRIMARY_NAV_ITEMS: Array<{
  id: NavTab;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'home', label: 'Home', icon: Home },
  { id: 'documents', label: 'Documents', icon: FileText },
  { id: 'tools', label: 'Tools', icon: LayoutGrid },
  { id: 'favorites', label: 'Favorites', icon: Star },
  { id: 'settings', label: 'Settings', icon: Settings },
];

interface BottomNavigationProps {
  activeTab: NavTab;
  language?: AppLanguage;
  onSelectTab: (tab: NavTab) => void;
  onStartScan: () => void;
  showFab?: boolean;
}

export const BottomNavigation: React.FC<BottomNavigationProps> = ({
  activeTab,
  language,
  onSelectTab,
  onStartScan,
  showFab = true,
}) => {
  const t = getTranslations(language);

  return (
    <>
      {/* Floating Primary Blue Scan FAB (Mobile) */}
      {showFab && (
        <button
          type="button"
          onClick={onStartScan}
          aria-label="Pindai dokumen dengan kamera"
          className="lg:hidden btn-press fixed right-4 bottom-[calc(78px+max(env(safe-area-inset-bottom,0px),8px))] z-30 w-14 h-14 rounded-full bg-[#287FF5] hover:bg-[#1C6FE0] text-white shadow-fab ring-4 ring-white flex items-center justify-center"
        >
          <Camera className="w-6 h-6" />
        </button>
      )}

      {/* 5-Tab Minimalist White Bottom Bar */}
      <nav
        aria-label="Navigasi bawah"
        className="lg:hidden fixed bottom-0 inset-x-0 z-30 bg-white border-t border-[#E8EDF4] pb-safe shadow-[0_-4px_18px_-8px_rgba(23,32,51,0.08)]"
      >
        <div className="grid grid-cols-5 h-[62px] max-w-xl mx-auto">
          {PRIMARY_NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const isActive = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectTab(item.id)}
                className={`btn-press flex flex-col items-center justify-center gap-1 min-h-[48px] transition-colors ${
                  isActive ? 'text-[#287FF5]' : 'text-[#7A8495] hover:text-[#172033]'
                }`}
              >
                <Icon className={`w-[20px] h-[20px] ${isActive ? 'stroke-[2.2]' : 'stroke-[1.8]'}`} />
                <span className="text-[10px] font-semibold leading-none tracking-tight whitespace-nowrap">
                  {t.nav[item.id]}
                </span>
              </button>
            );
          })}
        </div>
      </nav>
    </>
  );
};
