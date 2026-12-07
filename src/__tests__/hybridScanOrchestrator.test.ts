import { readFileSync } from 'fs';
import { resolve } from 'path';
import { describe, expect, it } from 'vitest';
import {
  analyzeDocumentPixels,
  applyAdaptiveRestorationPipeline,
  computeCharacterErrorRate,
  evaluateRestoredCandidatePixels,
  recoverDocumentBlur,
  suppressSpecularGlare,
} from '../services/documentScanEngine';
import {
  buildAdaptiveProcessingPlan,
  orchestrateHybridScanOnPixels,
} from '../services/hybridScanOrchestrator';
import {
  getSelectedRestorationArchitecture,
  RESTORATION_MODEL_BENCHMARKS,
} from '../services/restorationBenchmark';

function createCleanPrintedDocument(w = 160, h = 160): Uint8ClampedArray {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      // Crisp white paper with sharp horizontal dark text-like bars and small character strokes
      const isTextRow = y >= 16 && y < h - 16 && y % 12 >= 2 && y % 12 <= 5;
      const isCharStroke = isTextRow && x >= 14 && x < w - 14 && x % 7 !== 0 && x % 7 !== 6;
      const v = isCharStroke ? 22 : 244;
      data[idx] = v;
      data[idx + 1] = v;
      data[idx + 2] = v;
      data[idx + 3] = 255;
    }
  }
  return data;
}

function createShadowedAndDegradedDocument(w = 160, h = 160): Uint8ClampedArray {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      // Strong diagonal hand shadow across bottom-left half + uneven lighting
      const shadowFactor = x < w * 0.55 && y > h * 0.35 ? 0.45 : 0.92;
      const isTextRow = y >= 18 && y < h - 18 && y % 12 >= 2 && y % 12 <= 5;
      const isCharStroke = isTextRow && x >= 14 && x < w - 14 && x % 6 !== 0;
      const basePaper = 212 * shadowFactor;
      const baseInk = 86 * shadowFactor;
      const noise = (((x * 37 + y * 17) % 13) - 6) * 1.4;
      const v = Math.max(0, Math.min(255, Math.round((isCharStroke ? baseInk : basePaper) + noise)));
      data[idx] = v;
      data[idx + 1] = v;
      data[idx + 2] = v;
      data[idx + 3] = 255;
    }
  }
  return data;
}

function createBlurredDocument(w = 160, h = 160): Uint8ClampedArray {
  const src = createCleanPrintedDocument(w, h);
  // Apply 3 passes of 3x3 box blur to simulate out-of-focus camera capture
  let cur = new Uint8ClampedArray(src);
  for (let pass = 0; pass < 3; pass++) {
    const next = new Uint8ClampedArray(cur);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        let sum = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            sum += cur[((y + dy) * w + (x + dx)) * 4];
          }
        }
        const v = Math.round(sum / 9);
        const idx = (y * w + x) * 4;
        next[idx] = v;
        next[idx + 1] = v;
        next[idx + 2] = v;
      }
    }
    cur = next;
  }
  // Lower contrast slightly to mimic real defocused capture
  for (let i = 0; i < cur.length; i += 4) {
    const v = Math.round(110 + (cur[i] - 128) * 0.55);
    cur[i] = v;
    cur[i + 1] = v;
    cur[i + 2] = v;
  }
  return cur;
}

function createGlareDocument(w = 160, h = 160): Uint8ClampedArray {
  const data = new Uint8ClampedArray(w * h * 4);
  const cx = w * 0.25;
  const cy = h * 0.25;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      const dist = Math.hypot(x - cx, y - cy);
      const isText = y % 12 >= 3 && y % 12 <= 5 && x % 7 > 1;
      let v = isText ? 48 : 196;
      if (dist < 38) {
        // Specular flash hotspot clipped to 252
        const glareMix = Math.max(0, 1 - dist / 38);
        v = Math.round(v + (254 - v) * Math.min(1, glareMix * 1.45));
      }
      data[idx] = v;
      data[idx + 1] = v;
      data[idx + 2] = v;
      data[idx + 3] = 255;
    }
  }
  return data;
}

