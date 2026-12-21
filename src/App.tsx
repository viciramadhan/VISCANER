import React, { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, Info, X } from 'lucide-react';
import { DocumentsView } from './components/DocumentsView';
import { ErrorBoundary } from './components/ErrorBoundary';
import { HomeView } from './components/HomeView';
import { Layout } from './components/Layout';
import { OfflineIndicator } from './components/OfflineIndicator';
import { ConfirmationDialog } from './components/ui/DesignPrimitives';
import { hideBannerAd, syncBannerAdForScreen } from './services/adMobBridge';
import {
  getCurrentEntitlementSnapshot,
  initializeMonetizationSession,
  subscribeEntitlementChanges,
} from './services/entitlementService';
import type { EntitlementSnapshot, MonetizedFeatureKey } from './types/monetization';
import { decodeDataUrlImage, processUploadedImageFile } from './services/cameraService';
import {
  computeImageFingerprint,
  dbService,
  DEFAULT_USER_PROFILE,
  generateDefaultDocName,
  generateId,
  resolveSuggestedDocumentName,
} from './services/dbService';
import { analyzeDocumentIntelligence } from './services/documentIntelligenceService';
import { exitAndroidApp, initializeNativeAndroidApp } from './services/nativeBridge';
import type {
  AppView,
  DocumentFolder,
  DocumentPage,
  DraftCapturePage,
  LocalUserProfile,
  NavTab,
  SaveStatus,
  ScannedDocument,
  ToolWorkspaceId,
} from './types/document';

const CameraScannerView = lazy(() =>
  import('./components/CameraScannerView').then((m) => ({ default: m.CameraScannerView }))
);
const DocumentEditorView = lazy(() =>
  import('./components/DocumentEditorView').then((m) => ({ default: m.DocumentEditorView }))
);
const DocumentPreviewView = lazy(() =>
  import('./components/DocumentPreviewView').then((m) => ({ default: m.DocumentPreviewView }))
);
const ToolWorkspaceView = lazy(() =>
  import('./components/ToolWorkspaceView').then((m) => ({ default: m.ToolWorkspaceView }))
);
const ToolsView = lazy(() =>
  import('./components/ToolsView').then((m) => ({ default: m.ToolsView }))
);
const SettingsView = lazy(() =>
  import('./components/SettingsView').then((m) => ({ default: m.SettingsView }))
);
const ProPaywallModal = lazy(() =>
  import('./components/ProPaywallModal').then((m) => ({ default: m.ProPaywallModal }))
);
const OnboardingScreen = lazy(() =>
  import('./components/ui/OnboardingScreen').then((m) => ({ default: m.OnboardingScreen }))
);

function ViewLoadingFallback() {
  return (
    <div className="min-h-[50vh] flex items-center justify-center p-6">
      <div className="flex items-center gap-3 rounded-2xl bg-white border border-[#E8EDF4] px-4 py-3 shadow-soft">
        <span className="w-4 h-4 rounded-full border-2 border-[#287FF5] border-t-transparent animate-spin" />
        <span className="text-xs font-medium text-[#5A6578]">Memuat tampilan…</span>
      </div>
    </div>
  );
}

interface ToastState {
  id: number;
  message: string;
  tone: 'info' | 'success' | 'error';
}

const ONBOARDING_STORAGE_KEY = 'viscaner_onboarding_v1';

function shouldShowInitialOnboarding(): boolean {
  try {
    return window.localStorage.getItem(ONBOARDING_STORAGE_KEY) !== 'done';
  } catch {
    return false;
  }
}

