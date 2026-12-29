import assert from 'node:assert/strict';
import { access, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'vite';

const root = await mkdtemp(join(tmpdir(), 'group-spending-build-'));
const defaultOutput = join(root, 'default');
const demoOutput = join(root, 'demo');

async function sizeOf(directory) {
  let bytes = 0;
  for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) bytes += (await stat(join(entry.parentPath, entry.name))).size;
  }
  return bytes;
}

try {
  process.env.VITE_ENABLE_DISCOVERY = 'false';
  await build({ logLevel: 'warn', build: { outDir: defaultOutput } });
  process.env.VITE_ENABLE_DISCOVERY = 'true';
  await build({ logLevel: 'warn', build: { outDir: demoOutput } });

  await Promise.all([access(join(defaultOutput, 'index.html')), access(join(demoOutput, 'index.html'))]);
  await assert.rejects(access(join(defaultOutput, 'catalog')), { code: 'ENOENT' });
  assert(!(await readdir(join(defaultOutput, 'assets'))).some(name => name.startsWith('CatalogBrowser-')));
  assert((await readdir(join(demoOutput, 'assets'))).some(name => name.startsWith('CatalogBrowser-')));
  await access(join(demoOutput, 'catalog', 'synthetic', 'catalog.json'));
  const demoImageDir = join(demoOutput, 'catalog', 'synthetic', 'products');
  assert.equal((await readdir(demoImageDir)).filter(name => name.endsWith('.svg')).length, 300);

  const [standard, demo, assets] = await Promise.all([
    sizeOf(defaultOutput), sizeOf(demoOutput), sizeOf(join(demoOutput, 'catalog')),
  ]);
  console.log(`Default web build: ${standard} bytes. Demo web build: ${demo} bytes. Difference: ${demo - standard} bytes (${assets} catalog assets).`);
} finally {
  await rm(root, { recursive: true, force: true });
}
