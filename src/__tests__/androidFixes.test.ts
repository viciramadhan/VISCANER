import fs from 'fs';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  attachStreamToVideo,
  CameraTimeoutError,
  formatCameraErrorMessage,
  startCameraStream,
  stopCameraStream,
  withCameraTimeout,
} from '../services/cameraService';
import { DEFAULT_USER_PROFILE } from '../services/dbService';
import { validateQuadCorners } from '../services/visionService';
import { ANDROID_PACKAGE_ID, APP_VERSION, getTranslations } from '../utils/i18n';

const originalNavigator = globalThis.navigator;

function createMockStream(stopSpy = vi.fn()): MediaStream {
  const track = {
    stop: stopSpy,
    getCapabilities: () => ({}),
  };
  return {
    getTracks: () => [track],
    getVideoTracks: () => [track],
  } as unknown as MediaStream;
}

afterEach(() => {
  vi.restoreAllMocks();
  Object.defineProperty(globalThis, 'navigator', {
    value: originalNavigator,
    configurable: true,
    writable: true,
  });
});

describe('Android Camera Reliability & Timeout Protection', () => {
  it('rejects stalled promises with CameraTimeoutError and runs onLateResolve cleanup to prevent HAL lock', async () => {
    const stopSpy = vi.fn();
    let resolveLate!: (stream: MediaStream) => void;
    const stalledStreamPromise = new Promise<MediaStream>((resolve) => {
      resolveLate = resolve;
    });

    await expect(
      withCameraTimeout(stalledStreamPromise, 25, 'Kamera timeout test', (lateStream) => {
        stopCameraStream(lateStream);
      })
    ).rejects.toBeInstanceOf(CameraTimeoutError);

    // Simulate getUserMedia resolving late after timeout
    resolveLate(createMockStream(stopSpy));
    await Promise.resolve();
    await Promise.resolve();

    expect(stopSpy).toHaveBeenCalledTimes(1);
  });

  it('falls back through progressive camera constraints when high-res constraint fails', async () => {
    const mockStream = createMockStream();
    const getUserMedia = vi
      .fn()
      .mockRejectedValueOnce(new DOMException('Overconstrained', 'OverconstrainedError'))
      .mockResolvedValueOnce(mockStream);

    Object.defineProperty(globalThis, 'navigator', {
      value: {
        mediaDevices: {
          getUserMedia,
          enumerateDevices: vi.fn().mockResolvedValue([{ kind: 'videoinput' }, { kind: 'videoinput' }]),
        },
      },
      configurable: true,
      writable: true,
    });

    const result = await startCameraStream('environment', 'hd', 500);
    expect(result.stream).toBe(mockStream);
    expect(result.capabilities.hasMultipleCameras).toBe(true);
    expect(getUserMedia).toHaveBeenCalledTimes(2);
  });

  it('stops retrying immediately when user denies camera permission (NotAllowedError)', async () => {
    const getUserMedia = vi
      .fn()
      .mockRejectedValue(new DOMException('Permission denied', 'NotAllowedError'));

    Object.defineProperty(globalThis, 'navigator', {
      value: {
        mediaDevices: {
          getUserMedia,
          enumerateDevices: vi.fn().mockResolvedValue([]),
        },
      },
      configurable: true,
      writable: true,
    });

    await expect(startCameraStream('environment', 'hd', 500)).rejects.toThrow(/Permission denied/i);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
  });

  it('attaches MediaStream to video element and resolves on loadedmetadata + play()', async () => {
    const listeners = new Map<string, Array<() => void>>();
    const mockVideo = {
      srcObject: null as MediaStream | null,
      muted: false,
      playsInline: false,
      readyState: 0,
      videoWidth: 0,
      addEventListener: (event: string, cb: () => void) => {
        const list = listeners.get(event) ?? [];
        list.push(cb);
        listeners.set(event, list);
      },
      removeEventListener: (event: string, cb: () => void) => {
        const list = (listeners.get(event) ?? []).filter((fn) => fn !== cb);
        listeners.set(event, list);
      },
      play: vi.fn().mockResolvedValue(undefined),
    };

    const stream = createMockStream();
    const attachPromise = attachStreamToVideo(mockVideo as unknown as HTMLVideoElement, stream, 300);

    // Emit loadedmetadata shortly after attach
    setTimeout(() => {
      mockVideo.readyState = 2;
      mockVideo.videoWidth = 1280;
      (listeners.get('loadedmetadata') ?? []).forEach((fn) => fn());
    }, 10);

    await expect(attachPromise).resolves.toBeUndefined();
    expect(mockVideo.srcObject).toBe(stream);
    expect(mockVideo.muted).toBe(true);
    expect(mockVideo.playsInline).toBe(true);
    expect(mockVideo.play).toHaveBeenCalledTimes(1);
  });

  it('times out cleanly if video element never emits loadedmetadata/canplay', async () => {
    const mockVideo = {
      srcObject: null,
      muted: false,
      playsInline: false,
      readyState: 0,
      videoWidth: 0,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      play: vi.fn().mockResolvedValue(undefined),
    };

    await expect(
      attachStreamToVideo(mockVideo as unknown as HTMLVideoElement, createMockStream(), 25)
    ).rejects.toBeInstanceOf(CameraTimeoutError);
  });

  it('formats CameraTimeoutError with actionable fallback guidance', () => {
    const msg = formatCameraErrorMessage(new CameraTimeoutError('Timed out'));
    expect(msg).toMatch(/Kamera Native/i);
    expect(msg).toMatch(/Galeri/i);
  });
});

