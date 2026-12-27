import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { isReceiptOcrText, receiptOcrSchema, type OcrAmountKey, type OcrReceipt } from '../shared/receiptOcr.js';

export type ReceiptOcrProvider = (image: Buffer) => Promise<unknown>;

type ReceiptTextLine = { text: string; uncertain: boolean };
const amountLabels = new Map<string, OcrAmountKey>([
  ['subtotal', 'subtotalCents'], ['sub total', 'subtotalCents'],
  ['discount', 'discountCents'], ['discounts', 'discountCents'], ['coupon', 'discountCents'],
  ['sales tax', 'taxCents'], ['tax', 'taxCents'],
  ['service fee', 'feeCents'], ['service charge', 'feeCents'], ['fees', 'feeCents'], ['fee', 'feeCents'],
  ['gratuity', 'tipCents'], ['tip', 'tipCents'], ['grand total', 'totalCents'], ['total', 'totalCents'],
]);
const moneyToken = /^(-?)(?:\$\s*)?((?:\d{1,3}(?:,\d{3})+|\d{1,10}))\.(\d{2})$/;
const finalPrice = /^(.*?)\s+(-?\$?\s*(?:\d{1,3}(?:,\d{3})+|\d{1,10})\.\d{2})$/;

const currencyCodes = new Set(Intl.supportedValuesOf('currency'));
// These plain words can also appear as receipt labels or menu items.
const ambiguousLeadingCodes = new Set(['ALL', 'BAM', 'COP', 'CUP', 'GEL', 'MAD', 'PEN', 'TOP', 'TRY']);

function declaresUnsupportedCurrency(text: string) {
  const declaration = /^currency(?:\s*[:=]\s*|\s+)(.+)$/iu.exec(text)?.[1];
  if (declaration && !/^(?:USD|U\.?S\.? dollars?|United States dollars?)$/iu.test(declaration.trim())) return true;
  if (/\p{Sc}/u.test(text.replaceAll('$', ''))) return true;
  for (const [, qualifier] of text.matchAll(/\b([A-Z]{1,3})\$/giu)) {
    if (qualifier.toUpperCase() !== 'US') return true;
  }
  // A currency marker can be printed in brackets between a label and its
  // amount. Unwrap marker-shaped tokens before inspecting their neighbors.
  const markers = text.replace(/\(\s*([A-Za-z]{3})\s*\)|\[\s*([A-Za-z]{3})\s*\]|\{\s*([A-Za-z]{3})\s*\}/gu,
    (_match, parens, brackets, braces) => ' ' + (parens ?? brackets ?? braces) + ' ');
  // Inspect currency markers independently of the supported USD amount format.
  for (const marker of markers.matchAll(/(?<!\p{L})[A-Za-z]{3}(?!\p{L})/gu)) {
    const code = marker[0].toUpperCase();
    if (code === 'USD' || !currencyCodes.has(code)) continue;
    const left = markers.slice(0, marker.index).trimEnd();
    const right = markers.slice(marker.index + marker[0].length).trimStart();
    const beforeAmount = /^[:=,]?\s*[(+\-\u2212]?\s*\$?\s*\p{Nd}/u.test(right);
    const afterAmount = /\p{Nd}\s*[):;,=]?\s*$/u.test(left);
    const currencyLabel = /\b(?:currency|(?:denominated|paid|billed|charged)\s+in|(?:amounts?|prices?|totals?)\s+(?:(?:are|is)\s+)?in)\s*[:=]?\s*$/iu.test(left);
    if (currencyLabel) return true;
    if (ambiguousLeadingCodes.has(code)) {
      // A bare word such as CUP also appears as a product or a unit.
      const explicitPrefix = /^(?:[:=])/u.test(right) || /\b(?:total|amount|price)\s*:?\s*$/iu.test(left);
      const pricedSuffix = /\p{Nd}[.,]\p{Nd}{2}\s*\)?$/u.test(left);
      const standaloneForeignFormat = !left && beforeAmount &&
        /^(?:[:=,]?\s*)?[(+\-\u2212]?\s*\p{Nd}[\p{Nd}.,\s]*\)?$/u.test(right) &&
        !moneyToken.test(right);
      if ((beforeAmount && explicitPrefix) || (afterAmount && pricedSuffix) || standaloneForeignFormat) return true;
    } else if ((!left && !right) || beforeAmount || afterAmount) {
      return true;
    }
  }
  return false;
}

function parseCents(value: string, isDiscount: boolean) {
  const matched = moneyToken.exec(value);
  if (!matched || (matched[1] && !isDiscount)) return null;
  const cents = Number(matched[2].replaceAll(',', '')) * 100 + Number(matched[3]);
  return cents <= 2_147_483_647 ? cents : null;
}

