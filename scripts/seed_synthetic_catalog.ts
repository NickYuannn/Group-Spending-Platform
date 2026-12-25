import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertSyntheticSeedAllowed, writeSyntheticCatalog } from '../src/server/syntheticCatalog.js';

function targetFromArguments(args: string[]) {
  const index = args.indexOf('--target');
  return index >= 0 ? args[index + 1] : undefined;
}

export async function main(args = process.argv.slice(2)) {
  const target = targetFromArguments(args);
  assertSyntheticSeedAllowed(target);
  if (args.length !== 2 || args[0] !== '--target') throw new Error('Usage: npm run catalog:seed -- --target development|test');
  const output = resolve(dirname(fileURLToPath(import.meta.url)), '../public/catalog/synthetic');
  const result = await writeSyntheticCatalog(output);
  process.stdout.write(`Wrote ${result.productCount} synthetic products, ${result.offerCount} demo offers, and ${result.imageCount} local SVG placeholders to ${result.directory}. No database was modified.\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    process.stderr.write(`${error instanceof Error ? error.message : 'Synthetic catalog seed failed.'}\n`);
    process.exitCode = 1;
  });
}
