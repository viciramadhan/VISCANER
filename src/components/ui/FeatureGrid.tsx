import React from 'react';

export type PastelTone =
  | 'blue'
  | 'rose'
  | 'green'
  | 'amber'
  | 'coral'
  | 'yellow'
  | 'sky'
  | 'mint'
  | 'indigo';

const TONE_CLASSES: Record<PastelTone, string> = {
  blue: 'bg-[#EAF3FF] text-[#287FF5]',
  sky: 'bg-[#E6F4FF] text-[#1D8CE0]',
  rose: 'bg-[#FEEFF4] text-[#E2558B]',
  coral: 'bg-[#FDEFEF] text-[#EB6464]',
  green: 'bg-[#EAF8F1] text-[#38B87C]',
  mint: 'bg-[#E8F8F3] text-[#24A974]',
  amber: 'bg-[#FFF6E4] text-[#E6A024]',
  yellow: 'bg-[#FFF9E3] text-[#D89B14]',
  indigo: 'bg-[#EEF1FF] text-[#566CEB]',
};

interface FeatureIconProps {
  icon: React.ReactNode;
  tone: PastelTone;
  size?: 'sm' | 'md' | 'lg';
}

export const FeatureIcon: React.FC<FeatureIconProps> = ({
  icon,
  tone,
  size = 'md',
}) => {
  const sizeCls =
    size === 'sm'
      ? 'w-10 h-10 rounded-full'
      : size === 'lg'
        ? 'w-14 h-14 rounded-2xl'
        : 'w-12 h-12 rounded-full';

  return (
    <div
      className={`${sizeCls} ${TONE_CLASSES[tone]} flex items-center justify-center shrink-0 transition-transform duration-150 group-hover:scale-105`}
    >
      {icon}
    </div>
  );
};

export interface FeatureGridItem {
  id: string;
  label: string;
  description?: string;
  tone: PastelTone;
  icon: React.ReactNode;
  onClick: () => void;
}

interface FeatureGridProps {
  items: FeatureGridItem[];
  variant?: 'compact' | 'detailed';
}

export const FeatureGrid: React.FC<FeatureGridProps> = ({
  items,
  variant = 'compact',
}) => {
  if (variant === 'detailed') {
    return (
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3.5">
        {items.map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={item.onClick}
            className="btn-press group text-left rounded-2xl bg-white border border-[#E8EDF4] hover:border-[#287FF5]/50 shadow-soft p-4 flex flex-col items-start gap-3 transition-all"
          >
            <FeatureIcon icon={item.icon} tone={item.tone} size="md" />
            <div className="min-w-0 w-full">
              <p className="font-display text-sm font-semibold text-[#172033] group-hover:text-[#287FF5] transition-colors truncate">
                {item.label}
              </p>
              {item.description && (
                <p className="mt-1 text-xs text-[#7A8495] leading-relaxed line-clamp-2">
                  {item.description}
                </p>
              )}
            </div>
          </button>
        ))}
      </div>
    );
  }

  return (
    <div className="rounded-3xl bg-white border border-[#E8EDF4] shadow-soft p-4 sm:p-5">
      <div className="grid grid-cols-4 sm:grid-cols-4 lg:grid-cols-8 gap-y-4 gap-x-2">
        {items.map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={item.onClick}
            className="btn-press group flex flex-col items-center text-center gap-2 py-1 px-1 rounded-2xl hover:bg-[#F7F9FC] transition-colors min-h-[78px]"
          >
            <FeatureIcon icon={item.icon} tone={item.tone} size="md" />
            <span className="text-[11px] sm:text-xs font-medium text-[#172033] leading-tight line-clamp-2">
              {item.label}
            </span>
          </button>
        ))}
      </div>
    </div>
  );
};
