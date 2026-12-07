import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import type { AddressInfo } from 'net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createVisCanerApp, type CreateAppOptions } from '../../server';
import { computeBodyDigest } from '../server/rateLimit';
import { computeCanonicalRequestHash } from '../server/playIntegrity';
import { PersistentQuotaStore } from '../server/quotaStore';
import {
  isOnDeviceOnnxModelReady,
  MIN_VALID_ONNX_MODEL_BYTES,
  type OnnxRestorationCapabilities,
} from '../services/onnxRestorationBridge';

const activeServers: http.Server[] = [];
const tempDirs: string[] = [];

function createTempQuotaPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viscaner-wp01-'));
  tempDirs.push(dir);
  return path.join(dir, 'quota-store.json');
}

async function startTestServer(options: CreateAppOptions): Promise<{
  baseUrl: string;
  server: http.Server;
  close: () => Promise<void>;
}> {
  const { app } = createVisCanerApp(options);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  activeServers.push(server);
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const close = () =>
    new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  return { baseUrl, server, close };
}

afterEach(async () => {
  vi.restoreAllMocks();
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
});

const stubOcrHandler = async () => ({
  rawText: 'INVOICE TEST 12345',
  structuredText: 'INVOICE TEST 12345',
  extractedText: 'INVOICE TEST 12345',
  structuredContent: { headings: [], keyFields: [], tables: [], smartFields: {} },
  documentType: 'Invoice',
  ocrStatus: 'Completed',
  confidenceNote: 'Test OK',
  detectedLanguage: 'Indonesia',
});

