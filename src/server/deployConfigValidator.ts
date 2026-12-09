import fs from 'fs';
import path from 'path';

export const EXPECTED_VISCANER_PACKAGE_ID = 'com.viciramadhan.viscaner';

export const REQUIRED_SECRET_MANAGER_SECRETS = [
  'GEMINI_API_KEY',
  'ENTITLEMENT_SIGNING_SECRET',
  'GOOGLE_PLAY_SERVICE_ACCOUNT_JSON',
  'PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON',
] as const;

export const FORBIDDEN_IN_PLAIN_ENV_YAML = [
  ...REQUIRED_SECRET_MANAGER_SECRETS,
  'PLAY_RTDN_VERIFICATION_TOKEN',
  'FIRESTORE_SERVICE_ACCOUNT_JSON',
] as const;

export const FIRESTORE_TTL_COLLECTIONS = [
  'viscaner_feature_quotas',
  'viscaner_quota_reservations',
  'viscaner_reward_nonces',
  'viscaner_rtdn_events',
  'viscaner_ai_quota_global',
  'viscaner_ai_quota_install',
  'viscaner_ai_quota_ip',
  'viscaner_play_integrity_nonces',
] as const;

export const FIRESTORE_PERMANENT_COLLECTIONS = ['viscaner_entitlements'] as const;

const PLACEHOLDER_PATTERNS: RegExp[] = [
  /REPLACE_WITH_/i,
  /CHANGE_ME/i,
  /^MY_[A-Z0-9_]+$/i,
  /^PASTE_/i,
  /^ISI_/i,
  /^YOUR_[A-Z0-9_]+/i,
  /<[A-Z0-9_-]+>/,
  /EXAMPLE_SECRET/i,
  /PLACEHOLDER/i,
];

const LITERAL_SECRET_PATTERNS: RegExp[] = [
  /AIza[0-9A-Za-z_-]{20,}/,
  /-----BEGIN\s+[A-Z ]*PRIVATE KEY-----/,
  /"private_key"\s*:/i,
];

export interface ConfigValidationIssue {
  severity: 'error' | 'warning';
  code: string;
  key?: string;
  message: string;
}

export interface DeploymentValidationReport {
  ok: boolean;
  errors: ConfigValidationIssue[];
  warnings: ConfigValidationIssue[];
  checkedKeys: number;
}

export function isPlaceholderValue(value: string | undefined | null): boolean {
  if (!value) return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return PLACEHOLDER_PATTERNS.some((re) => re.test(trimmed));
}

export function containsLiteralSecret(value: string | undefined | null): boolean {
  if (!value) return false;
  return LITERAL_SECRET_PATTERNS.some((re) => re.test(value));
}

/**
 * Parses flat Google Cloud Run `--env-vars-file` YAML (`KEY: "value"` or `KEY: value`).
 * Rejects malformed lines instead of silently ignoring them.
 */
export function parseSimpleEnvYaml(rawYaml: string): {
  values: Record<string, string>;
  parseErrors: ConfigValidationIssue[];
} {
  const values: Record<string, string> = {};
  const parseErrors: ConfigValidationIssue[] = [];
  const lines = rawYaml.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const match = /^([A-Z][A-Z0-9_]*)\s*:\s*(.*)$/.exec(trimmed);
    if (!match) {
      parseErrors.push({
        severity: 'error',
        code: 'YAML_SYNTAX_ERROR',
        message: `Baris ${lineNo} tidak valid untuk format Cloud Run --env-vars-file (harus KEY: "value").`,
      });
      continue;
    }

    const key = match[1];
    let val = match[2].trim();

    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    } else {
      // Strip inline comment on unquoted value
      const hashIdx = val.indexOf(' #');
      if (hashIdx !== -1) {
        val = val.slice(0, hashIdx).trim();
      }
    }

    if (key in values) {
      parseErrors.push({
        severity: 'error',
        code: 'DUPLICATE_ENV_KEY',
        key,
        message: `Kunci environment duplikat '${key}' ditemukan pada baris ${lineNo}.`,
      });
    }
    values[key] = val;
  }

  return { values, parseErrors };
}

