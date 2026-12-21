import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const shareMock = vi.fn();
const viscanShareFilesMock = vi.fn();
const writeFileMock = vi.fn();
const getUriMock = vi.fn();
const readdirMock = vi.fn();
const deleteFileMock = vi.fn();
let viscanShareAvailable = false;

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => true,
    getPlatform: () => 'android',
    convertFileSrc: (p: string) => p,
    isPluginAvailable: (name: string) => name === 'ViscanShare' && viscanShareAvailable,
  },
  registerPlugin: (name: string) => {
    if (name === 'ViscanShare') {
      return {
        shareFiles: (...args: unknown[]) => viscanShareFilesMock(...args),
      };
    }
    return {};
  },
}));

vi.mock('@capacitor/share', () => ({
  Share: {
    share: (...args: unknown[]) => shareMock(...args),
  },
}));

vi.mock('@capacitor/filesystem', () => ({
  Directory: {
    Documents: 'DOCUMENTS',
    Cache: 'CACHE',
  },
  Filesystem: {
    writeFile: (...args: unknown[]) => writeFileMock(...args),
    getUri: (...args: unknown[]) => getUriMock(...args),
    readdir: (...args: unknown[]) => readdirMock(...args),
    deleteFile: (...args: unknown[]) => deleteFileMock(...args),
  },
}));

// Provide lightweight FileReader polyfill for Node test environment
class FakeFileReader {
  result: string | null = null;
  onloadend: (() => void) | null = null;
  onerror: (() => void) | null = null;

  readAsDataURL(blob: Blob) {
    void blob.arrayBuffer().then((buf) => {
      const b64 = Buffer.from(buf).toString('base64');
      this.result = `data:${blob.type || 'application/octet-stream'};base64,${b64}`;
      this.onloadend?.();
    });
  }
}