describe('WP-01.2: Backend Security (CORS, Rate Limit, Persistent Quota, Play Integrity)', () => {
  it('blocks unknown origins including wildcard *.run.app while allowing explicit allowlisted origins', async () => {
    const quotaStorePath = createTempQuotaPath();
    const { baseUrl } = await startTestServer({
      quotaStorePath,
      cors: {
        appUrl: 'https://viscaner-prod.example.com',
        extraOriginsRaw: 'https://admin.viscaner.id, https://*.wildcard-ignored.com',
      },
      testAiHandlers: { ocr: stubOcrHandler },
    });

    // 1. Unknown *.run.app origin MUST be rejected with 403 and zero Access-Control-Allow-Origin
    const evilRunApp = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: 'https://random-attacker-123.run.app' },
    });
    expect(evilRunApp.status).toBe(403);
    expect(evilRunApp.headers.get('access-control-allow-origin')).toBeNull();
    const evilBody = (await evilRunApp.json()) as { code?: string };
    expect(evilBody.code).toBe('CORS_ORIGIN_DENIED');

    // 2. Wildcard entry in ALLOWED_CORS_ORIGINS must be ignored
    const wildcardAttempt = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: 'https://sub.wildcard-ignored.com' },
    });
    expect(wildcardAttempt.status).toBe(403);
    expect(wildcardAttempt.headers.get('access-control-allow-origin')).toBeNull();

    // 3. Explicit Capacitor Android origin MUST be allowed
    const capAllowed = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: 'https://localhost' },
    });
    expect(capAllowed.status).toBe(200);
    expect(capAllowed.headers.get('access-control-allow-origin')).toBe('https://localhost');

    // 4. Explicit APP_URL origin MUST be allowed
    const prodAllowed = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: 'https://viscaner-prod.example.com' },
    });
    expect(prodAllowed.status).toBe(200);
    expect(prodAllowed.headers.get('access-control-allow-origin')).toBe(
      'https://viscaner-prod.example.com'
    );
  });

  it('enforces per-IP rate limiting on /api/ocr with HTTP 429 and Retry-After header', async () => {
    const quotaStorePath = createTempQuotaPath();
    const { baseUrl } = await startTestServer({
      quotaStorePath,
      rateLimit: {
        windowMs: 60_000,
        maxGeneral: 50,
        maxOcr: 2,
        duplicateBurstWindowMs: 0,
      },
      quotaLimits: {
        dailyPerInstall: 50,
        dailyPerIp: 50,
        dailyUnverifiedIp: 50,
        dailyGlobal: 100,
      },
      testAiHandlers: { ocr: stubOcrHandler },
    });

    const postOcr = (pageNumber: number) =>
      fetch(`${baseUrl}/api/ocr`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-VISCANER-Install-Id': 'install-rate-test-1',
        },
        body: JSON.stringify({
          imageBase64: `AAAA${pageNumber}`,
          mimeType: 'image/jpeg',
          pageNumber,
        }),
      });

    expect((await postOcr(1)).status).toBe(200);
    expect((await postOcr(2)).status).toBe(200);

    const third = await postOcr(3);
    expect(third.status).toBe(429);
    expect(Number(third.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    const body = (await third.json()) as { code?: string; error?: string };
    expect(body.code).toBe('RATE_LIMITED');
    expect(body.error).toBeTruthy();
  });

  it('enforces daily quota and persists usage across full server restart', async () => {
    const quotaStorePath = createTempQuotaPath();
    const commonOpts: CreateAppOptions = {
      quotaStorePath,
      rateLimit: { windowMs: 60_000, maxGeneral: 100, maxOcr: 100, duplicateBurstWindowMs: 0 },
      quotaLimits: {
        dailyPerInstall: 2,
        dailyPerIp: 10,
        dailyUnverifiedIp: 10,
        dailyGlobal: 10,
      },
      testAiHandlers: { ocr: stubOcrHandler },
    };

    // Server instance #1 consumes 2 out of 2 daily quota units for install-persist-01
    const srv1 = await startTestServer(commonOpts);
    const req1 = await fetch(`${srv1.baseUrl}/api/ocr`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-VISCANER-Install-Id': 'install-persist-01',
      },
      body: JSON.stringify({ imageBase64: 'AAA1', mimeType: 'image/jpeg', pageNumber: 1 }),
    });
    expect(req1.status).toBe(200);

    const req2 = await fetch(`${srv1.baseUrl}/api/ocr`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-VISCANER-Install-Id': 'install-persist-01',
      },
      body: JSON.stringify({ imageBase64: 'AAA2', mimeType: 'image/jpeg', pageNumber: 2 }),
    });
    expect(req2.status).toBe(200);

    // Shut down Server #1 completely (simulates container/process restart)
    await srv1.close();
    expect(fs.existsSync(quotaStorePath)).toBe(true);

    // Start brand-new Server instance #2 using the same persistent quota store file
    const srv2 = await startTestServer(commonOpts);
    const reqAfterRestart = await fetch(`${srv2.baseUrl}/api/ocr`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-VISCANER-Install-Id': 'install-persist-01',
      },
      body: JSON.stringify({ imageBase64: 'AAA3', mimeType: 'image/jpeg', pageNumber: 3 }),
    });

    expect(reqAfterRestart.status).toBe(429);
    const body = (await reqAfterRestart.json()) as { code?: string };
    expect(body.code).toBe('INSTALL_DAILY_QUOTA_EXCEEDED');
  });

  it('verifies valid Google Play Integrity token, rejects invalid/mismatched tokens, and blocks replay attacks across restarts', async () => {
    const quotaStorePath = createTempQuotaPath();
    const expectedPkg = 'com.viciramadhan.viscaner';

    const makeServer = (policy: 'strict' | 'optional') =>
      startTestServer({
        quotaStorePath,
        rateLimit: { windowMs: 60_000, maxGeneral: 100, maxOcr: 100, duplicateBurstWindowMs: 0 },
        quotaLimits: {
          dailyPerInstall: 50,
          dailyPerIp: 50,
          dailyUnverifiedIp: 50,
          dailyGlobal: 100,
        },
        playIntegrity: {
          policy,
          expectedPackageName: expectedPkg,
          decoderFn: async (token: string) => {
            if (token === 'BAD_TOKEN') {
              throw new Error('Malformed token');
            }
            const decoded = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
            return { tokenPayloadExternal: decoded };
          },
        },
        testAiHandlers: { ocr: stubOcrHandler },
      });

    const srvStrict = await makeServer('strict');

    const payloadBody = { imageBase64: 'VALID_IMG_DATA', mimeType: 'image/jpeg', pageNumber: 1 };
    const installId = 'install-play-001';
    const nonce = 'nonce-unique-1234567890';
    const requestHash = computeCanonicalRequestHash({
      method: 'POST',
      path: '/api/ocr',
      installId,
      bodyDigest: computeBodyDigest(payloadBody),
      nonce,
    });

    // 1. Missing token in strict mode -> 403
    const missingToken = await fetch(`${srvStrict.baseUrl}/api/ocr`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-VISCANER-Install-Id': installId,
      },
      body: JSON.stringify(payloadBody),
    });
    expect(missingToken.status).toBe(403);
    expect(((await missingToken.json()) as { code?: string }).code).toBe('PLAY_INTEGRITY_REQUIRED');

    // 2. Invalid token -> 403
    const badTokenRes = await fetch(`${srvStrict.baseUrl}/api/ocr`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-VISCANER-Install-Id': installId,
        'X-VISCANER-Nonce': nonce,
        'X-VISCANER-Integrity-Token': 'BAD_TOKEN',
      },
      body: JSON.stringify(payloadBody),
    });
    expect(badTokenRes.status).toBe(403);

    // 3. Wrong package name -> 403
    const wrongPkgToken = Buffer.from(
      JSON.stringify({
        requestDetails: {
          requestPackageName: 'com.fake.clone',
          timestampMillis: String(Date.now()),
          requestHash,
        },
        appIntegrity: { appRecognitionVerdict: 'PLAY_RECOGNIZED', packageName: 'com.fake.clone' },
        deviceIntegrity: { deviceRecognitionVerdict: ['MEETS_DEVICE_INTEGRITY'] },
      })
    ).toString('base64url');

    const wrongPkgRes = await fetch(`${srvStrict.baseUrl}/api/ocr`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-VISCANER-Install-Id': installId,
        'X-VISCANER-Nonce': nonce,
        'X-VISCANER-Integrity-Token': wrongPkgToken,
      },
      body: JSON.stringify(payloadBody),
    });
    expect(wrongPkgRes.status).toBe(403);
    expect(((await wrongPkgRes.json()) as { code?: string }).code).toBe(
      'PLAY_INTEGRITY_PACKAGE_MISMATCH'
    );

    // 4. Valid Play Integrity token -> 200 OK
    const validToken = Buffer.from(
      JSON.stringify({
        requestDetails: {
          requestPackageName: expectedPkg,
          timestampMillis: String(Date.now()),
          requestHash,
        },
        appIntegrity: { appRecognitionVerdict: 'PLAY_RECOGNIZED', packageName: expectedPkg },
        deviceIntegrity: { deviceRecognitionVerdict: ['MEETS_DEVICE_INTEGRITY'] },
      })
    ).toString('base64url');

    const validRes = await fetch(`${srvStrict.baseUrl}/api/ocr`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-VISCANER-Install-Id': installId,
        'X-VISCANER-Nonce': nonce,
        'X-VISCANER-Integrity-Token': validToken,
      },
      body: JSON.stringify(payloadBody),
    });
    expect(validRes.status).toBe(200);

    // 5. Replaying the exact same valid token/nonce MUST be rejected (403)
    const replayRes = await fetch(`${srvStrict.baseUrl}/api/ocr`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-VISCANER-Install-Id': installId,
        'X-VISCANER-Nonce': nonce,
        'X-VISCANER-Integrity-Token': validToken,
      },
      body: JSON.stringify(payloadBody),
    });
    expect(replayRes.status).toBe(403);
    expect(((await replayRes.json()) as { code?: string }).code).toBe(
      'PLAY_INTEGRITY_REPLAY_DETECTED'
    );

    // 6. Restart server in optional fallback mode: replay is STILL rejected, while missing token is allowed for sideload/web
    await srvStrict.close();
    const srvOptional = await makeServer('optional');

    const replayAfterRestart = await fetch(`${srvOptional.baseUrl}/api/ocr`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-VISCANER-Install-Id': installId,
        'X-VISCANER-Nonce': nonce,
        'X-VISCANER-Integrity-Token': validToken,
      },
      body: JSON.stringify(payloadBody),
    });
    expect(replayAfterRestart.status).toBe(403);
    expect(((await replayAfterRestart.json()) as { code?: string }).code).toBe(
      'PLAY_INTEGRITY_REPLAY_DETECTED'
    );

    const sideloadAllowed = await fetch(`${srvOptional.baseUrl}/api/ocr`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-VISCANER-Install-Id': 'install-sideload-01',
      },
      body: JSON.stringify(payloadBody),
    });
    expect(sideloadAllowed.status).toBe(200);
  });

  it('WP-01 Gate: prevents X-Forwarded-For spoofing, isolates unverified installs, returns 400/504 cleanly, and writes quota atomically without orphan temp files', async () => {
    const quotaStorePath = createTempQuotaPath();
    const { baseUrl } = await startTestServer({
      quotaStorePath,
      rateLimit: { windowMs: 60_000, maxGeneral: 50, maxOcr: 2, duplicateBurstWindowMs: 0 },
      quotaLimits: {
        dailyPerInstall: 10,
        dailyPerIp: 10,
        dailyUnverifiedIp: 10,
        dailyGlobal: 100,
      },
      testAiHandlers: { ocr: stubOcrHandler },
    });

    // 1. Spoofing leftmost X-Forwarded-For IPs behind a 1-hop reverse proxy must NOT bypass per-IP rate limit
    const spoofedReq = (fakeIp: string, n: number) =>
      fetch(`${baseUrl}/api/ocr`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': `${fakeIp}, 198.51.100.99`,
          'X-VISCANER-Install-Id': `install-spoof-${n}0000`,
        },
        body: JSON.stringify({ imageBase64: `IMG_${n}`, mimeType: 'image/jpeg', pageNumber: n }),
      });

    expect((await spoofedReq('203.0.113.10', 1)).status).toBe(200);
    expect((await spoofedReq('198.51.100.20', 2)).status).toBe(200);
    const spoofedThird = await spoofedReq('192.0.2.30', 3);
    expect(spoofedThird.status).toBe(429);

    // 2. Malformed JSON returns structured HTTP 400 INVALID_JSON
    const badJson = await fetch(`${baseUrl}/api/ocr`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"broken": ',
    });
    expect(badJson.status).toBe(400);
    expect(((await badJson.json()) as { code?: string }).code).toBe('INVALID_JSON');

    // 3. Slow upstream AI handler returns HTTP 504 GATEWAY_TIMEOUT cleanly
    const timeoutQuotaPath = createTempQuotaPath();
    const srvTimeout = await startTestServer({
      quotaStorePath: timeoutQuotaPath,
      requestTimeoutMs: 80,
      testAiHandlers: {
        ocr: async () => {
          await new Promise((r) => setTimeout(r, 200));
          return stubOcrHandler();
        },
      },
    });
    const timeoutRes = await fetch(`${srvTimeout.baseUrl}/api/ocr`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-VISCANER-Install-Id': 'install-timeout-01',
      },
      body: JSON.stringify({ imageBase64: 'SLOW', mimeType: 'image/jpeg', pageNumber: 1 }),
    });
    expect(timeoutRes.status).toBe(504);
    expect(((await timeoutRes.json()) as { code?: string }).code).toBe('GATEWAY_TIMEOUT');

    // 4. Atomic quota writes under rapid same-ms calls leave zero orphan .tmp files and isolate unverified installs
    const atomicPath = createTempQuotaPath();
    const store = new PersistentQuotaStore(atomicPath, {
      dailyPerInstall: 2,
      dailyPerIp: 20,
      dailyUnverifiedIp: 20,
      dailyGlobal: 100,
    });
    const fixedNow = Date.now();
    // Unverified client spoofing a verified installId cannot consume the verified installId's quota!
    expect(
      store.consumeQuota({
        installId: 'victim-install-001',
        ipKey: 'attacker-ip',
        endpoint: '/api/ocr',
        integrityVerified: false,
        nowMs: fixedNow,
      }).allowed
    ).toBe(true);
    expect(
      store.consumeQuota({
        installId: 'victim-install-001',
        ipKey: 'attacker-ip',
        endpoint: '/api/ocr',
        integrityVerified: false,
        nowMs: fixedNow,
      }).allowed
    ).toBe(true);

    // Verified victim still has full 2/2 daily quota intact
    const victim1 = store.consumeQuota({
      installId: 'victim-install-001',
      ipKey: 'victim-ip',
      endpoint: '/api/ocr',
      integrityVerified: true,
      nowMs: fixedNow,
    });
    expect(victim1.allowed).toBe(true);
    expect(victim1.remaining.install).toBe(1);

    const dirFiles = fs.readdirSync(path.dirname(atomicPath));
    expect(dirFiles.filter((f) => f.endsWith('.tmp'))).toHaveLength(0);
  });
});