export interface ValidateEnvOptions {
  /**
   * When true, validates the committed template structure (`deploy/cloudrun.env.yaml`)
   * without failing on documented `REPLACE_WITH_*` placeholders, while STILL failing
   * on leaked secrets, broken CORS, wrong package IDs, or unsafe defaults.
   */
  allowTemplatePlaceholders?: boolean;
  /**
   * Optional list of Secret Manager secret names confirmed to exist in the target GCP project
   * (e.g. passed from a pre-deploy check script). When provided, verifies all 4 required secrets exist.
   */
  availableSecretNames?: string[];
  /**
   * Optional Pub/Sub subscription push audience string to cross-check exact equality
   * against backend `PLAY_RTDN_OIDC_AUDIENCE`.
   */
  pubsubPushAudience?: string;
}

export function validateCloudRunEnvMap(
  envMap: Record<string, string>,
  options: ValidateEnvOptions = {}
): DeploymentValidationReport {
  const errors: ConfigValidationIssue[] = [];
  const warnings: ConfigValidationIssue[] = [];
  const allowPlaceholders = options.allowTemplatePlaceholders === true;

  const pushError = (code: string, message: string, key?: string) =>
    errors.push({ severity: 'error', code, key, message });
  const pushWarning = (code: string, message: string, key?: string) =>
    warnings.push({ severity: 'warning', code, key, message });

  // 1. Block any secret keys or literal private keys/API keys inside plain YAML
  for (const forbiddenKey of FORBIDDEN_IN_PLAIN_ENV_YAML) {
    if (forbiddenKey in envMap) {
      pushError(
        'SECRET_IN_PLAIN_ENV_FILE',
        `Secret '${forbiddenKey}' dilarang berada di file env YAML biasa. Simpan di Google Cloud Secret Manager dan suntikkan lewat --set-secrets.`,
        forbiddenKey
      );
    }
  }
  for (const [k, v] of Object.entries(envMap)) {
    if (containsLiteralSecret(v)) {
      pushError(
        'LITERAL_SECRET_DETECTED',
        `Nilai pada '${k}' terdeteksi menyerupai API key atau private key mentah. Jangan pernah menaruh kredensial di file env YAML.`,
        k
      );
    }
    if (!allowPlaceholders && isPlaceholderValue(v)) {
      pushError(
        'UNREPLACED_PLACEHOLDER',
        `Nilai '${k}' masih berupa placeholder ('${v}'). Ganti dengan nilai produksi Google Cloud Anda sebelum deploy.`,
        k
      );
    }
  }

  // 2. Core runtime & persistent storage enforcement
  if (envMap.NODE_ENV !== 'production') {
    pushError('INVALID_NODE_ENV', "NODE_ENV wajib bernilai 'production' untuk Cloud Run.", 'NODE_ENV');
  }
  if (envMap.STORAGE_BACKEND !== 'firestore') {
    pushError(
      'UNSAFE_STORAGE_BACKEND',
      "STORAGE_BACKEND wajib 'firestore' di Cloud Run agar entitlement, kuota, dan anti-replay persisten antar-instance.",
      'STORAGE_BACKEND'
    );
  }
  if (envMap.REQUIRE_PERSISTENT_STORAGE !== 'true') {
    pushError(
      'PERSISTENT_STORAGE_GUARD_DISABLED',
      "REQUIRE_PERSISTENT_STORAGE wajib 'true' di produksi agar server gagal cepat bila Firestore tidak terkonfigurasi.",
      'REQUIRE_PERSISTENT_STORAGE'
    );
  }

  const projectId = (envMap.FIRESTORE_PROJECT_ID ?? '').trim();
  if (!projectId) {
    pushError('MISSING_FIRESTORE_PROJECT_ID', 'FIRESTORE_PROJECT_ID wajib diisi.', 'FIRESTORE_PROJECT_ID');
  } else if (!isPlaceholderValue(projectId) && !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(projectId)) {
    pushError(
      'INVALID_FIRESTORE_PROJECT_ID',
      `FIRESTORE_PROJECT_ID '${projectId}' tidak sesuai format Project ID Google Cloud (huruf kecil, angka, tanda hubung, 6-30 karakter).`,
      'FIRESTORE_PROJECT_ID'
    );
  }

  if (!(envMap.FIRESTORE_DATABASE_ID ?? '').trim()) {
    pushError('MISSING_FIRESTORE_DATABASE_ID', 'FIRESTORE_DATABASE_ID wajib diisi (default "(default)").', 'FIRESTORE_DATABASE_ID');
  }
  if ((envMap.FIRESTORE_COLLECTION_PREFIX ?? '').trim() !== 'viscaner') {
    pushWarning(
      'NON_DEFAULT_COLLECTION_PREFIX',
      `FIRESTORE_COLLECTION_PREFIX bernilai '${envMap.FIRESTORE_COLLECTION_PREFIX ?? ''}'. Pastikan nama koleksi TTL Firestore diselaraskan dengan prefix ini.`,
      'FIRESTORE_COLLECTION_PREFIX'
    );
  }

  // 3. Android package identity consistency (must stay com.viciramadhan.viscaner)
  for (const pkgKey of [
    'GOOGLE_PLAY_PACKAGE_NAME',
    'GOOGLE_PLAY_APPLICATION_ID',
    'EXPECTED_ANDROID_PACKAGE_ID',
  ]) {
    if ((envMap[pkgKey] ?? '').trim() !== EXPECTED_VISCANER_PACKAGE_ID) {
      pushError(
        'PACKAGE_ID_MISMATCH',
        `${pkgKey} wajib bernilai '${EXPECTED_VISCANER_PACKAGE_ID}'.`,
        pkgKey
      );
    }
  }

  const projectNumber = (envMap.GOOGLE_CLOUD_PROJECT_NUMBER ?? '').trim();
  if (!projectNumber) {
    pushError(
      'MISSING_PROJECT_NUMBER',
      'GOOGLE_CLOUD_PROJECT_NUMBER wajib diisi (diperlukan untuk verifikasi Google Play Integrity).',
      'GOOGLE_CLOUD_PROJECT_NUMBER'
    );
  } else if (!isPlaceholderValue(projectNumber) && !/^\d{6,20}$/.test(projectNumber)) {
    pushError(
      'INVALID_PROJECT_NUMBER',
      'GOOGLE_CLOUD_PROJECT_NUMBER harus berupa angka numerik Project Number Google Cloud.',
      'GOOGLE_CLOUD_PROJECT_NUMBER'
    );
  }

  // 4. CORS & APP_URL validation
  const appUrl = (envMap.APP_URL ?? '').trim();
  let normalizedAppOrigin = '';
  if (!appUrl) {
    pushError('MISSING_APP_URL', 'APP_URL wajib diisi dengan URL HTTPS publik layanan Cloud Run.', 'APP_URL');
  } else if (!isPlaceholderValue(appUrl)) {
    try {
      const parsed = new URL(appUrl);
      if (parsed.protocol !== 'https:') {
        pushError('INSECURE_APP_URL', 'APP_URL produksi wajib menggunakan HTTPS.', 'APP_URL');
      } else {
        normalizedAppOrigin = parsed.origin;
      }
    } catch {
      pushError('INVALID_APP_URL', `APP_URL '${appUrl}' bukan URL HTTPS yang valid.`, 'APP_URL');
    }
  }

  const corsRaw = (envMap.ALLOWED_CORS_ORIGINS ?? '').trim();
  if ('CORS_ALLOWED_ORIGINS' in envMap && !corsRaw) {
    pushError(
      'WRONG_CORS_ENV_NAME',
      'Gunakan kunci kanonis ALLOWED_CORS_ORIGINS (bukan CORS_ALLOWED_ORIGINS).',
      'CORS_ALLOWED_ORIGINS'
    );
  }
  if (!corsRaw) {
    pushError(
      'MISSING_CORS_ORIGINS',
      'ALLOWED_CORS_ORIGINS wajib diisi (minimal "https://localhost,capacitor://localhost").',
      'ALLOWED_CORS_ORIGINS'
    );
  } else {
    const origins = corsRaw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (origins.length === 0) {
      pushError('EMPTY_CORS_ORIGINS', 'ALLOWED_CORS_ORIGINS tidak boleh kosong.', 'ALLOWED_CORS_ORIGINS');
    }
    for (const origin of origins) {
      if (origin.includes('*')) {
        pushError(
          'WILDCARD_CORS_FORBIDDEN',
          `Origin wildcard '${origin}' dilarang pada ALLOWED_CORS_ORIGINS.`,
          'ALLOWED_CORS_ORIGINS'
        );
        continue;
      }
      if (origin.startsWith('http://')) {
        pushError(
          'INSECURE_HTTP_CORS_ORIGIN',
          `Origin HTTP non-TLS '${origin}' tidak boleh dimasukkan ke konfigurasi produksi ALLOWED_CORS_ORIGINS.`,
          'ALLOWED_CORS_ORIGINS'
        );
        continue;
      }
      if (!isPlaceholderValue(origin)) {
        try {
          const parsed = new URL(origin);
          if (parsed.protocol !== 'https:' && parsed.protocol !== 'capacitor:') {
            pushError(
              'INVALID_CORS_ORIGIN',
              `Protokol origin '${origin}' tidak diizinkan (wajib https:// atau capacitor://).`,
              'ALLOWED_CORS_ORIGINS'
            );
          }
        } catch {
          pushError(
            'INVALID_CORS_ORIGIN',
            `Origin '${origin}' pada ALLOWED_CORS_ORIGINS bukan URL origin yang valid.`,
            'ALLOWED_CORS_ORIGINS'
          );
        }
      }
    }
    if (!origins.includes('https://localhost') || !origins.includes('capacitor://localhost')) {
      pushWarning(
        'MISSING_CAPACITOR_ORIGINS',
        'Disarankan mencantumkan https://localhost dan capacitor://localhost pada ALLOWED_CORS_ORIGINS untuk kompatibilitas Capacitor Android.',
        'ALLOWED_CORS_ORIGINS'
      );
    }
  }

  // 5. Google Play RTDN Pub/Sub Push OIDC JWT alignment
  const oidcAudience = (envMap.PLAY_RTDN_OIDC_AUDIENCE ?? '').trim();
  const oidcEmail = (envMap.PLAY_RTDN_OIDC_SERVICE_ACCOUNT_EMAIL ?? '').trim();
  const allowSharedToken = (envMap.PLAY_RTDN_ALLOW_SHARED_TOKEN ?? 'false').trim().toLowerCase();

  if (allowSharedToken === 'true') {
    pushError(
      'LEGACY_RTDN_TOKEN_ENABLED_IN_PROD',
      "PLAY_RTDN_ALLOW_SHARED_TOKEN harus 'false' di produksi agar webhook RTDN mewajibkan OIDC JWT Google Pub/Sub.",
      'PLAY_RTDN_ALLOW_SHARED_TOKEN'
    );
  }
  if (!oidcAudience) {
    pushError(
      'MISSING_RTDN_OIDC_AUDIENCE',
      'PLAY_RTDN_OIDC_AUDIENCE wajib diisi dengan URL publik lengkap endpoint /api/billing/rtdn.',
      'PLAY_RTDN_OIDC_AUDIENCE'
    );
  } else if (!isPlaceholderValue(oidcAudience)) {
    try {
      const parsedAud = new URL(oidcAudience);
      if (parsedAud.protocol !== 'https:' || !parsedAud.pathname.endsWith('/api/billing/rtdn')) {
        pushError(
          'INVALID_RTDN_OIDC_AUDIENCE',
          `PLAY_RTDN_OIDC_AUDIENCE ('${oidcAudience}') wajib berupa URL HTTPS yang diakhiri '/api/billing/rtdn'.`,
          'PLAY_RTDN_OIDC_AUDIENCE'
        );
      } else if (normalizedAppOrigin && parsedAud.origin !== normalizedAppOrigin) {
        pushError(
          'RTDN_AUDIENCE_APP_URL_MISMATCH',
          `Origin PLAY_RTDN_OIDC_AUDIENCE (${parsedAud.origin}) tidak cocok dengan APP_URL (${normalizedAppOrigin}).`,
          'PLAY_RTDN_OIDC_AUDIENCE'
        );
      }
    } catch {
      pushError(
        'INVALID_RTDN_OIDC_AUDIENCE',
        `PLAY_RTDN_OIDC_AUDIENCE '${oidcAudience}' bukan URL valid.`,
        'PLAY_RTDN_OIDC_AUDIENCE'
      );
    }
  }

  if (options.pubsubPushAudience && oidcAudience && !isPlaceholderValue(oidcAudience)) {
    if (options.pubsubPushAudience.trim() !== oidcAudience) {
      pushError(
        'PUBSUB_AUDIENCE_MISMATCH',
        `Audience Pub/Sub Push ('${options.pubsubPushAudience.trim()}') tidak sama persis dengan PLAY_RTDN_OIDC_AUDIENCE ('${oidcAudience}').`,
        'PLAY_RTDN_OIDC_AUDIENCE'
      );
    }
  }

  if (!oidcEmail) {
    pushError(
      'MISSING_RTDN_OIDC_EMAIL',
      'PLAY_RTDN_OIDC_SERVICE_ACCOUNT_EMAIL wajib diisi dengan email Service Account push Pub/Sub.',
      'PLAY_RTDN_OIDC_SERVICE_ACCOUNT_EMAIL'
    );
  } else if (
    !isPlaceholderValue(oidcEmail) &&
    !/^[a-zA-Z0-9._-]+@[a-zA-Z0-9.-]+\.iam\.gserviceaccount\.com$/.test(oidcEmail)
  ) {
    pushError(
      'INVALID_RTDN_OIDC_EMAIL',
      `PLAY_RTDN_OIDC_SERVICE_ACCOUNT_EMAIL ('${oidcEmail}') harus berupa email Service Account Google Cloud (*.iam.gserviceaccount.com).`,
      'PLAY_RTDN_OIDC_SERVICE_ACCOUNT_EMAIL'
    );
  }

  // 6. Play Integrity policy consistency
  const piPolicy = (envMap.PLAY_INTEGRITY_POLICY ?? 'optional').trim().toLowerCase();
  const piCerts = (envMap.PLAY_INTEGRITY_CERT_SHA256_DIGESTS ?? '').trim();
  if (piPolicy !== 'optional' && piPolicy !== 'strict') {
    pushError(
      'INVALID_PLAY_INTEGRITY_POLICY',
      "PLAY_INTEGRITY_POLICY hanya boleh 'optional' atau 'strict'.",
      'PLAY_INTEGRITY_POLICY'
    );
  }
  if (piPolicy === 'strict' && (!piCerts || isPlaceholderValue(piCerts))) {
    pushError(
      'STRICT_INTEGRITY_MISSING_CERTS',
      'PLAY_INTEGRITY_POLICY=strict membutuhkan PLAY_INTEGRITY_CERT_SHA256_DIGESTS dari Google Play App Signing.',
      'PLAY_INTEGRITY_CERT_SHA256_DIGESTS'
    );
  }
  if (piPolicy === 'optional') {
    pushWarning(
      'PLAY_INTEGRITY_OPTIONAL_MODE',
      'PLAY_INTEGRITY_POLICY masih "optional" (wajar untuk deployment awal / uji tertutup). Ubah ke "strict" setelah sertifikat Play App Signing terverifikasi.',
      'PLAY_INTEGRITY_POLICY'
    );
  }

  // 7. Optional Secret Manager availability verification
  if (Array.isArray(options.availableSecretNames)) {
    const present = new Set(options.availableSecretNames.map((s) => s.trim()));
    for (const secretName of REQUIRED_SECRET_MANAGER_SECRETS) {
      if (!present.has(secretName)) {
        pushError(
          'MISSING_SECRET_MANAGER_SECRET',
          `Secret wajib '${secretName}' belum ditemukan di Google Cloud Secret Manager.`,
          secretName
        );
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    checkedKeys: Object.keys(envMap).length,
  };
}

export function validateCloudRunEnvYamlFile(
  filePath: string,
  options: ValidateEnvOptions = {}
): DeploymentValidationReport {
  if (!fs.existsSync(filePath)) {
    return {
      ok: false,
      errors: [
        {
          severity: 'error',
          code: 'ENV_FILE_NOT_FOUND',
          message: `File konfigurasi Cloud Run tidak ditemukan: ${filePath}`,
        },
      ],
      warnings: [],
      checkedKeys: 0,
    };
  }

  const raw = fs.readFileSync(filePath, 'utf8');
  const { values, parseErrors } = parseSimpleEnvYaml(raw);
  const report = validateCloudRunEnvMap(values, options);
  const allErrors = [...parseErrors, ...report.errors];
  return {
    ok: allErrors.length === 0,
    errors: allErrors,
    warnings: report.warnings,
    checkedKeys: report.checkedKeys,
  };
}

export function validateDeploymentArtifacts(rootDir: string): DeploymentValidationReport {
  const errors: ConfigValidationIssue[] = [];
  const warnings: ConfigValidationIssue[] = [];

  const dockerfilePath = path.join(rootDir, 'Dockerfile');
  const dockerignorePath = path.join(rootDir, '.dockerignore');
  const distAssetsPath = path.join(rootDir, 'dist', 'assets');

  if (!fs.existsSync(dockerfilePath)) {
    errors.push({ severity: 'error', code: 'MISSING_DOCKERFILE', message: 'Dockerfile tidak ditemukan.' });
  } else {
    const df = fs.readFileSync(dockerfilePath, 'utf8');
    if (!df.includes('USER node')) {
      errors.push({ severity: 'error', code: 'DOCKERFILE_ROOT_USER', message: 'Dockerfile harus berjalan sebagai non-root (USER node).' });
    }
    if (!df.includes('dist-server/server.mjs')) {
      errors.push({ severity: 'error', code: 'DOCKERFILE_WRONG_ENTRYPOINT', message: 'Dockerfile harus menjalankan dist-server/server.mjs.' });
    }
    if (containsLiteralSecret(df) || /GEMINI_API_KEY\s*=|ENTITLEMENT_SIGNING_SECRET\s*=/.test(df)) {
      errors.push({ severity: 'error', code: 'SECRET_IN_DOCKERFILE', message: 'Dockerfile tidak boleh menyimpan kredensial atau API key.' });
    }
  }

  if (!fs.existsSync(dockerignorePath)) {
    errors.push({ severity: 'error', code: 'MISSING_DOCKERIGNORE', message: '.dockerignore tidak ditemukan.' });
  } else {
    const di = fs.readFileSync(dockerignorePath, 'utf8');
    for (const requiredPattern of ['.env', '*service-account*.json', 'android/', 'deploy/', '*.keystore', '.aistudio/']) {
      if (!di.includes(requiredPattern)) {
        errors.push({
          severity: 'error',
          code: 'DOCKERIGNORE_MISSING_PATTERN',
          message: `.dockerignore wajib mengecualikan '${requiredPattern}'.`,
        });
      }
    }
  }

  if (fs.existsSync(distAssetsPath)) {
    for (const entry of fs.readdirSync(distAssetsPath)) {
      if (!entry.endsWith('.js')) continue;
      const content = fs.readFileSync(path.join(distAssetsPath, entry), 'utf8');
      if (
        containsLiteralSecret(content) ||
        FORBIDDEN_IN_PLAIN_ENV_YAML.some((key) => content.includes(key))
      ) {
        errors.push({
          severity: 'error',
          code: 'SECRET_LEAKED_IN_FRONTEND_DIST',
          message: `Terdeteksi referensi secret server di bundle frontend dist/assets/${entry}.`,
        });
      }
    }
  } else {
    warnings.push({
      severity: 'warning',
      code: 'DIST_NOT_BUILT_YET',
      message: 'Folder dist/assets belum tersedia; jalankan `bun run build` untuk memverifikasi bundle frontend.',
    });
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    checkedKeys: 0,
  };
}
