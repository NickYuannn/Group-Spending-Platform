import { afterEach, expect, it } from 'vitest';
import { createServer as createHttpServer } from 'node:http';
import { createServer, resolveConfig } from 'vite';

const originalPort = process.env.PORT;
afterEach(() => {
  if (originalPort === undefined) delete process.env.PORT;
  else process.env.PORT = originalPort;
});

it('proxies API requests to the configured API port', async () => {
  process.env.PORT = '3456';
  const config = await resolveConfig({}, 'serve');
  expect(config.server.proxy?.['/api']).toMatchObject({ target: 'http://127.0.0.1:3456' });
});

it('replaces caller-supplied forwarding information with the proxy client address', async () => {
  const upstream = createHttpServer((request, response) => {
    response.end(JSON.stringify({
      client: request.headers['x-forwarded-for'],
      host: request.headers['x-forwarded-host'],
      protocol: request.headers['x-forwarded-proto'],
    }));
  });
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
  try {
    const address = upstream.address();
    if (!address || typeof address === 'string') throw new Error('Expected a loopback listener');
    process.env.PORT = String(address.port);
    const vite = await createServer({ server: { host: '127.0.0.1', port: 0, watch: null } });
    try {
      await vite.listen();
      const url = vite.resolvedUrls?.local[0];
      if (!url) throw new Error('Expected a Vite loopback origin');
      const response = await fetch(new URL('/api/health', url), {
        headers: {
          'x-forwarded-for': '198.51.100.99',
          'x-forwarded-host': 'example.test',
          'x-forwarded-proto': 'https',
        },
      });
      expect(await response.json()).toEqual({ client: '127.0.0.1' });
    } finally {
      await vite.close();
    }
  } finally {
    await new Promise<void>((resolve, reject) => upstream.close(error => error ? reject(error) : resolve()));
  }
});
