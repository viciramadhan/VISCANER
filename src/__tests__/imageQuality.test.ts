import { describe, expect, it } from 'vitest';
import { evaluateImageQualityMetrics } from '../services/cameraService';

describe('Image Quality Control Engine', () => {
  it('returns Good status with zero warnings for a crisp, well-lit high-res document', () => {
    const report = evaluateImageQualityMetrics({
      width: 1920,
      height: 1080,
      laplacianVariance: 145,
      meanLuminance: 175,
      quadrantSpread: 18,
      noiseEstimate: 8,
    });
    expect(report.overallStatus).toBe('Good');
    expect(report.warnings).toHaveLength(0);
    expect(report.isBlurry).toBe(false);
    expect(report.isLowResolution).toBe(false);
    expect(report.isUnderexposed).toBe(false);
    expect(report.isOverexposed).toBe(false);
    expect(report.hasUnevenLighting).toBe(false);
  });

  it('detects blurry, underexposed, low-resolution, uneven lighting, and noisy images', () => {
    const report = evaluateImageQualityMetrics({
      width: 400,
      height: 300,
      laplacianVariance: 22,
      meanLuminance: 50,
      quadrantSpread: 68,
      noiseEstimate: 30,
    });
    expect(report.overallStatus).toBe('Needs Attention');
    expect(report.isLowResolution).toBe(true);
    expect(report.isBlurry).toBe(true);
    expect(report.isUnderexposed).toBe(true);
    expect(report.hasUnevenLighting).toBe(true);
    expect(report.hasExcessiveNoise).toBe(true);
    expect(report.warnings.length).toBeGreaterThanOrEqual(4);
  });

  it('detects overexposed images accurately', () => {
    const report = evaluateImageQualityMetrics({
      width: 1600,
      height: 1200,
      laplacianVariance: 110,
      meanLuminance: 246,
      quadrantSpread: 10,
      noiseEstimate: 5,
    });
    expect(report.isOverexposed).toBe(true);
    expect(report.overallStatus).toBe('Fair');
    expect(report.warnings).toHaveLength(1);
  });
});
