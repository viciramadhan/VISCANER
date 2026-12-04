import { describe, expect, it } from 'vitest';
import {
  computeHomography,
  deriveGuidanceStatus,
  orderCorners,
  polygonArea,
  validateQuadCorners,
} from '../services/visionService';

describe('Document Vision Engine', () => {
  it('orders 4 unordered points into topLeft, topRight, bottomRight, bottomLeft', () => {
    const ordered = orderCorners([
      { x: 0.9, y: 0.85 },
      { x: 0.1, y: 0.15 },
      { x: 0.12, y: 0.88 },
      { x: 0.88, y: 0.12 },
    ]);
    expect(ordered.topLeft).toEqual({ x: 0.1, y: 0.15 });
    expect(ordered.topRight).toEqual({ x: 0.88, y: 0.12 });
    expect(ordered.bottomRight).toEqual({ x: 0.9, y: 0.85 });
    expect(ordered.bottomLeft).toEqual({ x: 0.12, y: 0.88 });
  });

  it('computes normalized polygon area accurately', () => {
    const area = polygonArea([
      { x: 0.1, y: 0.1 },
      { x: 0.9, y: 0.1 },
      { x: 0.9, y: 0.6 },
      { x: 0.1, y: 0.6 },
    ]);
    expect(area).toBeCloseTo(0.4, 5);
  });

  it('validates convex quad and rejects bowtie / tiny / out-of-bounds quads', () => {
    const valid = validateQuadCorners({
      topLeft: { x: 0.1, y: 0.1 },
      topRight: { x: 0.9, y: 0.12 },
      bottomRight: { x: 0.88, y: 0.9 },
      bottomLeft: { x: 0.12, y: 0.88 },
    });
    expect(valid.valid).toBe(true);

    // Self-intersecting bowtie quad
    const bowtie = validateQuadCorners({
      topLeft: { x: 0.1, y: 0.1 },
      topRight: { x: 0.9, y: 0.9 },
      bottomRight: { x: 0.9, y: 0.1 },
      bottomLeft: { x: 0.1, y: 0.9 },
    });
    expect(bowtie.valid).toBe(false);

    // Tiny degenerate quad
    const tiny = validateQuadCorners({
      topLeft: { x: 0.45, y: 0.45 },
      topRight: { x: 0.5, y: 0.45 },
      bottomRight: { x: 0.5, y: 0.5 },
      bottomLeft: { x: 0.45, y: 0.5 },
    });
    expect(tiny.valid).toBe(false);

    // Out-of-bounds corner
    const oob = validateQuadCorners({
      topLeft: { x: -0.1, y: 0.1 },
      topRight: { x: 0.9, y: 0.1 },
      bottomRight: { x: 0.9, y: 0.9 },
      bottomLeft: { x: 0.1, y: 0.9 },
    });
    expect(oob.valid).toBe(false);
  });

  it('derives all camera guidance statuses based on luminance, area, and blur', () => {
    expect(
      deriveGuidanceStatus({
        detected: true,
        areaRatio: 0.5,
        meanLuminance: 35,
        blurScore: 90,
      }).guidance
    ).toBe('IMPROVE LIGHTING');

    expect(
      deriveGuidanceStatus({
        detected: false,
        areaRatio: 0,
        meanLuminance: 140,
        blurScore: 100,
      }).guidance
    ).toBe('SEARCHING');

    expect(
      deriveGuidanceStatus({
        detected: true,
        areaRatio: 0.14,
        meanLuminance: 140,
        blurScore: 100,
      }).guidance
    ).toBe('MOVE CLOSER');

    expect(
      deriveGuidanceStatus({
        detected: true,
        areaRatio: 0.92,
        meanLuminance: 140,
        blurScore: 100,
      }).guidance
    ).toBe('MOVE AWAY');

    expect(
      deriveGuidanceStatus({
        detected: true,
        areaRatio: 0.5,
        meanLuminance: 140,
        blurScore: 20,
      }).guidance
    ).toBe('HOLD STEADY');

    expect(
      deriveGuidanceStatus({
        detected: true,
        areaRatio: 0.52,
        meanLuminance: 150,
        blurScore: 95,
      }).guidance
    ).toBe('DOCUMENT DETECTED');
  });

  it('solves 3x3 homography mapping destination rectangle corners back to source quad', () => {
    const src: [number, number][] = [
      [100, 120],
      [900, 100],
      [940, 1300],
      [80, 1280],
    ];
    const dst: [number, number][] = [
      [0, 0],
      [800, 0],
      [800, 1180],
      [0, 1180],
    ];
    const H = computeHomography(src, dst);
    expect(H).toHaveLength(9);

    for (let i = 0; i < 4; i++) {
      const [x, y] = dst[i];
      const denom = H[6] * x + H[7] * y + H[8];
      const u = (H[0] * x + H[1] * y + H[2]) / denom;
      const v = (H[3] * x + H[4] * y + H[5]) / denom;
      expect(u).toBeCloseTo(src[i][0], 3);
      expect(v).toBeCloseTo(src[i][1], 3);
    }
  });
});