describe('Android Native Share Sheet — Cancel, Cache Cleanup & Multi-JPG MIME', () => {
  beforeEach(() => {
    viscanShareAvailable = false;
    shareMock.mockReset();
    viscanShareFilesMock.mockReset();
    writeFileMock.mockReset().mockResolvedValue({ uri: 'file:///cache/test.jpg' });
    getUriMock.mockReset().mockImplementation(({ path: p }: { path: string }) =>
      Promise.resolve({ uri: `file:///cache/${p}` })
    );
    readdirMock.mockReset().mockResolvedValue({ files: [] });
    deleteFileMock.mockReset().mockResolvedValue(undefined);
    (globalThis as unknown as { FileReader: typeof FakeFileReader }).FileReader = FakeFileReader;
  });

  it('swallows "Share canceled" cleanly in shareBlobViaNativeSheet and deletes the temp cache file immediately', async () => {
    shareMock.mockRejectedValueOnce(new Error('Share canceled'));
    const { shareBlobViaNativeSheet } = await import('../services/nativeBridge');

    const res = await shareBlobViaNativeSheet(
      new Blob(['hello'], { type: 'image/jpeg' }),
      'scan.jpg',
      'Scan',
      'Bagikan hasil scan'
    );

    expect(res).toBe('shared');
    expect(shareMock).toHaveBeenCalledTimes(1);
    expect(deleteFileMock).toHaveBeenCalledWith(
      expect.objectContaining({
        directory: 'CACHE',
        path: expect.stringMatching(/^share\/\d+_scan\.jpg$/),
      })
    );
  });

  it('swallows "Share canceled" cleanly in shareMultipleBlobsViaNativeSheet and deletes all temp batch files', async () => {
    shareMock.mockRejectedValueOnce(new Error('Share canceled'));
    const { shareMultipleBlobsViaNativeSheet } = await import('../services/nativeBridge');

    const res = await shareMultipleBlobsViaNativeSheet(
      [
        { blob: new Blob(['page-1'], { type: 'image/jpeg' }), fileName: 'page1.jpg' },
        { blob: new Blob(['page-2'], { type: 'image/jpeg' }), fileName: 'page2.jpg' },
      ],
      'Scan Multi',
      'Bagikan 2 halaman'
    );

    expect(res).toBe('shared');
    expect(shareMock).toHaveBeenCalledTimes(1);
    expect(deleteFileMock).toHaveBeenCalledTimes(2);
  });

  it('uses native ViscanShare with image/jpeg MIME type for multi-JPG Android shares (so WhatsApp opens them as photos, not documents)', async () => {
    viscanShareAvailable = true;
    viscanShareFilesMock.mockResolvedValueOnce({ status: 'shared' });
    const { shareMultipleBlobsViaNativeSheet, resolveCommonShareMimeType } = await import(
      '../services/nativeBridge'
    );

    expect(
      resolveCommonShareMimeType([
        { blob: new Blob(['a'], { type: 'image/jpeg' }), fileName: 'p1.jpg' },
        { blob: new Blob(['b'], { type: 'image/png' }), fileName: 'p2.png' },
      ])
    ).toBe('image/*');

    const res = await shareMultipleBlobsViaNativeSheet(
      [
        { blob: new Blob(['page-1'], { type: 'image/jpeg' }), fileName: 'page1.jpg' },
        { blob: new Blob(['page-2'], { type: 'image/jpeg' }), fileName: 'page2.jpg' },
      ],
      'Scan Multi',
      'Bagikan 2 halaman'
    );

    expect(res).toBe('shared');
    expect(viscanShareFilesMock).toHaveBeenCalledTimes(1);
    expect(viscanShareFilesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        mimeType: 'image/jpeg',
        files: expect.arrayContaining([
          expect.stringMatching(/page1\.jpg$/),
          expect.stringMatching(/page2\.jpg$/),
        ]),
      })
    );
    expect(shareMock).not.toHaveBeenCalled();

    // Verify native Kotlin plugin & MainActivity registration exist
    const root = process.cwd();
    const pluginKt = fs.readFileSync(
      path.join(
        root,
        'android/app/src/main/java/com/viciramadhan/viscaner/share/ViscanSharePlugin.kt'
      ),
      'utf8'
    );
    const mainActivity = fs.readFileSync(
      path.join(root, 'android/app/src/main/java/com/viciramadhan/viscaner/MainActivity.java'),
      'utf8'
    );
    expect(pluginKt).toContain('Intent.ACTION_SEND_MULTIPLE');
    expect(pluginKt).toContain('ClipData.newUri');
    expect(pluginKt).toContain('FLAG_GRANT_READ_URI_PERMISSION');
    expect(mainActivity).toContain('registerPlugin(ViscanSharePlugin.class)');
  });

  it('prunes expired temporary cache files while preserving fresh active share files', async () => {
    const now = Date.now();
    readdirMock.mockImplementation(({ path: dir }: { path: string }) => {
      if (dir === 'share') {
        return Promise.resolve({
          files: [
            { name: 'old_scan.jpg', type: 'file', mtime: now - 30 * 60 * 1000 },
            { name: 'recent_scan.jpg', type: 'file', mtime: now - 60 * 1000 },
          ],
        });
      }
      return Promise.resolve({ files: [] });
    });

    const { cleanupStaleNativeShareCache } = await import('../services/nativeBridge');
    const removed = await cleanupStaleNativeShareCache(15 * 60 * 1000);

    expect(removed).toBe(1);
    expect(deleteFileMock).toHaveBeenCalledTimes(1);
    expect(deleteFileMock).toHaveBeenCalledWith({
      path: 'share/old_scan.jpg',
      directory: 'CACHE',
    });
  });

  it('still propagates genuine native Share failures (non-cancel errors)', async () => {
    shareMock.mockRejectedValueOnce(new Error('FileProvider URI permission denied'));
    const { shareBlobViaNativeSheet } = await import('../services/nativeBridge');

    await expect(
      shareBlobViaNativeSheet(
        new Blob(['hello'], { type: 'image/jpeg' }),
        'scan.jpg',
        'Scan',
        'Bagikan hasil scan'
      )
    ).rejects.toThrow(/FileProvider URI permission denied/);
  });
});
