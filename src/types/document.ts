export interface Point2D {
  x: number; // Normalized 0..1 relative to image width
  y: number; // Normalized 0..1 relative to image height
}

export interface CornerPoints {
  topLeft: Point2D;
  topRight: Point2D;
  bottomRight: Point2D;
  bottomLeft: Point2D;
}

export type FilterMode =
  | 'original'
  | 'magic'
  | 'enhance'
  | 'grayscale'
  | 'bw'
  | 'receipt'
  | 'photo';

export interface ScanModeMeta {
  id: FilterMode;
  label: string;
  shortDescription: string;
}

export const SCAN_MODE_OPTIONS: ScanModeMeta[] = [
  { id: 'original', label: 'Original', shortDescription: 'Foto asli tanpa pemrosesan warna' },
  { id: 'magic', label: 'Document Color', shortDescription: 'Warna & stempel tajam, cahaya merata' },
  { id: 'enhance', label: 'Clean Document', shortDescription: 'Kertas putih bersih, bebas bayangan' },
  { id: 'bw', label: 'Black & White', shortDescription: 'Hitam-putih adaptif Sauvola untuk teks' },
  { id: 'grayscale', label: 'Grayscale', shortDescription: 'Abu-abu kontras tinggi & jernih' },
  { id: 'receipt', label: 'Receipt', shortDescription: 'Struk thermal & angka kecil kontras tinggi' },
];

export interface ImageAdjustments {
  brightness: number; // -60 to 60, default 0
  contrast: number; // -50 to 60, default 0
  saturation: number; // -100 to 100, default 0
  sharpness: number; // 0 to 100, default 15
  exposure: number; // -50 to 50, default 0
  shadowReduction: number; // 0 to 100, default 0
}

export type DocumentClass =
  | 'official_letter'
  | 'receipt'
  | 'invoice'
  | 'photocopy'
  | 'book_page'
  | 'colored_document'
  | 'handwritten'
  | 'stamped_signed';

export type SmartEnhancePreset =
  | 'ai_auto'
  | 'smart_restoration'
  | 'text_clarity'
  | 'shadow_recovery';

export type DegradationLevel = 'none' | 'mild' | 'moderate' | 'severe';

export interface AdaptiveCvParams {
  targetMode: FilterMode;
  denoiseStrength: number; // 0..0.85
  denoiseRangeSigma: number; // 10..32 (lower preserves thin strokes & decimals)
  glareSuppressionStrength: number; // 0..1
  shadowLiftStrength: number; // 0..1
  morphRadiusPx: number; // 10..64
  targetPaper: number; // 236..254
  maxGain: number; // 1.4..3.2
  whiteFloor: number; // 188..234
  chromaProtectLimit: number; // 14..40 (lower protects pale colored ink/stamps)
  inkGamma: number; // 1.0..1.5
  inkDarkenOffset: number; // 0..28
  saturationBoost: number; // 0..1.25
  deblurIterations: number; // 0..2
  deblurAmount: number; // 0..75
  sauvolaBlend: number; // 0..1 (0 = preserve color/tone, >0 blends adaptive local text separation)
  sauvolaK: number; // 0.10..0.30
  preserveColorStamps: boolean;
}

export interface DegradationMetrics {
  width: number;
  height: number;
  blurScore: number; // Laplacian variance (higher = sharper)
  blurSeverity: DegradationLevel;
  noiseScore: number; // 0..100 smooth-region residual MAD
  noiseSeverity: DegradationLevel;
  shadowSeverity: number; // 0..100 illumination drop severity
  shadowLevel: DegradationLevel;
  glareRatio: number; // 0..1 clipped specular hotspot ratio
  glareSeverity: DegradationLevel;
  unevenLightingScore: number; // 0..100 spatial paper brightness spread
  exposureQuality: 'good' | 'underexposed' | 'overexposed' | 'uneven';
  meanLuminance: number; // 0..255
  textRegionContrast: number; // 0..255 local ink-paper contrast
  chromaRatio: number; // 0..1 saturated ink/stamp/logo pixel ratio
  textEdgeDensity: number; // 0..1 strong stroke edge ratio
  documentClass: DocumentClass;
  documentClassLabel: string;
  needsAiRestoration: boolean;
  aiJustificationReasons: string[];
  warnings: string[];
}

