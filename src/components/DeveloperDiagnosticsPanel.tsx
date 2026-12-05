import React, { useEffect, useState } from 'react';
import { Activity, Check, RefreshCw, ShieldCheck, Wrench } from 'lucide-react';
import { jsPDF } from 'jspdf';
import {
  getApiBaseUrl,
  resolveApiUrl,
  saveCustomApiBaseUrl,
} from '../services/apiConfig';
import { isCameraSupported } from '../services/cameraService';
import { dbService } from '../services/dbService';
import { getRuntimePlatformLabel } from '../services/nativeBridge';
import {
  getOpenCVSource,
  getOpenCVStatus,
  loadOpenCV,
  subscribeOpenCVStatus,
  type OpenCVStatus,
} from '../services/opencvLoader';
import { validatePdfBytes } from '../services/pdfService';
import { formatBytes } from '../utils/formatters';
import { ANDROID_PACKAGE_ID, APP_VERSION } from '../utils/i18n';
import { PrimaryButton, SecondaryButton } from './ui/DesignPrimitives';

interface DeveloperDiagnosticsPanelProps {
  onToast: (message: string, tone?: 'info' | 'success' | 'error') => void;
}

interface QaCheckItem {
  id: string;
  label: string;
  status: 'PASS' | 'FAIL' | 'NOT TESTED';
  detail: string;
}

/**
 * Debug-only diagnostics & technical QA controls.
 * Only loaded when `import.meta.env.DEV === true`; completely excluded from Production builds.
 */