function createStampedSignedDocument(w = 160, h = 160): Uint8ClampedArray {
  const data = createCleanPrintedDocument(w, h);
  // Add a red official stamp block and blue ink signature stroke
  for (let y = 100; y < 134; y++) {
    for (let x = 95; x < 135; x++) {
      const idx = (y * w + x) * 4;
      const onRing = Math.abs(Math.hypot(x - 115, y - 117) - 13) <= 2.2;
      if (onRing) {
        data[idx] = 205;
        data[idx + 1] = 28;
        data[idx + 2] = 36;
      }
    }
  }
  for (let x = 26; x < 78; x++) {
    const y = Math.round(118 + Math.sin(x * 0.25) * 6);
    for (let dy = -1; dy <= 1; dy++) {
      const idx = ((y + dy) * w + x) * 4;
      data[idx] = 24;
      data[idx + 1] = 74;
      data[idx + 2] = 198;
    }
  }
  return data;
}

function createFadedThermalReceipt(w = 110, h = 240): Uint8ClampedArray {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      const isRow = y >= 14 && y < h - 14 && y % 11 >= 2 && y % 11 <= 4;
      const isDigit = isRow && x >= 10 && x < w - 10 && x % 5 !== 0;
      const v = isDigit ? 132 : 210;
      data[idx] = v;
      data[idx + 1] = v;
      data[idx + 2] = v;
      data[idx + 3] = 255;
    }
  }
  return data;
}

