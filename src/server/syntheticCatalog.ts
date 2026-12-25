import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { catalogSchema, type Catalog, type CatalogEntry, type CatalogProduct } from '../shared/discovery.js';

const OBSERVED_AT = '2026-12-01T12:00:00.000Z';
const SOURCE_NAME = 'Synthetic demo catalog (fictional offers; not real retailer inventory)';

const CATEGORIES = [
  { id: 'electronics', label: 'Electronics', brands: ['Luma Circuit', 'Northline Tech', 'Copper Finch', 'Bright Current', 'Orbit Field', 'Morrow Labs'], kinds: ['headphones', 'desk speaker', 'tablet stand', 'monitor light', 'portable charger'], styles: ['compact', 'wireless', 'studio', 'travel', 'quiet', 'adaptive', 'folding', 'rechargeable', 'slim', 'everyday'], low: 1800, high: 32000 },
  { id: 'kitchen-appliances', label: 'Kitchen appliances', brands: ['Hearthwell', 'Mallow Kitchen', 'Juniper Table', 'Cedar & Coil', 'Good Measure', 'Kindred Cook'], kinds: ['air fryer', 'blender', 'coffee maker', 'electric kettle', 'countertop oven'], styles: ['compact', 'family size', 'programmable', 'stainless', 'quiet', 'one-touch', 'glass', 'multi-speed', 'small-space', 'daily use'], low: 2200, high: 28000 },
  { id: 'furniture', label: 'Furniture', brands: ['Fieldnote Living', 'Elm & Loom', 'Stillroom', 'Common Form', 'Lowell House', 'Soft Corner'], kinds: ['desk', 'bookcase', 'side table', 'task chair', 'storage bench'], styles: ['modular', 'compact', 'open-shelf', 'standing-height', 'wide-seat', 'nesting', 'wall-saving', 'adjustable', 'two-tier', 'everyday'], low: 2900, high: 90000 },
  { id: 'household-essentials', label: 'Household essentials', brands: ['Plain Day', 'Tidy Harbor', 'Morrow Home', 'Clear Brook', 'Everroom', 'Good Fold'], kinds: ['laundry hamper', 'storage tote', 'floor lamp', 'air purifier', 'cleaning set'], styles: ['stackable', 'quiet', 'reusable', 'soft-sided', 'compact', 'adjustable', 'washable', 'low-profile', 'refillable', 'everyday'], low: 700, high: 18000 },
  { id: 'gaming', label: 'Gaming', brands: ['Pixel Harbor', 'Arcwell', 'Lantern Quest', 'Playfield Works', 'Cloud Key', 'Sidecar Studio'], kinds: ['controller', 'headset', 'desk mat', 'capture light', 'charging dock'], styles: ['wireless', 'low-latency', 'ergonomic', 'portable', 'quiet-key', 'multi-device', 'folding', 'soft-touch', 'compact', 'everyday'], low: 1900, high: 72000 },
  { id: 'outdoor-equipment', label: 'Outdoor equipment', brands: ['Pine & Path', 'Far Field', 'Camp Common', 'Trail Quiet', 'Open Sky Supply', 'Mossline'], kinds: ['camp lantern', 'day pack', 'sleeping pad', 'cook set', 'folding chair'], styles: ['lightweight', 'weather-ready', 'packable', 'insulated', 'rechargeable', 'two-person', 'compact', 'quick-dry', 'adjustable', 'everyday'], low: 1500, high: 82000 },
] as const;

const RETAILERS = [
  { id: 'northstar', name: 'Northstar Market' },
  { id: 'juniper', name: 'Juniper Supply' },
  { id: 'fieldnote', name: 'Fieldnote Goods' },
  { id: 'hearth', name: 'Hearth & Hike' },
  { id: 'pixel', name: 'Pixel Harbor Shop' },
  { id: 'common', name: 'Common Room Store' },
] as const;

function hash(value: string) {
  let result = 2166136261;
  for (const char of value) result = Math.imul(result ^ char.charCodeAt(0), 16777619) >>> 0;
  return result >>> 0;
}

function between(seed: string, low: number, high: number) {
  return low + (hash(seed) % (high - low + 1));
}

function escapeXml(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
}

