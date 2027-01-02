import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { LinkImportService } from '../src/server/linkImport.js';

test('Discover suggests local product details and saves drafts with optional links', async ({ page }) => {
  await new Promise(resolve => setTimeout(resolve, 11_000));
  test.skip(process.env.VITE_ENABLE_LINK_AUTOFILL === 'true', 'Exercises local-only autofill.');
  await page.setViewportSize({ width: 1280, height: 800 });
  const imports: string[] = [];
  await page.route('**/api/discovery/import', async route => {
    imports.push(route.request().url());
    await route.abort();
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Create an account' }).click();
  await page.getByLabel('Name', { exact: true }).fill('Manual launchpad user');
  await page.getByLabel('Email').fill(randomUUID() + '@example.test');
  await page.getByLabel('Password').fill('correct-horse-battery-staple');
  await page.getByRole('button', { name: 'Create account', exact: true }).click();

  const link = page.getByRole('textbox', { name: 'Paste a product or booking link' });
  const continueButton = page.getByRole('button', { name: 'Continue', exact: true });
  const productLink = page.getByLabel('Product link');
  const discover = page.getByRole('navigation', { name: 'Workspace navigation' }).getByRole('link', { name: 'Discover', exact: true });
  await expect(link).toHaveValue('');
  await expect(continueButton).toBeEnabled();
  await expect(page.getByRole('button', { name: /^(Add (a )?purchase|Import a link|Create manually)$/i })).toHaveCount(0);
  await continueButton.click();
  await page.getByRole('button', { name: 'New group', exact: true }).click();
  await page.getByLabel('Group name').fill('Manual launchpad group');
  await page.getByRole('button', { name: 'Create group' }).click();
  await expect(productLink).toHaveValue('');
  const focused = page.getByRole('region', { name: 'Discover proposal', exact: true });
  await expect(focused.getByRole('heading', { name: 'New proposal' })).toBeFocused();
  await expect(focused.getByText('Manual launchpad group', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Recurring costs', exact: true })).toBeHidden();

  // Verify Item price, Shipping, and Tax inputs align horizontally on desktop and test % tax + shipping toggle.
  const priceInput = page.getByLabel('Item price ($)');
  const shippingInput = page.getByLabel('Shipping ($)');
  const taxInput = page.getByRole('textbox', { name: /^Tax \(/ });
  const tops = await Promise.all([priceInput, shippingInput, taxInput].map(loc => loc.evaluate(el => el.getBoundingClientRect().top)));
  expect(Math.abs(tops[0] - tops[1]), 'price and shipping tops').toBeLessThanOrEqual(0.5);
  expect(Math.abs(tops[0] - tops[2]), 'price and tax tops').toBeLessThanOrEqual(0.5);
  await priceInput.fill('100.00');
  await shippingInput.fill('10.00');
  await page.getByRole('group', { name: 'Tax input mode' }).getByRole('button', { name: '%', exact: true }).click();
  await taxInput.fill('8.25');
  await expect(page.getByText('= $9.08 tax')).toBeVisible();
  await expect(page.getByLabel('Estimated total ($)')).toHaveValue('119.08');
  await page.getByLabel('Include shipping in tax').uncheck();
  await expect(page.getByText('= $8.25 tax')).toBeVisible();
  await expect(page.getByLabel('Estimated total ($)')).toHaveValue('118.25');
  await page.getByRole('group', { name: 'Tax input mode' }).getByRole('button', { name: '$', exact: true }).click();
  await priceInput.clear();
  await shippingInput.clear();
  await taxInput.clear();

  await page.getByLabel('Item', { exact: true }).fill('No-link draft');
  await page.getByLabel('Budget ($)').fill('12.34');
  const withoutLink = page.waitForResponse(response => response.request().method() === 'POST' && /\/api\/groups\/[^/]+\/proposals$/.test(response.url()));
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  const noLinkResponse = await withoutLink;
  const noLinkDraft = await noLinkResponse.json() as { id: string; status: string };
  expect(noLinkDraft).toMatchObject({ status: 'DRAFT' });
  expect(noLinkResponse.request().postDataJSON().productUrl).toBeNull();
  await expect(page.getByRole('heading', { name: 'No-link draft', exact: true })).toBeVisible();

  await discover.click();
  await page.getByRole('button', { name: 'Household', exact: true }).click();
  await expect(page.getByLabel('Requirements')).toHaveValue('Household');
  await expect(productLink).toHaveValue('');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();

  const item = page.getByLabel('Item', { exact: true });
  const merchant = page.getByLabel(/^Merchant/);
  const amazonUrl = 'https://www.amazon.com/Hamilton-Beach-Microwave/dp/B07BMLFL3Q';
  await link.fill(amazonUrl);
  await continueButton.click();
  await expect(productLink).toHaveValue(amazonUrl);
  await expect(item).toHaveValue('Hamilton Beach Microwave');
  await expect(item).toHaveAccessibleDescription(/Suggested from the link/);
  await expect(merchant).toHaveValue('Amazon');
  await expect(priceInput).toHaveValue('');
  await priceInput.fill('44.01');
  await page.getByLabel('Budget ($)').fill('50');
  await expect(page.getByRole('list', { name: 'Estimated participant shares' })).toContainText('$44.01');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Hamilton Beach Microwave', exact: true })).toBeVisible();
  await expect(page.getByText('Your share', { exact: true }).locator('..')).toContainText('$44.01');
  await discover.click();

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(link).toBeVisible();
  await expect(continueButton).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  for (const invalidUrl of ['not a link', 'http://merchant.example/kettle', 'https://127.0.0.1/kettle', 'https://name:secret@merchant.example/kettle']) {
    await link.fill(invalidUrl);
    await link.press('Enter');
    await expect(link).toBeFocused();
    await expect(link).toHaveAttribute('aria-invalid', 'true');
    await expect(link).toHaveAccessibleDescription(/public HTTPS.*clear/i);
    await expect(page).toHaveURL(/\/$/);
  }
  await link.clear();
  await expect(link).not.toHaveAttribute('aria-invalid', 'true');
  await expect(continueButton).toBeEnabled();
  const originalUrl = 'https://unlisted-merchant.example/book?date=2027-02-01#terms';
  await link.fill(`  ${originalUrl}  `);
  await link.press('Tab');
  await expect(continueButton).toBeFocused();
  await link.press('Enter');
  await expect(productLink).toHaveValue(originalUrl);
  await expect(page.getByRole('button', { name: 'Import', exact: true })).toHaveCount(0);

  await expect(item).toHaveValue('');
  await expect(merchant).toHaveValue('unlisted-merchant.example');
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const pasteLink = async (url: string) => {
    await page.evaluate(text => navigator.clipboard.writeText(text), url);
    await productLink.selectText();
    await productLink.press('ControlOrMeta+v');
  };
  const targetUrl = 'https://www.target.com/p/6-person-camping-tent/-/A-91234567';
  await pasteLink(targetUrl);
  await expect(item).toHaveValue('6 person camping tent');
  await expect(merchant).toHaveValue('Target');
  await pasteLink('https://amzn.to/3yeHF7L');
  await expect(item).toHaveValue('');
  await expect(merchant).toHaveValue('');
  await pasteLink(targetUrl);
  await expect(item).toHaveValue('6 person camping tent');
  await item.fill('Linked draft');
  await merchant.fill('My merchant');
  const editedUrl = 'https://www.ikea.com/us/en/p/kivik-sofa-39384149/';
  await pasteLink(editedUrl);
  await expect(productLink).toHaveValue(editedUrl);
  await expect(item).toHaveValue('Linked draft');
  await expect(merchant).toHaveValue('My merchant');
  await expect(priceInput).toHaveValue('');
  await priceInput.fill('40.01');
  await page.getByLabel('Budget ($)').fill('50');
  await expect(page.getByRole('list', { name: 'Estimated participant shares' })).toContainText('$40.01');
  const withLink = page.waitForResponse(response => response.request().method() === 'POST' && /\/api\/groups\/[^/]+\/proposals$/.test(response.url()));
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  const linkResponse = await withLink;
  const linkedDraft = await linkResponse.json() as { id: string; status: string };
  expect(linkedDraft).toMatchObject({ status: 'DRAFT' });
  expect(linkResponse.request().postDataJSON()).toMatchObject({
    productUrl: editedUrl,
    offer: { source: 'manual', offer: { merchant: 'My merchant', priceCents: 4001, shipping: { status: 'unknown' }, tax: { status: 'unknown' } } },
  });
  await expect(page.getByRole('heading', { name: 'Linked draft', exact: true })).toBeVisible();
  await expect(page.getByText('Your share', { exact: true }).locator('..')).toContainText('$40.01');
  // Saving and reopening has allowed the preview debounce window to elapse in real time.
  expect(imports).toEqual([]);

  await focused.getByRole('button', { name: 'Edit draft' }).click();
  await expect(focused.getByRole('heading', { name: 'Edit draft' })).toBeFocused();
  await expect(merchant).toHaveValue('My merchant');
  await expect(priceInput).toHaveValue('40.01');
  await merchant.fill('Updated merchant');
  await focused.getByRole('button', { name: 'Save', exact: true }).click();
  await focused.getByRole('button', { name: 'Edit draft' }).click();
  await expect(merchant).toHaveValue('Updated merchant');
  await expect(priceInput).toHaveValue('40.01');
  await expect(page.getByRole('heading', { name: 'Recurring costs', exact: true })).toBeHidden();
  await focused.getByRole('button', { name: 'Back to Discover' }).click();
  await expect(page.getByRole('heading', { name: 'Plan a purchase' })).toBeFocused();
  await page.getByRole('button', { name: 'View all', exact: true }).click();
  await expect(page.getByRole('tablist', { name: 'Group sections' })).toBeVisible();
  await discover.click();
  const linkedRow = page.getByRole('button', { name: /Linked draft/ });
  const noLinkRow = page.getByRole('button', { name: /No-link draft/ });
  await expect(linkedRow).toBeVisible();
  await expect(noLinkRow).toBeVisible();
  await noLinkRow.click();
  await expect(focused.getByRole('heading', { name: 'No-link draft', exact: true })).toBeFocused();
  await expect(focused.getByRole('heading', { name: 'Linked draft', exact: true })).toBeHidden();
  await page.goBack();
  await expect(page.getByRole('heading', { name: 'Plan a purchase' })).toBeFocused();
  await linkedRow.click();
  await expect(focused.getByRole('heading', { name: 'Linked draft', exact: true })).toBeFocused();
  await expect(page.getByRole('heading', { name: 'Recurring costs', exact: true })).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await focused.getByRole('button', { name: 'Open group' }).click();
  await expect(page.getByRole('tablist', { name: 'Group sections' })).toBeVisible();
  const groupProposal = page.getByRole('button', { name: 'Linked draft', exact: true });
  await groupProposal.click();
  await expect(page.getByRole('heading', { name: 'Linked draft', exact: true })).toBeFocused();
  await expect(page.getByRole('tablist', { name: 'Group sections' })).toBeHidden();
  await discover.click();
  await page.getByRole('button', { name: 'View all', exact: true }).click();
  await expect(page.getByRole('tablist', { name: 'Group sections' })).toBeVisible();
  await expect(groupProposal).toBeVisible();

  const proposalPath = `/api/proposals/${linkedDraft.id}`;
  const isProposalPath = (url: URL) => url.pathname === proposalPath;
  const pendingDetail = Promise.withResolvers<void>();
  await page.route(isProposalPath, async route => {
    await pendingDetail.promise;
    await route.continue();
  }, { times: 1 });
  const openingProposal = page.waitForRequest(request => isProposalPath(new URL(request.url())));
  await groupProposal.click();
  await openingProposal;
  await discover.click();
  await page.getByRole('button', { name: 'View all', exact: true }).click();
  await expect(page.getByRole('tablist', { name: 'Group sections' })).toBeVisible();
  const loadedProposal = page.waitForResponse(response => isProposalPath(new URL(response.url())));
  pendingDetail.resolve();
  await loadedProposal;
  await expect(groupProposal).toBeEnabled();
  await expect(page.getByRole('tablist', { name: 'Group sections' })).toBeVisible();

  const groupResponse = page.waitForResponse(response => response.request().method() === 'POST' && /\/api\/groups$/.test(response.url()));
  await page.getByRole('button', { name: 'New group', exact: true }).click();
  await page.getByLabel('Group name').fill('Other launchpad group');
  await page.getByRole('button', { name: 'Create group' }).click();
  const otherGroup = await (await groupResponse).json() as { id: string };
  await page.goto('/?' + new URLSearchParams({ proposalGroup: otherGroup.id, proposal: noLinkDraft.id }));
  await expect(focused.getByText('Other launchpad group', { exact: true })).toBeVisible();
  await expect(focused.getByRole('alert')).toContainText('This purchase is unavailable in the selected group.');
  await expect(focused.getByRole('heading', { name: 'No-link draft', exact: true })).toBeHidden();

  await focused.getByRole('button', { name: 'Open group' }).click();
  await page.getByRole('tab', { name: 'Settings' }).click();
  await page.getByRole('button', { name: 'Archive group', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm archive', exact: true }).click();
  await expect(page.locator('.group-archived-banner')).toBeVisible();
  await discover.click();
  await link.fill(originalUrl);
  await continueButton.click();
  await expect(page).toHaveURL(/\/groups$/);
  await expect(focused).toBeHidden();
  await page.getByRole('button', { name: 'Manual launchpad group', exact: true }).click();
  await expect(focused.getByText('Manual launchpad group', { exact: true })).toBeVisible();
  await expect(productLink).toHaveValue(originalUrl);

  await focused.getByRole('button', { name: 'Back to Discover' }).click();
  await page.getByRole('button', { name: 'Other launchpad group', exact: true }).click();
  await link.fill(originalUrl);
  await continueButton.click();
  const unavailableGroupPath = new URL(noLinkResponse.url()).pathname.replace(/\/proposals$/, '');
  const isUnavailableGroup = (url: URL) => url.pathname === unavailableGroupPath;
  await page.route(isUnavailableGroup, route => route.fulfill({ status: 503 }));
  await page.getByRole('button', { name: 'Manual launchpad group', exact: true }).click();
  const groupError = page.getByRole('alert').filter({ hasText: 'Could not load this group.' });
  await expect(groupError).toBeVisible();

  await page.unroute(isUnavailableGroup);
  const earlierGroup = Promise.withResolvers<void>();
  const newGroup = Promise.withResolvers<void>();
  await page.route(isUnavailableGroup, async route => {
    await earlierGroup.promise;
    await route.continue();
  });
  await page.route('**/api/groups', async route => {
    if (route.request().method() === 'POST') await newGroup.promise;
    await route.continue();
  });
  const retried = page.waitForRequest(request => isUnavailableGroup(new URL(request.url())));
  await groupError.getByRole('button', { name: 'Try again' }).click();
  await retried;
  await page.getByRole('button', { name: 'New group', exact: true }).click();
  await page.getByLabel('Group name').fill('New destination group');
  const creatingGroup = page.waitForRequest(request => request.method() === 'POST' && new URL(request.url()).pathname === '/api/groups');
  await page.getByRole('button', { name: 'Create group' }).click();
  await creatingGroup;
  earlierGroup.resolve();
  await expect(page.getByRole('heading', { name: 'Members (1)', exact: true })).toBeVisible();
  await expect(focused).toBeHidden();
  newGroup.resolve();
  await expect(focused.getByText('New destination group', { exact: true })).toBeVisible();
  await expect(productLink).toHaveValue(originalUrl);
});

test('launchpad imports into the group proposal, keeps edits and falls back to manual entry', async ({ page }) => {
  test.skip(process.env.VITE_ENABLE_LINK_AUTOFILL !== 'true', 'Exercises the opt-in autofill configuration.');
  await new Promise(resolve => setTimeout(resolve, 11_000));
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  await page.getByRole('button', { name: 'Create an account' }).click();
  await page.getByLabel('Name', { exact: true }).fill('Launchpad user');
  await page.getByLabel('Email').fill(randomUUID() + '@example.test');
  await page.getByLabel('Password').fill('correct-horse-battery-staple');
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Plan a purchase' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Product catalog' })).toHaveCount(0);
  const user = await (await page.request.get('/api/me')).json();

  const failProposals = (route: Parameters<Parameters<typeof page.route>[1]>[0]) =>
    route.fulfill({ status: 500, json: { error: 'boom' } });
  await page.route('**/api/groups/*/proposals', failProposals);
  await page.getByRole('button', { name: 'New group', exact: true }).click();
  await page.getByLabel('Group name').fill('Launchpad group');
  await page.getByRole('button', { name: 'Create group' }).click();
  await expect(page.getByRole('heading', { name: 'Launchpad group' })).toBeVisible();
  const discover = page.getByRole('navigation', { name: 'Workspace navigation' }).getByRole('link', { name: 'Discover', exact: true });
  await discover.click();
  await expect(page.getByRole('heading', { name: 'Group snapshot' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Target group' })).toHaveCount(0);
  const desktopSnapshot = page.getByRole('region', { name: 'Group snapshot' });
  await expect(desktopSnapshot.getByRole('alert')).toContainText('Could not load proposals.');
  await expect(desktopSnapshot).not.toContainText('Active plans');
  await page.unroute('**/api/groups/*/proposals', failProposals);
  await desktopSnapshot.getByRole('button', { name: 'Try again' }).click();
  await expect(desktopSnapshot).toContainText('Active plans');
  await expect(page.getByText('No purchases planned for Launchpad group yet.')).toBeVisible();
  const membersHeadingHeight = await page.getByRole('heading', { name: 'Members (1)' }).evaluate(el => el.getBoundingClientRect().height);
  expect(membersHeadingHeight, 'Members heading should stay on a single line').toBeLessThan(28);
  await page.getByRole('button', { name: 'Account menu' }).click();
  const accountMenu = page.getByRole('menu', { name: 'Account menu' });
  await expect(accountMenu.getByRole('menuitem', { name: 'Account' })).toBeVisible();
  await expect(accountMenu.getByRole('menuitem', { name: 'Sign out' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(accountMenu).toBeHidden();
  await page.getByRole('button', { name: 'Household', exact: true }).click();
  await expect(page.getByLabel('Requirements')).toHaveValue('Household');
  await expect(page.getByLabel('Estimated total ($)')).toHaveValue('');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole('heading', { name: 'Plan a purchase' })).toBeVisible();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Back to Discover', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Back to Discover', exact: true }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole('heading', { name: 'Plan a purchase' })).toBeVisible();
  const url = 'https://vendor.example/products/steel-kettle';
  const secondUrl = 'https://other-vendor.example/products/travel-kettle';
  const service = new LinkImportService([
    { host: 'vendor.example', pathPrefix: '/products/', kind: 'product', merchant: 'Fixture merchant', permissionReference: 'Local fixture' },
    { host: 'other-vendor.example', pathPrefix: '/products/', kind: 'product', merchant: 'Second merchant', permissionReference: 'Local fixture' },
  ], 'browser-test-only-secret-12345678901234567890', async () => [{ address: '93.184.215.14', family: 4 }],
  async sourceUrl => '<meta property="og:title" content="Fixture title"><meta property="product:price:currency" content="USD">'
    + (sourceUrl.href === url ? '<meta property="product:price:amount" content="39.99">' : '<meta property="product:price:amount" content="49.99">'));
  const result = await service.import(url, user.id, 'client');
  const secondResult = await service.import(secondUrl, user.id, 'client');
  if (!('observation' in secondResult)) throw new Error('Expected fixture metadata');
  const partialResult = { ...secondResult, status: 'partial', observation: { ...secondResult.observation, title: undefined } };
  const staleUrl = 'https://vendor.example/products/stale';
  let releaseHandoff!: () => void;
  const handoffReady = new Promise<void>(resolve => { releaseHandoff = resolve; });
  let releaseOldResponse!: () => void;
  const oldResponse = new Promise<void>(resolve => { releaseOldResponse = resolve; });
  const requests: string[] = [];
  await page.route('**/api/discovery/import', async route => {
    const { url: requested } = route.request().postDataJSON();
    requests.push(requested);
    if (requested === url) {
      await handoffReady;
      await route.fulfill({ json: result });
      return;
    }
    if (requested === staleUrl) {
      await oldResponse;
      // A changed link can cancel the browser's request before the response arrives.
      await route.fulfill({ json: result }).catch(() => {});
      return;
    }
    const attempts = requests.filter(link => link === secondUrl).length;
    await route.fulfill({
      json: requested !== secondUrl ? { status: 'unsupported' }
        : attempts === 1 ? { status: 'blocked' }
        : attempts === 2 ? partialResult : secondResult,
    });
  });
  const launchpadLink = page.getByRole('textbox', { name: 'Paste a product or booking link' });
  await launchpadLink.fill(url);
  await launchpadLink.press('Enter');
  const field = page.getByLabel('Product link');
  await expect(field).toBeFocused();

  await expect(page.getByLabel(/^Merchant/)).toHaveValue('vendor.example');
  await expect(page.getByLabel('Item', { exact: true })).toHaveValue('Steel kettle');
  await expect.poll(() => requests).toEqual([url]);
  await expect(page.getByText(/Importing link/)).toBeVisible();
  await page.getByLabel('Item', { exact: true }).fill('My kettle');
  await page.getByLabel('Shipping ($)').fill('10');
  await expect(page.getByLabel('Estimated total ($)')).toHaveValue('10.00');
  releaseHandoff();
  await expect(page.getByLabel('Item price ($)')).toHaveValue('39.99');
  await expect(page.getByLabel('Item', { exact: true })).toHaveValue('My kettle');
  await expect(page.getByLabel('Shipping ($)')).toHaveValue('10');
  await expect(page.getByLabel('Estimated total ($)')).toHaveValue('');
  await page.getByLabel('Shipping ($)').fill('');

  // Replace the URL during retrieval. The old response cannot affect the new link.
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await field.selectText();
  await page.evaluate(text => navigator.clipboard.writeText(text), staleUrl);
  await page.keyboard.press('ControlOrMeta+v');
  await expect.poll(() => requests).toEqual([url, staleUrl]);
  await field.selectText();
  await page.evaluate(text => navigator.clipboard.writeText(text), secondUrl);
  await page.keyboard.press('ControlOrMeta+v');
  await expect(page.getByText(/This page could not be imported/)).toBeVisible();
  releaseOldResponse();
  await expect(page.getByLabel('Item price ($)')).toHaveValue('');
  await expect(page.getByLabel(/^Merchant/)).toHaveValue('other-vendor.example');

  // Pasting the same normalized URL again leaves the result and request count intact.
  await field.selectText();
  await page.evaluate(text => navigator.clipboard.writeText(text), secondUrl + '?utm_medium=test');
  await page.keyboard.press('ControlOrMeta+v');
  await expect(page.getByText(/This page could not be imported/)).toBeVisible();
  await new Promise(resolve => setTimeout(resolve, 750));
  expect(requests).toEqual([url, staleUrl, secondUrl]);
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(page.getByLabel('Item price ($)')).toHaveValue('49.99');
  await expect(page.getByText(/Some details were unavailable/)).toBeVisible();
  expect(requests).toEqual([url, staleUrl, secondUrl, secondUrl]);
  await expect(field).toHaveValue(secondUrl + '?utm_medium=test');
  await expect(page.getByLabel(/^Merchant/)).toHaveValue('Second merchant');
  await expect(page.getByLabel('Item', { exact: true })).toHaveValue('My kettle');
  await expect(page.getByLabel('Estimated total ($)')).toHaveValue('');
  await page.getByLabel('Shipping ($)').fill('10');
  await page.getByLabel('Tax ($)').fill('0');
  await expect(page.getByLabel('Estimated total ($)')).toHaveValue('59.99');
  await page.getByLabel('Shipping ($)').fill('');
  await expect(page.getByLabel('Estimated total ($)')).toHaveValue('');
  await page.getByLabel('Shipping ($)').fill('0');
  await expect(page.getByLabel('Estimated total ($)')).toHaveValue('49.99');
  await page.getByLabel('Item price ($)').fill('40.01');
  await page.getByLabel('Estimated total ($)').fill('45.01');
  await page.getByLabel('Budget ($)').fill('50');
  await expect(page.getByLabel('Preview estimated total')).toHaveText('$45.01');
  await field.fill(secondUrl + '#details');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'My kettle', exact: true })).toBeVisible();
  await expect(page.getByText('Your share', { exact: true }).locator('..')).toContainText('$45.01');
  await page.getByRole('tab', { name: 'Details & manage' }).click();
  await page.getByRole('button', { name: 'Offer details' }).click();
  await expect(page.getByRole('region', { name: 'Offer details' })).toContainText('Link import');

  await page.setViewportSize({ width: 390, height: 844 });
  await discover.click();
  const planned = page.getByRole('region', { name: 'Planned for Launchpad group' });
  await expect(planned).toContainText('My kettle');
  await expect(planned).toContainText('$45.01');
  await page.getByRole('button', { name: 'Show Group snapshot' }).click();
  const snapshot = page.getByRole('region', { name: 'Group snapshot' });
  await expect(snapshot).toContainText('Active plans');
  await expect(snapshot).toContainText('$45.01');
  expect(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)).toBe(false);
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await field.click();
  await page.evaluate(text => navigator.clipboard.writeText(text), secondUrl);
  await page.keyboard.press('ControlOrMeta+v');
  await expect(page.getByLabel('Item price ($)')).toHaveValue('49.99');
  await expect(page.getByLabel('Item', { exact: true })).toHaveValue('Fixture title');
  await page.getByLabel('Item', { exact: true }).fill('Mobile kettle');
  await page.getByLabel('Item price ($)').fill('39.01');
  await page.getByLabel('Shipping ($)').fill('0');
  await page.getByLabel('Tax ($)').fill('0');
  await page.getByLabel('Budget ($)').fill('45');
  await expect(page.getByRole('list', { name: 'Estimated participant shares' })).toContainText('$39.01');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Mobile kettle', exact: true })).toBeVisible();
  await expect(page.getByText('Your share', { exact: true }).locator('..')).toContainText('$39.01');

  await discover.click();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  // Auto-on-paste of an unsupported link shows a clear inline explanation and keeps manual entry available.
  await page.getByLabel('Product link').click();
  await page.evaluate(text => navigator.clipboard.writeText(text), 'https://other.example/purchase');
  await page.keyboard.press('ControlOrMeta+v');
  await expect(page.getByText(/Automatic import is unavailable/)).toBeVisible();
  await expect(page.getByLabel('Product link')).toHaveValue('https://other.example/purchase');
  await expect(page.getByLabel(/^Merchant/)).toHaveValue('other.example');
  await page.getByLabel('Item', { exact: true }).fill('Manual purchase');
  await page.getByLabel('Budget ($)').fill('12.34');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Manual purchase', exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)).toBe(false);
});
