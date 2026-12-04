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
  | 'photo';

export interface ImageAdjustments {
  brightness: number; // -60 to 60, default 0
  contrast: number; // -50 to 60, default 0
  saturation: number; // -100 to 100, default 0
  sharpness: number; // 0 to 100, default 15
  exposure: number; // -50 to 50, default 0
  shadowReduction: number; // 0 to 100, default 0
}

export interface PageEditSettings {
  corners: CornerPoints;
  applyPerspective: boolean;
  rotation: number; // 0, 90, 180, 270
  fineRotation: number; // -15 to +15 degrees
  flipHorizontal?: boolean;
  filter: FilterMode;
  adjustments: ImageAdjustments;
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

export interface PageOcrResult {
  rawText: string;
  structuredText: string;
  extractedText: string; // Backward-compatible alias for active display text
  structuredContent: StructuredOcrContent;
  documentType: string;
  ocrStatus: 'Completed' | 'Partially Readable' | 'Failed';
  confidence?: 'High' | 'Medium' | 'Low';
  confidenceNote: string;
  detectedLanguage: string;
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
  ocrText: string; // Combined editable OCR text across pages
  rawOcrText?: string; // Untouched verbatim RAW OCR text
  documentType?: string;
  aiSummary?: DocumentAiSummary;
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

export type AppView =
  | { kind: 'tab'; tab: NavTab }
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