function imageSvg(product: CatalogProduct, categoryIndex: number, productIndex: number) {
  const hues = [
    ['#ede7f1', '#725176'], ['#f2e8df', '#a16845'], ['#e8eee8', '#557261'],
    ['#e7ecf1', '#536d8a'], ['#f2e8eb', '#96556e'], ['#e9ece3', '#72784d'],
  ];
  const colorIndex = (categoryIndex + productIndex) % hues.length;
  const [background, accent] = hues[colorIndex]!;
  const title = escapeXml(product.brand + ' ' + product.id);
  const category = escapeXml(product.category.replaceAll('-', ' '));
  const shape = colorIndex % 6 === 0
    ? '<rect x="113" y="68" width="94" height="88" rx="14"/><circle cx="160" cy="112" r="21" fill="none" stroke="white" stroke-width="7"/>'
    : colorIndex % 6 === 1
      ? '<path d="M105 93h110l-14 61h-82z"/><path d="M126 84v-15m68 15V69" stroke="white" stroke-width="8" stroke-linecap="round"/>'
      : colorIndex % 6 === 2
        ? '<rect x="95" y="79" width="130" height="72" rx="12"/><path d="M112 163h12m72 0h12" stroke="white" stroke-width="8" stroke-linecap="round"/>'
        : colorIndex % 6 === 3
          ? '<path d="M115 66h90v23l12 12v58h-114v-58l12-12z"/><path d="M137 113h46" stroke="white" stroke-width="8" stroke-linecap="round"/>'
          : colorIndex % 6 === 4
            ? '<path d="M105 109c0-18 17-31 38-31h34c21 0 38 13 38 31v14c0 10-9 18-19 18h-12l-14-13h-20l-14 13h-12c-10 0-19-8-19-18z"/><circle cx="133" cy="108" r="5" fill="white"/><circle cx="187" cy="108" r="5" fill="white"/>'
            : '<path d="m160 58 65 94h-130z"/><path d="m160 94 28 58h-56z" fill="white" opacity=".85"/>';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 240" role="img" aria-labelledby="title desc"><title id="title">${title}</title><desc id="desc">Original synthetic placeholder illustration for ${category}</desc><rect width="320" height="240" rx="18" fill="${background}"/><g fill="${accent}">${shape}</g><text x="160" y="194" text-anchor="middle" fill="${accent}" font-family="Arial,sans-serif" font-size="12" letter-spacing="1.2">SYNTHETIC DEMO</text></svg>\n`;
}

function specifications(category: string, index: number): Record<string, string> {
  const size = ['small-space', 'standard', 'wide', 'compact'][index % 4];
  switch (category) {
    case 'electronics': return { Connectivity: ['Bluetooth 5.3', 'USB-C', 'Wi-Fi 6'][index % 3]!, Finish: ['Graphite', 'Warm white', 'Slate'][index % 3]!, Warranty: '1 year (demo specification)' };
    case 'kitchen-appliances': return { Capacity: `${[1.2, 1.8, 2.4, 3.1][index % 4]} qt`, Power: `${700 + (index % 5) * 100} W`, Finish: ['Matte black', 'Brushed steel', 'Cream'][index % 3]! };
    case 'furniture': return { Width: `${24 + (index % 7) * 4} in`, Material: ['Bamboo composite', 'Powder-coated steel', 'Recycled fabric'][index % 3]!, Assembly: 'Tool-assisted (demo specification)' };
    case 'household-essentials': return { Size: size, Material: ['Recycled PET', 'Powder-coated steel', 'Cotton blend'][index % 3]!, Care: 'Wipe clean (demo specification)' };
    case 'gaming': return { Connection: ['2.4 GHz wireless', 'USB-C', 'Bluetooth'][index % 3]!, Compatibility: ['PC and console', 'PC and tablet', 'Multi-device'][index % 3]!, Finish: ['Midnight', 'Cloud', 'Arcade'][index % 3]! };
    default: return { PackedWeight: `${1 + (index % 8) * 0.25} lb`, Material: ['Ripstop nylon', 'Recycled aluminum', 'Insulated fabric'][index % 3]!, WeatherRating: 'Everyday outdoor use (demo specification)' };
  }
}

export function assertSyntheticSeedAllowed(target: string | undefined, nodeEnv = process.env.NODE_ENV) {
  if (nodeEnv === 'production') throw new Error('Synthetic catalog generation is disabled in production.');
  if (target !== 'development' && target !== 'test') throw new Error('Pass --target development or --target test to authorize local synthetic catalog generation.');
}

