import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import 'dotenv/config';
import { serverEnvSchema } from './src/shared/env.js';

export default defineConfig(() => {
  const { HOST, PORT } = serverEnvSchema.parse(process.env);
  const host = HOST === '0.0.0.0' ? '127.0.0.1' : HOST === '::' ? '[::1]' : HOST.includes(':') ? `[${HOST}]` : HOST;
  return { plugins: [react(), tailwindcss()], server: { proxy: { '/api': `http://${host}:${PORT}` } } };
});
