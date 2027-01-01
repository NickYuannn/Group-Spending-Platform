import { describe, expect, it } from 'vitest';
import { suggestLinkMerchant } from './linkImport.js';

describe('local merchant suggestions', () => {
  it.each([
    ['https://www.amazon.com/dp/B000000001?ref=share', 'Amazon'],
    ['https://bestbuy.com/site/whatever', 'Best Buy'],
    ['https://www.small-shop.example/product/cup', 'small-shop.example'],
    ['https://www.amazon.com.attacker.example/product/cup', 'amazon.com.attacker.example'],
    ['https://attacker.amazon.com/product/cup', 'attacker.amazon.com'],
    ['https://www.amazon.com@attacker.example/product/cup', ''],
    ['http://www.amazon.com/product/cup', ''],
    ['https://127.0.0.1/example', ''],
  ])('maps %s to %s using only its validated hostname', (input, merchant) => {
    expect(suggestLinkMerchant(input)).toBe(merchant);
  });
});