export function buildSyntheticCatalog() {
  const products: CatalogProduct[] = [];
  const offers: CatalogEntry[] = [];
  const images = new Map<string, string>();

  for (const category of CATEGORIES) {
    for (let index = 0; index < 50; index++) {
      const id = `synth-${category.id}-${String(index + 1).padStart(3, '0')}`;
      const brand = category.brands[index % category.brands.length]!;
      const style = category.styles[Math.floor(index / category.kinds.length)]!;
      const kind = category.kinds[index % category.kinds.length]!;
      const name = `${brand} ${style} ${kind}`;
      const product: CatalogProduct = {
        id,
        category: category.id,
        brand,
        description: `${name} for everyday ${category.label.toLowerCase()} use. Fictional product and illustrative specifications for local demonstrations only.`,
        specifications: specifications(category.id, index),
        imagePath: `/catalog/synthetic/products/${id}.svg`,
      };
      products.push(product);
      images.set(`products/${id}.svg`, imageSvg(product, CATEGORIES.indexOf(category), index));

      const listPriceCents = Math.round(between(`${id}:list`, category.low, category.high) / 100) * 100;
      const offerCount = 2 + (index % 3);
      for (let offerIndex = 0; offerIndex < offerCount; offerIndex++) {
        const retailer = RETAILERS[(index + offerIndex + CATEGORIES.indexOf(category)) % RETAILERS.length]!;
        const discountPercent = 5 + (hash(`${id}:${retailer.id}:discount`) % 24);
        const priceCents = Math.max(100, Math.round(listPriceCents * (100 - discountPercent) / 100));
        const offerId = `${id}-${retailer.id}`;
        const shippingUnknown = hash(`${offerId}:shipping`) % 5 === 0;
        const availabilityHash = hash(`${offerId}:availability`) % 10;
        offers.push({
          id: offerId,
          product,
          title: name,
          merchant: retailer.name,
          url: `https://${retailer.id}.example/products/${offerId}`,
          sourceUrl: `https://${retailer.id}.example/catalog/${category.id}`,
          observedAt: OBSERVED_AT,
          priceCents,
          listPriceCents,
          discountPercent,
          currency: 'USD',
          availability: availabilityHash < 7 ? 'in-stock' : availabilityHash < 9 ? 'limited' : 'backorder',
          shipping: shippingUnknown ? { status: 'unknown' } : { status: 'known', cents: hash(`${offerId}:shipping-cents`) % 1400 },
          tax: hash(`${offerId}:tax`) % 4 === 0 ? { status: 'unknown' } : { status: 'known', cents: Math.round(priceCents * 7.5 / 100) },
        });
      }
    }
  }

  const catalog: Catalog = catalogSchema.parse({
    sourceName: SOURCE_NAME,
    permission: { basis: 'owned', reference: 'Deterministically generated fictional products, offers, and original local SVG placeholders; no retailer feed or third-party imagery is used.' },
    offers,
  });
  return { catalog, products, images };
}

type SeedManifest = { format: 1; files: Record<string, string> };
const MANIFEST = '.synthetic-catalog-manifest.json';
const sha256 = (content: string) => createHash('sha256').update(content.replace(/\r\n/g, '\n')).digest('hex');
function isOwnedFileName(file: string) {
  return file === 'catalog.json' || /^products\/synth-[a-z0-9-]+\.svg$/.test(file);
}

export async function writeSyntheticCatalog(directory: string) {
  const output = resolve(directory);
  const { catalog, products, images } = buildSyntheticCatalog();
  const files = new Map<string, string>([
    ['catalog.json', `${JSON.stringify(catalog, null, 2)}\n`],
    ...images,
  ]);
  let previouslyOwned = new Set<string>();
  try {
    const manifest = JSON.parse(await readFile(join(output, MANIFEST), 'utf8')) as SeedManifest;
    if (manifest.format !== 1 || !manifest.files || Array.isArray(manifest.files) || typeof manifest.files !== 'object' || Object.entries(manifest.files).some(([file, digest]) => !isOwnedFileName(file) || typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest))) {
      throw new Error('Synthetic catalog manifest is invalid; refusing to write files.');
    }
    previouslyOwned = new Set(Object.keys(manifest.files));
    for (const [file, digest] of Object.entries(manifest.files)) {
      const content = await readFile(join(output, file), 'utf8').catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      });
      if (content === null || sha256(content) !== digest) throw new Error(`Refusing to replace modified or missing generated catalog file: ${file}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  for (const file of files.keys()) {
    if (!isOwnedFileName(file)) throw new Error('Synthetic catalog output path is invalid.');
    try { await access(join(output, file)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
    if (!previouslyOwned.has(file)) throw new Error(`Refusing to overwrite unowned catalog file: ${file}`);
  }

  await mkdir(output, { recursive: true });
  for (const [file, content] of files) {
    const path = join(output, file);
    await mkdir(resolve(path, '..'), { recursive: true });
    await writeFile(path, content, 'utf8');
  }
  const manifest: SeedManifest = { format: 1, files: Object.fromEntries([...files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([file, content]) => [file, sha256(content)])) };
  await writeFile(join(output, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return { productCount: products.length, offerCount: catalog.offers.length, imageCount: images.size, directory: output };
}
