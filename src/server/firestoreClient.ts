import crypto from 'crypto';
import fs from 'fs';

const FIRESTORE_SCOPE = 'https://www.googleapis.com/auth/datastore';
const GOOGLE_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GCP_METADATA_TOKEN_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';

export type FirestorePlainRecord = Record<string, unknown>;

export interface FirestoreTransactionHandle {
  get<T extends FirestorePlainRecord = FirestorePlainRecord>(
    collection: string,
    docId: string
  ): Promise<T | null>;
  set(collection: string, docId: string, data: FirestorePlainRecord): void;
  delete(collection: string, docId: string): void;
}

export interface FirestoreDocumentClient {
  readonly backendName: 'firestore' | 'firestore_mock';
  readonly projectId: string;
  readonly databaseId: string;
  readonly collectionPrefix: string;
  getDocument<T extends FirestorePlainRecord = FirestorePlainRecord>(
    collection: string,
    docId: string
  ): Promise<T | null>;
  setDocument(collection: string, docId: string, data: FirestorePlainRecord): Promise<void>;
  deleteDocument(collection: string, docId: string): Promise<void>;
  runTransaction<R>(
    fn: (tx: FirestoreTransactionHandle) => Promise<R>,
    maxRetries?: number
  ): Promise<R>;
}

export interface FirestoreClientConfig {
  projectId: string;
  databaseId?: string;
  collectionPrefix?: string;
  serviceAccountJson?: string;
  credentialsFilePath?: string;
  fetchFn?: typeof fetch;
}

interface ParsedServiceAccount {
  client_email: string;
  private_key: string;
  token_uri?: string;
  project_id?: string;
}

interface CachedAccessToken {
  accessToken: string;
  expiresAtMs: number;
}

type FirestoreValue =
  | { nullValue: null }
  | { booleanValue: boolean }
  | { integerValue: string }
  | { doubleValue: number }
  | { stringValue: string }
  | { arrayValue: { values?: FirestoreValue[] } }
  | { mapValue: { fields?: Record<string, FirestoreValue> } };

interface FirestoreRawDocument {
  name?: string;
  fields?: Record<string, FirestoreValue>;
}

const VALID_DOC_SEGMENT_RE = /^[A-Za-z0-9._:-]{1,256}$/;

function sanitizeSegment(raw: string, label: string): string {
  const cleaned = raw.trim();
  if (!cleaned || cleaned.includes('/') || cleaned.includes('..') || !VALID_DOC_SEGMENT_RE.test(cleaned)) {
    throw new Error(`Invalid Firestore ${label} identifier.`);
  }
  return cleaned;
}

