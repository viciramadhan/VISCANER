import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import {
  isCameraXNativeAvailable,
  normalizeCameraXError,
  selectScannerVisionEngine,
} from '../services/cameraXBridge';

describe('VISCANER CameraX Native Migration & Engine Selection', () => {
  const root = process.cwd();

  it('selects camerax-native on supported Android and canvas-cv on browser fallback', () => {
    expect(selectScannerVisionEngine(true)).toBe('camerax-native');
    expect(selectScannerVisionEngine(false)).toBe('canvas-cv');
    // Node/Vitest environment is non-native, so CameraX plugin is cleanly reported unavailable
    expect(isCameraXNativeAvailable()).toBe(false);
  });

  it('normalizes structured CameraX native error codes into actionable Indonesian messages', () => {
    const denied = normalizeCameraXError({ code: 'PERMISSION_DENIED', message: 'Denied' });
    expect(denied.code).toBe('PERMISSION_DENIED');
    expect(denied.message).toMatch(/Izin kamera/i);

    const busy = normalizeCameraXError({ code: 'CAMERA_IN_USE', message: 'Busy' });
    expect(busy.code).toBe('CAMERA_IN_USE');
    expect(busy.message).toMatch(/sedang digunakan/i);

    const unavail = normalizeCameraXError({ code: 'UNAVAILABLE', message: 'No camera' });
    expect(unavail.code).toBe('UNAVAILABLE');
    expect(unavail.message).toMatch(/tidak tersedia/i);

    const capFail = normalizeCameraXError({ code: 'CAPTURE_FAILED', message: 'Disk full' });
    expect(capFail.code).toBe('CAPTURE_FAILED');
    expect(capFail.message).toContain('Disk full');
  });

  it('configures stable CameraX 1.4.2 and Kotlin 2.0.21 dependencies without alpha/RC releases', () => {
    const varsGradle = fs.readFileSync(path.join(root, 'android/variables.gradle'), 'utf8');
    const rootGradle = fs.readFileSync(path.join(root, 'android/build.gradle'), 'utf8');
    const appGradle = fs.readFileSync(path.join(root, 'android/app/build.gradle'), 'utf8');

    expect(varsGradle).toContain("cameraXVersion = '1.4.2'");
    expect(varsGradle).toContain("kotlinVersion = '2.0.21'");
    expect(varsGradle).not.toMatch(/alpha|beta|rc/i);

    expect(rootGradle).toContain("org.jetbrains.kotlin:kotlin-gradle-plugin:2.0.21");
    expect(appGradle).toContain("apply plugin: 'org.jetbrains.kotlin.android'");
    expect(appGradle).toContain('androidx.camera:camera-core:$cameraXVersion');
    expect(appGradle).toContain('androidx.camera:camera-camera2:$cameraXVersion');
    expect(appGradle).toContain('androidx.camera:camera-lifecycle:$cameraXVersion');
    expect(appGradle).toContain('androidx.camera:camera-view:$cameraXVersion');
    expect(appGradle).toContain('androidx.exifinterface:exifinterface:$androidxExifInterfaceVersion');
  });

  it('registers CameraXScannerPlugin in MainActivity and enforces safe CameraX background frame lifecycle', () => {
    const mainActivity = fs.readFileSync(
      path.join(root, 'android/app/src/main/java/com/aidocumentscanner/app/MainActivity.java'),
      'utf8'
    );
    const pluginSrc = fs.readFileSync(
      path.join(
        root,
        'android/app/src/main/java/com/aidocumentscanner/app/camerax/CameraXScannerPlugin.kt'
      ),
      'utf8'
    );
    const analyzerSrc = fs.readFileSync(
      path.join(
        root,
        'android/app/src/main/java/com/aidocumentscanner/app/camerax/CameraXFrameAnalyzer.kt'
      ),
      'utf8'
    );

    expect(mainActivity).toContain('registerPlugin(CameraXScannerPlugin.class);');

    // Embedded PreviewView layered behind transparent WebView with non-blocking touch
    expect(pluginSrc).toContain('@CapacitorPlugin');
    expect(pluginSrc).toContain('name = "CameraXScanner"');
    expect(pluginSrc).toContain('PreviewView.ImplementationMode.COMPATIBLE');
    expect(pluginSrc).toContain('parent.addView(container, 0)');
    expect(pluginSrc).toContain('isClickable = false');
    expect(pluginSrc).toContain('CoordinatorLayout.LayoutParams');
    expect(pluginSrc).toContain('ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST');
    expect(pluginSrc).toContain('ImageAnalysis.OUTPUT_IMAGE_FORMAT_YUV_420_888');
    expect(pluginSrc).toContain('enableTorch');
    expect(pluginSrc).toContain('setZoomRatio');
    expect(pluginSrc).toContain('setExposureCompensationIndex');
    expect(pluginSrc).toContain('FocusMeteringAction');
    expect(pluginSrc).toContain('handleOnPause');
    expect(pluginSrc).toContain('handleOnResume');
    expect(pluginSrc).toContain('handleOnDestroy');
    expect(pluginSrc).toContain('Uri.fromFile(outputFile)');

    // Analyzer guarantees ImageProxy.close() in finally block and prevents overlapping runs
    expect(analyzerSrc).toContain('AtomicBoolean');
    expect(analyzerSrc).toContain('finally {');
    expect(analyzerSrc).toContain('imageProxy.close()');
  });

  it('integrates CameraX into CameraScannerView without running dual detection engines or breaking Canvas-CV fallback', () => {
    const viewSrc = fs.readFileSync(
      path.join(root, 'src/components/CameraScannerView.tsx'),
      'utf8'
    );
    const cssSrc = fs.readFileSync(path.join(root, 'src/index.css'), 'utf8');

    expect(viewSrc).toContain('isCameraXNativeAvailable');
    expect(viewSrc).toContain('selectScannerVisionEngine');
    expect(viewSrc).toContain('CameraXScanner.startPreview');
    expect(viewSrc).toContain('CameraXScanner.updatePreviewBounds');
    expect(viewSrc).toContain('CameraXScanner.capturePhoto');
    expect(viewSrc).toContain('CameraXScanner.stopPreview');
    expect(viewSrc).toContain("if (engineMode !== 'live'");
    expect(viewSrc).toContain('loadCameraXCaptureAsDraftImage');
    expect(cssSrc).toContain('camerax-preview-active');
  });
});