export default function App() {
  const [documents, setDocuments] = useState<ScannedDocument[]>([]);
  const [folders, setFolders] = useState<DocumentFolder[]>([]);
  const [profile, setProfile] = useState<LocalUserProfile>(DEFAULT_USER_PROFILE);
  const [loadingDocs, setLoadingDocs] = useState(true);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>('idle');
  const [view, setView] = useState<AppView>({ kind: 'tab', tab: 'home' });
  const [showOnboarding, setShowOnboarding] = useState<boolean>(shouldShowInitialOnboarding);
  const [toast, setToast] = useState<ToastState | null>(null);
  const [pendingPermanentDeleteDoc, setPendingPermanentDeleteDoc] =
    useState<ScannedDocument | null>(null);
  const [duplicateAlert, setDuplicateAlert] = useState<{
    existing: ScannedDocument;
    pendingPages: DocumentPage[];
    pendingName: string;
  } | null>(null);
  const [entitlement, setEntitlement] = useState<EntitlementSnapshot>(() =>
    getCurrentEntitlementSnapshot()
  );
  const [paywallState, setPaywallState] = useState<{
    open: boolean;
    triggerFeature?: MonetizedFeatureKey;
  }>({ open: false });

  const saveTimerRef = useRef<number | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const handleOpenProPaywall = useCallback((triggerFeature?: MonetizedFeatureKey) => {
    setPaywallState({ open: true, triggerFeature });
  }, []);

  useEffect(() => {
    const unsubscribe = subscribeEntitlementChanges((next) => {
      setEntitlement(next);
    });
    void initializeMonetizationSession();
    return unsubscribe;
  }, []);

  // Strict AdMob Banner lifecycle: Home & Documents tabs ONLY for Free Android users;
  // immediately hidden on Camera, Editor, Preview, Tools, Settings, Paywall, Onboarding, or Pro.
  useEffect(() => {
    const canShowBannerHere =
      !showOnboarding &&
      !paywallState.open &&
      !entitlement.adsDisabled &&
      view.kind === 'tab' &&
      (view.tab === 'home' || view.tab === 'documents');

    if (canShowBannerHere) {
      void syncBannerAdForScreen(view.tab as 'home' | 'documents');
    } else {
      void hideBannerAd();
    }
  }, [entitlement.adsDisabled, paywallState.open, showOnboarding, view]);

  const handleCompleteOnboarding = useCallback((displayName?: string) => {
    try {
      window.localStorage.setItem(ONBOARDING_STORAGE_KEY, 'done');
    } catch {
      // Ignore storage quota / privacy mode errors
    }
    if (displayName !== undefined) {
      void dbService
        .saveUserProfile({ displayName })
        .then((updated) => {
          setProfile(updated);
        })
        .catch(() => {
          // Non-fatal; default local profile remains active
        });
    }
    setShowOnboarding(false);
  }, []);

  const handleOpenToolWorkspace = useCallback(
    (toolId: ToolWorkspaceId, returnTab: NavTab = 'tools') => {
      setView({ kind: 'tool', toolId, returnTab });
    },
    []
  );

  const handleTriggerSearch = useCallback(() => {
    setView((curr) => {
      if (
        curr.kind === 'tab' &&
        (curr.tab === 'home' || curr.tab === 'documents' || curr.tab === 'favorites')
      ) {
        return curr;
      }
      return { kind: 'tab', tab: 'documents' };
    });
    window.setTimeout(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 60);
  }, []);

  const showToast = useCallback(
    (message: string, tone: 'info' | 'success' | 'error' = 'info') => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
      const id = Date.now();
      setToast({ id, message, tone });
      toastTimerRef.current = window.setTimeout(() => {
        setToast((curr) => (curr?.id === id ? null : curr));
        toastTimerRef.current = null;
      }, 3800);
    },
    []
  );

  const trackPersistence = useCallback(async <T,>(action: () => Promise<T>): Promise<T> => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    setSaveStatus('saving');
    try {
      const result = await action();
      setSaveStatus('saved');
      saveTimerRef.current = window.setTimeout(() => {
        setSaveStatus('idle');
      }, 2400);
      return result;
    } catch (err) {
      setSaveStatus('failed');
      throw err;
    }
  }, []);

  const loadInitialData = useCallback(async () => {
    setLoadingDocs(true);
    try {
      const [docs, folderList, userProfile] = await Promise.all([
        dbService.listDocuments(true),
        dbService.listFolders(),
        dbService.getUserProfile(),
      ]);
      setDocuments(docs);
      setFolders(folderList);
      setProfile(userProfile);
    } catch (err) {
      console.error('[VISCANER] Failed to load IndexedDB data:', err);
      showToast('Gagal memuat penyimpanan lokal IndexedDB.', 'error');
    } finally {
      setLoadingDocs(false);
    }
  }, [showToast]);

  // Apply user theme preference (light / system / dark) to document root
  useEffect(() => {
    const theme = profile.theme ?? 'light';
    const root = document.documentElement;

    const applyResolvedTheme = (isDark: boolean) => {
      if (isDark) {
        root.dataset.theme = 'dark';
      } else {
        delete root.dataset.theme;
      }
    };

    if (theme === 'dark') {
      applyResolvedTheme(true);
      return;
    }
    if (theme === 'light') {
      applyResolvedTheme(false);
      return;
    }

    const mq =
      typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-color-scheme: dark)')
        : null;
    applyResolvedTheme(Boolean(mq?.matches));
    if (!mq) return;

    const onChange = (ev: MediaQueryListEvent) => applyResolvedTheme(ev.matches);
    mq.addEventListener?.('change', onChange);
    return () => mq.removeEventListener?.('change', onChange);
  }, [profile.theme]);

  const lastBackPressRef = useRef<number>(0);
  const backStateRef = useRef({
    showOnboarding,
    view,
    hasPendingDelete: Boolean(pendingPermanentDeleteDoc),
    hasDuplicateAlert: Boolean(duplicateAlert),
  });

  backStateRef.current = {
    showOnboarding,
    view,
    hasPendingDelete: Boolean(pendingPermanentDeleteDoc),
    hasDuplicateAlert: Boolean(duplicateAlert),
  };

  useEffect(() => {
    void loadInitialData();
    const teardownNative = initializeNativeAndroidApp(() => {
      const state = backStateRef.current;

      if (state.hasPendingDelete) {
        setPendingPermanentDeleteDoc(null);
        return;
      }
      if (state.hasDuplicateAlert) {
        setDuplicateAlert(null);
        return;
      }
      if (state.showOnboarding) {
        handleCompleteOnboarding();
        return;
      }
      if (state.view.kind === 'camera' || state.view.kind === 'editor') {
        if (state.view.targetDocumentId) {
          setView({ kind: 'preview', documentId: state.view.targetDocumentId });
        } else {
          setView({ kind: 'tab', tab: 'home' });
        }
        return;
      }
      if (state.view.kind === 'tool') {
        setView({ kind: 'tab', tab: state.view.returnTab ?? 'tools' });
        return;
      }
      if (state.view.kind === 'preview') {
        setView({ kind: 'tab', tab: 'home' });
        return;
      }
      if (state.view.kind === 'tab' && state.view.tab !== 'home') {
        setView({ kind: 'tab', tab: 'home' });
        return;
      }

      const now = Date.now();
      if (now - lastBackPressRef.current < 2000) {
        exitAndroidApp();
      } else {
        lastBackPressRef.current = now;
        showToast('Tekan tombol kembali sekali lagi untuk keluar aplikasi.', 'info');
      }
    });

    return () => {
      teardownNative();
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
      }
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, [handleCompleteOnboarding, loadInitialData, showToast]);

  const handleImportDataUrls = useCallback(
    async (dataUrls: string[], targetDocumentId?: string) => {
      const drafts: DraftCapturePage[] = [];
      for (const url of dataUrls) {
        try {
          const decoded = await decodeDataUrlImage(url, 'full');
          drafts.push({
            id: generateId('page'),
            originalImage: decoded.dataUrl,
            width: decoded.width,
            height: decoded.height,
          });
        } catch (err) {
          showToast(
            err instanceof Error ? err.message : 'Gagal memuat gambar dari galeri.',
            'error'
          );
        }
      }

      if (drafts.length > 0) {
        setView({
          kind: 'editor',
          draftPages: drafts,
          targetDocumentId,
        });
      }
    },
    [showToast]
  );

  const handleUploadFiles = useCallback(
    async (files: FileList, targetDocumentId?: string) => {
      const drafts: DraftCapturePage[] = [];
      let suggestedName: string | undefined;

      for (let i = 0; i < files.length; i++) {
        try {
          const result = await processUploadedImageFile(files[i]);
          if (i === 0 && !targetDocumentId) {
            suggestedName = resolveSuggestedDocumentName(
              result.originalFileName,
              profile.fileNamePrefix
            );
          }
          drafts.push({
            id: generateId('page'),
            originalImage: result.dataUrl,
            width: result.width,
            height: result.height,
          });
        } catch (err) {
          showToast(
            err instanceof Error ? err.message : 'File gambar tidak valid.',
            'error'
          );
        }
      }

      if (drafts.length > 0) {
        setView({
          kind: 'editor',
          draftPages: drafts,
          targetDocumentId,
          initialDocName: suggestedName,
        });
      }
    },
    [profile.fileNamePrefix, showToast]
  );

  const handleImportPdf = useCallback(
    async (file: File) => {
      try {
        const { inspectUploadedPdfFile } = await import('./services/pdfService');
        const info = await inspectUploadedPdfFile(file);
        const now = Date.now();
        const cleanName = file.name.replace(/\.pdf$/i, '').trim() || generateDefaultDocName();
        const newDoc: ScannedDocument = {
          id: generateId('doc'),
          name: cleanName,
          category: 'Other',
          folderId: null,
          tags: ['PDF Impor'],
          isFavorite: false,
          isTrashed: false,
          createdAt: now,
          updatedAt: now,
          lastOpenedAt: now,
          pageCount: info.pageCount,
          fileSizeBytes: info.byteLength,
          pages: [],
          ocrStatus: 'Not Run',
          ocrText: '',
          pdfMetadata: {
            pageSize: profile.defaultPdfSize,
            orientation: 'auto',
            quality: profile.defaultPdfQuality,
            importedPdfDataUrl: info.dataUrl,
            lastFileName: file.name,
          },
        };
        const saved = await trackPersistence(() => dbService.saveDocument(newDoc));
        setDocuments((prev) => [saved, ...prev.filter((d) => d.id !== saved.id)]);
        setView({ kind: 'preview', documentId: saved.id, initialTab: 'scan' });
        showToast(
          `PDF "${saved.name}" (${saved.pageCount} halaman) disimpan ke arsip lokal.`,
          'success'
        );
      } catch (err) {
        showToast(
          err instanceof Error ? err.message : 'Gagal mengimpor file PDF.',
          'error'
        );
      }
    },
    [profile.defaultPdfQuality, profile.defaultPdfSize, showToast, trackPersistence]
  );

  const commitNewDocument = useCallback(
    async (pages: DocumentPage[], docName: string, skipDuplicateCheck = false) => {
      const fingerprint = pages[0] ? computeImageFingerprint(pages[0].originalImage) : undefined;
      if (!skipDuplicateCheck && fingerprint && pages.length === 1) {
        const existing = await dbService.findDuplicateByFingerprint(fingerprint);
        if (existing) {
          setDuplicateAlert({
            existing,
            pendingPages: pages,
            pendingName: docName,
          });
          return;
        }
      }

      const now = Date.now();
      const orderedPages = pages.map((p, idx) => ({ ...p, order: idx }));
      const combinedStructured = orderedPages
        .map((pg, idx) => {
          const text = pg.ocr?.structuredText?.trim() || pg.ocr?.extractedText?.trim();
          if (!text) return '';
          return orderedPages.length > 1 ? `--- Halaman ${idx + 1} ---\n${text}` : text;
        })
        .filter(Boolean)
        .join('\n\n');
      const combinedRaw = orderedPages
        .map((pg, idx) => {
          const text = pg.ocr?.rawText?.trim();
          if (!text) return '';
          return orderedPages.length > 1 ? `--- Halaman ${idx + 1} ---\n${text}` : text;
        })
        .filter(Boolean)
        .join('\n\n');
      const anyPageOcr = orderedPages.some((p) => Boolean(p.ocr));
      const initialOcrStatus = !anyPageOcr
        ? 'Not Run'
        : combinedStructured || combinedRaw
          ? orderedPages.some((p) => p.ocr?.ocrStatus === 'Partially Readable')
            ? 'Partially Readable'
            : 'Completed'
          : 'Partially Readable';
      const firstDocType = orderedPages.find((p) => p.ocr?.documentType)?.ocr?.documentType;

      const newDoc: ScannedDocument = {
        id: generateId('doc'),
        name: docName.trim() || generateDefaultDocName(profile.fileNamePrefix),
        category: 'Personal',
        folderId: null,
        tags: [],
        isFavorite: false,
        isTrashed: false,
        createdAt: now,
        updatedAt: now,
        lastOpenedAt: now,
        pageCount: orderedPages.length,
        fileSizeBytes: 0,
        pages: orderedPages,
        ocrStatus: initialOcrStatus,
        ocrText: combinedStructured,
        rawOcrText: combinedRaw || undefined,
        documentType: firstDocType,
        pdfMetadata: {
          pageSize: profile.defaultPdfSize,
          orientation: 'auto',
          quality: profile.defaultPdfQuality,
          qualityPreset: profile.defaultPdfCompression ?? 'standard',
          marginMode: 'compact',
          includePageNumbers: false,
          includeDateMetadata: true,
        },
        fingerprint,
      };
      if (anyPageOcr || combinedStructured || combinedRaw) {
        newDoc.intelligence = analyzeDocumentIntelligence(newDoc);
      }

      try {
        const saved = await trackPersistence(() => dbService.saveDocument(newDoc));
        setDocuments((prev) => [saved, ...prev.filter((d) => d.id !== saved.id)]);
        setView({ kind: 'preview', documentId: saved.id, initialTab: 'scan' });
        showToast(`Dokumen "${saved.name}" tersimpan permanen di perangkat.`, 'success');
      } catch (err) {
        showToast(
          err instanceof Error ? err.message : 'Gagal menyimpan dokumen ke IndexedDB.',
          'error'
        );
      }
    },
    [
      profile.defaultPdfCompression,
      profile.defaultPdfQuality,
      profile.defaultPdfSize,
      profile.fileNamePrefix,
      showToast,
      trackPersistence,
    ]
  );

  const handleSaveEditorPages = useCallback(
    async (pages: DocumentPage[], docName: string) => {
      if (view.kind !== 'editor') return;

      // Case 1: Re-editing an existing page inside an existing document
      if (view.targetDocumentId && view.editingPageId) {
        const existing = await dbService.getDocument(view.targetDocumentId);
        if (!existing) {
          await commitNewDocument(pages, docName, true);
          return;
        }
        const editedPage = pages[0];
        const nextPages = existing.pages.map((p) =>
          p.id === view.editingPageId
            ? {
                ...editedPage,
                id: p.id,
                order: p.order,
                ocr: editedPage.ocr ?? p.ocr,
                createdAt: p.createdAt,
              }
            : p
        );
        try {
          const saved = await trackPersistence(() =>
            dbService.saveDocument({
              ...existing,
              pages: nextPages,
              pageCount: nextPages.length,
            })
          );
          setDocuments((prev) =>
            [saved, ...prev.filter((d) => d.id !== saved.id)].sort(
              (a, b) => b.updatedAt - a.updatedAt
            )
          );
          setView({ kind: 'preview', documentId: saved.id, initialTab: 'scan' });
          showToast('Perubahan halaman berhasil disimpan.', 'success');
        } catch (err) {
          showToast(
            err instanceof Error ? err.message : 'Gagal menyimpan perubahan halaman.',
            'error'
          );
        }
        return;
      }

      // Case 2: Appending new pages to an existing document
      if (view.targetDocumentId) {
        const existing = await dbService.getDocument(view.targetDocumentId);
        if (!existing) {
          await commitNewDocument(pages, docName, true);
          return;
        }
        const mergedPages = [...existing.pages, ...pages].map((p, idx) => ({
          ...p,
          order: idx,
        }));
        try {
          const saved = await trackPersistence(() =>
            dbService.saveDocument({
              ...existing,
              pages: mergedPages,
              pageCount: mergedPages.length,
            })
          );
          setDocuments((prev) =>
            [saved, ...prev.filter((d) => d.id !== saved.id)].sort(
              (a, b) => b.updatedAt - a.updatedAt
            )
          );
          setView({ kind: 'preview', documentId: saved.id, initialTab: 'scan' });
          showToast(`${pages.length} halaman ditambahkan ke "${saved.name}".`, 'success');
        } catch (err) {
          showToast(
            err instanceof Error ? err.message : 'Gagal menambahkan halaman ke dokumen.',
            'error'
          );
        }
        return;
      }

      // Case 3: Saving a brand-new scanned document
      await commitNewDocument(pages, docName, false);
    },
    [commitNewDocument, showToast, trackPersistence, view]
  );

  const handleOpenDocument = useCallback((doc: ScannedDocument, initialTab: 'scan' | 'text' = 'scan') => {
    setView({ kind: 'preview', documentId: doc.id, initialTab });
    void dbService.markDocumentOpened(doc.id).then((updated) => {
      if (updated) {
        setDocuments((prev) => prev.map((d) => (d.id === updated.id ? updated : d)));
      }
    });
  }, []);

  const handleRenameDocument = useCallback(
    async (id: string, newName: string) => {
      try {
        const updated = await trackPersistence(() => dbService.renameDocument(id, newName));
        if (updated) {
          setDocuments((prev) =>
            prev
              .map((d) => (d.id === id ? updated : d))
              .sort((a, b) => b.updatedAt - a.updatedAt)
          );
          showToast('Nama dokumen berhasil diubah.', 'success');
        }
      } catch (err) {
        showToast(
          err instanceof Error ? err.message : 'Gagal mengubah nama dokumen.',
          'error'
        );
      }
    },
    [showToast, trackPersistence]
  );

  const handleDuplicateDocument = useCallback(
    async (doc: ScannedDocument) => {
      try {
        const copy = await trackPersistence(() => dbService.duplicateDocument(doc.id));
        if (copy) {
          setDocuments((prev) => [copy, ...prev]);
          showToast(`Salinan "${copy.name}" berhasil dibuat.`, 'success');
        }
      } catch (err) {
        showToast(
          err instanceof Error ? err.message : 'Gagal menduplikasi dokumen.',
          'error'
        );
      }
    },
    [showToast, trackPersistence]
  );

  const handleToggleFavorite = useCallback(
    async (doc: ScannedDocument) => {
      try {
        const updated = await trackPersistence(() => dbService.toggleFavorite(doc.id));
        if (updated) {
          setDocuments((prev) => prev.map((d) => (d.id === updated.id ? updated : d)));
          showToast(
            updated.isFavorite
              ? `"${updated.name}" ditandai sebagai Favorit.`
              : `"${updated.name}" dihapus dari Favorit.`,
            'info'
          );
        }
      } catch (err) {
        showToast(
          err instanceof Error ? err.message : 'Gagal memperbarui status favorit.',
          'error'
        );
      }
    },
    [showToast, trackPersistence]
  );

  const handleUpdateDocument = useCallback(
    async (updatedDoc: ScannedDocument) => {
      try {
        const saved = await trackPersistence(() => dbService.saveDocument(updatedDoc));
        setDocuments((prev) =>
          prev
            .map((d) => (d.id === saved.id ? saved : d))
            .sort((a, b) => b.updatedAt - a.updatedAt)
        );
      } catch (err) {
        showToast(
          err instanceof Error ? err.message : 'Gagal menyimpan perubahan dokumen.',
          'error'
        );
      }
    },
    [showToast, trackPersistence]
  );

  const handleCreateDocument = useCallback(
    async (newDoc: ScannedDocument) => {
      try {
        const saved = await trackPersistence(() => dbService.saveDocument(newDoc));
        setDocuments((prev) =>
          [saved, ...prev.filter((d) => d.id !== saved.id)].sort(
            (a, b) => b.updatedAt - a.updatedAt
          )
        );
      } catch (err) {
        showToast(
          err instanceof Error ? err.message : 'Gagal menyimpan dokumen baru.',
          'error'
        );
      }
    },
    [showToast, trackPersistence]
  );

  const handleDeleteDocument = useCallback(
    (doc: ScannedDocument) => {
      if (doc.isTrashed) {
        setPendingPermanentDeleteDoc(doc);
        return;
      }
      void trackPersistence(() => dbService.moveToTrash(doc.id))
        .then((updated) => {
          if (updated) {
            setDocuments((prev) => prev.map((d) => (d.id === updated.id ? updated : d)));
            if (view.kind === 'preview' && view.documentId === doc.id) {
              setView({ kind: 'tab', tab: 'home' });
            }
            showToast(`"${doc.name}" dipindahkan ke Sampah.`, 'info');
          }
        })
        .catch((err) => {
          showToast(
            err instanceof Error ? err.message : 'Gagal memindahkan dokumen ke Sampah.',
            'error'
          );
        });
    },
    [showToast, trackPersistence, view]
  );

  const handleRestoreDocument = useCallback(
    async (doc: ScannedDocument) => {
      try {
        const restored = await trackPersistence(() => dbService.restoreFromTrash(doc.id));
        if (restored) {
          setDocuments((prev) => prev.map((d) => (d.id === restored.id ? restored : d)));
          showToast(`"${restored.name}" berhasil dipulihkan.`, 'success');
        }
      } catch (err) {
        showToast(
          err instanceof Error ? err.message : 'Gagal memulihkan dokumen dari Sampah.',
          'error'
        );
      }
    },
    [showToast, trackPersistence]
  );

  const handleConfirmPermanentDelete = async () => {
    if (!pendingPermanentDeleteDoc) return;
    const target = pendingPermanentDeleteDoc;
    setPendingPermanentDeleteDoc(null);
    try {
      await trackPersistence(() => dbService.deleteDocumentPermanently(target.id));
      setDocuments((prev) => prev.filter((d) => d.id !== target.id));
      if (view.kind === 'preview' && view.documentId === target.id) {
        setView({ kind: 'tab', tab: 'home' });
      }
      showToast(`Dokumen "${target.name}" dihapus permanen.`, 'success');
    } catch (err) {
      showToast(
        err instanceof Error ? err.message : 'Gagal menghapus dokumen secara permanen.',
        'error'
      );
    }
  };

  const handleDeleteMultiple = useCallback(
    async (ids: string[], permanent: boolean) => {
      try {
        if (permanent) {
          await trackPersistence(() => dbService.deleteMultipleDocuments(ids));
          setDocuments((prev) => prev.filter((d) => !ids.includes(d.id)));
          showToast(`${ids.length} dokumen dihapus permanen.`, 'success');
        } else {
          await trackPersistence(async () => {
            for (const id of ids) {
              await dbService.moveToTrash(id);
            }
          });
          const refreshed = await dbService.listDocuments(true);
          setDocuments(refreshed);
          showToast(`${ids.length} dokumen dipindahkan ke Sampah.`, 'info');
        }
      } catch (err) {
        showToast(
          err instanceof Error ? err.message : 'Gagal menghapus beberapa dokumen.',
          'error'
        );
      }
    },
    [showToast, trackPersistence]
  );

  const handleEmptyTrash = useCallback(async () => {
    try {
      const count = await trackPersistence(() => dbService.emptyTrash());
      setDocuments((prev) => prev.filter((d) => !d.isTrashed));
      showToast(`${count} dokumen di Sampah dihapus permanen.`, 'success');
    } catch (err) {
      showToast(
        err instanceof Error ? err.message : 'Gagal mengosongkan Sampah.',
        'error'
      );
    }
  }, [showToast, trackPersistence]);

  const handleCreateFolder = useCallback(
    async (name: string) => {
      try {
        const folder = await trackPersistence(() => dbService.createFolder(name));
        setFolders((prev) =>
          [...prev, folder].sort((a, b) => a.name.localeCompare(b.name, 'id'))
        );
        showToast(`Folder "${folder.name}" berhasil dibuat.`, 'success');
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Gagal membuat folder.', 'error');
      }
    },
    [showToast, trackPersistence]
  );

  const handleDeleteFolder = useCallback(
    async (folderId: string) => {
      try {
        await trackPersistence(() => dbService.deleteFolder(folderId));
        setFolders((prev) => prev.filter((f) => f.id !== folderId));
        setDocuments((prev) =>
          prev.map((d) => (d.folderId === folderId ? { ...d, folderId: null } : d))
        );
        showToast('Folder dihapus. Dokumen di dalamnya tetap tersimpan.', 'info');
      } catch (err) {
        showToast(
          err instanceof Error ? err.message : 'Gagal menghapus folder.',
          'error'
        );
      }
    },
    [showToast, trackPersistence]
  );

  const handleClearAllDocuments = useCallback(async () => {
    try {
      await trackPersistence(() => dbService.clearAllDocuments());
      setDocuments([]);
      setFolders([]);
      showToast('Seluruh dokumen dan folder lokal telah dihapus.', 'info');
    } catch (err) {
      showToast(
        err instanceof Error ? err.message : 'Gagal menghapus seluruh dokumen lokal.',
        'error'
      );
    }
  }, [showToast, trackPersistence]);

  const handleShareDocument = useCallback(
    async (doc: ScannedDocument) => {
      try {
        const { shareDocumentFile, sharePdfBlob } = await import('./services/pdfService');
        if (doc.pages.length === 0 && doc.pdfMetadata.importedPdfDataUrl) {
          const resp = await fetch(doc.pdfMetadata.importedPdfDataUrl);
          const blob = await resp.blob();
          const result = await sharePdfBlob(blob, doc.name, doc.pageCount);
          if (result === 'downloaded') {
            showToast('Browser tidak mendukung Share file langsung — PDF diunduh.', 'info');
          } else {
            showToast('Dokumen siap dibagikan.', 'success');
          }
          return;
        }
        const result = await shareDocumentFile(doc.pages, doc.name);
        if (result === 'downloaded') {
          showToast('Browser tidak mendukung Share file langsung — PDF diunduh.', 'info');
        } else {
          showToast('Dokumen siap dibagikan.', 'success');
        }
      } catch (err) {
        showToast(
          err instanceof Error ? err.message : 'Gagal membagikan dokumen.',
          'error'
        );
      }
    },
    [showToast]
  );

  const activeDocCount = documents.filter((d) => !d.isTrashed).length;
  const favoriteCount = documents.filter((d) => !d.isTrashed && d.isFavorite).length;
  const activePreviewDoc =
    view.kind === 'preview' ? documents.find((d) => d.id === view.documentId) : undefined;

  const renderMainContent = () => {
    if (view.kind === 'camera') {
      return (
        <CameraScannerView
          autoCaptureDefault={profile.autoCaptureDefault}
          defaultResolution={profile.defaultResolution}
          onCancel={() => {
            if (view.targetDocumentId) {
              setView({ kind: 'preview', documentId: view.targetDocumentId });
            } else {
              setView({ kind: 'tab', tab: 'home' });
            }
          }}
          onCompleteCapture={(draftPages) =>
            setView({
              kind: 'editor',
              draftPages,
              targetDocumentId: view.targetDocumentId,
            })
          }
          onToast={showToast}
        />
      );
    }

    if (view.kind === 'editor') {
      return (
        <DocumentEditorView
          draftPages={view.draftPages}
          defaultFilter={profile.defaultFilter}
          fileNamePrefix={profile.fileNamePrefix}
          initialDocName={view.initialDocName}
          isUpdatingSinglePage={Boolean(view.editingPageId)}
          onCancel={() => {
            if (view.targetDocumentId) {
              setView({ kind: 'preview', documentId: view.targetDocumentId });
            } else {
              setView({ kind: 'tab', tab: 'home' });
            }
          }}
          onSavePages={handleSaveEditorPages}
          onToast={showToast}
        />
      );
    }

    if (view.kind === 'preview') {
      if (!activePreviewDoc) {
        return (
          <div className="min-h-screen bg-[#F7F9FC] flex items-center justify-center p-6">
            <div className="rounded-3xl bg-white border border-[#E8EDF4] p-7 text-center space-y-3 shadow-soft max-w-sm w-full">
              <p className="text-sm text-[#7A8495]">Dokumen tidak ditemukan.</p>
              <button
                type="button"
                onClick={() => setView({ kind: 'tab', tab: 'home' })}
                className="btn-press rounded-2xl bg-[#287FF5] hover:bg-[#1C6FE0] px-5 py-2.5 text-sm font-semibold text-white min-h-[44px]"
              >
                Kembali ke Beranda
              </button>
            </div>
          </div>
        );
      }

      return (
        <DocumentPreviewView
          document={activePreviewDoc}
          profile={profile}
          folders={folders}
          initialTab={view.initialTab}
          onBack={() => setView({ kind: 'tab', tab: 'home' })}
          onUpdateDocument={handleUpdateDocument}
          onAddPageCamera={() =>
            setView({
              kind: 'camera',
              mode: 'append',
              targetDocumentId: activePreviewDoc.id,
            })
          }
          onAddPageUpload={(files) => void handleUploadFiles(files, activePreviewDoc.id)}
          onAddPageDataUrls={(urls) => void handleImportDataUrls(urls, activePreviewDoc.id)}
          onReeditPage={(page) =>
            setView({
              kind: 'editor',
              draftPages: [
                {
                  id: page.id,
                  originalImage: page.originalImage,
                  width: page.width,
                  height: page.height,
                  settings: page.settings,
                },
              ],
              targetDocumentId: activePreviewDoc.id,
              editingPageId: page.id,
            })
          }
          onOpenToolWorkspace={(toolId) => handleOpenToolWorkspace(toolId, 'documents')}
          onOpenProPaywall={handleOpenProPaywall}
          onToast={showToast}
        />
      );
    }

    if (view.kind === 'tool') {
      return (
        <ToolWorkspaceView
          toolId={view.toolId}
          documents={documents}
          onBack={() => setView({ kind: 'tab', tab: view.returnTab ?? 'tools' })}
          onUpdateDocument={handleUpdateDocument}
          onCreateDocument={handleCreateDocument}
          onToast={showToast}
        />
      );
    }

    const activeTab: NavTab = view.tab;

    return (
      <Layout
        activeTab={activeTab}
        onSelectTab={(tab) => setView({ kind: 'tab', tab })}
        onStartScan={() => setView({ kind: 'camera', mode: 'new' })}
        onTriggerSearch={handleTriggerSearch}
        profile={profile}
        documentCount={activeDocCount}
        favoriteCount={favoriteCount}
        saveStatus={saveStatus}
        entitlement={entitlement}
        onOpenProPaywall={() => handleOpenProPaywall()}
      >
        {activeTab === 'home' && (
          <HomeView
            profile={profile}
            documents={documents}
            folders={folders}
            loading={loadingDocs}
            entitlement={entitlement}
            searchInputRef={searchInputRef}
            onScanCamera={() => setView({ kind: 'camera', mode: 'new' })}
            onUploadFiles={(files) => void handleUploadFiles(files)}
            onImportDataUrls={(urls) => void handleImportDataUrls(urls)}
            onImportPdf={(file) => void handleImportPdf(file)}
            onOpenToolWorkspace={(toolId) => handleOpenToolWorkspace(toolId, 'home')}
            onNavigateTab={(tab) => setView({ kind: 'tab', tab })}
            onOpenDocument={(doc) => handleOpenDocument(doc, 'scan')}
            onOpenDocumentOcr={(doc) => handleOpenDocument(doc, 'text')}
            onRenameDocument={handleRenameDocument}
            onDuplicateDocument={handleDuplicateDocument}
            onToggleFavorite={handleToggleFavorite}
            onDeleteDocument={handleDeleteDocument}
            onShareDocument={handleShareDocument}
            onOpenProPaywall={() => handleOpenProPaywall()}
            onToast={showToast}
          />
        )}

        {(activeTab === 'documents' || activeTab === 'favorites') && (
          <DocumentsView
            documents={documents}
            folders={folders}
            profile={profile}
            favoritesOnly={activeTab === 'favorites'}
            searchInputRef={searchInputRef}
            onOpenDocument={(doc) => handleOpenDocument(doc, 'scan')}
            onRenameDocument={handleRenameDocument}
            onDuplicateDocument={handleDuplicateDocument}
            onToggleFavorite={handleToggleFavorite}
            onDeleteDocument={handleDeleteDocument}
            onRestoreDocument={handleRestoreDocument}
            onDeleteMultiple={handleDeleteMultiple}
            onEmptyTrash={handleEmptyTrash}
            onCreateFolder={handleCreateFolder}
            onDeleteFolder={handleDeleteFolder}
            onShareDocument={handleShareDocument}
            onUploadFiles={(files) => void handleUploadFiles(files)}
            onImportDataUrls={(urls) => void handleImportDataUrls(urls)}
            onImportPdf={(file) => void handleImportPdf(file)}
          />
        )}

        {activeTab === 'tools' && (
          <ToolsView
            documents={documents}
            onOpenToolWorkspace={(toolId) => handleOpenToolWorkspace(toolId, 'tools')}
            onReloadDocuments={loadInitialData}
            onToast={showToast}
          />
        )}

        {activeTab === 'settings' && (
          <SettingsView
            profile={profile}
            entitlement={entitlement}
            onUpdateProfile={setProfile}
            onClearAllDocuments={handleClearAllDocuments}
            onReloadDocuments={loadInitialData}
            onNavigateDocuments={() => setView({ kind: 'tab', tab: 'documents' })}
            onReplayOnboarding={() => setShowOnboarding(true)}
            onOpenProPaywall={() => handleOpenProPaywall()}
            onToast={showToast}
          />
        )}
      </Layout>
    );
  };

  return (
    <ErrorBoundary>
      <Suspense fallback={<ViewLoadingFallback />}>
        {showOnboarding ? (
          <OnboardingScreen
            initialDisplayName={profile.displayName}
            onComplete={handleCompleteOnboarding}
          />
        ) : (
          renderMainContent()
        )}
      </Suspense>
      <OfflineIndicator />

      {/* Custom Permanent Delete Confirmation Modal (No window.confirm) */}
      <ConfirmationDialog
        open={Boolean(pendingPermanentDeleteDoc)}
        title="Hapus Permanen Dokumen?"
        description={
          pendingPermanentDeleteDoc ? (
            <>
              Dokumen{' '}
              <strong className="text-[#172033]">{pendingPermanentDeleteDoc.name}</strong> (
              {pendingPermanentDeleteDoc.pageCount} halaman) akan dihapus permanen dari penyimpanan lokal IndexedDB dan tidak dapat dikembalikan.
            </>
          ) : null
        }
        confirmLabel="Hapus Permanen"
        cancelLabel="Batal"
        tone="danger"
        onConfirm={() => void handleConfirmPermanentDelete()}
        onCancel={() => setPendingPermanentDeleteDoc(null)}
      />

      {/* Duplicate Document Prevention Modal */}
      <ConfirmationDialog
        open={Boolean(duplicateAlert)}
        title="Dokumen Serupa Sudah Tersimpan"
        description={
          duplicateAlert ? (
            <>
              Gambar ini identik dengan dokumen{' '}
              <strong className="text-[#172033]">{duplicateAlert.existing.name}</strong> yang sudah ada. Anda ingin membuka dokumen tersebut atau tetap menyimpan salinan baru?
            </>
          ) : null
        }
        confirmLabel="Simpan Sebagai Baru"
        cancelLabel="Buka Dokumen Lama"
        tone="primary"
        onConfirm={() => {
          if (!duplicateAlert) return;
          const { pendingPages, pendingName } = duplicateAlert;
          setDuplicateAlert(null);
          void commitNewDocument(pendingPages, pendingName, true);
        }}
        onCancel={() => {
          if (!duplicateAlert) return;
          const existing = duplicateAlert.existing;
          setDuplicateAlert(null);
          handleOpenDocument(existing, 'scan');
        }}
      />

      {/* Toast Feedback Banner */}
      {toast && (
        <div
          role="status"
          aria-live="polite"
          className="animate-view-in fixed top-4 right-4 left-4 sm:left-auto z-[60] max-w-sm rounded-2xl bg-[#172033] text-white border border-white/10 shadow-xl px-4 py-3 flex items-center gap-3 text-sm"
        >
          {toast.tone === 'success' && (
            <CheckCircle2 className="w-4 h-4 text-[#38B87C] shrink-0" />
          )}
          {toast.tone === 'error' && (
            <AlertCircle className="w-4 h-4 text-[#EB6464] shrink-0" />
          )}
          {toast.tone === 'info' && (
            <Info className="w-4 h-4 text-[#4B9BFF] shrink-0" />
          )}
          <span className="flex-1 leading-snug">{toast.message}</span>
          <button
            type="button"
            onClick={() => setToast(null)}
            className="p-1 rounded-lg text-white/60 hover:text-white shrink-0"
            aria-label="Tutup notifikasi"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
      {/* VISCANER Pro Subscription Paywall Modal */}
      {paywallState.open && (
        <Suspense fallback={null}>
          <ProPaywallModal
            open={paywallState.open}
            entitlement={entitlement}
            triggerFeature={paywallState.triggerFeature}
            onClose={() => setPaywallState({ open: false })}
            onToast={showToast}
          />
        </Suspense>
      )}
    </ErrorBoundary>
  );
}
