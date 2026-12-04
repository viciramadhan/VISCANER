import React from 'react';

interface ViscanerLogoProps {
  size?: 'sm' | 'md' | 'lg';
  className?: string;
}

/**
 * Crisp VISCANER emblem: electric-blue document scanner frame combined with a geometric V mark.
 */
export const ViscanerLogo: React.FC<ViscanerLogoProps> = ({ size = 'md', className = '' }) => {
  const dim =
    size === 'sm' ? 'w-8 h-8 rounded-xl' : size === 'lg' ? 'w-14 h-14 rounded-2xl' : 'w-10 h-10 rounded-2xl';

  return (
    <span
      className={`inline-flex items-center justify-center shrink-0 overflow-hidden shadow-xs ${dim} ${className}`}
      aria-hidden="true"
    >
      <svg viewBox="0 0 64 64" className="w-full h-full">
        <defs>
          <linearGradient id="viscanerBg" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="#287FF5" />
            <stop offset="100%" stopColor="#165FCC" />
          </linearGradient>
        </defs>
        <rect width="64" height="64" rx="16" fill="url(#viscanerBg)" />
        {/* Document corner scanner brackets */}
        <g stroke="#FFFFFF" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round" fill="none" opacity="0.92">
          <path d="M13 21 V14 H20" />
          <path d="M44 14 H51 V21" />
          <path d="M13 43 V50 H20" />
          <path d="M44 50 H51 V43" />
        </g>
        {/* Crisp geometric V mark */}
        <path
          d="M21 21 L32 45 L43 21"
          fill="none"
          stroke="#FFFFFF"
          strokeWidth="5.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        {/* Active optical scan beam */}
        <rect x="16" y="32" width="32" height="3.2" rx="1.6" fill="#5EEAD4" opacity="0.95" />
      </svg>
    </span>
  );
};
