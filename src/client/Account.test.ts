import { describe, expect, it } from 'vitest';
import { avatarTint } from './Account.js';

describe('avatarTint', () => {
  it('is deterministic for the same id', () => {
    expect(avatarTint('user-alice')).toBe(avatarTint('user-alice'));
  });

  it('always returns one of the defined warm pastel tints', () => {
    const allowed = new Set(['#f4e3c7', '#e7dcf0', '#d9e7dd', '#f1d9d9', '#dbe3ef', '#efe4cf']);
    for (const id of ['', 'a', 'user-alice', 'user-bob', 'user-carol', '🙂', '0123456789', crypto.randomUUID()]) {
      expect(allowed.has(avatarTint(id))).toBe(true);
    }
  });

  it('spreads representative ids across more than one tint', () => {
    const ids = Array.from({ length: 40 }, (_, index) => `user-${index}`);
    const distinct = new Set(ids.map(avatarTint));
    expect(distinct.size).toBeGreaterThan(1);
  });
});