describe('WP-01.1, WP-01.3, WP-01.4, WP-01.5, WP-01.6: Android Modernization & Cleanliness', () => {
  const root = process.cwd();

  it('WP-01.1: removes all temporary AI Studio assets and adds .gitignore protection', () => {
    expect(fs.existsSync(path.join(root, 'public/assets/aistudio'))).toBe(false);
    expect(
      fs.existsSync(path.join(root, 'android/app/src/main/assets/public/assets/aistudio'))
    ).toBe(false);

    const gitignore = fs.readFileSync(path.join(root, '.gitignore'), 'utf8');
    expect(gitignore).toContain('.aistudio/');
    expect(gitignore).toContain('public/assets/aistudio/');
    expect(gitignore).toContain('.viscaner-data/');
  });

  it('WP-01.3 & WP-01.4: upgrades to Android SDK 36, AGP 8.9.1, and migrates full package ID to com.viciramadhan.viscaner', () => {
    const varsGradle = fs.readFileSync(path.join(root, 'android/variables.gradle'), 'utf8');
    const rootGradle = fs.readFileSync(path.join(root, 'android/build.gradle'), 'utf8');
    const appGradle = fs.readFileSync(path.join(root, 'android/app/build.gradle'), 'utf8');
    const capConfig = fs.readFileSync(path.join(root, 'capacitor.config.ts'), 'utf8');
    const stringsXml = fs.readFileSync(
      path.join(root, 'android/app/src/main/res/values/strings.xml'),
      'utf8'
    );
    const workflow = fs.readFileSync(path.join(root, '.github/workflows/android-build.yml'), 'utf8');
    const mainActivity = fs.readFileSync(
      path.join(root, 'android/app/src/main/java/com/viciramadhan/viscaner/MainActivity.java'),
      'utf8'
    );

    // SDK 36 & AGP 8.9.1
    expect(varsGradle).toContain('compileSdkVersion = 36');
    expect(varsGradle).toContain('targetSdkVersion = 36');
    expect(rootGradle).toContain('com.android.tools.build:gradle:8.9.1');
    expect(workflow).toContain('platforms;android-36');
    expect(workflow).toContain('build-tools;36.0.0');

    // Package ID migration complete and old Java directory removed
    expect(capConfig).toContain("appId: 'com.viciramadhan.viscaner'");
    expect(appGradle).toContain('namespace "com.viciramadhan.viscaner"');
    expect(appGradle).toContain('applicationId "com.viciramadhan.viscaner"');
    expect(stringsXml).toContain('<string name="package_name">com.viciramadhan.viscaner</string>');
    expect(mainActivity).toContain('package com.viciramadhan.viscaner;');
    expect(mainActivity).toContain('registerPlugin(PhotoPickerPlugin.class);');
    expect(mainActivity).toContain('registerPlugin(PlayIntegrityPlugin.class);');
    expect(
      fs.existsSync(path.join(root, 'android/app/src/main/java/com/aidocumentscanner'))
    ).toBe(false);
    expect(
      fs.existsSync(path.join(root, 'android/app/src/test/java/com/aidocumentscanner'))
    ).toBe(false);
    expect(
      fs.existsSync(
        path.join(
          root,
          'android/app/src/test/java/com/viciramadhan/viscaner/camerax/DocumentEdgeDetectorTest.kt'
        )
      )
    ).toBe(true);
  });

  it('WP-01.5: implements native Android System Photo Picker and strips READ_MEDIA_IMAGES/READ_EXTERNAL_STORAGE via tools:node=remove', () => {
    const manifest = fs.readFileSync(
      path.join(root, 'android/app/src/main/AndroidManifest.xml'),
      'utf8'
    );
    const pickerKt = fs.readFileSync(
      path.join(
        root,
        'android/app/src/main/java/com/viciramadhan/viscaner/picker/PhotoPickerPlugin.kt'
      ),
      'utf8'
    );
    const bridgeTs = fs.readFileSync(path.join(root, 'src/services/nativeBridge.ts'), 'utf8');

    // Explicitly removed in merged manifest via tools:node="remove" (never granted)
    expect(manifest).toContain('xmlns:tools="http://schemas.android.com/tools"');
    expect(manifest).toMatch(/android\.permission\.READ_MEDIA_IMAGES"[\s\S]{0,80}tools:node="remove"/);
    expect(manifest).toMatch(
      /android\.permission\.READ_EXTERNAL_STORAGE"[\s\S]{0,80}tools:node="remove"/
    );
    expect(manifest).toContain('android.permission.CAMERA');
    expect(manifest).toContain('android.permission.INTERNET');

    expect(pickerKt).toContain('ActivityResultContracts.PickVisualMedia');
    expect(pickerKt).toContain('ActivityResultContracts.PickMultipleVisualMedia');
    expect(pickerKt).toContain('@CapacitorPlugin(name = "PhotoPicker")');
    expect(pickerKt).toContain('put("fileUri"');
    expect(pickerKt).not.toContain('Base64.encodeToString');
    expect(bridgeTs).toContain("registerPlugin<PhotoPickerPluginInterface>('PhotoPicker')");
    expect(bridgeTs).toContain('Capacitor.convertFileSrc');
  });

  it('WP-01.5 runtime: handles single/multi image selection and cancellation via PhotoPicker plugin', async () => {
    vi.resetModules();
    const pickImagesSpy = vi
      .fn()
      .mockResolvedValueOnce({
        status: 'ok',
        images: [{ dataUrl: 'data:image/jpeg;base64,/9j/AAA=' }],
      })
      .mockResolvedValueOnce({
        status: 'ok',
        images: [
          { dataUrl: 'data:image/jpeg;base64,/9j/111=' },
          { dataUrl: 'data:image/png;base64,iVBORw0=' },
        ],
      })
      .mockResolvedValueOnce({ status: 'cancelled', images: [] });

    vi.doMock('@capacitor/core', () => ({
      Capacitor: { isNativePlatform: () => true, getPlatform: () => 'android' },
      registerPlugin: (name: string) =>
        name === 'PhotoPicker' ? { pickImages: pickImagesSpy } : {},
    }));

    const { pickNativeAndroidGalleryImages } = await import('../services/nativeBridge');

    const single = await pickNativeAndroidGalleryImages(false);
    expect(single.status).toBe('ok');
    expect(single.dataUrls).toHaveLength(1);

    const multi = await pickNativeAndroidGalleryImages(true);
    expect(multi.status).toBe('ok');
    expect(multi.dataUrls).toHaveLength(2);

    const cancelled = await pickNativeAndroidGalleryImages(true);
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.dataUrls).toHaveLength(0);
  });

  it('WP-01.6: strictly gates ONNX readiness on real non-empty .onnx model file existence', () => {
    const missingModelCap: OnnxRestorationCapabilities = {
      supported: true,
      modelAvailable: false,
      modelSizeBytes: 0,
      modelAsset: 'models/nafnet_doc_int8.onnx',
      sessionLoaded: false,
      nnapiSupported: true,
      activeExecutionProvider: 'Unavailable',
      cpuCores: 8,
      sdkInt: 36,
    };
    expect(isOnDeviceOnnxModelReady(missingModelCap)).toBe(false);

    const emptyStubCap: OnnxRestorationCapabilities = {
      ...missingModelCap,
      modelAvailable: true,
      modelSizeBytes: 128, // below MIN_VALID_ONNX_MODEL_BYTES (1024)
    };
    expect(isOnDeviceOnnxModelReady(emptyStubCap)).toBe(false);

    const validModelCap: OnnxRestorationCapabilities = {
      ...missingModelCap,
      modelAvailable: true,
      modelSizeBytes: MIN_VALID_ONNX_MODEL_BYTES * 2048,
      activeExecutionProvider: 'NNAPI+CPU',
    };
    expect(isOnDeviceOnnxModelReady(validModelCap)).toBe(true);

    // Verify no fake/placeholder .onnx model exists in assets today and plugin enforces size check
    expect(
      fs.existsSync(path.join(root, 'android/app/src/main/assets/models/nafnet_doc_int8.onnx'))
    ).toBe(false);
    const onnxKt = fs.readFileSync(
      path.join(
        root,
        'android/app/src/main/java/com/viciramadhan/viscaner/restoration/OnnxDocumentRestorationPlugin.kt'
      ),
      'utf8'
    );
    expect(onnxKt).toContain('MIN_VALID_MODEL_BYTES = 1024L');
    expect(onnxKt).toContain('measureBundledModelBytes');
  });
});