export interface ProcessingPlan {
  preset: SmartEnhancePreset;
  documentClass: DocumentClass;
  selectedMode: FilterMode;
  operations: string[];
  shouldInvokeAi: boolean;
  aiJustification: string;
  cvParams: AdaptiveCvParams;
}

export interface CandidateEvaluation {
  id: 'original' | 'fast_cv' | 'ai_restored';
  label: string;
  overallScore: number; // 0..100
  readabilityScore: number; // 0..100
  sharpnessScore: number; // 0..100
  uniformityScore: number; // 0..100
  glareControlScore: number; // 0..100
  contentPreservationScore: number; // 0..100
  valid: boolean;
  rejectionReason?: string;
  elapsedMs: number;
  estimatedMemoryMB: number;
}

export interface HybridScanResult {
  selectedCandidateId: 'original' | 'fast_cv' | 'ai_restored';
  winnerDataUrl: string;
  width: number;
  height: number;
  metrics: DegradationMetrics;
  plan: ProcessingPlan;
  candidates: CandidateEvaluation[];
  usedAiRestoration: boolean;
  aiProviderLabel: string;
  diagnosisSummary: string;
  totalElapsedMs: number;
  estimatedPeakMemoryMB: number;
  recommendedFilter: FilterMode;
  recommendedAdjustments: ImageAdjustments;
  recommendedAdaptiveParams?: AdaptiveCvParams;
}

export interface SavedSignature {
  id: string;
  label: string;
  dataUrl: string; // Transparent PNG data URL
  createdAt: number;
}

export interface PlacedSignature {
  id: string;
  signatureDataUrl: string;
  x: number; // Normalized center X (0..1)
  y: number; // Normalized center Y (0..1)
  width: number; // Normalized width relative to page width (0.08..0.85)
  height?: number; // Optional normalized height (derived from signature PNG aspect ratio)
  rotation: number; // Degrees (-45..45)
  opacity: number; // 0.3..1.0
}

export interface DewarpSettings {
  enabled: boolean;
  mode: 'auto' | 'manual' | 'off';
  strength: number; // 0..100 (default 100)
  manualTopBow?: number; // -0.10..0.10 normalized vertical bow at page center
  manualBottomBow?: number; // -0.10..0.10 normalized vertical bow at page center
}

export interface SmartCropInsets {
  top: number; // 0..0.35 normalized inset from top edge
  right: number; // 0..0.35 normalized inset from right edge
  bottom: number; // 0..0.35 normalized inset from bottom edge
  left: number; // 0..0.35 normalized inset from left edge
}

export interface SmartCropSettings {
  enabled: boolean;
  marginPct: number; // 1..6 (% safety margin preserved around detected content, default 2.5)
  manualInsets?: SmartCropInsets;
}

export interface CurvatureAnalysisResult {
  detected: boolean;
  status: 'flat' | 'curved' | 'folded' | 'fallback_unsafe';
  curvatureScore: number; // 0..1 normalized severity
  maxDisplacementRatio: number; // max vertical curve offset relative to height
  spineShadowStrength: number; // 0..1 book gutter / fold shading indicator
  confidence: number; // 0..1
  topCurve: number[]; // 17 normalized vertical displacement samples across x in [0,1]
  bottomCurve: number[]; // 17 normalized vertical displacement samples across x in [0,1]
  horizontalCompensation: number; // 0..1 arc-length stretch factor
  reason: string;
}

export interface OrientationEstimateResult {
  fineSkewDeg: number; // -12..+12 degrees fine deskew suggestion
  suggestedRotation90: 0 | 90 | 270;
  confidence: number; // 0..1
  textLineStrength: number; // 0..1
  reason: string;
}

export interface SmartCropAnalysisResult {
  applied: boolean;
  insets: SmartCropInsets;
  contentBounds: {
    left: number;
    top: number;
    right: number;
    bottom: number;
  };
  protectedMarginPct: number;
  trimmedAreaRatio: number; // fraction of frame trimmed away
  contentProtected: boolean;
  reason: string;
}

export interface GeometryReconstructionReport {
  perspectiveApplied: boolean;
  dewarpApplied: boolean;
  dewarpStatus: 'off' | 'flat' | 'dewarped' | 'fallback_unsafe';
  dewarpReason: string;
  dewarpCurvatureScore: number;
  smartCropApplied: boolean;
  smartCropInsets: SmartCropInsets;
  smartCropReason: string;
  contentProtected: boolean;
  sourceWidth: number;
  sourceHeight: number;
  outputWidth: number;
  outputHeight: number;
  elapsedMs: number;
}

