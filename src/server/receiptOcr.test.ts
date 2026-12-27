import { expect, it } from 'vitest';
import { receiptOcrSchema, receiptOcrWarnings } from '../shared/receiptOcr.js';
import { localReceiptOcr, parseReceiptTsv } from './receiptOcr.js';

const headings = 'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext';
function fixture(lines: Array<string | [string, number]>) {
  const words = lines.flatMap((input, row) => {
    const [line, confidence] = typeof input === 'string' ? [input, 99] : input;
    return line.split(' ').map((word, index) => [5, 1, 1, 1, row + 1, index + 1, 0, 0, 20, 10, confidence, word].join('\t'));
  });
  return [headings, ...words].join('\n');
}

it('reads explicit amounts and warns about duplicate, uncertain, partial and inconsistent receipt lines', () => {
  const suggestions = parseReceiptTsv(fixture([
    'Corner Cafe', '2026-12-24', '2 x Tacos @ $4.50 $9.00', ['2 x Tacos @ $4.50 $9.00', 40],
    '1 x Coffee', 'Subtotal $18.00', 'Discount -$1.00', 'Sales Tax $1.70', 'Service Charge $0.80',
    'Tip $2.50', 'Total $20.00', 'CARD Visa 4111 1111 1111 1111', 'Customer Jane Example',
  ]));
  expect(receiptOcrSchema.parse(suggestions)).toMatchObject({
    merchant: 'Corner Cafe', purchasedOn: '2026-12-24', subtotalCents: 1800, discountCents: 100,
    taxCents: 170, feeCents: 80, tipCents: 250, totalCents: 2000,
    items: [
      { description: 'Tacos', quantity: 2, unitCents: 450, lineCents: 900, discountCents: null, uncertain: false },
      { description: 'Tacos', quantity: 2, unitCents: 450, lineCents: 900, discountCents: null, uncertain: true },
      { description: 'Coffee', quantity: 1, unitCents: null, lineCents: null, discountCents: null, uncertain: false },
    ],
  });
  expect(receiptOcrWarnings(suggestions)).toMatchObject({
    missingRows: [0, 1, 2], uncertainRows: [1], duplicateRows: [0, 1],
    reconciliationErrors: ['Detected amounts do not match the printed total'],
  });
});

it('preserves explicit line discounts and diagnoses the original amounts', () => {
  const suggestions = parseReceiptTsv(fixture(['Corner Cafe', '2 x Tacos @ $5.00 discount $1.00 $8.99']));
  expect(suggestions.items[0]).toMatchObject({
    description: 'Tacos', quantity: 2, unitCents: 500, lineCents: 899, discountCents: 100,
  });
  expect(receiptOcrWarnings(suggestions).reconciliationErrors).toEqual(['Line 1 does not reconcile']);
});
it('preserves unknown values and flags ambiguous totals and blurry text', () => {
  const suggestions = parseReceiptTsv(fixture([
    ['Corner Cafe', 20], 'Soup $1.25', 'Tax 1.OO', ['Total $4.00', 55], 'Total $5.00',
  ]));
  expect(suggestions).toMatchObject({
    merchant: 'Corner Cafe', purchasedOn: null, totalCents: null, taxCents: null, tipCents: null,
    uncertainFields: expect.arrayContaining(['merchant', 'totalCents']),
    items: [expect.objectContaining({ description: 'Soup', quantity: null, unitCents: null, lineCents: 125 })],
  });
  expect(receiptOcrWarnings(parseReceiptTsv(fixture([])))).toMatchObject({ noItems: true });
  expect(parseReceiptTsv(fixture(['Cafe', 'Soup €2.00', 'Total 2.00']))).toMatchObject({ merchant: null, items: [], totalCents: null });
  expect(() => parseReceiptTsv('not TSV')).toThrow('Invalid OCR format');
  expect(() => parseReceiptTsv(`${headings}\n5\tbad`)).toThrow('Invalid OCR row');
});

it('preserves unpriced item names as uncertain editable rows without inventing amounts', () => {
  const draft = parseReceiptTsv(fixture(['Corner Cafe', 'Soup', '2 x Bagel @ $2.50 $5.00', 'THANK YOU ALL']));
  expect(draft.items).toEqual([
    { description: 'Soup', quantity: null, unitCents: null, lineCents: null, discountCents: null, uncertain: true },
    { description: 'Bagel', quantity: 2, unitCents: 250, lineCents: 500, discountCents: null, uncertain: false },
  ]);
  const warnings = receiptOcrWarnings(draft);
  expect(warnings.missingRows).toContain(0);
  expect(warnings).toMatchObject({ uncertainRows: [0], noItems: false });
});

