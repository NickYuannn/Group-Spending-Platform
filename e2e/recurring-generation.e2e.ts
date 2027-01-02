import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import pg from 'pg';

test('generates fixed and variable recurring expenses on schedule, records variable amount within cap, and reports reimbursement on mobile', async ({ browser }) => {
  await new Promise(resolve => setTimeout(resolve, 11_000));
  const owner = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const member = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const ownerPage = await owner.newPage();
    await ownerPage.goto('/');
    await ownerPage.getByRole('button', { name: 'Create an account' }).click();
    await ownerPage.getByLabel('Name', { exact: true }).fill('Bill Payer');
    await ownerPage.getByLabel('Email').fill(randomUUID() + '@example.test');
    await ownerPage.getByLabel('Password').fill('correct-horse-battery-staple');
    await ownerPage.getByRole('button', { name: 'Create account', exact: true }).click();
    await expect(ownerPage.locator('header').getByText('Bill Payer', { exact: true })).toBeVisible();

    const memberPage = await member.newPage();
    await memberPage.goto('/');
    await memberPage.getByRole('button', { name: 'Create an account' }).click();
    await memberPage.getByLabel('Name', { exact: true }).fill('Roommate Two');
    await memberPage.getByLabel('Email').fill(randomUUID() + '@example.test');
    await memberPage.getByLabel('Password').fill('correct-horse-battery-staple');
    await memberPage.getByRole('button', { name: 'Create account', exact: true }).click();
    await expect(memberPage.locator('header').getByText('Roommate Two', { exact: true })).toBeVisible();

    const groupRes = await owner.request.post('/api/groups', { data: { name: 'Monthly Bills' } });
    expect(groupRes.status()).toBe(201);
    const { id: groupId } = await groupRes.json();

    const inviteRes = await owner.request.post(`/api/groups/${groupId}/invitations`, { data: {} });
    expect(inviteRes.status()).toBe(201);
    const inviteLink = (await inviteRes.json()).link as string;
    const token = new URLSearchParams(new URL(inviteLink).hash.slice(1)).get('invite');
    const acceptInvite = await member.request.post('/api/invitations/accept', { data: { token } });
    expect(acceptInvite.status()).toBe(200);

    const payoutRes = await owner.request.post('/api/account/payout-methods', {
      data: { method: 'venmo', handle: '@bill_payer_e2e' },
    });
    expect(payoutRes.status()).toBe(201);
    const payoutMethodId = (await payoutRes.json()).id as string;

    const meOwner = await (await owner.request.get('/api/me')).json();
    const meMember = await (await member.request.get('/api/me')).json();

    const now = new Date();
    const currentPeriod = now.toISOString().slice(0, 7);
    const startsOn = `${currentPeriod}-01`;

    // Create & activate fixed recurring template
    const fixedTpl = await owner.request.post(`/api/groups/${groupId}/recurring-templates`, {
      data: {
        title: 'Fiber Internet',
        dayOfMonth: 1,
        startsOn,
        endsOn: null,
        timeZone: 'UTC',
        payerKey: `u:${meOwner.id}`,
        participantKeys: [`u:${meOwner.id}`, `u:${meMember.id}`],
        amount: { kind: 'fixed', cents: 5000 },
        allocation: { mode: 'equal' },
        payoutMethodId,
      },
    });
    expect(fixedTpl.status()).toBe(201);
    const fixedId = (await fixedTpl.json()).id as string;
    if (process.env.DATABASE_URL) {
      const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
      await pool.query('UPDATE recurring_template SET "firstActivatedAt" = $2 WHERE id = $1', [fixedId, `${currentPeriod}-01T00:00:00Z`]);
      await pool.end();
    }
    await owner.request.post(`/api/groups/${groupId}/recurring-templates/${fixedId}/decision`, {
      data: { expectedVersion: 1, decision: 'accept' },
    });
    await member.request.post(`/api/groups/${groupId}/recurring-templates/${fixedId}/decision`, {
      data: { expectedVersion: 1, decision: 'accept' },
    });

    // Create & activate variable recurring template with $80.00 cap
    const varTpl = await owner.request.post(`/api/groups/${groupId}/recurring-templates`, {
      data: {
        title: 'Electric Bill',
        dayOfMonth: 1,
        startsOn,
        endsOn: null,
        timeZone: 'UTC',
        payerKey: `u:${meOwner.id}`,
        participantKeys: [`u:${meOwner.id}`, `u:${meMember.id}`],
        amount: { kind: 'variable', capCents: 8000 },
        allocation: { mode: 'equal' },
        payoutMethodId,
      },
    });
    expect(varTpl.status()).toBe(201);
    const varId = (await varTpl.json()).id as string;
    if (process.env.DATABASE_URL) {
      const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
      await pool.query(
        'UPDATE recurring_template SET "firstActivatedAt" = $2 WHERE id = $1',
        [varId, `${currentPeriod}-01T00:00:00Z`],
      );
      await pool.end();
    }
    await owner.request.post(`/api/groups/${groupId}/recurring-templates/${varId}/decision`, {
      data: { expectedVersion: 1, decision: 'accept' },
    });
    await member.request.post(`/api/groups/${groupId}/recurring-templates/${varId}/decision`, {
      data: { expectedVersion: 1, decision: 'accept' },
    });
    if (process.env.DATABASE_URL) {
      const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
      await pool.query(
        'UPDATE recurring_template SET "lastActivatedAt" = $2 WHERE id = ANY($1::text[])',
        [[fixedId, varId], `${currentPeriod}-01T00:00:00Z`],
      );
      await pool.end();
    }

    // Owner opens the Recurring tab -> on-demand catch-up generates both instances
    await ownerPage.goto('/groups');
    await ownerPage.getByRole('tab', { name: 'Recurring' }).click();
    await expect(ownerPage.getByRole('heading', { name: 'Recurring costs', exact: true })).toBeVisible();
    await expect(ownerPage.getByRole('heading', { name: `Fiber Internet · ${currentPeriod}` })).toBeVisible();
    await expect(ownerPage.getByRole('heading', { name: `Electric Bill · ${currentPeriod}` })).toBeVisible();

    // Verify zero horizontal overflow on mobile 390x844
    const overflow = await ownerPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    expect(overflow).toBe(false);

    // Owner enters $60.00 (within $80.00 cap) -> auto-locks immediately
    const amountForm = ownerPage.getByRole('form', { name: `Record bill amount for ${currentPeriod}` });
    await amountForm.getByLabel('Actual bill amount ($)').fill('60.00');
    await amountForm.getByLabel('Bill reference (optional)').fill('ELEC-01');
    await amountForm.getByRole('button', { name: 'Record amount' }).click();
    await expect(ownerPage.getByText('Reference: ELEC-01')).toBeVisible();
    await expect(ownerPage.getByText('Total $60.00')).toBeVisible();

    // Member opens the Recurring tab and reports $30.00 reimbursement on Electric Bill
    await memberPage.goto('/groups');
    await memberPage.getByRole('tab', { name: 'Recurring' }).click();
    await expect(memberPage.getByRole('heading', { name: 'Recurring costs', exact: true })).toBeVisible();
    const elecSection = memberPage.getByRole('region', { name: `Electric Bill ${currentPeriod}` });
    await expect(elecSection).toBeVisible();
    await expect(elecSection.getByText('Roommate Two owes Bill Payer $30.00')).toBeVisible();
    await elecSection.getByRole('button', { name: 'Report reimbursement' }).click();
    await expect(elecSection.getByText('Pending confirmation $30.00')).toBeVisible();
  } finally {
    await Promise.all([owner.close(), member.close()]);
  }
});
