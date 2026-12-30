import { describe, expect, it } from 'vitest';
import { buildSplitSlices } from './SplitChart.js';

describe('split pie chart math', () => {
  it('computes exact proportional angles and percentages summing to a full circle', () => {
    const slices = buildSplitSlices(10000, [
      { userId: 'a', label: 'Alice', amountCents: 3000 },
      { userId: 'b', label: 'Bob', amountCents: 1500 },
      { userId: 'c', label: 'Carol', amountCents: 3000 },
      { userId: 'd', label: 'Dana', amountCents: 2500 },
    ]);
    expect(slices).toHaveLength(4);
    expect(slices.map(s => s.percentLabel)).toEqual(['30.0%', '15.0%', '30.0%', '25.0%']);
    const totalSweep = slices.reduce((sum, s) => sum + (s.endAngle - s.startAngle), 0);
    expect(totalSweep).toBeCloseTo(Math.PI * 2, 10);
  });

  it('handles a single positive slice (including alongside zero-cent participants)', () => {
    const slices = buildSplitSlices(5000, [
      { userId: 'a', label: 'Alice', amountCents: 5000 },
      { userId: 'b', label: 'Bob', amountCents: 0 },
    ]);
    expect(slices.map(s => s.percentLabel)).toEqual(['100.0%', '0.0%']);
    expect(slices.filter(s => s.amountCents > 0)).toHaveLength(1);
    expect(slices[0].endAngle - slices[0].startAngle).toBeCloseTo(Math.PI * 2, 10);
  });

  it('returns empty slices for zero or invalid totals', () => {
    expect(buildSplitSlices(0, [{ userId: 'a', label: 'Alice', amountCents: 0 }])).toEqual([]);
    expect(buildSplitSlices(-10, [{ userId: 'a', label: 'Alice', amountCents: 0 }])).toEqual([]);
  });

  it('appends an unallocated slice when remaining cents are positive', () => {
    const slices = buildSplitSlices(10000, [
      { userId: 'a', label: 'Alice', amountCents: 5000 },
      { userId: 'b', label: 'Bob', amountCents: 2000 },
    ], 3000);
    expect(slices).toHaveLength(3);
    expect(slices[2]).toMatchObject({ label: 'Unallocated', amountCents: 3000, percentLabel: '30.0%', status: 'unallocated', isUnallocated: true });
    const totalSweep = slices.reduce((sum, s) => sum + (s.endAngle - s.startAngle), 0);
    expect(totalSweep).toBeCloseTo(Math.PI * 2, 10);
  });

  it('scales SVG angles within one circle when overallocated while keeping percentages vs total', () => {
    const slices = buildSplitSlices(20000, [
      { userId: 'a', label: 'Alice', amountCents: 11000 },
      { userId: 'b', label: 'Bob', amountCents: 10000 },
    ], -1000);
    expect(slices).toHaveLength(2);
    expect(slices.map(s => s.percentLabel)).toEqual(['55.0%', '50.0%']);
    const totalSweep = slices.reduce((sum, s) => sum + (s.endAngle - s.startAngle), 0);
    expect(totalSweep).toBeCloseTo(Math.PI * 2, 10);
  });
});