export const DeveloperDiagnosticsPanel: React.FC<DeveloperDiagnosticsPanelProps> = ({
  onToast,
}) => {
  const [cvStatus, setCvStatus] = useState<OpenCVStatus>(getOpenCVStatus());
  const [qaRunning, setQaRunning] = useState(false);
  const [apiProxyInput, setApiProxyInput] = useState(() => getApiBaseUrl());
  const [qaChecks, setQaChecks] = useState<QaCheckItem[]>([
    {
      id: 'idb',
      label: 'IndexedDB Read/Write/Delete',
      status: 'NOT TESTED',
      detail: 'Klik "Jalankan Uji Mandiri" untuk menguji penyimpanan lokal.',
    },
    {
      id: 'pdf',
      label: 'PDF Engine (jsPDF + pdf-lib Validation)',
      status: 'NOT TESTED',
      detail: 'Membuat dan memvalidasi biner PDF nyata di memori browser.',
    },
    {
      id: 'api',
      label: 'Backend Server & API Health',
      status: 'NOT TESTED',
      detail: 'Memeriksa endpoint /api/health pada server proxy.',
    },
    {
      id: 'vision',
      label: 'Canvas 2D & Computer Vision Engine',
      status: 'NOT TESTED',
      detail: 'Memeriksa dukungan Canvas 2D dan status OpenCV.js.',
    },
    {
      id: 'camera-hw',
      label: 'Tangkapan Kamera Fisik & WebView Runtime',
      status: 'NOT TESTED',
      detail: 'Memerlukan sesi kamera interaktif langsung dari perangkat fisik.',
    },
  ]);

  useEffect(() => {
    return subscribeOpenCVStatus(setCvStatus);
  }, []);

  const handleRunDiagnostics = async () => {
    setQaRunning(true);
    const results: QaCheckItem[] = [];

    const idbRes = await dbService.runStorageSelfTest();
    results.push({
      id: 'idb',
      label: 'IndexedDB Read/Write/Delete',
      status: idbRes.ok ? 'PASS' : 'FAIL',
      detail: idbRes.ok
        ? `Transaksi baca/tulis/hapus berhasil dalam ${idbRes.latencyMs} ms.`
        : idbRes.error || 'Gagal mengakses IndexedDB.',
    });

    try {
      const testPdf = new jsPDF({ unit: 'mm', format: 'a4' });
      testPdf.text('VISCANER Debug QA Self-Test', 14, 20);
      const buf = new Uint8Array(testPdf.output('arraybuffer'));
      const check = await validatePdfBytes(buf, 1);
      results.push({
        id: 'pdf',
        label: 'PDF Engine (jsPDF + pdf-lib Validation)',
        status: check.valid ? 'PASS' : 'FAIL',
        detail: check.valid
          ? `Header %PDF- valid, ${check.pageCount} halaman terbaca (${formatBytes(check.byteLength)}).`
          : check.error || 'Validasi PDF gagal.',
      });
    } catch (err) {
      results.push({
        id: 'pdf',
        label: 'PDF Engine (jsPDF + pdf-lib Validation)',
        status: 'FAIL',
        detail: err instanceof Error ? err.message : 'PDF self-test gagal.',
      });
    }

    const healthController = new AbortController();
    const healthTimer = window.setTimeout(() => healthController.abort(), 8000);
    try {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        throw new Error('Perangkat sedang offline');
      }
      const healthUrl = resolveApiUrl('/api/health');
      const resp = await fetch(healthUrl, { signal: healthController.signal });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const json = (await resp.json()) as {
        ok?: boolean;
        service?: string;
        version?: string;
        aiConfigured?: boolean;
      };
      const ok = json.ok === true;
      results.push({
        id: 'api',
        label: 'Backend Server & API Health',
        status: ok ? 'PASS' : 'FAIL',
        detail: ok
          ? `Server aktif (${json.service || 'VISCANER'} v${json.version || APP_VERSION}) · Gemini API: ${json.aiConfigured ? 'terkonfigurasi' : 'belum dikonfigurasi'}.`
          : 'Respons health check tidak valid.',
      });
    } catch (err) {
      const isAbort =
        (err instanceof DOMException && err.name === 'AbortError') ||
        (err instanceof Error && err.name === 'AbortError');
      results.push({
        id: 'api',
        label: 'Backend Server & API Health',
        status: 'FAIL',
        detail: isAbort
          ? 'Timeout pemeriksaan server (8 detik).'
          : err instanceof Error
            ? err.message
            : 'Server tidak terjangkau.',
      });
    } finally {
      window.clearTimeout(healthTimer);
    }

    try {
      const c = document.createElement('canvas');
      c.width = 16;
      c.height = 16;
      const ctx = c.getContext('2d');
      const canvasOk = Boolean(ctx);
      c.width = 0;
      c.height = 0;
      const cv = getOpenCVStatus();
      const cvSource = getOpenCVSource();
      results.push({
        id: 'vision',
        label: 'Canvas 2D & Computer Vision Engine',
        status: canvasOk ? 'PASS' : 'FAIL',
        detail: canvasOk
          ? `Canvas 2D aktif · OpenCV: ${cv} (${cvSource}).`
          : 'Canvas 2D context tidak tersedia.',
      });
    } catch {
      results.push({
        id: 'vision',
        label: 'Canvas 2D & Computer Vision Engine',
        status: 'FAIL',
        detail: 'Gagal inisialisasi Canvas 2D.',
      });
    }

    const camApi = isCameraSupported();
    results.push({
      id: 'camera-hw',
      label: 'Tangkapan Kamera Fisik & WebView Runtime',
      status: 'NOT TESTED',
      detail: `${getRuntimePlatformLabel()} · MediaDevices: ${camApi ? 'tersedia' : 'tidak tersedia'} · Package: ${ANDROID_PACKAGE_ID}.`,
    });

    setQaChecks(results);
    setQaRunning(false);
    onToast('Uji mandiri diagnostik selesai.', 'info');
  };

  return (
    <section
      data-testid="developer-diagnostics-panel"
      className="rounded-3xl bg-white border-2 border-dashed border-[#287FF5]/35 shadow-soft p-5 sm:p-6 space-y-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <div className="w-10 h-10 rounded-2xl bg-[#EAF3FF] text-[#287FF5] flex items-center justify-center">
            <Wrench className="w-5 h-5" />
          </div>
          <div>
            <h2 className="font-display text-base font-bold text-[#172033]">
              Developer Mode · QA & Diagnostik Mesin
            </h2>
            <p className="text-xs text-[#7A8495]">
              Hanya dirender pada Debug Build (`import.meta.env.DEV === true`).
            </p>
          </div>
        </div>
        <span className="font-mono text-[11px] font-bold text-[#287FF5] bg-[#EAF3FF] px-2.5 py-1 rounded-xl">
          DEBUG BUILD
        </span>
      </div>

      {/* Dev Backend Override */}
      <div className="rounded-2xl bg-[#F7F9FC] border border-[#E8EDF4] p-4 space-y-3">
        <p className="text-xs font-semibold text-[#172033]">
          Override URL Backend Development ({getRuntimePlatformLabel()})
        </p>
        <div className="flex flex-col sm:flex-row gap-2">
          <input
            type="url"
            value={apiProxyInput}
            onChange={(e) => setApiProxyInput(e.target.value)}
            placeholder="https://backend-dev.run.app atau http://10.0.2.2:3000"
            className="flex-1 rounded-2xl border border-[#E8EDF4] bg-white px-3.5 py-2.5 text-xs text-[#172033] placeholder:text-[#7A8495] focus:border-[#287FF5] focus:outline-none min-h-[44px]"
          />
          <SecondaryButton
            size="sm"
            onClick={() => {
              const res = saveCustomApiBaseUrl(apiProxyInput);
              if (!res.ok) {
                onToast(res.error || 'URL backend tidak valid.', 'error');
                return;
              }
              setApiProxyInput(res.normalized);
              onToast(
                res.normalized
                  ? `Override URL development diatur ke ${res.normalized}`
                  : 'Override URL development dihapus.',
                'success'
              );
            }}
          >
            <Check className="w-3.5 h-3.5 text-[#287FF5]" />
            Simpan URL
          </SecondaryButton>
        </div>
        <p className="text-[11px] text-[#7A8495] flex items-center gap-1.5">
          <ShieldCheck className="w-3.5 h-3.5 text-[#38B87C] shrink-0" />
          App ID: {ANDROID_PACKAGE_ID} · Kunci Gemini API hanya berada di server backend.
        </p>
      </div>

      {/* OpenCV Manual Loader */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 py-2 border-y border-[#E8EDF4]">
        <div>
          <p className="text-sm font-semibold text-[#172033]">OpenCV.js Runtime Loader</p>
          <p className="text-xs text-[#7A8495]">
            Status: {cvStatus} · Source: {getOpenCVSource()}
          </p>
        </div>
        <SecondaryButton
          size="sm"
          disabled={cvStatus === 'ready' || cvStatus === 'loading'}
          onClick={() => void loadOpenCV({ allowRemoteCdn: true })}
        >
          <RefreshCw
            className={`w-3.5 h-3.5 text-[#287FF5] ${cvStatus === 'loading' ? 'animate-spin' : ''}`}
          />
          {cvStatus === 'ready' ? 'OpenCV Siap' : 'Muat OpenCV.js'}
        </SecondaryButton>
      </div>

      {/* QA Self-Test Runner */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm font-semibold text-[#172033]">Pengujian Runtime Mandiri</p>
          <PrimaryButton size="sm" loading={qaRunning} onClick={() => void handleRunDiagnostics()}>
            <Activity className="w-3.5 h-3.5" />
            Jalankan Uji Mandiri
          </PrimaryButton>
        </div>

        <div className="divide-y divide-[#E8EDF4] rounded-2xl border border-[#E8EDF4]">
          {qaChecks.map((item) => (
            <div
              key={item.id}
              className="px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
            >
              <div className="space-y-0.5">
                <p className="font-semibold text-[#172033]">{item.label}</p>
                <p className="text-[#7A8495]">{item.detail}</p>
              </div>
              <span
                className={`font-mono text-[11px] font-bold tracking-wide shrink-0 ${
                  item.status === 'PASS'
                    ? 'text-[#38B87C]'
                    : item.status === 'FAIL'
                      ? 'text-[#EB6464]'
                      : 'text-[#7A8495]'
                }`}
              >
                {item.status}
              </span>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
};