export interface PageEditSettings {
  corners: CornerPoints;
  applyPerspective: boolean;
  rotation: number; // 0, 90, 180, 270
  fineRotation: number; // -15 to +15 degrees
  flipHorizontal?: boolean;
  filter: FilterMode;
  adjustments: ImageAdjustments;
  adaptiveParams?: AdaptiveCvParams;
  signatures?: PlacedSignature[];
  dewarp?: DewarpSettings;
  smartCrop?: SmartCropSettings;
}

export interface ImageQualityReport {
  isBlurry: boolean;
  isLowResolution: boolean;
  isUnderexposed: boolean;
  isOverexposed: boolean;
  hasUnevenLighting: boolean;
  hasExcessiveNoise: boolean;
  blurScore: number;
  meanLuminance: number;
  warnings: string[];
  overallStatus: 'Good' | 'Fair' | 'Needs Attention';
}

export type CameraGuidanceStatus =
  | 'READY TO CAPTURE'
  | 'HOLD STEADY'
  | 'DOCUMENT DETECTED'
  | 'MOVE CLOSER'
  | 'MOVE AWAY'
  | 'IMPROVE LIGHTING'
  | 'SEARCHING';

export type CaptureResolutionPreset = 'sd' | 'hd' | 'full';

export interface StructuredKeyField {
  label: string;
  value: string;
}

export interface StructuredTable {
  title: string;
  rows: string[][];
}

export interface StructuredOcrContent {
  headings: string[];
  keyFields: StructuredKeyField[];
  tables: StructuredTable[];
  smartFields?: {
    name?: string;
    date?: string;
    documentNumber?: string;
    referenceNumber?: string;
    amount?: string;
    companyName?: string;
    address?: string;
    total?: string;
  };
}

export type OcrStatus =
  | 'Not Run'
  | 'Processing'
  | 'Completed'
  | 'Partially Readable'
  | 'Failed';

export type OcrEnginePreference = 'auto' | 'local-mlkit' | 'gemini-ai';

export type OcrEngineUsed = 'mlkit-local' | 'gemini-ai' | 'mlkit+gemini';

export interface OcrBoundingBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface OcrTextLine {
  text: string;
  boundingBox: OcrBoundingBox;
  confidence?: number;
  language?: string;
}

export interface OcrTextBlock {
  text: string;
  boundingBox: OcrBoundingBox;
  lines: OcrTextLine[];
}

export interface PageOcrResult {
  rawText: string;
  structuredText: string;
  extractedText: string; // Backward-compatible alias for active display text
  structuredContent: StructuredOcrContent;
  documentType: string;
  ocrStatus: 'Completed' | 'Partially Readable' | 'Failed';
  confidence?: 'High' | 'Medium' | 'Low';
  confidenceScore?: number; // Optional 0..1 score from ML Kit local engine
  confidenceNote: string;
  detectedLanguage: string;
  engineUsed?: OcrEngineUsed;
  isOfflineResult?: boolean;
  blocks?: OcrTextBlock[];
  processedAt: number;
}

export interface DocumentPage {
  id: string;
  order: number;
  originalImage: string; // Data URL (non-destructive high-res source)
  processedImage: string; // Data URL (warped + filtered output)
  thumbnailImage: string; // Data URL (compressed preview for fast gallery)
  width: number;
  height: number;
  settings: PageEditSettings;
  qualityReport?: ImageQualityReport;
  ocr?: PageOcrResult;
  createdAt: number;
  updatedAt: number;
}

export interface DocumentAiSummary {
  summary: string;
  keyPoints: string[];
  actionItems?: string[];
  detectedDates?: string[];
  documentType: string;
  generatedAt: number;
}

export type OcrReviewSeverity = 'warning' | 'info';

export type OcrReviewFlagCategory =
  | 'low-confidence'
  | 'unreadable'
  | 'ambiguous-number'
  | 'missing-field'
  | 'partial-read';

export interface OcrReviewFlag {
  id: string;
  pageNumber: number;
  severity: OcrReviewSeverity;
  category: OcrReviewFlagCategory;
  title: string;
  detail: string;
  excerpt?: string;
}

