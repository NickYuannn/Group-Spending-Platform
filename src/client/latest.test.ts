import { expect, it } from 'vitest';
import { createLatestOnly } from './latest.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

it('discards an older group result after a newer selection completes', async () => {
  const run = createLatestOnly();
  const first = deferred<string>();
  const second = deferred<string>();
  const oldResult = run(() => first.promise);
  const newResult = run(() => second.promise);
  second.resolve('new group');
  expect(await newResult).toBe('new group');
  first.resolve('old group');
  expect(await oldResult).toBeUndefined();
});

it('ignores a stale failure without hiding the current failure', async () => {
  const run = createLatestOnly();
  const first = deferred<string>();
  const second = deferred<string>();
  const oldResult = run(() => first.promise);
  const newResult = run(() => second.promise);
  first.reject(new Error('old failure'));
  await expect(oldResult).resolves.toBeUndefined();
  second.reject(new Error('current failure'));
  await expect(newResult).rejects.toThrow('current failure');
});