describe('WP-AI-01: Adaptive Degradation Analysis & Selective AI Gating', () => {
  it('recognizes a clean sharp document and SKIPS unnecessary AI restoration', async () => {
    const clean = createCleanPrintedDocument(160, 160);
    const metrics = analyzeDocumentPixels(clean, 160, 160);

    expect(metrics.blurSeverity).toBe('none');
    expect(metrics.shadowLevel).toBe('none');
    expect(metrics.needsAiRestoration).toBe(false);

    let aiCalled = false;
    const result = await orchestrateHybridScanOnPixels(clean, 160, 160, {
      preset: 'ai_auto',
      allowAi: true,
      aiExecutor: async () => {
        aiCalled = true;
        return { providerLabel: 'MockAI', recipe: {} };
      },
    });

    expect(result.plan.shouldInvokeAi).toBe(false);
    expect(aiCalled).toBe(false);
    expect(result.usedAiRestoration).toBe(false);
    expect(result.candidates.some((c) => c.id === 'ai_restored')).toBe(false);
  });

  it('detects heavy shadow + uneven lighting and measurably improves uniformity via adaptive pipeline', () => {
    const shadowed = createShadowedAndDegradedDocument(160, 160);
    const before = analyzeDocumentPixels(shadowed, 160, 160);

    expect(before.shadowSeverity).toBeGreaterThanOrEqual(38);
    expect(before.unevenLightingScore).toBeGreaterThanOrEqual(35);

    const plan = buildAdaptiveProcessingPlan(before, 'shadow_recovery');
    const restored = new Uint8ClampedArray(shadowed);
    applyAdaptiveRestorationPipeline(restored, 160, 160, plan.cvParams);

    const after = analyzeDocumentPixels(restored, 160, 160);
    expect(after.shadowSeverity).toBeLessThan(before.shadowSeverity);
    expect(after.textRegionContrast).toBeGreaterThan(before.textRegionContrast);
  });

  it('detects severe blur, invokes AI when justified, and improves sharpness with recoverDocumentBlur', () => {
    const blurred = createBlurredDocument(160, 160);
    const before = analyzeDocumentPixels(blurred, 160, 160);

    expect(before.blurSeverity === 'moderate' || before.blurSeverity === 'severe').toBe(true);
    expect(before.needsAiRestoration).toBe(true);

    const sharpened = new Uint8ClampedArray(blurred);
    recoverDocumentBlur(sharpened, 160, 160, 2, 55);
    const after = analyzeDocumentPixels(sharpened, 160, 160);

    expect(after.blurScore).toBeGreaterThan(before.blurScore * 1.15);
  });

  it('detects specular glare hotspots and reduces hotspot intensity cleanly', () => {
    const glared = createGlareDocument(160, 160);
    const before = analyzeDocumentPixels(glared, 160, 160);

    expect(before.glareRatio).toBeGreaterThan(0.03);

    const suppressed = new Uint8ClampedArray(glared);
    suppressSpecularGlare(suppressed, 160, 160, 0.85);
    // Center of glare spot (40, 40) should be measurably compressed below clipped 254
    const centerIdx = (40 * 160 + 40) * 4;
    expect(suppressed[centerIdx]).toBeLessThan(glared[centerIdx] - 8);
  });

  it('classifies stamped/signed documents and strictly preserves red stamp & blue signature chroma', () => {
    const stamped = createStampedSignedDocument(160, 160);
    const metrics = analyzeDocumentPixels(stamped, 160, 160);

    expect(metrics.documentClass === 'stamped_signed' || metrics.documentClass === 'colored_document').toBe(
      true
    );

    const plan = buildAdaptiveProcessingPlan(metrics, 'ai_auto');
    expect(plan.cvParams.preserveColorStamps).toBe(true);
    expect(plan.selectedMode).toBe('magic');

    const restored = new Uint8ClampedArray(stamped);
    applyAdaptiveRestorationPipeline(restored, 160, 160, plan.cvParams);

    // Check red stamp pixel keeps high R - G chroma
    const stampIdx = (104 * 160 + 115) * 4;
    expect(restored[stampIdx] - restored[stampIdx + 1]).toBeGreaterThan(80);
    // Check blue signature pixel keeps high B - R chroma
    const sigY = Math.round(118 + Math.sin(40 * 0.25) * 6);
    const sigIdx = (sigY * 160 + 40) * 4;
    expect(restored[sigIdx + 2] - restored[sigIdx]).toBeGreaterThan(70);
  });

  it('classifies narrow faded thermal receipts and boosts faded text contrast with low-sigma thin-stroke protection', () => {
    const receipt = createFadedThermalReceipt(110, 240);
    const before = analyzeDocumentPixels(receipt, 110, 240);

    expect(before.documentClass).toBe('receipt');
    expect(before.needsAiRestoration).toBe(true);

    const plan = buildAdaptiveProcessingPlan(before, 'ai_auto');
    expect(plan.cvParams.denoiseRangeSigma).toBeLessThanOrEqual(15);

    const restored = new Uint8ClampedArray(receipt);
    applyAdaptiveRestorationPipeline(restored, 110, 240, plan.cvParams);
    const after = analyzeDocumentPixels(restored, 110, 240);

    expect(after.textRegionContrast).toBeGreaterThan(before.textRegionContrast + 60);
  });
});

describe('WP-AI-01: Candidate Comparator, Safety Gate & Offline Resilience', () => {
  it('REJECTS corrupted/blanked AI candidates and selects valid Fast CV instead', async () => {
    const degraded = createBlurredDocument(160, 160);
    const blankWhite = new Uint8ClampedArray(degraded.length).fill(255);

    const evalBlank = evaluateRestoredCandidatePixels(degraded, blankWhite, 160, 160, {
      id: 'ai_restored',
      label: 'Corrupted Blank AI',
      elapsedMs: 120,
      estimatedMemoryMB: 4,
    });
    expect(evalBlank.valid).toBe(false);
    expect(evalBlank.rejectionReason).toBeTruthy();

    const result = await orchestrateHybridScanOnPixels(degraded, 160, 160, {
      preset: 'ai_auto',
      allowAi: true,
      aiExecutor: async () => ({
        pixels: blankWhite,
        providerLabel: 'CorruptedTestModel',
      }),
    });

    const aiCand = result.candidates.find((c) => c.id === 'ai_restored');
    expect(aiCand?.valid).toBe(false);
    expect(result.selectedCandidateId).not.toBe('ai_restored');
  });

  it('falls back seamlessly to Fast CV when AI backend throws/is offline', async () => {
    const degraded = createShadowedAndDegradedDocument(160, 160);
    const result = await orchestrateHybridScanOnPixels(degraded, 160, 160, {
      preset: 'smart_restoration',
      allowAi: true,
      aiExecutor: async () => {
        throw new Error('Network offline');
      },
    });

    expect(result.selectedCandidateId).toBe('fast_cv');
    expect(result.usedAiRestoration).toBe(false);
    expect(result.aiProviderLabel.toLowerCase()).toContain('fallback');
  });

  it('computes exact OCR Character Error Rate (CER) as a secondary quality signal', () => {
    expect(computeCharacterErrorRate('TOTAL Rp 145.500', 'TOTAL Rp 145.500')).toBe(0);
    expect(computeCharacterErrorRate('1234567890', '1234567899')).toBeCloseTo(0.1, 3);
    expect(computeCharacterErrorRate('INVOICE', '')).toBe(1);
  });
});

