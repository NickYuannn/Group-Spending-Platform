import { cp, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { defineConfig, loadEnv, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import 'dotenv/config';
import { serverEnvSchema } from './src/shared/env.js';

function copyProductionPublicAssets(): Plugin {
  let publicDir: string;
  let outDir: string;
  return {
    name: 'production-public-assets',
    apply: 'build',
    configResolved(config) {
      publicDir = config.publicDir;
      outDir = resolve(config.root, config.build.outDir);
    },
    async writeBundle() {
      if (!publicDir) return;
      const entries = await readdir(publicDir);
      await Promise.all(entries.filter(name => name !== 'catalog').map(name =>
        cp(resolve(publicDir, name), resolve(outDir, name), { recursive: true })));
    },
  };
}

export default defineConfig(({ mode }) => {
  const { HOST, PORT } = serverEnvSchema.parse(process.env);
  const host = HOST === '0.0.0.0' ? '127.0.0.1' : HOST === '::' ? '[::1]' : HOST.includes(':') ? `[${HOST}]` : HOST;
  const demo = loadEnv(mode, process.cwd()).VITE_ENABLE_DISCOVERY === 'true';
  return {
    plugins: [react(), tailwindcss(), ...(demo ? [] : [copyProductionPublicAssets()])],
    build: { copyPublicDir: demo },
    server: {
      proxy: {
        '/api': {
          target: `http://${host}:${PORT}`,
          configure(proxy) {
            proxy.on('proxyReq', (forwarded, incoming) => {
              const address = incoming.socket.remoteAddress;
              if (address) forwarded.setHeader('x-forwarded-for', address);
              else forwarded.removeHeader('x-forwarded-for');
              for (const header of ['forwarded', 'x-forwarded-host', 'x-forwarded-port', 'x-forwarded-proto']) {
                forwarded.removeHeader(header);
              }
            });
          },
        },
      },
    },
  };
});