it('rejects untrusted provider fields and returns an error when a local executable is missing', async () => {
  const valid = parseReceiptTsv(fixture(['Cafe', 'Soup $1.25']));
  expect(receiptOcrSchema.safeParse({ ...valid, totalCents: 100.3 }).success).toBe(false);
  expect(receiptOcrSchema.safeParse({ ...valid, rawText: 'private' }).success).toBe(false);
  expect(receiptOcrSchema.safeParse({ ...valid, merchant: 'CARD Visa **** 1234' }).success).toBe(false);
  expect(localReceiptOcr(undefined)).toBeUndefined();
  expect(localReceiptOcr('arbitrary-command')).toBeUndefined();
  const missing = process.platform === 'win32' ? 'C:/missing-ocr-fixture/tesseract.exe' : '/missing-ocr-fixture/tesseract';
  await expect(localReceiptOcr(missing)!(Buffer.from('mock image'))).rejects.toThrow();
});

it('omits values when the receipt declares a non-USD currency', () => {
  const draft = parseReceiptTsv(fixture(['Cafe', 'Currency: CHF', 'Tea 12.00', 'Total 12.00']));
  expect(draft).toMatchObject({ items: [], totalCents: null, unsupportedCurrency: true });
  expect(receiptOcrWarnings(draft)).toMatchObject({ unsupportedCurrency: true });
  expect(parseReceiptTsv(fixture(['Cafe', 'Tea A$12.00']))).toMatchObject({ unsupportedCurrency: true });
  expect(parseReceiptTsv(fixture(['Cafe', 'Currency: USD', 'Tea US$12.00', 'Total 12.00 USD'])))
    .toMatchObject({ items: [expect.objectContaining({ description: 'Tea', lineCents: 1200 })], totalCents: 1200 });
});

it('flags a printed subtotal already exceeded by known lines on a partial receipt', () => {
  const draft = parseReceiptTsv(fixture(['Cafe', 'Soup $8.00', '2 x Bagel', 'Subtotal $6.00']));
  expect(receiptOcrWarnings(draft).reconciliationErrors).toContain('Detected lines exceed the printed subtotal');
});
it('does not treat ordinary uppercase menu words and footers as currency declarations', () => {
  const draft = parseReceiptTsv(fixture(['CAFE', 'TOP SIRLOIN $12.00', 'TOTAL 12.00', 'THANK YOU ALL']));
  expect(draft).toMatchObject({ totalCents: 1200, items: [expect.objectContaining({ description: 'TOP SIRLOIN' })] });
  expect(draft.unsupportedCurrency).toBeUndefined();
  expect(parseReceiptTsv(fixture(['CAFE', 'TOTAL 12.00 CHF']))).toMatchObject({ unsupportedCurrency: true });
});

it('recognizes lowercase foreign currency codes near amounts without misreading ordinary words', () => {
  for (const foreignLine of ['Coffee cad 10.00', 'cad', 'cad 10.00', 'Coffee chf -10.00', 'a$10.00']) {
    const foreign = parseReceiptTsv(fixture(['Cafe', foreignLine, 'Coffee 10.00', 'Total 10.00']));
    expect(foreign, foreignLine).toMatchObject({ items: [], totalCents: null, unsupportedCurrency: true });
    expect(receiptOcrWarnings(foreign)).toMatchObject({ unsupportedCurrency: true });
  }
  expect(parseReceiptTsv(fixture(['Cafe', 'top 12.00', 'Tea Cup 2.00', 'Total 14.00 usd']))).toMatchObject({
    items: [expect.objectContaining({ description: 'top', lineCents: 1200 }), expect.objectContaining({ description: 'Tea Cup', lineCents: 200 })], totalCents: 1400,
  });
});


it.each([
  'CAD: 10.00', 'JPY 500', 'CHF 10,00', 'MXN $10',
  'Total 1.234,50 EUR', '1 000 JPY', 'NZD (12.5)', 'DISCOUNT CHF \u221210',
  'CAD10', 'Total 500JPY', 'CAD, 12.00', 'VAT 1,00 CHF', 'All amounts in CAD', 'GEL 500',
  'TOTAL (CAD) 12.00', 'TOTAL 12.00 [JPY]', 'Total (CHF): 12.00',
  'US$12.00 A$5.00', 'Prices are in CAD', 'Paid in NZD', 'Total 10.00: CHF',
])('withholds all amounts when the receipt names a foreign currency in %s', marker => {
  const receipt = parseReceiptTsv(fixture(['Cafe', marker, 'Coffee 10.00', 'Total 10.00']));
  expect(receipt).toMatchObject({ items: [], totalCents: null, unsupportedCurrency: true });
});
