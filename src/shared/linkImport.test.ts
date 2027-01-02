import { describe, expect, it } from 'vitest';
import { suggestLinkDetails } from './linkImport.js';

describe('local merchant suggestions', () => {
  it.each([
    ['https://www.amazon.com/dp/B000000001?ref=share', 'Amazon'],
    ['https://bestbuy.com/site/whatever', 'Best Buy'],
    ['https://www.costco.com/p/-/regal-cinemas---50-egift-card/4000340648', 'Costco'],
    ['https://costco.com/p/-/regal-cinemas---50-egift-card/4000340648', 'Costco'],
    ['https://www.small-shop.example/product/cup', 'small-shop.example'],
    ['https://www.amazon.com.attacker.example/product/cup', 'amazon.com.attacker.example'],
    ['https://attacker.amazon.com/product/cup', 'attacker.amazon.com'],
    ['https://www.amazon.com@attacker.example/product/cup', ''],
    ['http://www.amazon.com/product/cup', ''],
    ['https://127.0.0.1/example', ''],
    ['https://amzn.to/3yeHF7L', ''],
    ['https://www.bit.ly/p/steel-kettle', ''],
  ])('maps %s to %s using only its validated hostname', (input, merchant) => {
    expect(suggestLinkDetails(input).merchant).toBe(merchant);
  });
});

describe('local product title suggestions', () => {
  it.each([
    ['https://www.amazon.com/Hamilton-Beach-Microwave/dp/B07BMLFL3Q?ref_=abc', 'Hamilton Beach Microwave'],
    ['https://www.amazon.com/WHOOP-Peak-Membership-Personalized-Healthspan/dp/B0DY2SWV16/ref=pya-coop-asin-showcase?pf_rd_p=bdb47cc9-557d-4356-b789-c6b0e46b6eb6&pf_rd_r=9N63XDS5JFYY4AMNPJB0&sr=1-3-e1fcc29f-5fa4-4188-89ce-3b433487e125&th=1', 'WHOOP Peak Membership Personalized Healthspan'],
    ['https://www.amazon.com/Hamilton-Beach-Microwave/dp/B07BMLFL3Q/ref=sr_1_3/', 'Hamilton Beach Microwave'],
    ['https://www.amazon.co.uk/Sony-WH-1000XM5-Headphones/dp/B09Y2MYL5C', 'Sony WH-1000XM5 Headphones'],
    ['https://www.target.com/p/6-person-camping-tent/-/A-91234567', '6 person camping tent'],
    ['https://www.bestbuy.com/product/therabody-theragun-relief-simple-3-speed-massage-gun-for-daily-aches-pains-navy/J39H483W88', 'Therabody theragun relief simple 3 speed massage gun for daily aches pains navy'],
    ['https://www.walmart.com/ip/26-Adult-Electric-Bike-750W-Motor-36V-Removable-Battery-35-Miles-Range-20-MPH-Speed-Dual-Suspension-UL2849-Certified-Class-2/20839004267?classType=REGULAR&athbdg=L1900', '26 Adult Electric Bike 750W Motor 36V Removable Battery 35 Miles Range 20 MPH Speed Dual Suspension UL2849 Certified Class 2'],
    ['https://www.costco.com/p/-/regal-cinemas---50-egift-card/4000340648', 'Regal cinemas 50 egift card'],
    ['https://www.ikea.com/us/en/p/kivik-sofa-39384149/', 'Kivik sofa'],
    ['https://www.ikea.com/gb/en/p/kivik-3-seat-sofa-s39384149/', 'Kivik 3 seat sofa'],
    ['https://merchant.example/products/caf%C3%A9_12-oz-mug?title=Wrong#section', 'Caf\u00e9 12 oz mug'],
    ['https://merchant.example/item/2.5-liter-water-bottle', '2.5 liter water bottle'],
    ['https://merchant.example/p/stainless%20steel%20kettle', 'Stainless steel kettle'],
    ['https://merchant.example/products/kettle-5000', 'Kettle 5000'],
  ])('suggests a title from %s', (input, item) => {
    expect(suggestLinkDetails(input).item).toBe(item);
  });

  it.each([
    'https://www.amazon.com/dp/B07BMLFL3Q',
    'https://www.amazon.com/dp/B0DY2SWV16/ref=pya-coop-asin-showcase',
    'https://www.amazon.com/WHOOP-Peak-Membership-Personalized-Healthspan/dp/B0DY2SWV16/extra',
    'https://www.amazon.com/WHOOP-Peak-Membership-Personalized-Healthspan/dp/B0DY2SWV16/ref=',
    'https://www.amazon.com/WHOOP-Peak-Membership-Personalized-Healthspan/dp/B0DY2SWV16/ref=a/b',
    'https://www.amazon.com/WHOOP-Peak-Membership-Personalized-Healthspan/dp/B0DY2SWV16/ref=bad%2Fvalue',
    'https://www.amazon.com/checkout/dp/B07BMLFL3Q',
    'https://www.amazon.com.attacker.example/Hamilton-Beach-Microwave/dp/B07BMLFL3Q',
    'https://www.target.com/p/-/A-91234567',
    'https://www.bestbuy.com/product/therabody-theragun-relief-simple-3-speed-massage-gun-for-daily-aches-pains-navy/reviews',
    'https://www.bestbuy.com/product/therabody-theragun-relief-simple-3-speed-massage-gun-for-daily-aches-pains-navy/J39H483W88/extra',
    'https://www.walmart.com/ip/26-adult-electric-bike/abc123',
    'https://www.walmart.com/ip/26-adult-electric-bike/20839004267/extra',
    'https://www.costco.com/p/-/regal-cinemas---50-egift-card/notanid',
    'https://www.costco.com/p/wrong/regal-cinemas---50-egift-card/4000340648',
    'https://www.ikea.com/us/en/p/39384149/',
    'https://www.ikea.com/us/en/p/sofa-model-3938414/',
    'https://merchant.example/products/kettle',
    'https://merchant.example/products/12345?title=Useful-name',
    'https://merchant.example/products/sku-12345',
    'https://merchant.example/products/550e8400-e29b-41d4-a716-446655440000',
    'https://merchant.example/account/recovery/my-product',
    'https://merchant.example/products/checkout-recovery',
    'https://merchant.example/products/track-foo',
    'https://merchant.example/products/kettle%2Fproduct',
    'https://merchant.example/products/encoded%ZZ-kettle',
    'https://merchant.example/products/control%0A-kettle',
    'https://merchant.example/products/noisy-slug/category',
    'https://bit.ly/p/steel-kettle',
    'https://amzn.to/3yeHF7L',
  ])('leaves the item blank for %s', input => {
    expect(suggestLinkDetails(input).item).toBe('');
  });
});
