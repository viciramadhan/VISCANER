import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import type { AddressInfo } from 'net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createVisCanerApp,
  isBlockedInternalHostname,
  sanitizeLogError,
} from '../../server';
import { buildAllowedOriginSet } from '../server/cors';
import viteConfigFactory from '../../vite.config';

const root = process.cwd();
const activeServers: http.Server[] = [];
const tempDirs: string[] = [];

function createTempQuotaPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viscaner-wp08-'));
  tempDirs.push(dir);
  return path.join(dir, 'quota-store.json');
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv && srv.listening) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  delete process.env.REQUIRE_PRODUCTION_API_URL;
  delete process.env.VITE_API_BASE_URL;
});

describe('WP-08: Google Play Closed Testing & Release Readiness', () => {
  it('WP-08.2: enforces strict HTTPS VITE_API_BASE_URL guard during release build (fails on empty, HTTP, or localhost)', () => {
    const callConfig = () =>
      (viteConfigFactory as unknown as (env: { command: string; mode: string }) => unknown)({
        command: 'build',
        mode: 'production',
      });

    // Empty VITE_API_BASE_URL MUST fail when REQUIRE_PRODUCTION_API_URL=true
    process.env.REQUIRE_PRODUCTION_API_URL = 'true';
    process.env.VITE_API_BASE_URL = '';
    expect(() => callConfig()).toThrow(/VITE_API_BASE_URL wajib diisi/i);

    // Cleartext HTTP MUST fail
    process.env.VITE_API_BASE_URL = 'http://api.viscaner.example.com';
    expect(() => callConfig()).toThrow(/HTTPS publik/i);

    // Loopback HTTPS localhost MUST fail
    process.env.VITE_API_BASE_URL = 'https://localhost:3000';
    expect(() => callConfig()).toThrow(/HTTPS publik/i);

    // Valid public HTTPS backend MUST pass
    process.env.VITE_API_BASE_URL = 'https://api.viscaner.example.com';
    expect(() => callConfig()).not.toThrow();
  });

  it('WP-08.4: emits HTTP security & no-store headers on /api/*, restricts dev localhost CORS in production, redacts logs, and blocks metadata SSRF', async () => {
    const { app } = createVisCanerApp({
      quotaStorePath: createTempQuotaPath(),
      cors: { isProduction: true, appUrl: 'https://api.viscaner.example.com' },
    });
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    activeServers.push(server);
    const addr = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // Verify HTTP security headers + HSTS when behind HTTPS reverse proxy
    const healthRes = await fetch(`${baseUrl}/api/health`, {
      headers: {
        Origin: 'https://localhost',
        'X-Forwarded-Proto': 'https',
      },
    });
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(healthRes.headers.get('referrer-policy')).toBe('no-referrer');
    expect(healthRes.headers.get('cache-control')).toContain('no-store');
    expect(healthRes.headers.get('strict-transport-security')).toContain('max-age=31536000');

    // Plain HTTP localhost must be rejected in production CORS while Capacitor https://localhost stays allowed
    const prodOrigins = buildAllowedOriginSet({
      isProduction: true,
      appUrl: 'https://api.viscaner.example.com',
    });
    expect(prodOrigins.has('https://localhost')).toBe(true);
    expect(prodOrigins.has('capacitor://localhost')).toBe(true);
    expect(prodOrigins.has('http://localhost:3000')).toBe(false);

    // Sensitive log redaction scrubs API keys, bearer tokens, and inline base64 images
    const scrubbed = sanitizeLogError(
      new Error(
        'Upstream failed key=AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz123456 Authorization: Bearer secret.jwt.token data:image/jpeg;base64,' +
          'A'.repeat(60)
      )
    );
    expect(scrubbed).not.toContain('AIzaSy');
    expect(scrubbed).not.toContain('secret.jwt.token');
    expect(scrubbed).toContain('[REDACTED_API_KEY]');
    expect(scrubbed).toContain('Bearer [REDACTED]');
    expect(scrubbed).toContain('[REDACTED_IMAGE_DATA]');

    // Cloud metadata & RFC1918 internal hosts are blocked from external restoration proxy
    expect(isBlockedInternalHostname('169.254.169.254')).toBe(true);
    expect(isBlockedInternalHostname('metadata.google.internal')).toBe(true);
    expect(isBlockedInternalHostname('10.0.0.5')).toBe(true);
    expect(isBlockedInternalHostname('172.16.1.2')).toBe(true);
    expect(isBlockedInternalHostname('192.168.1.10')).toBe(true);
    expect(isBlockedInternalHostname('restore.viscaner.example.com')).toBe(false);
  });

  it('WP-08.3 & WP-08.5: verifies Android Release hardening (R8, Network Security Config, scoped FileProvider, signing guard, .gitignore)', () => {
    const manifest = fs.readFileSync(
      path.join(root, 'android/app/src/main/AndroidManifest.xml'),
      'utf8'
    );
    const netSec = fs.readFileSync(
      path.join(root, 'android/app/src/main/res/xml/network_security_config.xml'),
      'utf8'
    );
    const filePaths = fs.readFileSync(
      path.join(root, 'android/app/src/main/res/xml/file_paths.xml'),
      'utf8'
    );
    const appGradle = fs.readFileSync(path.join(root, 'android/app/build.gradle'), 'utf8');
    const proguard = fs.readFileSync(path.join(root, 'android/app/proguard-rules.pro'), 'utf8');
    const gitignore = fs.readFileSync(path.join(root, '.gitignore'), 'utf8');

    // Network security & cleartext disabled
    expect(manifest).toContain('android:usesCleartextTraffic="false"');
    expect(manifest).toContain('android:networkSecurityConfig="@xml/network_security_config"');
    expect(manifest).toContain('android:allowBackup="false"');
    expect(netSec).toContain('cleartextTrafficPermitted="false"');
    expect(netSec).toContain('<certificates src="system" />');

    // FileProvider does NOT expose raw root external storage
    expect(filePaths).not.toContain('<external-path name="external_files" path="."');
    expect(filePaths).toContain('path="Documents/VISCANER/"');
    expect(filePaths).toContain('external-cache-path');

    // Release build hardening: R8, debuggable=false, 16KB jniLibs alignment, signing guard
    expect(appGradle).toContain('debuggable false');
    expect(appGradle).toContain('minifyEnabled true');
    expect(appGradle).toContain('shrinkResources true');
    expect(appGradle).toContain('useLegacyPackaging = false');
    expect(appGradle).toContain('REQUIRE_RELEASE_SIGNING');
    expect(appGradle).toContain('debugSymbolLevel');

    // R8 keep rules protect all 6 VISCANER native Capacitor plugins & SDKs
    expect(proguard).toContain('@com.getcapacitor.annotation.CapacitorPlugin');
    expect(proguard).toContain('com.viciramadhan.viscaner.camerax.**');
    expect(proguard).toContain('com.viciramadhan.viscaner.integrity.**');
    expect(proguard).toContain('com.viciramadhan.viscaner.ocr.**');
    expect(proguard).toContain('com.viciramadhan.viscaner.picker.**');
    expect(proguard).toContain('com.viciramadhan.viscaner.restoration.**');
    expect(proguard).toContain('com.viciramadhan.viscaner.scanner.**');
    expect(proguard).toContain('com.google.mlkit.**');

    // .gitignore blocks signing keys & artifacts
    expect(gitignore).toContain('*.jks');
    expect(gitignore).toContain('*.keystore');
    expect(gitignore).toContain('*.p12');
    expect(gitignore).toContain('android/keystore.properties');
    expect(gitignore).toContain('*.aab');
    expect(gitignore).toContain('*.apk');
    expect(gitignore).toContain('public/assets/aistudio/');
    expect(gitignore).toContain('.aistudio/');
  });

  it('WP-08.6: GitHub Actions workflow validates clean assets, HTTPS release gate, apksigner APK, jarsigner AAB, mapping upload, and always-cleanup keystore', () => {
    const workflow = fs.readFileSync(
      path.join(root, '.github/workflows/android-build.yml'),
      'utf8'
    );
    expect(workflow).toContain('assets/aistudio');
    expect(workflow).toContain('REQUIRE_PRODUCTION_API_URL');
    expect(workflow).toContain('REQUIRE_RELEASE_SIGNING');
    expect(workflow).toContain('apksigner');
    expect(workflow).toContain('jarsigner -verify');
    expect(workflow).toContain('bundleRelease');
    expect(workflow).toContain('mapping.txt');
    expect(workflow).toContain('rm -f "${RUNNER_TEMP}/release.keystore"');
    expect(workflow).toContain('android.permission.WRITE_EXTERNAL_STORAGE');
  });

  it('WP-08.8: ships truthful Indonesian HTML Privacy Policy and Play Console Data Safety release kit with completed owner details', () => {
    const privacyHtml = fs.readFileSync(path.join(root, 'public/privacy-policy.html'), 'utf8');
    const releaseDoc = fs.readFileSync(
      path.join(root, 'docs/PLAY_CONSOLE_DATA_SAFETY_AND_RELEASE.md'),
      'utf8'
    );

    expect(privacyHtml).toContain('lang="id"');
    expect(privacyHtml).toContain('com.viciramadhan.viscaner');
    expect(privacyHtml).toContain('Google Gemini API');
    expect(privacyHtml).toContain('Google Play Integrity');
    expect(privacyHtml).toContain('Android System Photo Picker');
    expect(privacyHtml).toContain('Khayra Loka');
    expect(privacyHtml).not.toContain('[WAJIB DIISI');

    expect(releaseDoc).toContain('Data Safety');
    expect(releaseDoc).toContain('PLAY_INTEGRITY_POLICY=strict');
    expect(releaseDoc).toContain('ANDROID_KEYSTORE_BASE64');
    expect(releaseDoc).toContain('keytool -genkeypair');
    expect(releaseDoc).toContain('PersistentQuotaStore');
  });
});
