import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import {
  EXPECTED_VISCANER_PACKAGE_ID,
  FIRESTORE_PERMANENT_COLLECTIONS,
  FIRESTORE_TTL_COLLECTIONS,
  REQUIRED_SECRET_MANAGER_SECRETS,
  isPlaceholderValue,
  validateCloudRunEnvMap,
  validateCloudRunEnvYamlFile,
  validateDeploymentArtifacts,
} from '../server/deployConfigValidator';
import { buildAllowedOriginSet } from '../server/cors';
import { GoogleCloudFirestoreClient } from '../server/firestoreClient';
import { PubSubRtdnAuthenticator } from '../server/rtdnAuth';

const ROOT_DIR = path.resolve(__dirname, '..', '..');
const CLOUDRUN_TEMPLATE_PATH = path.join(ROOT_DIR, 'deploy', 'cloudrun.env.yaml');
const DEPLOY_GUIDE_PATH = path.join(ROOT_DIR, 'docs', 'CLOUD_RUN_DEPLOYMENT_GUIDE.md');

function buildValidProductionEnv(): Record<string, string> {
  return {
    NODE_ENV: 'production',
    STORAGE_BACKEND: 'firestore',
    REQUIRE_PERSISTENT_STORAGE: 'true',
    FIRESTORE_PROJECT_ID: 'viscaner-prod-2026',
    FIRESTORE_DATABASE_ID: '(default)',
    FIRESTORE_COLLECTION_PREFIX: 'viscaner',
    GOOGLE_PLAY_PACKAGE_NAME: EXPECTED_VISCANER_PACKAGE_ID,
    GOOGLE_PLAY_APPLICATION_ID: EXPECTED_VISCANER_PACKAGE_ID,
    EXPECTED_ANDROID_PACKAGE_ID: EXPECTED_VISCANER_PACKAGE_ID,
    GOOGLE_CLOUD_PROJECT_NUMBER: '123456789012',
    APP_URL: 'https://viscaner-backend-abc123-et.a.run.app',
    ALLOWED_CORS_ORIGINS:
      'https://localhost,capacitor://localhost,https://viscaner-backend-abc123-et.a.run.app',
    PLAY_RTDN_OIDC_AUDIENCE: 'https://viscaner-backend-abc123-et.a.run.app/api/billing/rtdn',
    PLAY_RTDN_OIDC_SERVICE_ACCOUNT_EMAIL:
      'viscaner-pubsub-push@viscaner-prod-2026.iam.gserviceaccount.com',
    PLAY_RTDN_ALLOW_SHARED_TOKEN: 'false',
    PLAY_INTEGRITY_POLICY: 'optional',
    PLAY_INTEGRITY_CERT_SHA256_DIGESTS: '',
  };
}

