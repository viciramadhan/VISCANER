import React from 'react';
import { AlertTriangle, RotateCcw } from 'lucide-react';

interface State {
  hasError: boolean;
  errorMessage: string;
}

export class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  State
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, errorMessage: '' };
  }

  static getDerivedStateFromError(error: Error): State {
    return {
      hasError: true,
      errorMessage: error?.message || 'Terjadi kesalahan yang tidak terduga pada modul.',
    };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error('[VISCANER ErrorBoundary]', error, info.componentStack);
  }

  handleReset = () => {
    this.setState({ hasError: false, errorMessage: '' });
  };

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-[#F7F9FC] flex items-center justify-center p-6">
          <div className="w-full max-w-md rounded-3xl bg-white border border-[#E8EDF4] p-7 shadow-soft">
            <div className="flex items-center gap-3 text-[#EB6464]">
              <AlertTriangle className="w-5 h-5 shrink-0" />
              <h2 className="font-display text-lg font-bold text-[#172033]">
                Modul Mengalami Kendala
              </h2>
            </div>
            <p className="mt-3 text-sm text-[#7A8495] leading-relaxed">
              {this.state.errorMessage}
            </p>
            <p className="mt-2 text-xs text-[#7A8495]">
              Dokumen yang sudah disimpan tetap aman di penyimpanan lokal IndexedDB Anda.
            </p>
            <div className="mt-5 flex items-center gap-3">
              <button
                type="button"
                onClick={this.handleReset}
                className="btn-press inline-flex items-center justify-center gap-2 rounded-2xl bg-[#287FF5] px-5 py-2.5 text-sm font-semibold text-white hover:bg-[#1C6FE0] transition-colors min-h-[44px]"
              >
                <RotateCcw className="w-4 h-4" />
                Coba Muat Ulang Tampilan
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