describe('WP-AI-01: Model Benchmark Registry, Native Android ONNX & Server Contract', () => {
  it('benchmarks DocRes, DocTr, NAFNet, Restormer, and lightweight/hybrid models completely', () => {
    const ids = RESTORATION_MODEL_BENCHMARKS.map((m) => m.id);
    expect(ids).toContain('docres');
    expect(ids).toContain('doctr');
    expect(ids).toContain('nafnet-width16-doc');
    expect(ids).toContain('nafnet-width32');
    expect(ids).toContain('restormer');
    expect(ids).toContain('hybrid-cv-gemini-guided');

    const arch = getSelectedRestorationArchitecture();
    expect(arch.onDevicePrimaryModel.id).toBe('nafnet-width16-doc');
    expect(arch.onDevicePrimaryModel.commercialRedistributionOk).toBe(true);
    expect(arch.activeHybridEngine.id).toBe('hybrid-cv-gemini-guided');
  });

  it('registers OnnxDocumentRestorationPlugin in Android project with ORT Mobile dependency without breaking CameraX', () => {
    const mainAct = readFileSync(
      resolve(process.cwd(), 'android/app/src/main/java/com/aidocumentscanner/app/MainActivity.java'),
      'utf8'
    );
    const buildGradle = readFileSync(resolve(process.cwd(), 'android/app/build.gradle'), 'utf8');
    const pluginKt = readFileSync(
      resolve(
        process.cwd(),
        'android/app/src/main/java/com/aidocumentscanner/app/restoration/OnnxDocumentRestorationPlugin.kt'
      ),
      'utf8'
    );

    expect(mainAct).toContain('registerPlugin(CameraXScannerPlugin.class)');
    expect(mainAct).toContain('registerPlugin(OnnxDocumentRestorationPlugin.class)');
    expect(buildGradle).toContain('com.microsoft.onnxruntime:onnxruntime-android');
    expect(pluginKt).toContain('addNnapi()');
    expect(pluginKt).toContain('runTiledInference');
    expect(pluginKt).toContain('cancelRestoration');
    expect(pluginKt).toContain('releaseSession');
  });

  it('exposes /api/ai/restore on server.ts with strict validation and keeps GEMINI_API_KEY out of frontend', () => {
    const serverSrc = readFileSync(resolve(process.cwd(), 'server.ts'), 'utf8');
    const orchestratorSrc = readFileSync(
      resolve(process.cwd(), 'src/services/hybridScanOrchestrator.ts'),
      'utf8'
    );

    expect(serverSrc).toContain("app.post('/api/ai/restore'");
    expect(serverSrc).toContain('ALLOWED_MIME_TYPES');
    expect(serverSrc).toContain('MAX_BASE64_LENGTH');
    expect(serverSrc).toContain('RESTORATION_MODEL_URL');
    expect(orchestratorSrc).not.toContain('GEMINI_API_KEY');
    expect(orchestratorSrc).not.toContain('RESTORATION_MODEL_URL');
  });
});