describe('WP-09.2: Google Cloud Infrastructure Readiness', () => {
  describe('Template & Pre-Deployment Config Validator', () => {
    it('blocks deploy/cloudrun.env.yaml in strict pre-deploy mode due to unreplaced placeholders', () => {
      const report = validateCloudRunEnvYamlFile(CLOUDRUN_TEMPLATE_PATH, {
        allowTemplatePlaceholders: false,
      });

      expect(report.ok).toBe(false);
      const placeholderKeys = report.errors
        .filter((e) => e.code === 'UNREPLACED_PLACEHOLDER')
        .map((e) => e.key)
        .sort();

      expect(placeholderKeys).toEqual([
        'APP_URL',
        'FIRESTORE_PROJECT_ID',
        'GOOGLE_CLOUD_PROJECT_NUMBER',
        'PLAY_RTDN_OIDC_AUDIENCE',
        'PLAY_RTDN_OIDC_SERVICE_ACCOUNT_EMAIL',
      ]);
    });

    it('passes deploy/cloudrun.env.yaml in template-audit mode with zero errors', () => {
      const report = validateCloudRunEnvYamlFile(CLOUDRUN_TEMPLATE_PATH, {
        allowTemplatePlaceholders: true,
      });

      expect(report.ok).toBe(true);
      expect(report.errors).toEqual([]);
      expect(report.checkedKeys).toBeGreaterThanOrEqual(20);
    });

    it('passes a fully populated production env with all 4 Secret Manager secrets and aligned Pub/Sub audience', () => {
      const env = buildValidProductionEnv();
      const report = validateCloudRunEnvMap(env, {
        allowTemplatePlaceholders: false,
        availableSecretNames: [...REQUIRED_SECRET_MANAGER_SECRETS],
        pubsubPushAudience: 'https://viscaner-backend-abc123-et.a.run.app/api/billing/rtdn',
      });

      expect(report.ok).toBe(true);
      expect(report.errors).toEqual([]);
    });

    it('passes strict Play Integrity mode when Play App Signing cert digest is provided', () => {
      const env = {
        ...buildValidProductionEnv(),
        PLAY_INTEGRITY_POLICY: 'strict',
        PLAY_INTEGRITY_CERT_SHA256_DIGESTS: 'AbCdEf0123456789_PlayAppSigningSha256Digest',
      };
      const report = validateCloudRunEnvMap(env);

      expect(report.ok).toBe(true);
      expect(report.warnings.some((w) => w.code === 'PLAY_INTEGRITY_OPTIONAL_MODE')).toBe(false);
    });

    it('rejects missing Secret Manager secrets when availableSecretNames is checked', () => {
      const env = buildValidProductionEnv();
      const report = validateCloudRunEnvMap(env, {
        availableSecretNames: ['GEMINI_API_KEY', 'ENTITLEMENT_SIGNING_SECRET'],
      });

      expect(report.ok).toBe(false);
      const missing = report.errors
        .filter((e) => e.code === 'MISSING_SECRET_MANAGER_SECRET')
        .map((e) => e.key)
        .sort();
      expect(missing).toEqual([
        'GOOGLE_PLAY_SERVICE_ACCOUNT_JSON',
        'PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON',
      ]);
    });

    it('rejects secrets placed in plain env YAML or values containing literal keys', () => {
      const env = {
        ...buildValidProductionEnv(),
        GEMINI_API_KEY: 'AIzaSyFakeExampleKey1234567890abcdefg',
        APP_URL: 'https://viscaner-backend-abc123-et.a.run.app',
      };
      const report = validateCloudRunEnvMap(env);

      expect(report.ok).toBe(false);
      const codes = new Set(report.errors.map((e) => e.code));
      expect(codes.has('SECRET_IN_PLAIN_ENV_FILE')).toBe(true);
      expect(codes.has('LITERAL_SECRET_DETECTED')).toBe(true);
    });

    it('rejects wildcard CORS, plain HTTP origins, and unsafe storage/RTDN/integrity settings', () => {
      const env = {
        ...buildValidProductionEnv(),
        STORAGE_BACKEND: 'file',
        REQUIRE_PERSISTENT_STORAGE: 'false',
        GOOGLE_PLAY_PACKAGE_NAME: 'com.other.app',
        ALLOWED_CORS_ORIGINS: '*,http://localhost:3000',
        PLAY_RTDN_ALLOW_SHARED_TOKEN: 'true',
        PLAY_RTDN_OIDC_AUDIENCE: 'https://different-host.a.run.app/api/billing/rtdn',
        PLAY_INTEGRITY_POLICY: 'strict',
        PLAY_INTEGRITY_CERT_SHA256_DIGESTS: '',
      };
      const report = validateCloudRunEnvMap(env, {
        pubsubPushAudience: 'https://viscaner-backend-abc123-et.a.run.app/api/billing/rtdn',
      });

      expect(report.ok).toBe(false);
      const codes = new Set(report.errors.map((e) => e.code));
      expect(codes.has('UNSAFE_STORAGE_BACKEND')).toBe(true);
      expect(codes.has('PERSISTENT_STORAGE_GUARD_DISABLED')).toBe(true);
      expect(codes.has('PACKAGE_ID_MISMATCH')).toBe(true);
      expect(codes.has('WILDCARD_CORS_FORBIDDEN')).toBe(true);
      expect(codes.has('INSECURE_HTTP_CORS_ORIGIN')).toBe(true);
      expect(codes.has('LEGACY_RTDN_TOKEN_ENABLED_IN_PROD')).toBe(true);
      expect(codes.has('RTDN_AUDIENCE_APP_URL_MISMATCH')).toBe(true);
      expect(codes.has('PUBSUB_AUDIENCE_MISMATCH')).toBe(true);
      expect(codes.has('STRICT_INTEGRITY_MISSING_CERTS')).toBe(true);
    });
  });

  describe('Runtime Placeholder Guards', () => {
    it('detects documented placeholder formats reliably', () => {
      expect(isPlaceholderValue('REPLACE_WITH_YOUR_GCP_PROJECT_ID')).toBe(true);
      expect(isPlaceholderValue('https://REPLACE_WITH_YOUR_CLOUD_RUN_URL/api/billing/rtdn')).toBe(true);
      expect(isPlaceholderValue('viscaner-pubsub-push@REPLACE_WITH_YOUR_GCP_PROJECT_ID.iam.gserviceaccount.com')).toBe(true);
      expect(isPlaceholderValue('viscaner-prod-2026')).toBe(false);
      expect(isPlaceholderValue('https://viscaner-backend-abc123-et.a.run.app')).toBe(false);
    });

    it('never reports RTDN OIDC as configured when given template REPLACE_WITH_* placeholders', () => {
      const auth = new PubSubRtdnAuthenticator({
        oidcAudience: 'https://REPLACE_WITH_YOUR_CLOUD_RUN_URL/api/billing/rtdn',
        oidcServiceAccountEmail:
          'viscaner-pubsub-push@REPLACE_WITH_YOUR_GCP_PROJECT_ID.iam.gserviceaccount.com',
        isProduction: true,
      });

      expect(auth.isOidcConfigured()).toBe(false);
      expect(auth.isConfigured()).toBe(false);
      expect(auth.getAuthMode()).toBe('unconfigured');
    });

    it('never inserts placeholder APP_URL or CORS entries into the runtime CORS allowlist', () => {
      const origins = buildAllowedOriginSet({
        isProduction: true,
        appUrl: 'https://REPLACE_WITH_YOUR_CLOUD_RUN_URL',
        extraOriginsRaw: 'https://localhost,capacitor://localhost,https://REPLACE_WITH_DOMAIN',
      });

      expect(origins.has('https://localhost')).toBe(true);
      expect(origins.has('capacitor://localhost')).toBe(true);
      expect(origins.has('https://REPLACE_WITH_YOUR_CLOUD_RUN_URL')).toBe(false);
      expect(origins.has('https://REPLACE_WITH_DOMAIN')).toBe(false);
    });

    it('throws immediately when GoogleCloudFirestoreClient receives a placeholder projectId', () => {
      expect(
        () =>
          new GoogleCloudFirestoreClient({
            projectId: 'REPLACE_WITH_YOUR_GCP_PROJECT_ID',
          })
      ).toThrow(/placeholder|tidak valid/i);
    });
  });

  describe('Infrastructure Artifacts, Ignore Hygiene & Runbook Completeness', () => {
    it('passes Dockerfile, .dockerignore, and built frontend secret hygiene checks', () => {
      const report = validateDeploymentArtifacts(ROOT_DIR);
      expect(report.ok).toBe(true);
      expect(report.errors).toEqual([]);
    });

    it('protects local production env overlays in .gitignore and excludes scripts/ in .dockerignore', () => {
      const gitignore = fs.readFileSync(path.join(ROOT_DIR, '.gitignore'), 'utf8');
      const dockerignore = fs.readFileSync(path.join(ROOT_DIR, '.dockerignore'), 'utf8');

      expect(gitignore).toContain('deploy/*.prod.yaml');
      expect(gitignore).toContain('deploy/*.local.yaml');
      expect(dockerignore).toContain('scripts/');
      expect(dockerignore).toContain('deploy/');
    });

    it('documents complete IAM roles, 4 secrets, 8 Firestore TTL collections, validation, and rollback in deployment guide', () => {
      const guide = fs.readFileSync(DEPLOY_GUIDE_PATH, 'utf8');

      for (const role of [
        'roles/datastore.user',
        'roles/secretmanager.secretAccessor',
        'roles/logging.logWriter',
        'roles/iam.serviceAccountTokenCreator',
        'roles/pubsub.publisher',
      ]) {
        expect(guide).toContain(role);
      }

      for (const secret of REQUIRED_SECRET_MANAGER_SECRETS) {
        expect(guide).toContain(secret);
      }

      for (const col of FIRESTORE_TTL_COLLECTIONS) {
        expect(guide).toContain(col);
      }
      for (const permCol of FIRESTORE_PERMANENT_COLLECTIONS) {
        expect(guide).toContain(permCol);
      }

      expect(guide).toContain('deploy:validate');
      expect(guide).toContain('gcloud run revisions list');
      expect(guide).toContain('gcloud run services update-traffic');
      expect(guide).toContain('--to-revisions=');
    });
  });
});
