import { afterEach, expect, it, vi } from 'vitest';
import { restartToastTimer } from './toast.js';

afterEach(() => vi.useRealTimers());

it('restarts dismissal when the same toast is sent again', () => {
  vi.useFakeTimers();
  const dismiss = vi.fn();
  const timer = restartToastTimer(null, dismiss);

  vi.advanceTimersByTime(3000);
  restartToastTimer(timer, dismiss);
  vi.advanceTimersByTime(2000);
  expect(dismiss).not.toHaveBeenCalled();
  vi.advanceTimersByTime(2500);
  expect(dismiss).toHaveBeenCalledOnce();
});
