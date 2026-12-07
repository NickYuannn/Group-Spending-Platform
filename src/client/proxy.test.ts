import { afterEach, expect, it } from 'vitest';
import { resolveConfig } from 'vite';

const originalPort = process.env.PORT;
afterEach(() => {
  if (originalPort === undefined) delete process.env.PORT;
  else process.env.PORT = originalPort;
});

it('proxies API requests to the configured API port', async () => {
  process.env.PORT = '3456';
  const config = await resolveConfig({}, 'serve');
  expect(config.server.proxy?.['/api']).toBe('http://127.0.0.1:3456');
});