export function parseReceiptTsv(tsv: string): OcrReceipt {
  const [header, ...rows] = tsv.split(/\r?\n/u);
  if (header !== 'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext') {
    throw new Error('Invalid OCR format');
  }
  const lines = new Map<string, ReceiptTextLine>();
  for (const row of rows) {
    if (!row) continue;
    const cells = row.split('\t');
    if (cells.length !== 12) throw new Error('Invalid OCR row');
    if (cells[0] !== '5') continue;
    const text = cells[11].trim();
    if (!text) continue;
    const key = cells.slice(1, 5).join(':');
    const confidence = Number(cells[10]);
    if (!cells[10] || !Number.isFinite(confidence) || confidence < 0 || confidence > 100) throw new Error('Invalid OCR confidence');
    const previous = lines.get(key);
    lines.set(key, { text: previous ? `${previous.text} ${text}` : text, uncertain: (previous?.uncertain ?? false) || confidence < 75 });
  }
  const result: OcrReceipt = {
    merchant: null, purchasedOn: null, items: [], uncertainFields: [],
    subtotalCents: null, discountCents: null, taxCents: null, feeCents: null, tipCents: null, totalCents: null,
  };
  const seenAmounts = new Set<OcrAmountKey>();
  const uncertainFields = new Set<OcrReceipt['uncertainFields'][number]>();
  // Ignore foreign-currency receipts instead of treating an amount with a
  // different or ambiguous currency marker as USD.
  if ([...lines.values()].some(({ text }) => declaresUnsupportedCurrency(text))) {
    return { ...result, unsupportedCurrency: true };
  }
  for (const { text: unnormalized, uncertain } of lines.values()) {
    if (/^currency\b/iu.test(unnormalized) || /^USD$/iu.test(unnormalized)) continue;
    const text = unnormalized.replace(/\bUS\$/giu, '$$').replace(/\bUSD\s+(?=[+-]?\s*\$?\s*\d)/giu, '').replace(/\s+USD$/iu, '');
    if (!isReceiptOcrText(text)) continue;
    const date = text.match(/^(?:date\s*:?\s*)?(\d{4}-\d{2}-\d{2})(?:\s+\d{2}:\d{2}(?::\d{2})?)?$/iu);
    if (date) {
      if (receiptOcrSchema.shape.purchasedOn.safeParse(date[1]).success) {
        if (result.purchasedOn !== null && result.purchasedOn !== date[1]) uncertainFields.add('purchasedOn');
        else result.purchasedOn = date[1];
        if (uncertain) uncertainFields.add('purchasedOn');
      }
      continue;
    }
    const price = finalPrice.exec(text);
    const label = (price?.[1] ?? text).replace(/:\s*$/u, '').trim().toLowerCase();
    const amountKey = amountLabels.get(label);
    if (amountKey) {
      const amount = price ? parseCents(price[2].trim(), amountKey === 'discountCents') : null;
      if (seenAmounts.has(amountKey)) {
        result[amountKey] = null;
        uncertainFields.add(amountKey);
      } else {
        seenAmounts.add(amountKey);
        result[amountKey] = amount;
        if (uncertain || amount === null || (amountKey === 'discountCents' && !seenAmounts.has('subtotalCents'))) {
          uncertainFields.add(amountKey);
        }
      }
      continue;
    }
    if (seenAmounts.has('totalCents')) continue;
    const quantityMatch = /^(\d{1,5})\s*[x×]\s+(.+)$/iu.exec(price?.[1] ?? text);
    const isUnpricedLine = !price && !quantityMatch && result.merchant !== null &&
      !/^(?:thank(?:s|\s+you)?|you\s+saved|cash|change|balance|subtotal|discount|tax|fee|tip|total|order\s*(?:no\.?|number|#)|receipt\s*(?:no\.?|number|#))\b/iu.test(text);
    if (price || quantityMatch || isUnpricedLine) {
      const name = quantityMatch?.[2] ?? price?.[1] ?? text;
      const lineDiscount = /^(.*?)\s+discount\s+(-?\$?\s*(?:\d{1,3}(?:,\d{3})+|\d{1,10})\.\d{2})$/iu.exec(name);
      const unit = /^(.*?)\s+@\s*(-?\$?\s*(?:\d{1,3}(?:,\d{3})+|\d{1,10})\.\d{2})$/u.exec(lineDiscount?.[1] ?? name);
      const description = (unit?.[1] ?? lineDiscount?.[1] ?? name).trim();
      if (!receiptOcrSchema.shape.merchant.safeParse(description).success) continue;
      const quantity = quantityMatch ? Number(quantityMatch[1]) : null;
      result.items.push({
        description, quantity: quantity !== null && quantity >= 1 && quantity <= 10_000 ? quantity : null,
        unitCents: unit ? parseCents(unit[2].trim(), false) : null,
        lineCents: price ? parseCents(price[2].trim(), false) : null,
        discountCents: lineDiscount ? parseCents(lineDiscount[2].trim(), true) : null, uncertain: uncertain || isUnpricedLine,
      });
      if (result.items.length > 200) throw new Error('Too many receipt lines');
      continue;
    }
    if (result.merchant === null && !result.items.length && !seenAmounts.size && /\p{L}/u.test(text) &&
        receiptOcrSchema.shape.merchant.safeParse(text).success) {
      result.merchant = text;
      if (uncertain) uncertainFields.add('merchant');
    }
  }
  result.uncertainFields = [...uncertainFields];
  return result;
}

export function localReceiptOcr(executable: string | undefined): ReceiptOcrProvider | undefined {
  if (!executable || !isAbsolute(executable)) return undefined;
  return async (image) => {
    const tsv = await new Promise<string>((resolve, reject) => {
      const processEnv = { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TESSDATA_PREFIX: process.env.TESSDATA_PREFIX, OMP_THREAD_LIMIT: '1' };
      const child = execFile(executable, ['stdin', 'stdout', '-l', 'eng', '--psm', '6', 'tsv'], {
        env: processEnv, timeout: 12_000, maxBuffer: 256 * 1024, windowsHide: true,
      }, (failure, stdout) => {
        if (failure) reject(new Error('Local receipt OCR failed'));
        else resolve(stdout);
      });
      child.stdin?.on('error', () => { child.kill(); });
      child.stdin?.end(image);
    });
    return parseReceiptTsv(tsv);
  };
}
