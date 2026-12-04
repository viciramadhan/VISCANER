import React from 'react';
import {
  Camera,
  FileText,
  Home,
  LayoutGrid,
  Settings,
  Star,
} from 'lucide-react';
import type { NavTab } from '../../types/document';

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
  onSelectTab: (tab: NavTab) => void;
  onStartScan: () => void;
  showFab?: boolean;
}

export const BottomNavigation: React.FC<BottomNavigationProps> = ({
  activeTab,
  onSelectTab,
  onStartScan,
  showFab = true,
}) => {
  return (
    <>
      {/* Floating Primary Blue Scan FAB (Mobile) */}
      {showFab && (
        <button
          type="button"
          onClick={onStartScan}
          aria-label="Pindai dokumen dengan kamera"
          className="lg:hidden btn-press fixed right-4 bottom-[calc(74px+env(safe-area-inset-bottom,0px))] z-30 w-14 h-14 rounded-full bg-[#287FF5] hover:bg-[#1C6FE0] text-white shadow-fab ring-4 ring-white flex items-center justify-center"
        >
          <Camera className="w-6 h-6" />
        </button>
      )}

      {/* 5-Tab Minimalist White Bottom Bar */}
      <nav
        aria-label="Navigasi bawah"
        className="lg:hidden fixed bottom-0 inset-x-0 z-30 bg-white/96 backdrop-blur-md border-t border-[#E8EDF4] pb-safe"
      >
        <div className="grid grid-cols-5 h-[60px] max-w-xl mx-auto">
          {PRIMARY_NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const isActive = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectTab(item.id)}
                className={`btn-press flex flex-col items-center justify-center gap-1 min-h-[44px] transition-colors ${
                  isActive ? 'text-[#287FF5]' : 'text-[#7A8495] hover:text-[#172033]'
                }`}
              >
                <Icon className={`w-[20px] h-[20px] ${isActive ? 'stroke-[2.2]' : 'stroke-[1.8]'}`} />
                <span className="text-[10px] font-medium leading-none tracking-tight whitespace-nowrap">
                  {item.label}
                </span>
              </button>
            );
          })}
        </div>
      </nav>
    </>
  );
};
