import { randomUUID } from 'node:crypto';
import { expect, test, type Browser, type Page } from '@playwright/test';

async function register(browser: Browser, name: string, run: string) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  await page.goto('/');
  await page.getByRole('button', { name: 'Create an account' }).click();
  await page.getByLabel('Name', { exact: true }).fill(name);
  await page.getByLabel('Email').fill(`${run}-${name.toLowerCase()}@example.test`);
  await page.getByLabel('Password').fill('correct-horse-battery-staple');
  const response = page.waitForResponse(response => response.url().includes('/api/auth/sign-up/email'));
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  expect((await response).status(), `registration for ${name}`).toBe(200);
  await expect(page.locator('header').getByText(name, { exact: true })).toBeVisible();
  return { context, page };
}
async function openPurchase(page: Page) {
  await page.getByRole('button', { name: 'Roommates', exact: true }).click();
  await page.getByRole('button', { name: 'Microwave', exact: true }).click();
}

test('four group members join, approve, and report a pilot purchase and reimbursements', async ({ browser }) => {
  // Better Auth allows three sign-ups per IP per ten seconds; wait for prior specs sharing 127.0.0.1.
  await new Promise(resolve => setTimeout(resolve, 11_000));
  const run = randomUUID();
  const people = [];
  for (const name of ['Alice', 'Bob', 'Carol']) people.push(await register(browser, name, run));
  // Better Auth allows three sign-ups per IP per ten seconds; these browser contexts share one IP.
  await new Promise(resolve => setTimeout(resolve, 11_000));
  people.push(await register(browser, 'Dana', run));
  const [alice, bob, carol, dana] = people.map(person => person.page);
  try {
    await alice.getByRole('button', { name: 'New group', exact: true }).click();
    await alice.getByLabel('Group name').fill('Roommates');
    await alice.getByRole('button', { name: 'Create group' }).click();
    let previousLink = '';
    await alice.getByRole('button', { name: '+ Invite' }).click();
    for (const member of [bob, carol, dana]) {
      await alice.getByRole('button', { name: 'Create invitation link' }).click();
      await expect.poll(async () => alice.getByLabel('Share this link').inputValue()).not.toBe(previousLink);
      const link = await alice.getByLabel('Share this link').inputValue();
      previousLink = link;
      await member.goto(link);
      await member.getByRole('button', { name: 'Accept invitation' }).click();
      await expect(member.getByRole('button', { name: 'Roommates', exact: true })).toBeVisible();
    }
    await alice.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
    await alice.getByRole('button', { name: 'Roommates', exact: true }).click();
    await expect(alice.getByText('Dana', { exact: true })).toBeVisible();
    await alice.getByRole('button', { name: 'New proposal' }).click();
    await expect(alice.getByRole('heading', { name: 'New proposal' })).toHaveCount(1);
    await alice.getByLabel('Item', { exact: true }).fill('Microwave');
    await alice.getByLabel('Budget ($)').fill('120.00');
    await alice.getByLabel('Product link').fill('https://merchant.example/microwave');
    await alice.getByRole('combobox', { name: /^Split/ }).selectOption('custom');
    await alice.getByLabel('Estimated total ($)').fill('100.00');
    await expect(alice.getByLabel('Alice share ($)')).toHaveValue('25.00');
    await expect(alice.getByLabel('Bob share ($)')).toHaveValue('25.00');
    await alice.getByRole('checkbox', { name: 'Dana' }).uncheck();
    const threeShares = await Promise.all(['Alice', 'Bob', 'Carol'].map(name => alice.getByLabel(`${name} share ($)`).inputValue()));
    expect(threeShares.every(val => val === '33.33' || val === '33.34')).toBe(true);
    expect(threeShares.reduce((sum, val) => sum + Math.round(Number(val) * 100), 0)).toBe(10000);
    await alice.getByLabel('Estimated total ($)').fill('120.00');
    await alice.getByRole('button', { name: 'Percent (%)' }).click();
    await alice.getByRole('button', { name: 'Reset to equal' }).click();
    const threePercents = await Promise.all(['Alice', 'Bob', 'Carol'].map(name => alice.getByLabel(`${name} share (%)`).inputValue()));
    expect(threePercents.reduce((sum, val) => sum + Math.round(Number(val) * 100), 0)).toBe(10000);
    await alice.getByRole('button', { name: 'Amount ($)' }).click();
    await alice.getByRole('checkbox', { name: 'Dana' }).check();
    await alice.getByLabel('Estimated total ($)').fill('100.00');
    await expect(alice.getByLabel('Alice share ($)')).toHaveValue('25.00');
    await alice.getByRole('combobox', { name: /^Split/ }).selectOption('equal');
    await alice.getByRole('button', { name: 'Save', exact: true }).click();
    await alice.getByRole('button', { name: 'Submit', exact: true }).click();
    await expect(alice.locator('.proposal-overview [data-proposal-status]').filter({ hasText: /^Negotiating$/ })).toBeVisible();
    await openPurchase(bob);
    await bob.getByLabel('Counteroffer ($)').fill('15.00');
    await bob.getByRole('button', { name: 'Offer my share' }).click();
    await expect(bob.getByText(/counteroffer \$15.00/)).toBeVisible();
    const approval = bob.getByRole('button', { name: 'Approve this version and buyer' });
    await approval.evaluate(button => { (button as HTMLButtonElement).disabled = true; });
    await expect(approval).toHaveCSS('cursor', 'default');
    await approval.evaluate(button => { (button as HTMLButtonElement).disabled = false; });
    await bob.getByRole('button', { name: 'Revise proposal' }).click();
    await bob.getByLabel('Item', { exact: true }).fill('My unsaved edit');
    await alice.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(alice.getByText(/counteroffer \$15.00/)).toBeVisible();
    await alice.getByRole('button', { name: 'Accept counteroffer ($15.00)' }).click();
    await expect(alice.getByText('$10.00 unallocated')).toBeVisible();
    await expect(alice.getByRole('list', { name: 'Split breakdown' }).getByText('Unallocated')).toBeVisible();
    await expect(alice.getByRole('button', { name: 'Approve this version and buyer' })).toBeDisabled();
    await alice.getByRole('button', { name: 'Pick up remaining ($10.00)' }).click();
    await expect(alice.getByText('$10.00 unallocated')).toHaveCount(0);
    await alice.getByRole('button', { name: 'Revise proposal' }).click();
    await expect(alice.getByRole('heading', { name: 'Revise proposal' })).toHaveCount(1);
    await alice.getByLabel(/^Buyer/).selectOption({ label: 'Alice' });
    await alice.getByRole('combobox', { name: /^Split/ }).selectOption('custom');
    await expect(alice.getByLabel('Alice share ($)')).toHaveValue('25.00');
    await expect(alice.getByLabel('Bob share ($)')).toHaveValue('25.00');
    await expect(alice.getByLabel('Alice percentage')).toHaveText('25.0%');
    await alice.getByLabel('Alice share ($)').fill('15.00');
    await expect(alice.getByRole('button', { name: 'Split remaining equally' })).toBeVisible();
    await alice.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(alice.getByText('$10.00 unallocated')).toBeVisible();
    await expect(alice.getByRole('button', { name: 'Approve this version and buyer' })).toBeDisabled();
    await alice.getByRole('button', { name: 'Revise proposal' }).click();
    await alice.getByLabel(/^Buyer/).selectOption({ label: 'Alice' });
    await alice.getByRole('combobox', { name: /^Split/ }).selectOption('custom');
    await alice.getByLabel('Alice share ($)').fill('40.00');
    await expect(alice.getByText(/exceed total by \$15\.00/)).toBeVisible();
    await alice.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(alice.getByText('$15.00 overallocated')).toBeVisible();
    await expect(alice.getByRole('button', { name: 'Approve this version and buyer' })).toBeDisabled();
    await alice.getByRole('button', { name: 'Revise proposal' }).click();
    await alice.getByLabel(/^Buyer/).selectOption({ label: 'Alice' });
    await alice.getByRole('combobox', { name: /^Split/ }).selectOption('custom');
    await alice.getByLabel('Alice share ($)').fill('15.00');
    await alice.getByRole('button', { name: 'Cover remaining for Alice' }).click();
    await expect(alice.getByLabel('Alice share ($)')).toHaveValue('25.00');
    await alice.getByLabel('Alice share ($)').fill('40.00');
    await alice.getByRole('button', { name: 'Reset to equal' }).click();
    await expect(alice.getByLabel('Alice share ($)')).toHaveValue('25.00');
    await expect(alice.getByLabel('Alice percentage')).toHaveText('25.0%');
    await alice.getByRole('button', { name: 'Percent (%)' }).click();
    await alice.getByLabel('Alice share (%)').fill('30');
    await alice.getByLabel('Bob share (%)').fill('15');
    await alice.getByLabel('Carol share (%)').fill('30');
    await alice.getByLabel('Dana share (%)').fill('');
    await expect(alice.getByLabel('Alice amount')).toHaveText('—');
    await expect(alice.getByText('Enter a valid percentage for every participant.')).toBeVisible();
    await alice.getByLabel('Dana share (%)').fill('25');
    await expect(alice.getByLabel('Alice amount')).toHaveText('$30.00');
    await expect(alice.getByLabel('Bob amount')).toHaveText('$15.00');
    expect(await alice.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await alice.getByRole('button', { name: 'Amount ($)' }).click();
    await expect(alice.getByLabel('Alice share ($)')).toHaveValue('30.00');
    await expect(alice.getByLabel('Bob share ($)')).toHaveValue('15.00');
    await expect(alice.getByLabel('Alice percentage')).toHaveText('30.0%');
    await alice.getByLabel('Alice share ($)').fill('30.00');
    await alice.getByLabel('Bob share ($)').fill('15.00');
    await alice.getByLabel('Carol share ($)').fill('30.00');
    await alice.getByLabel('Dana share ($)').fill('25.00');
    await alice.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(alice.locator('.proposal-overview .proposal-card-meta')).toContainText('BuyerAlice');
    for (const page of [alice, bob, carol, dana]) {
      if (page === bob) {
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await expect(page.getByText(/The proposal changed while you were editing/)).toBeVisible();
        await expect(page.getByLabel('Item', { exact: true })).toHaveValue('My unsaved edit');
        await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
        await page.getByRole('button', { name: 'Cancel', exact: true }).click();
        await expect(page.locator('.proposal-overview .proposal-card-meta')).toContainText('BuyerAlice');
      }
      if (page === carol || page === dana) await openPurchase(page);
      await page.getByRole('button', { name: 'Approve this version and buyer' }).click();
    }
    await expect(dana.locator('.proposal-overview [data-proposal-status]').filter({ hasText: /^Approved$/ })).toBeVisible();
    // A visible peer receives the last approval even without a focus event.
    await expect(alice.locator('.proposal-overview [data-proposal-status]').filter({ hasText: /^Approved$/ })).toBeVisible({ timeout: 20_000 });
    await expect(alice.getByText(/· Approved/)).toHaveCount(4);

    await alice.getByRole('button', { name: 'Start pilot checkout (unverified funds)' }).click();
    const merchantLink = alice.getByRole('link', { name: 'Open merchant page manually' });
    await expect(merchantLink).toHaveAttribute('href', 'https://merchant.example/microwave');
    await alice.getByLabel('Receipt / order reference').fill('M6-SAMPLE-ORDER');
    await alice.getByRole('button', { name: 'Report real purchase (unverified)' }).click();
    await expect(alice.locator('.proposal-overview [data-proposal-status]').filter({ hasText: /^Purchase reported$/ })).toBeVisible();

    for (const [page, amount, reference] of [
      [bob, '15.00', 'M6-SAMPLE-BOB'],
      [carol, '30.00', 'M6-SAMPLE-CAROL'],
      [dana, '25.00', 'M6-SAMPLE-DANA'],
    ] as const) {
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expect(page.getByText('M6-SAMPLE-ORDER')).toBeVisible();
      await page.getByLabel('External reimbursement amount ($)').fill(amount);
      await page.getByLabel('External payment reference').fill(reference);
      await page.getByRole('button', { name: 'Report external reimbursement (unverified)' }).click();
      await expect(page.getByRole('list', { name: 'Settlement history' }))
        .toContainText(`Self-reported (UNVERIFIED) · ${reference}`);
    }

    await alice.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(alice.locator('.proposal-overview [data-proposal-status]').filter({ hasText: /^Reimbursement reported$/ })).toBeVisible();
    await expect(alice.getByRole('list', { name: 'Settlement history' }).getByRole('listitem')).toHaveCount(3);
  } finally {
    await Promise.all(people.map(person => person.context.close()));
  }
});