function base64UrlEncode(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function parseServiceAccountJson(raw?: string): ParsedServiceAccount | null {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed.startsWith('PASTE_') || trimmed === 'MY_SERVICE_ACCOUNT_JSON') {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed) as Partial<ParsedServiceAccount>;
    if (
      typeof parsed.client_email === 'string' &&
      parsed.client_email.includes('@') &&
      typeof parsed.private_key === 'string' &&
      parsed.private_key.includes('BEGIN')
    ) {
      return {
        client_email: parsed.client_email,
        private_key: parsed.private_key.replace(/\\n/g, '\n'),
        token_uri:
          typeof parsed.token_uri === 'string' && parsed.token_uri.startsWith('https://')
            ? parsed.token_uri
            : GOOGLE_OAUTH_TOKEN_URL,
        project_id: typeof parsed.project_id === 'string' ? parsed.project_id.trim() : undefined,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function loadServiceAccountFromFile(filePath?: string): ParsedServiceAccount | null {
  const trimmed = filePath?.trim();
  if (!trimmed) return null;
  try {
    if (!fs.existsSync(trimmed)) return null;
    const raw = fs.readFileSync(trimmed, 'utf8');
    return parseServiceAccountJson(raw);
  } catch {
    return null;
  }
}

export function encodeFirestoreValue(value: unknown): FirestoreValue {
  if (value === null || value === undefined) {
    return { nullValue: null };
  }
  if (typeof value === 'boolean') {
    return { booleanValue: value };
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return { nullValue: null };
    }
    if (Number.isInteger(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER) {
      return { integerValue: String(value) };
    }
    return { doubleValue: value };
  }
  if (typeof value === 'string') {
    return { stringValue: value };
  }
  if (Array.isArray(value)) {
    return {
      arrayValue: {
        values: value.map((item) => encodeFirestoreValue(item)),
      },
    };
  }
  if (typeof value === 'object') {
    const fields: Record<string, FirestoreValue> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) {
        fields[k] = encodeFirestoreValue(v);
      }
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(value) };
}

export function decodeFirestoreValue(value: FirestoreValue | undefined): unknown {
  if (!value || typeof value !== 'object') return null;
  if ('nullValue' in value) return null;
  if ('booleanValue' in value) return value.booleanValue;
  if ('integerValue' in value) return Number(value.integerValue);
  if ('doubleValue' in value) return Number(value.doubleValue);
  if ('stringValue' in value) return value.stringValue;
  if ('arrayValue' in value) {
    const arr = value.arrayValue?.values ?? [];
    return arr.map((v) => decodeFirestoreValue(v));
  }
  if ('mapValue' in value) {
    const out: Record<string, unknown> = {};
    const fields = value.mapValue?.fields ?? {};
    for (const [k, v] of Object.entries(fields)) {
      out[k] = decodeFirestoreValue(v);
    }
    return out;
  }
  return null;
}

export function encodeFirestoreFields(data: FirestorePlainRecord): Record<string, FirestoreValue> {
  const fields: Record<string, FirestoreValue> = {};
  for (const [key, val] of Object.entries(data)) {
    if (val !== undefined) {
      fields[key] = encodeFirestoreValue(val);
    }
  }
  return fields;
}

export function decodeFirestoreDocument<T extends FirestorePlainRecord = FirestorePlainRecord>(
  doc: FirestoreRawDocument | null | undefined
): T | null {
  if (!doc || typeof doc !== 'object' || !doc.fields) {
    return null;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(doc.fields)) {
    out[k] = decodeFirestoreValue(v);
  }
  return out as T;
}

/**
 * Zero-dependency Google Cloud Firestore v1 REST client with full ACID transaction support.
 *
 * Authentication order:
 * 1. Explicit FIRESTORE_SERVICE_ACCOUNT_JSON (or GOOGLE_APPLICATION_CREDENTIALS file).
 * 2. Cloud Run / GCE Application Default Credentials via GCP Metadata Server
 *    (no static JSON key required when Cloud Run Service Account has roles/datastore.user).
 */
export class GoogleCloudFirestoreClient implements FirestoreDocumentClient {
  public readonly backendName = 'firestore' as const;
  public readonly projectId: string;
  public readonly databaseId: string;
  public readonly collectionPrefix: string;
  private readonly serviceAccount: ParsedServiceAccount | null;
  private readonly fetchFn: typeof fetch;
  private cachedToken: CachedAccessToken | null = null;

  constructor(config: FirestoreClientConfig) {
    const cleanProject = config.projectId.trim();
    if (!cleanProject || !/^[a-z0-9-]+$/i.test(cleanProject)) {
      throw new Error('FIRESTORE_PROJECT_ID tidak valid.');
    }
    this.projectId = cleanProject;
    this.databaseId = (config.databaseId?.trim() || '(default)').replace(/^\/+|\/+$/g, '');
    this.collectionPrefix = (config.collectionPrefix?.trim() || 'viscaner').replace(/[^a-zA-Z0-9_-]/g, '');
    this.serviceAccount =
      parseServiceAccountJson(config.serviceAccountJson) ??
      loadServiceAccountFromFile(config.credentialsFilePath ?? process.env.GOOGLE_APPLICATION_CREDENTIALS);
    this.fetchFn = config.fetchFn ?? fetch;
  }

  private get databaseRoot(): string {
    return `projects/${encodeURIComponent(this.projectId)}/databases/${encodeURIComponent(this.databaseId)}`;
  }

  private get documentsBaseUrl(): string {
    return `https://firestore.googleapis.com/v1/${this.databaseRoot}/documents`;
  }

  private resolveCollectionName(collection: string): string {
    const cleanCol = sanitizeSegment(collection, 'collection');
    return this.collectionPrefix ? `${this.collectionPrefix}_${cleanCol}` : cleanCol;
  }

  private buildDocumentResourceName(collection: string, docId: string): string {
    const col = this.resolveCollectionName(collection);
    const id = sanitizeSegment(docId, 'document');
    return `${this.databaseRoot}/documents/${col}/${id}`;
  }

  private buildDocumentUrl(collection: string, docId: string): string {
    const col = encodeURIComponent(this.resolveCollectionName(collection));
    const id = encodeURIComponent(sanitizeSegment(docId, 'document'));
    return `${this.documentsBaseUrl}/${col}/${id}`;
  }

  private async getAccessToken(): Promise<string> {
    const nowMs = Date.now();
    if (this.cachedToken && this.cachedToken.expiresAtMs - 60_000 > nowMs) {
      return this.cachedToken.accessToken;
    }

    if (this.serviceAccount) {
      const token = await this.exchangeServiceAccountToken(this.serviceAccount, nowMs);
      return token;
    }

    // Cloud Run / GCE Workload Identity Application Default Credentials via GCP Metadata Server
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    try {
      const resp = await this.fetchFn(GCP_METADATA_TOKEN_URL, {
        method: 'GET',
        headers: { 'Metadata-Flavor': 'Google' },
        signal: controller.signal,
      });
      if (!resp.ok) {
        throw new Error(`Metadata server token error (${resp.status}).`);
      }
      const data = (await resp.json()) as { access_token?: string; expires_in?: number };
      if (!data.access_token) {
        throw new Error('Metadata server tidak mengembalikan access_token.');
      }
      const expiresInMs = Math.max(120, Number(data.expires_in) || 3000) * 1000;
      this.cachedToken = {
        accessToken: data.access_token,
        expiresAtMs: nowMs + expiresInMs,
      };
      return data.access_token;
    } finally {
      clearTimeout(timer);
    }
  }

  private async exchangeServiceAccountToken(
    sa: ParsedServiceAccount,
    nowMs: number
  ): Promise<string> {
    const nowSec = Math.floor(nowMs / 1000);
    const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claimSet = base64UrlEncode(
      JSON.stringify({
        iss: sa.client_email,
        scope: FIRESTORE_SCOPE,
        aud: sa.token_uri || GOOGLE_OAUTH_TOKEN_URL,
        iat: nowSec,
        exp: nowSec + 3600,
      })
    );
    const unsignedJwt = `${header}.${claimSet}`;
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(unsignedJwt);
    signer.end();
    const signature = base64UrlEncode(signer.sign(sa.private_key));
    const assertion = `${unsignedJwt}.${signature}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      const resp = await this.fetchFn(sa.token_uri || GOOGLE_OAUTH_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion,
        }).toString(),
        signal: controller.signal,
      });
      if (!resp.ok) {
        throw new Error(`Firestore OAuth token exchange gagal (${resp.status}).`);
      }
      const data = (await resp.json()) as { access_token?: string; expires_in?: number };
      if (!data.access_token) {
        throw new Error('Firestore OAuth tidak mengembalikan access_token.');
      }
      const expiresInMs = Math.max(300, Number(data.expires_in) || 3600) * 1000;
      this.cachedToken = {
        accessToken: data.access_token,
        expiresAtMs: nowMs + expiresInMs,
      };
      return data.access_token;
    } finally {
      clearTimeout(timer);
    }
  }

  private async firestoreFetch(url: string, init: RequestInit): Promise<Response> {
    const token = await this.getAccessToken();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    try {
      return await this.fetchFn(url, {
        ...init,
        headers: {
          ...(init.headers || {}),
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
        },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  public async getDocument<T extends FirestorePlainRecord = FirestorePlainRecord>(
    collection: string,
    docId: string
  ): Promise<T | null> {
    const resp = await this.firestoreFetch(this.buildDocumentUrl(collection, docId), {
      method: 'GET',
    });
    if (resp.status === 404) return null;
    if (!resp.ok) {
      throw new Error(`Firestore getDocument gagal (${resp.status}).`);
    }
    const raw = (await resp.json()) as FirestoreRawDocument;
    return decodeFirestoreDocument<T>(raw);
  }

  public async setDocument(
    collection: string,
    docId: string,
    data: FirestorePlainRecord
  ): Promise<void> {
    const resp = await this.firestoreFetch(this.buildDocumentUrl(collection, docId), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: encodeFirestoreFields(data) }),
    });
    if (!resp.ok) {
      throw new Error(`Firestore setDocument gagal (${resp.status}).`);
    }
  }

  public async deleteDocument(collection: string, docId: string): Promise<void> {
    const resp = await this.firestoreFetch(this.buildDocumentUrl(collection, docId), {
      method: 'DELETE',
    });
    if (resp.status === 404) return;
    if (!resp.ok) {
      throw new Error(`Firestore deleteDocument gagal (${resp.status}).`);
    }
  }

  public async runTransaction<R>(
    fn: (tx: FirestoreTransactionHandle) => Promise<R>,
    maxRetries = 6
  ): Promise<R> {
    let lastError: unknown;
    for (let attempt = 0; attempt < Math.max(1, maxRetries); attempt++) {
      const beginResp = await this.firestoreFetch(`${this.documentsBaseUrl}:beginTransaction`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ options: { readWrite: {} } }),
      });
      if (!beginResp.ok) {
        throw new Error(`Firestore beginTransaction gagal (${beginResp.status}).`);
      }
      const beginData = (await beginResp.json()) as { transaction?: string };
      const txId = beginData.transaction;
      if (!txId) {
        throw new Error('Firestore beginTransaction tidak mengembalikan transaction id.');
      }

      const writes: Array<Record<string, unknown>> = [];
      const handle: FirestoreTransactionHandle = {
        get: async <T extends FirestorePlainRecord = FirestorePlainRecord>(
          collection: string,
          docId: string
        ): Promise<T | null> => {
          const url = `${this.buildDocumentUrl(collection, docId)}?transaction=${encodeURIComponent(txId)}`;
          const resp = await this.firestoreFetch(url, { method: 'GET' });
          if (resp.status === 404) return null;
          if (!resp.ok) {
            const err = new Error(`Firestore tx.get gagal (${resp.status}).`) as Error & {
              retryable?: boolean;
            };
            err.retryable = resp.status === 409 || resp.status === 503 || resp.status === 429;
            throw err;
          }
          const raw = (await resp.json()) as FirestoreRawDocument;
          return decodeFirestoreDocument<T>(raw);
        },
        set: (collection: string, docId: string, data: FirestorePlainRecord) => {
          writes.push({
            update: {
              name: this.buildDocumentResourceName(collection, docId),
              fields: encodeFirestoreFields(data),
            },
          });
        },
        delete: (collection: string, docId: string) => {
          writes.push({
            delete: this.buildDocumentResourceName(collection, docId),
          });
        },
      };

      try {
        const result = await fn(handle);
        const commitResp = await this.firestoreFetch(`${this.documentsBaseUrl}:commit`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ transaction: txId, writes }),
        });

        if (commitResp.ok) {
          return result;
        }

        if (commitResp.status === 409 || commitResp.status === 400 || commitResp.status === 503) {
          lastError = new Error(`Firestore transaction conflict (${commitResp.status}).`);
          await new Promise((r) => setTimeout(r, 20 * (attempt + 1) + Math.floor(Math.random() * 25)));
          continue;
        }

        throw new Error(`Firestore commit gagal (${commitResp.status}).`);
      } catch (err) {
        // Best-effort rollback on failure
        await this.firestoreFetch(`${this.documentsBaseUrl}:rollback`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ transaction: txId }),
        }).catch(() => undefined);

        if ((err as { retryable?: boolean })?.retryable && attempt + 1 < maxRetries) {
          lastError = err;
          await new Promise((r) => setTimeout(r, 20 * (attempt + 1)));
          continue;
        }
        throw err;
      }
    }

    throw lastError instanceof Error ? lastError : new Error('Firestore transaction retries exhausted.');
  }
}

/**
 * Shared in-memory transactional Firestore implementation for automated unit,
 * multi-instance, restart-persistence, and parallel concurrency tests.
 * Never touches production GCP infrastructure.
 */
export class InMemoryTransactionalFirestoreClient implements FirestoreDocumentClient {
  public readonly backendName = 'firestore_mock' as const;
  public readonly projectId: string;
  public readonly databaseId: string;
  public readonly collectionPrefix: string;
  private readonly docs = new Map<string, FirestorePlainRecord>();
  private txChain: Promise<void> = Promise.resolve();

  constructor(options: { projectId?: string; databaseId?: string; collectionPrefix?: string } = {}) {
    this.projectId = options.projectId ?? 'viscaner-test-project';
    this.databaseId = options.databaseId ?? '(default)';
    this.collectionPrefix = options.collectionPrefix ?? 'viscaner';
  }

  private key(collection: string, docId: string): string {
    const col = sanitizeSegment(collection, 'collection');
    const id = sanitizeSegment(docId, 'document');
    return `${this.collectionPrefix}_${col}/${id}`;
  }

  public async getDocument<T extends FirestorePlainRecord = FirestorePlainRecord>(
    collection: string,
    docId: string
  ): Promise<T | null> {
    const val = this.docs.get(this.key(collection, docId));
    return val ? (structuredClone(val) as T) : null;
  }

  public async setDocument(
    collection: string,
    docId: string,
    data: FirestorePlainRecord
  ): Promise<void> {
    this.docs.set(this.key(collection, docId), structuredClone(data));
  }

  public async deleteDocument(collection: string, docId: string): Promise<void> {
    this.docs.delete(this.key(collection, docId));
  }

  public async runTransaction<R>(fn: (tx: FirestoreTransactionHandle) => Promise<R>): Promise<R> {
    let release!: () => void;
    const prev = this.txChain;
    this.txChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;

    try {
      const stagedSets = new Map<string, FirestorePlainRecord>();
      const stagedDeletes = new Set<string>();
      const handle: FirestoreTransactionHandle = {
        get: async <T extends FirestorePlainRecord = FirestorePlainRecord>(
          collection: string,
          docId: string
        ): Promise<T | null> => {
          const k = this.key(collection, docId);
          if (stagedDeletes.has(k)) return null;
          if (stagedSets.has(k)) return structuredClone(stagedSets.get(k)!) as T;
          const existing = this.docs.get(k);
          return existing ? (structuredClone(existing) as T) : null;
        },
        set: (collection: string, docId: string, data: FirestorePlainRecord) => {
          const k = this.key(collection, docId);
          stagedDeletes.delete(k);
          stagedSets.set(k, structuredClone(data));
        },
        delete: (collection: string, docId: string) => {
          const k = this.key(collection, docId);
          stagedSets.delete(k);
          stagedDeletes.add(k);
        },
      };

      const result = await fn(handle);
      for (const k of stagedDeletes) {
        this.docs.delete(k);
      }
      for (const [k, v] of stagedSets.entries()) {
        this.docs.set(k, v);
      }
      return result;
    } finally {
      release();
    }
  }

  public getDocumentCount(collection?: string): number {
    if (!collection) return this.docs.size;
    const prefix = `${this.collectionPrefix}_${sanitizeSegment(collection, 'collection')}/`;
    let count = 0;
    for (const k of this.docs.keys()) {
      if (k.startsWith(prefix)) count += 1;
    }
    return count;
  }
}

export interface StorageBackendResolution {
  mode: 'firestore' | 'file';
  firestoreClient: FirestoreDocumentClient | null;
  projectId: string | null;
  databaseId: string;
  reason: string;
}

/**
 * Resolves the active storage backend from environment variables cleanly:
 * - Explicit `STORAGE_BACKEND=firestore` -> requires FIRESTORE_PROJECT_ID / GOOGLE_CLOUD_PROJECT.
 * - Explicit `STORAGE_BACKEND=file` -> uses local atomic JSON file (dev/tests only).
 * - Unset `STORAGE_BACKEND`: auto-enables Firestore when FIRESTORE_PROJECT_ID or
 *   (K_SERVICE + GOOGLE_CLOUD_PROJECT) is configured; otherwise falls back to file.
 */
export function resolveStorageBackendFromEnv(options: {
  storageBackend?: 'firestore' | 'file';
  firestoreClient?: FirestoreDocumentClient;
  firestoreProjectId?: string;
  firestoreDatabaseId?: string;
  firestoreCollectionPrefix?: string;
  firestoreServiceAccountJson?: string;
} = {}): StorageBackendResolution {
  if (options.firestoreClient) {
    return {
      mode: 'firestore',
      firestoreClient: options.firestoreClient,
      projectId: options.firestoreClient.projectId,
      databaseId: options.firestoreClient.databaseId,
      reason: 'injected_firestore_client',
    };
  }

  const rawBackend = (options.storageBackend ?? process.env.STORAGE_BACKEND ?? '').trim().toLowerCase();
  const explicitSa =
    options.firestoreServiceAccountJson ?? process.env.FIRESTORE_SERVICE_ACCOUNT_JSON;
  const parsedSa = parseServiceAccountJson(explicitSa);

  const resolvedProjectId =
    options.firestoreProjectId?.trim() ||
    process.env.FIRESTORE_PROJECT_ID?.trim() ||
    process.env.GOOGLE_CLOUD_PROJECT?.trim() ||
    process.env.GCLOUD_PROJECT?.trim() ||
    parsedSa?.project_id ||
    '';

  const databaseId =
    options.firestoreDatabaseId?.trim() ||
    process.env.FIRESTORE_DATABASE_ID?.trim() ||
    '(default)';
  const collectionPrefix =
    options.firestoreCollectionPrefix?.trim() ||
    process.env.FIRESTORE_COLLECTION_PREFIX?.trim() ||
    'viscaner';

  if (rawBackend === 'file') {
    return {
      mode: 'file',
      firestoreClient: null,
      projectId: null,
      databaseId,
      reason: 'explicit_file_backend',
    };
  }

  const isCloudRun = Boolean(process.env.K_SERVICE);
  const shouldUseFirestore =
    rawBackend === 'firestore' ||
    Boolean(process.env.FIRESTORE_PROJECT_ID?.trim()) ||
    (isCloudRun && Boolean(resolvedProjectId));

  if (shouldUseFirestore) {
    if (!resolvedProjectId) {
      throw new Error(
        'STORAGE_BACKEND=firestore membutuhkan FIRESTORE_PROJECT_ID atau GOOGLE_CLOUD_PROJECT.'
      );
    }
    const client = new GoogleCloudFirestoreClient({
      projectId: resolvedProjectId,
      databaseId,
      collectionPrefix,
      serviceAccountJson: explicitSa,
    });
    return {
      mode: 'firestore',
      firestoreClient: client,
      projectId: resolvedProjectId,
      databaseId,
      reason: rawBackend === 'firestore' ? 'explicit_firestore_backend' : 'auto_cloudrun_firestore',
    };
  }

  return {
    mode: 'file',
    firestoreClient: null,
    projectId: null,
    databaseId,
    reason: 'local_file_fallback',
  };
}
