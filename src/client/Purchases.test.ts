import { describe, expect, it } from 'vitest';
import { cents } from './Purchases.js';

describe('purchase amount entry', () => {
  it('converts decimal dollars to exact cents and permits an unknown optional total', () => {
    expect(cents('0.01')).toBe(1);
    expect(cents('10.5')).toBe(1050);
    expect(cents('21474836.47')).toBe(2147483647);
    expect(cents('', true)).toBeNull();
  });
  it('rejects invalid, negative, fractional-cent and oversized amounts', () => {
    for (const value of ['', '-1', '0.001', '1e2', '21474836.48']) expect(() => cents(value)).toThrow();
  });
});
