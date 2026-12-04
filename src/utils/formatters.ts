import type { ScannedDocument } from '../types/document';

export function formatDocumentDate(timestamp: number): string {
  const date = new Date(timestamp);
  return new Intl.DateTimeFormat('id-ID', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

export function formatShortDate(timestamp: number): string {
  return new Intl.DateTimeFormat('id-ID', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }).format(new Date(timestamp));
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(2)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

export interface DocumentDateGroup {
  label: string;
  documents: ScannedDocument[];
}

export function groupDocumentsByDate(documents: ScannedDocument[]): DocumentDateGroup[] {
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfYesterday = startOfToday - 24 * 60 * 60 * 1000;
  const startOfWeek = startOfToday - 7 * 24 * 60 * 60 * 1000;

  const buckets: Record<string, ScannedDocument[]> = {
    'Hari Ini': [],
    Kemarin: [],
    '7 Hari Terakhir': [],
    'Lebih Lama': [],
  };

  for (const doc of documents) {
    const ts = doc.createdAt || doc.updatedAt;
    if (ts >= startOfToday) {
      buckets['Hari Ini'].push(doc);
    } else if (ts >= startOfYesterday) {
      buckets.Kemarin.push(doc);
    } else if (ts >= startOfWeek) {
      buckets['7 Hari Terakhir'].push(doc);
    } else {
      buckets['Lebih Lama'].push(doc);
    }
  }

  return Object.entries(buckets)
    .filter(([, docs]) => docs.length > 0)
    .map(([label, docs]) => ({ label, documents: docs }));
}