describe('VISCANER Language, Crop Validation & Complete Rebranding Verification', () => {
  it('supports Indonesian (default) and English translations cleanly', () => {
    expect(DEFAULT_USER_PROFILE.language).toBe('id');
    const id = getTranslations('id');
    const en = getTranslations('en');

    expect(id.nav.home).toBe('Beranda');
    expect(en.nav.home).toBe('Home');
    expect(id.nav.settings).toBe('Pengaturan');
    expect(en.nav.settings).toBe('Settings');
    expect(id.aboutTitle).toContain('VISCANER');
    expect(en.aboutTitle).toContain('VISCANER');
    expect(APP_VERSION).toBe('2.2.0');
    expect(ANDROID_PACKAGE_ID).toBe('com.viciramadhan.viscaner');
  });

  it('validates quadrilateral crop corners to reject collapsed or inverted polygons', () => {
    expect(
      validateQuadCorners({
        topLeft: { x: 0.1, y: 0.1 },
        topRight: { x: 0.9, y: 0.1 },
        bottomRight: { x: 0.9, y: 0.9 },
        bottomLeft: { x: 0.1, y: 0.9 },
      }).valid
    ).toBe(true);

    // Collapsed zero-area quad must be rejected
    expect(
      validateQuadCorners({
        topLeft: { x: 0.5, y: 0.5 },
        topRight: { x: 0.5, y: 0.5 },
        bottomRight: { x: 0.5, y: 0.5 },
        bottomLeft: { x: 0.5, y: 0.5 },
      }).valid
    ).toBe(false);
  });

  it('contains zero legacy "AI Document Scanner" visible branding in Android strings, Capacitor config, and UI source', () => {
    const root = process.cwd();
    const stringsXml = fs.readFileSync(
      path.join(root, 'android/app/src/main/res/values/strings.xml'),
      'utf8'
    );
    const capConfig = fs.readFileSync(path.join(root, 'capacitor.config.ts'), 'utf8');
    const indexHtml = fs.readFileSync(path.join(root, 'index.html'), 'utf8');

    expect(stringsXml).toContain('<string name="app_name">VISCANER</string>');
    expect(stringsXml).toContain('<string name="package_name">com.viciramadhan.viscaner</string>');
    expect(stringsXml).not.toMatch(/AI Document Scanner/i);

    expect(capConfig).toContain("appName: 'VISCANER'");
    expect(capConfig).toContain("appId: 'com.viciramadhan.viscaner'");
    expect(capConfig).toContain('captureInput: false');

    expect(indexHtml).toContain('<title>VISCANER');
    expect(indexHtml).not.toMatch(/AI Document Scanner/i);
  });
});
