import React, { useEffect, useMemo, useState } from 'react';
import {
  Check,
  Crown,
  ExternalLink,
  Gift,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import {
  getCachedPlaySubscriptionOffers,
  loadGooglePlaySubscriptionOffers,
  restoreGooglePlayPurchases,
  subscribeWithGooglePlay,
  unlockFeatureQuotaViaRewardedAd,
} from '../services/entitlementService';
import {
  isGooglePlayBillingSupportedOnPlatform,
  openGooglePlaySubscriptionManagement,
} from '../services/playBillingBridge';
import {
  FEATURE_ACCESS_CONFIG,
  SUBSCRIPTION_CONFIG,
  calculateAnnualSavingsPercent,
  type BillingProductOffer,
  type EntitlementSnapshot,
  type MonetizedFeatureKey,
  type SubscriptionBasePlanId,
} from '../types/monetization';

interface ProPaywallModalProps {
  open: boolean;
  entitlement: EntitlementSnapshot;
  triggerFeature?: MonetizedFeatureKey;
  onClose: () => void;
  onToast: (message: string, tone?: 'info' | 'success' | 'error') => void;
}

const PRO_BENEFITS = [
  {
    title: 'Bebas Iklan Sepenuhnya',
    desc: 'Tanpa banner dan tanpa iklan jeda di seluruh layar VISCANER.',
  },
  {
    title: 'AI OCR & Ringkasan Tanpa Batas Harian',
    desc: 'Ekstraksi OCR AI Gemini, perapian teks, dan ringkasan dokumen tanpa kuota harian.',
  },
  {
    title: 'Terjemahan Dokumen & Scan ke Excel Tanpa Batas',
    desc: 'Konversi tabel faktur ke spreadsheet dan terjemahkan dokumen multi-bahasa sepuasnya.',
  },
  {
    title: 'Alat PDF & Batch Scan Lanjutan Tanpa Batas',
    desc: 'Alur kerja produktivitas dokumen penuh sambil tetap menyimpan seluruh dokumen lokal Anda aman.',
  },
];

const FREE_VS_PRO_ROWS = [
  { label: 'Scan Dokumen, Crop & Filter + OCR Offline ML Kit', free: 'Termasuk', pro: 'Termasuk' },
  { label: 'Buka, Baca, Cari & Ekspor Dokumen Tersimpan', free: 'Selalu Terbuka', pro: 'Selalu Terbuka' },
  { label: 'Pengalaman Bebas Iklan', free: 'Dengan Iklan', pro: 'Tanpa Iklan' },
  {
    label: 'AI OCR & Ringkasan Gemini',
    free: `${FEATURE_ACCESS_CONFIG.ai_ocr_cloud.freeDailyLimit}x / hari`,
    pro: 'Tanpa Batas',
  },
  {
    label: 'Terjemahan AI & Scan ke Excel',
    free: `${FEATURE_ACCESS_CONFIG.ai_translate.freeDailyLimit}x / hari`,
    pro: 'Tanpa Batas',
  },
  {
    label: 'Alat PDF Lanjutan & Batch Scan',
    free: `${FEATURE_ACCESS_CONFIG.pdf_advanced_tools.freeDailyLimit}x / hari`,
    pro: 'Tanpa Batas',
  },
];

function formatExpiryDate(expiryMs: number | null): string | null {
  if (!expiryMs || !Number.isFinite(expiryMs)) return null;
  try {
    return new Intl.DateTimeFormat('id-ID', {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    }).format(new Date(expiryMs));
  } catch {
    return new Date(expiryMs).toISOString().slice(0, 10);
  }
}

export const ProPaywallModal: React.FC<ProPaywallModalProps> = ({
  open,
  entitlement,
  triggerFeature,
  onClose,
  onToast,
}) => {
  const isAndroidBilling = isGooglePlayBillingSupportedOnPlatform();
  const [selectedPlan, setSelectedPlan] = useState<SubscriptionBasePlanId>('yearly');
  const [offers, setOffers] = useState<BillingProductOffer[]>(() =>
    getCachedPlaySubscriptionOffers()
  );
  const [loadingOffers, setLoadingOffers] = useState(false);
  const [offersError, setOffersError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<'subscribe' | 'restore' | 'reward' | null>(null);

  const fetchOffers = async () => {
    if (!isAndroidBilling) return;
    setLoadingOffers(true);
    setOffersError(null);
    try {
      const res = await loadGooglePlaySubscriptionOffers();
      setOffers(res.offers);
      if (!res.available || res.offers.length === 0) {
        setOffersError(
          res.message ||
            'Harga langganan dari Google Play belum dapat dimuat. Pastikan Google Play Store aktif dan coba lagi.'
        );
      }
    } finally {
      setLoadingOffers(false);
    }
  };

  useEffect(() => {
    if (open && isAndroidBilling) {
      void fetchOffers();
    }
  }, [open, isAndroidBilling]);

  const monthlyOffer = useMemo(
    () => offers.find((o) => o.basePlanId === 'monthly') ?? null,
    [offers]
  );
  const yearlyOffer = useMemo(
    () => offers.find((o) => o.basePlanId === 'yearly') ?? null,
    [offers]
  );
  const verifiedSavingsPct = useMemo(
    () =>
      calculateAnnualSavingsPercent(
        monthlyOffer?.priceAmountMicros,
        yearlyOffer?.priceAmountMicros
      ),
    [monthlyOffer, yearlyOffer]
  );

  if (!open) return null;

  const activeOffer = selectedPlan === 'yearly' ? yearlyOffer : monthlyOffer;
  const expiryLabel = formatExpiryDate(entitlement.expiryTimeMillis);
  const triggerRule = triggerFeature ? FEATURE_ACCESS_CONFIG[triggerFeature] : null;
  const triggerQuota = triggerFeature ? entitlement.quotas[triggerFeature] : null;

  const handleSubscribe = async () => {
    if (!isAndroidBilling || !activeOffer) return;
    setBusyAction('subscribe');
    try {
      const res = await subscribeWithGooglePlay(selectedPlan, activeOffer.offerToken);
      if (res.ok) {
        onToast(res.message, 'success');
        onClose();
      } else if (res.pending) {
        onToast(res.message, 'info');
      } else if (!res.cancelled) {
        onToast(res.message, 'error');
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleRestore = async () => {
    if (!isAndroidBilling) return;
    setBusyAction('restore');
    try {
      const res = await restoreGooglePlayPurchases();
      onToast(res.message, res.restored ? 'success' : res.ok ? 'info' : 'error');
      if (res.restored) {
        onClose();
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleRewardUnlock = async () => {
    if (!triggerFeature || !isAndroidBilling) return;
    setBusyAction('reward');
    try {
      const res = await unlockFeatureQuotaViaRewardedAd(triggerFeature);
      onToast(res.message, res.granted ? 'success' : 'info');
      if (res.granted) {
        onClose();
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleManageSubscription = async () => {
    const openedNative = await openGooglePlaySubscriptionManagement();
    if (!openedNative) {
      onToast(
        'Buka aplikasi Google Play Store → Langganan untuk mengelola langganan VISCANER Pro Anda.',
        'info'
      );
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="viscaner-pro-title"
      className="fixed inset-0 z-50 bg-[#172033]/55 backdrop-blur-[2px] flex items-end sm:items-center justify-center p-0 sm:p-4 overflow-y-auto"
    >
      <div className="w-full sm:max-w-lg bg-white rounded-t-3xl sm:rounded-3xl border border-[#E8EDF4] shadow-2xl max-h-[92dvh] flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-5 pt-5 pb-4 border-b border-[#E8EDF4] bg-[#F7F9FC] flex items-start justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-11 h-11 rounded-2xl bg-[#287FF5] text-white flex items-center justify-center shrink-0 shadow-sm">
              <Crown className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h2
                id="viscaner-pro-title"
                className="font-display text-lg font-extrabold text-[#172033] tracking-tight"
              >
                VISCANER Pro
              </h2>
              <p className="text-xs text-[#616C7E]">
                Tanpa iklan & akses penuh fitur AI dokumen
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Tutup jendela VISCANER Pro"
            className="w-9 h-9 rounded-xl border border-[#E8EDF4] bg-white hover:bg-[#F1F5FA] flex items-center justify-center text-[#5A6577] shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-5">
          {/* Context notice when opened due to Free daily quota exhaustion */}
          {triggerRule && !entitlement.isProActive && (
            <div className="rounded-2xl bg-[#EAF3FF] border border-[#C6DFFF] p-3.5 space-y-2">
              <p className="text-xs font-semibold text-[#185EC2]">
                Kuota gratis harian {triggerRule.label} tercapai
              </p>
              <p className="text-xs text-[#334155] leading-relaxed">
                Dokumen Anda yang sudah tersimpan tetap bisa dibuka, dicari, dan diekspor kapan saja.
                Upgrade ke VISCANER Pro untuk akses tanpa batas harian
                {isAndroidBilling && triggerQuota?.canEarnRewardAd
                  ? ', atau tonton 1 iklan singkat secara sukarela untuk menambah +1 kuota.'
                  : '.'}
              </p>
              {isAndroidBilling && triggerQuota?.canEarnRewardAd && (
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => void handleRewardUnlock()}
                  className="btn-press w-full inline-flex items-center justify-center gap-2 rounded-xl bg-white border border-[#287FF5] text-[#287FF5] hover:bg-[#F4F8FF] px-3.5 py-2.5 text-xs font-semibold min-h-[42px] disabled:opacity-60"
                >
                  {busyAction === 'reward' ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <Gift className="w-4 h-4" />
                  )}
                  Tonton Iklan Reward (+1 Kuota Gratis)
                </button>
              )}
            </div>
          )}

          {/* Active / Grace / Cancelled / Hold / Expired Status Card */}
          {entitlement.status !== 'FREE' && (
            <div
              className={`rounded-2xl p-3.5 border text-xs leading-relaxed ${
                entitlement.isProActive
                  ? 'bg-[#EEFBF4] border-[#BBEAD1] text-[#175B3A]'
                  : 'bg-[#FFF6EB] border-[#F8D8AC] text-[#7D4B10]'
              }`}
            >
              <div className="flex items-center gap-2 font-semibold mb-1">
                <ShieldCheck className="w-4 h-4 shrink-0" />
                {entitlement.status === 'PRO_ACTIVE' && 'Langganan VISCANER Pro Aktif'}
                {entitlement.status === 'PRO_IN_GRACE_PERIOD' &&
                  'Langganan dalam Masa Tenggang Pembayaran'}
                {entitlement.status === 'PRO_CANCELLED' &&
                  'Langganan Dibatalkan (Tetap Aktif hingga Akhir Periode)'}
                {entitlement.status === 'PRO_ON_HOLD' &&
                  'Langganan Ditangguhkan (Perbarui Pembayaran di Google Play)'}
                {entitlement.status === 'PRO_EXPIRED' && 'Masa Langganan VISCANER Pro Telah Berakhir'}
              </div>
              {expiryLabel && (
                <p>
                  {entitlement.isProActive ? 'Berlaku hingga: ' : 'Berakhir pada: '}
                  <strong>{expiryLabel}</strong>
                </p>
              )}
            </div>
          )}

          {/* Benefits */}
          <div className="space-y-2.5">
            <h3 className="text-xs font-bold uppercase tracking-wider text-[#7A8495]">
              Keunggulan VISCANER Pro
            </h3>
            <div className="space-y-2">
              {PRO_BENEFITS.map((item) => (
                <div
                  key={item.title}
                  className="flex items-start gap-2.5 rounded-2xl bg-[#F7F9FC] border border-[#E8EDF4] p-3"
                >
                  <span className="mt-0.5 w-5 h-5 rounded-full bg-[#EAF3FF] text-[#287FF5] flex items-center justify-center shrink-0">
                    <Check className="w-3.5 h-3.5" />
                  </span>
                  <div className="min-w-0">
                    <p className="text-xs font-semibold text-[#172033]">{item.title}</p>
                    <p className="text-[11px] text-[#616C7E] leading-snug mt-0.5">{item.desc}</p>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Free vs Pro Comparison Table */}
          <div className="space-y-2">
            <h3 className="text-xs font-bold uppercase tracking-wider text-[#7A8495]">
              Perbandingan Gratis vs Pro
            </h3>
            <div className="rounded-2xl border border-[#E8EDF4] overflow-hidden">
              <div className="grid grid-cols-12 bg-[#F7F9FC] px-3 py-2 text-[11px] font-bold text-[#5A6577] border-b border-[#E8EDF4]">
                <span className="col-span-6">Fitur</span>
                <span className="col-span-3 text-center">Gratis</span>
                <span className="col-span-3 text-center text-[#287FF5]">Pro</span>
              </div>
              {FREE_VS_PRO_ROWS.map((row) => (
                <div
                  key={row.label}
                  className="grid grid-cols-12 items-center px-3 py-2 text-[11px] border-b last:border-b-0 border-[#EEF2F7]"
                >
                  <span className="col-span-6 text-[#172033] pr-2">{row.label}</span>
                  <span className="col-span-3 text-center text-[#616C7E]">{row.free}</span>
                  <span className="col-span-3 text-center font-semibold text-[#287FF5]">
                    {row.pro}
                  </span>
                </div>
              ))}
            </div>
          </div>

          {/* Subscription Plan Selector (Android Google Play ONLY; transparent Web notice) */}
          {!entitlement.isProActive && (
            <div className="space-y-3">
              <h3 className="text-xs font-bold uppercase tracking-wider text-[#7A8495]">
                Pilih Paket Langganan
              </h3>

              {!isAndroidBilling ? (
                <div className="rounded-2xl bg-[#F7F9FC] border border-[#E8EDF4] p-4 text-xs text-[#475569] leading-relaxed space-y-1.5">
                  <p className="font-semibold text-[#172033]">
                    Tersedia melalui Aplikasi Android Google Play
                  </p>
                  <p>
                    Pembelian dan perpanjangan langganan VISCANER Pro hanya diproses secara resmi
                    melalui Google Play Billing pada aplikasi Android VISCANER. Versi Web/PC tetap
                    dapat digunakan secara normal tanpa simulasi pembayaran.
                  </p>
                </div>
              ) : loadingOffers ? (
                <div className="rounded-2xl border border-[#E8EDF4] p-5 flex items-center justify-center gap-2 text-xs text-[#616C7E]">
                  <Loader2 className="w-4 h-4 animate-spin text-[#287FF5]" />
                  Memuat harga resmi dari Google Play...
                </div>
              ) : offers.length === 0 ? (
                <div className="rounded-2xl bg-[#FFF6EB] border border-[#F8D8AC] p-4 space-y-2.5 text-xs text-[#7D4B10]">
                  <p>{offersError || 'Paket langganan Google Play belum tersedia saat ini.'}</p>
                  <button
                    type="button"
                    onClick={() => void fetchOffers()}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-white border border-[#E5B877] px-3 py-2 text-xs font-semibold text-[#7D4B10]"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    Muat Ulang Harga Google Play
                  </button>
                </div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  {monthlyOffer && (
                    <button
                      type="button"
                      onClick={() => setSelectedPlan('monthly')}
                      className={`text-left rounded-2xl p-3.5 border-2 transition-colors ${
                        selectedPlan === 'monthly'
                          ? 'border-[#287FF5] bg-[#EAF3FF]/60'
                          : 'border-[#E8EDF4] bg-white hover:bg-[#F7F9FC]'
                      }`}
                    >
                      <span className="block text-xs font-bold text-[#172033]">Bulanan</span>
                      <span className="block font-display text-lg font-extrabold text-[#172033] mt-1">
                        {monthlyOffer.formattedPrice}
                      </span>
                      <span className="block text-[11px] text-[#616C7E] mt-0.5">
                        Per bulan • Perpanjang otomatis
                      </span>
                    </button>
                  )}

                  {yearlyOffer && (
                    <button
                      type="button"
                      onClick={() => setSelectedPlan('yearly')}
                      className={`relative text-left rounded-2xl p-3.5 border-2 transition-colors ${
                        selectedPlan === 'yearly'
                          ? 'border-[#287FF5] bg-[#EAF3FF]/60'
                          : 'border-[#E8EDF4] bg-white hover:bg-[#F7F9FC]'
                      }`}
                    >
                      {verifiedSavingsPct !== null && (
                        <span className="inline-flex items-center gap-1 rounded-lg bg-[#287FF5] text-white px-2 py-0.5 text-[10px] font-bold mb-1">
                          <Sparkles className="w-3 h-3" />
                          Hemat {verifiedSavingsPct}%
                        </span>
                      )}
                      <span className="block text-xs font-bold text-[#172033]">Tahunan</span>
                      <span className="block font-display text-lg font-extrabold text-[#172033] mt-1">
                        {yearlyOffer.formattedPrice}
                      </span>
                      <span className="block text-[11px] text-[#616C7E] mt-0.5">
                        Per tahun • Perpanjang otomatis
                      </span>
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Billing Disclosure & Legal Links */}
          <div className="rounded-2xl bg-[#F7F9FC] border border-[#E8EDF4] p-3.5 text-[11px] text-[#616C7E] leading-relaxed space-y-2">
            <p>
              Langganan VISCANER Pro (ID produk: <code>{SUBSCRIPTION_CONFIG.productId}</code>) tidak
              menyertakan uji coba gratis dan diperpanjang otomatis melalui akun Google Play Anda
              kecuali dibatalkan minimal 24 jam sebelum periode berakhir. Anda dapat membatalkan atau
              mengelola langganan kapan saja di Google Play Store.
            </p>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pt-0.5">
              <a
                href="/privacy-policy.html"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 font-semibold text-[#287FF5] hover:underline"
              >
                Kebijakan Privasi
                <ExternalLink className="w-3 h-3" />
              </a>
              <a
                href="/terms-of-service.html"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 font-semibold text-[#287FF5] hover:underline"
              >
                Ketentuan Layanan
                <ExternalLink className="w-3 h-3" />
              </a>
            </div>
          </div>
        </div>

        {/* Action Footer */}
        <div className="px-5 py-4 border-t border-[#E8EDF4] bg-white space-y-2.5">
          {!entitlement.isProActive && isAndroidBilling && (
            <button
              type="button"
              disabled={!activeOffer || busyAction !== null || loadingOffers}
              onClick={() => void handleSubscribe()}
              className="btn-press w-full inline-flex items-center justify-center gap-2 rounded-2xl bg-[#287FF5] hover:bg-[#1C6FE0] disabled:bg-[#94BDF7] text-white font-semibold text-sm px-4 py-3 min-h-[48px] shadow-sm"
            >
              {busyAction === 'subscribe' ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Crown className="w-4 h-4" />
              )}
              {activeOffer
                ? `Berlangganan Sekarang — ${activeOffer.formattedPrice}`
                : 'Berlangganan via Google Play'}
            </button>
          )}

          <div className="flex flex-wrap items-center justify-center gap-2">
            {isAndroidBilling && (
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void handleRestore()}
                className="btn-press inline-flex items-center justify-center gap-1.5 rounded-xl border border-[#DCE4F0] bg-[#F7F9FC] hover:bg-[#EEF3FA] px-3.5 py-2 text-xs font-semibold text-[#334155] min-h-[40px]"
              >
                {busyAction === 'restore' ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="w-3.5 h-3.5" />
                )}
                Pulihkan Pembelian
              </button>
            )}
            <button
              type="button"
              onClick={() => void handleManageSubscription()}
              className="btn-press inline-flex items-center justify-center gap-1.5 rounded-xl border border-[#DCE4F0] bg-white hover:bg-[#F7F9FC] px-3.5 py-2 text-xs font-semibold text-[#334155] min-h-[40px]"
            >
              Kelola Langganan
              <ExternalLink className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