export interface DocumentIntelligenceEntities {
  documentNumber?: string;
  referenceNumber?: string;
  date?: string;
  dueDate?: string;
  companyName?: string;
  amount?: string;
  total?: string;
  name?: string;
  address?: string;
  taxId?: string;
}

export interface DocumentIntelligence {
  source: 'local-extraction';
  classifiedType: string;
  suggestedCategory: string;
  classificationConfidence: 'High' | 'Medium' | 'Low';
  classificationReason: string;
  entities: DocumentIntelligenceEntities;
  keyFacts: string[];
  localSummary: string;
  headings: string[];
  listItems: string[];
  tableCount: number;
  reviewFlags: OcrReviewFlag[];
  needsReview: boolean;
  suggestedTags: string[];
  analyzedAt: number;
}

export type PdfPageSize = 'a4' | 'a5' | 'letter' | 'legal' | 'original';
export type PdfOrientation = 'portrait' | 'landscape' | 'auto';
export type PdfQualityPreset = 'high' | 'standard' | 'compressed';
export type PdfMarginMode = 'none' | 'compact' | 'standard';

export interface PdfMetadata {
  pageSize: PdfPageSize;
  orientation: PdfOrientation;
  quality: number; // 0.5 to 1.0
  qualityPreset?: PdfQualityPreset;
  marginMode?: PdfMarginMode;
  includePageNumbers?: boolean;
  includeDateMetadata?: boolean;
  lastExportedAt?: number;
  lastFileName?: string;
  importedPdfDataUrl?: string; // Present when imported directly as a PDF asset
}

export const DEFAULT_CATEGORIES = [
  'Personal',
  'Business',
  'Invoice',
  'Receipt',
  'Identity',
  'Contract',
  'Letter',
  'Other',
] as const;

export interface DocumentFolder {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
}

export interface BackupMetadataRecord {
  id: 'latest-backup';
  lastExportedAt?: number;
  lastImportedAt?: number;
  documentCount: number;
  schemaVersion: number;
}

export interface ScannedDocument {
  id: string;
  name: string;
  category: string;
  folderId?: string | null;
  tags: string[];
  isFavorite: boolean;
  isTrashed: boolean;
  trashedAt?: number;
  createdAt: number;
  updatedAt: number;
  lastOpenedAt?: number;
  pageCount: number;
  fileSizeBytes: number;
  pages: DocumentPage[];
  ocrStatus: OcrStatus;
  ocrText: string; // Auto-extracted structured OCR text across pages (preserved intact)
  editedOcrText?: string; // Non-destructive user-corrected OCR text (separate from auto OCR & raw OCR)
  ocrEditedAt?: number; // Timestamp of latest user OCR correction
  ocrReviewedAt?: number; // Timestamp when user marked OCR review as verified
  rawOcrText?: string; // Untouched verbatim RAW OCR text
  documentType?: string;
  intelligence?: DocumentIntelligence; // Offline deterministic Document Intelligence (distinct from online aiSummary)
  aiSummary?: DocumentAiSummary; // Online Gemini AI analysis (explicit user-triggered)
  pdfMetadata: PdfMetadata;
  fingerprint?: string; // Duplicate prevention hash
}

export type AppLanguage = 'id' | 'en';
export type AppTheme = 'light' | 'system' | 'dark';
export type DefaultExportFormat = 'pdf' | 'jpg' | 'png';

export interface LocalUserProfile {
  id: 'local-user';
  displayName: string;
  workspaceLabel: string;
  language?: AppLanguage;
  theme?: AppTheme;
  defaultExportFormat?: DefaultExportFormat;
  defaultPdfCompression?: PdfQualityPreset;
  fileNamePrefix?: string;
  defaultFilter: FilterMode;
  defaultPdfSize: PdfPageSize;
  defaultPdfQuality: number;
  autoCaptureDefault: boolean;
  defaultResolution: CaptureResolutionPreset;
  customCategories: string[];
  updatedAt: number;
}

export type SaveStatus = 'idle' | 'saving' | 'saved' | 'failed';

export type NavTab = 'home' | 'documents' | 'tools' | 'favorites' | 'settings';

export type ToolWorkspaceId =
  | 'merge-pdf'
  | 'split-pdf'
  | 'compress-pdf'
  | 'extract-pages'
  | 'rotate-pdf'
  | 'reorder-pages'
  | 'image-to-pdf'
  | 'ocr-to-text'
  | 'ocr-to-word'
  | 'compress-image'
  | 'sign-document'
  | 'id-card-scan'
  | 'book-split'
  | 'passport-photo'
  | 'scan-to-excel'
  | 'ai-translate'
  | 'pdf-to-image'
  | 'watermark-tool'
  | 'smart-eraser'
  | 'qr-scanner';

