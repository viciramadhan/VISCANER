import React, { useState } from 'react';
import { ArrowRight, Check } from 'lucide-react';
import { PrimaryButton } from './DesignPrimitives';
import { ViscanerLogo } from './ViscanerLogo';

interface OnboardingScreenProps {
  onComplete: () => void;
}

const SLIDES = [
  {
    id: 'scan',
    title: 'Smart Document Scanner',
    description:
      'Pindai struk, faktur, catatan, hingga kontrak langsung dari kamera dengan deteksi tepi otomatis dan koreksi perspektif presisi.',
  },
  {
    id: 'ocr',
    title: 'Optical Character Recognition',
    description:
      'Ubah foto dokumen menjadi teks yang dapat disalin, diringkas AI, serta diekspor ke dokumen teks atau Word secara akurat.',
  },
  {
    id: 'pdf',
    title: 'PDF Tools & Document Management',
    description:
      'Gabung, pisah, putar, dan optimasi PDF secara lokal di perangkat Anda. Semua arsip tersimpan permanen dan tetap bekerja offline.',
  },
] as const;

const OnboardingIllustration: React.FC<{ id: (typeof SLIDES)[number]['id'] }> = ({ id }) => {
  if (id === 'scan') {
    return (
      <svg viewBox="0 0 260 210" className="w-full max-w-[260px] h-auto" aria-hidden="true">
        <circle cx="130" cy="105" r="88" fill="#EAF3FF" />
        <circle cx="52" cy="56" r="10" fill="#4B9BFF" opacity="0.25" />
        <circle cx="212" cy="154" r="14" fill="#287FF5" opacity="0.16" />
        {/* Document card */}
        <rect x="74" y="34" width="112" height="142" rx="16" fill="#FFFFFF" stroke="#E8EDF4" strokeWidth="2" />
        <rect x="92" y="58" width="52" height="8" rx="4" fill="#287FF5" opacity="0.85" />
        <rect x="92" y="76" width="76" height="6" rx="3" fill="#CBD5E1" />
        <rect x="92" y="90" width="68" height="6" rx="3" fill="#E2E8F0" />
        <rect x="92" y="104" width="72" height="6" rx="3" fill="#E2E8F0" />
        <rect x="92" y="122" width="46" height="24" rx="6" fill="#EAF3FF" />
        {/* Scan overlay beam */}
        <rect x="64" y="94" width="132" height="3" rx="1.5" fill="#287FF5" />
        <rect x="64" y="97" width="132" height="24" fill="#287FF5" opacity="0.1" />
        {/* Corner brackets */}
        <path d="M64 48 V36 Q64 26 74 26 H86" fill="none" stroke="#287FF5" strokeWidth="4" strokeLinecap="round" />
        <path d="M196 48 V36 Q196 26 186 26 H174" fill="none" stroke="#287FF5" strokeWidth="4" strokeLinecap="round" />
        <path d="M64 162 V174 Q64 184 74 184 H86" fill="none" stroke="#287FF5" strokeWidth="4" strokeLinecap="round" />
        <path d="M196 162 V174 Q196 184 186 184 H174" fill="none" stroke="#287FF5" strokeWidth="4" strokeLinecap="round" />
      </svg>
    );
  }

  if (id === 'ocr') {
    return (
      <svg viewBox="0 0 260 210" className="w-full max-w-[260px] h-auto" aria-hidden="true">
        <circle cx="130" cy="105" r="88" fill="#EAF3FF" />
        {/* Source document */}
        <rect x="44" y="46" width="96" height="122" rx="14" fill="#FFFFFF" stroke="#E8EDF4" strokeWidth="2" />
        <rect x="58" y="66" width="42" height="7" rx="3.5" fill="#172033" opacity="0.75" />
        <rect x="58" y="82" width="66" height="5" rx="2.5" fill="#CBD5E1" />
        <rect x="58" y="94" width="58" height="5" rx="2.5" fill="#CBD5E1" />
        <rect x="58" y="106" width="62" height="5" rx="2.5" fill="#CBD5E1" />
        <rect x="58" y="124" width="66" height="26" rx="8" fill="#EAF3FF" />
        {/* Extracted digital text card */}
        <rect x="118" y="64" width="98" height="110" rx="16" fill="#287FF5" />
        <rect x="134" y="84" width="38" height="7" rx="3.5" fill="#FFFFFF" />
        <rect x="134" y="100" width="66" height="5" rx="2.5" fill="#FFFFFF" opacity="0.85" />
        <rect x="134" y="112" width="58" height="5" rx="2.5" fill="#FFFFFF" opacity="0.7" />
        <rect x="134" y="124" width="64" height="5" rx="2.5" fill="#FFFFFF" opacity="0.7" />
        <rect x="134" y="142" width="46" height="16" rx="8" fill="#FFFFFF" opacity="0.22" />
        <circle cx="194" cy="48" r="14" fill="#38B87C" />
        <path d="M188 48 L192 52 L200 44" fill="none" stroke="#FFFFFF" strokeWidth="2.8" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }

  return (
    <svg viewBox="0 0 260 210" className="w-full max-w-[260px] h-auto" aria-hidden="true">
      <circle cx="130" cy="105" r="88" fill="#EAF3FF" />
      {/* Stacked PDF cards */}
      <rect x="62" y="42" width="84" height="106" rx="14" fill="#FFFFFF" stroke="#E8EDF4" strokeWidth="2" />
      <rect x="76" y="62" width="44" height="8" rx="4" fill="#4B9BFF" />
      <rect x="76" y="78" width="56" height="5" rx="2.5" fill="#CBD5E1" />
      <rect x="76" y="90" width="48" height="5" rx="2.5" fill="#E2E8F0" />
      <rect x="108" y="62" width="90" height="112" rx="16" fill="#FFFFFF" stroke="#287FF5" strokeWidth="2.5" />
      <rect x="124" y="84" width="36" height="14" rx="5" fill="#EAF3FF" />
      <text x="142" y="94" textAnchor="middle" fontSize="9" fontWeight="700" fill="#287FF5" fontFamily="sans-serif">
        PDF
      </text>
      <rect x="124" y="108" width="58" height="6" rx="3" fill="#CBD5E1" />
      <rect x="124" y="122" width="50" height="6" rx="3" fill="#E2E8F0" />
      <rect x="124" y="138" width="58" height="16" rx="8" fill="#287FF5" />
    </svg>
  );
};

export const OnboardingScreen: React.FC<OnboardingScreenProps> = ({ onComplete }) => {
  const [step, setStep] = useState(0);
  const current = SLIDES[step];
  const isLast = step === SLIDES.length - 1;

  return (
    <div className="fixed inset-0 z-50 bg-white flex flex-col justify-between p-6 sm:p-10 overflow-y-auto overscroll-contain animate-view-in">
      <div className="max-w-md w-full mx-auto flex items-center justify-between pt-safe">
        <div className="flex items-center gap-2">
          <ViscanerLogo size="sm" />
          <span className="font-display text-sm font-extrabold tracking-tight text-[#172033]">
            VISCANER
          </span>
        </div>
        <button
          type="button"
          onClick={onComplete}
          className="text-sm font-medium text-[#7A8495] hover:text-[#172033] px-3 py-2 min-h-[44px]"
        >
          Lewati
        </button>
      </div>

      <div className="max-w-md w-full mx-auto flex flex-col items-center text-center my-auto py-6">
        <div className="mb-8 flex items-center justify-center">
          <OnboardingIllustration id={current.id} />
        </div>
        <h1 className="font-display text-2xl sm:text-3xl font-bold text-[#172033] tracking-tight">
          {current.title}
        </h1>
        <p className="mt-3 text-sm sm:text-base text-[#7A8495] leading-relaxed max-w-sm">
          {current.description}
        </p>
      </div>

      <div className="max-w-md w-full mx-auto space-y-6 pb-safe">
        {/* Progress Indicator */}
        <div className="flex items-center justify-center gap-2" aria-label={`Langkah ${step + 1} dari ${SLIDES.length}`}>
          {SLIDES.map((s, idx) => (
            <button
              key={s.id}
              type="button"
              onClick={() => setStep(idx)}
              aria-label={`Halaman ${idx + 1}`}
              className={`h-2 rounded-full transition-all ${
                idx === step ? 'w-8 bg-[#287FF5]' : 'w-2 bg-[#E8EDF4] hover:bg-[#4B9BFF]/50'
              }`}
            />
          ))}
        </div>

        {isLast ? (
          <PrimaryButton fullWidth size="lg" onClick={onComplete}>
            <Check className="w-4 h-4" />
            Get Started
          </PrimaryButton>
        ) : (
          <PrimaryButton fullWidth size="lg" onClick={() => setStep((s) => s + 1)}>
            Next
            <ArrowRight className="w-4 h-4" />
          </PrimaryButton>
        )}
      </div>
    </div>
  );
};