export type AppView =
  | { kind: 'tab'; tab: NavTab }
  | { kind: 'tool'; toolId: ToolWorkspaceId; returnTab?: NavTab }
  | { kind: 'camera'; mode: 'new' | 'append'; targetDocumentId?: string }
  | {
      kind: 'editor';
      draftPages: DraftCapturePage[];
      targetDocumentId?: string;
      editingPageId?: string;
      initialDocName?: string;
    }
  | { kind: 'preview'; documentId: string; initialTab?: 'scan' | 'text' };

export interface DraftCapturePage {
  id: string;
  originalImage: string;
  width: number;
  height: number;
  settings?: Partial<PageEditSettings>;
  captureSource?: 'mlkit' | 'camerax' | 'web-camera' | 'native-camera' | 'gallery';
  perspectiveAlreadyCorrected?: boolean;
  detectedPaperSize?: string;
}

export const DEFAULT_CORNERS: CornerPoints = {
  topLeft: { x: 0.05, y: 0.05 },
  topRight: { x: 0.95, y: 0.05 },
  bottomRight: { x: 0.95, y: 0.95 },
  bottomLeft: { x: 0.05, y: 0.95 },
};

export const FULL_FRAME_CORNERS: CornerPoints = {
  topLeft: { x: 0, y: 0 },
  topRight: { x: 1, y: 0 },
  bottomRight: { x: 1, y: 1 },
  bottomLeft: { x: 0, y: 1 },
};

export const DEFAULT_ADJUSTMENTS: ImageAdjustments = {
  brightness: 0,
  contrast: 0,
  saturation: 0,
  sharpness: 15,
  exposure: 0,
  shadowReduction: 0,
};

export function createDefaultPageSettings(
  filter: FilterMode = 'magic',
  corners?: CornerPoints,
  applyPerspective = false
): PageEditSettings {
  return {
    corners: corners ? { ...corners } : { ...FULL_FRAME_CORNERS },
    applyPerspective,
    rotation: 0,
    fineRotation: 0,
    flipHorizontal: false,
    filter,
    adjustments: { ...DEFAULT_ADJUSTMENTS },
  };
}

export function detectPaperSize(width: number, height: number): string {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return 'Ukuran bebas';
  }
  const ratio = Math.max(width, height) / Math.min(width, height);
  const sizes = [
    ['Letter', 1.294],
    ['A4/A5', 1.414],
    ['F4/Folio', 1.535],
    ['KTP/Kartu', 1.586],
    ['Legal', 1.647],
  ] as const;
  const [name, r] = sizes.reduce((a, b) =>
    Math.abs(b[1] - ratio) < Math.abs(a[1] - ratio) ? b : a
  );
  return Math.abs(r - ratio) / r < 0.016 ? name : 'Ukuran bebas';
}

export const DEFAULT_DISPLAY_NAME = 'Sobat VISCANER';
export const LEGACY_DEFAULT_DISPLAY_NAME = 'Pengguna Lokal';

export function isCustomUserDisplayName(name?: string | null): boolean {
  const trimmed = (name ?? '').trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  return (
    lower !== DEFAULT_DISPLAY_NAME.toLowerCase() &&
    lower !== LEGACY_DEFAULT_DISPLAY_NAME.toLowerCase()
  );
}

export function getDisplayNameOrDefault(name?: string | null): string {
  const trimmed = (name ?? '').trim();
  if (!isCustomUserDisplayName(trimmed)) {
    return DEFAULT_DISPLAY_NAME;
  }
  return trimmed.slice(0, 40);
}

/**
 * Returns 1-2 uppercase initials ONLY when the user has set a personal nickname.
 * Returns null for default "Sobat VISCANER" (so UI renders a friendly icon/logo instead of "SV").
 */
export function getUserAvatarInitials(name?: string | null): string | null {
  if (!isCustomUserDisplayName(name)) {
    return null;
  }
  const parts = (name ?? '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) return null;
  const initials = parts
    .slice(0, 2)
    .map((part) => Array.from(part)[0]?.toUpperCase() ?? '')
    .join('');
  return initials || null;
}


