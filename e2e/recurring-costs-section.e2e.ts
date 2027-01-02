import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';

// #112: the dedicated group Recurring Costs section is reachable in the group view,
// presents an accessible at-a-glance dashboard, supports keyboard operation, renders
// without horizontal overflow on mobile, and lets a manager pause then resume a fully
// consented agreement. Lifecycle and generation detail is covered by the recurring
// template/generation specs; this spec verifies the dedicated section and its summary.
test('surfaces an accessible Recurring Costs dashboard and supports pause then resume on mobile', async ({ browser }) => {
  await new Promise(resolve => setTimeout(resolve, 11_000));
  const owner = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const member = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const ownerPage = await owner.newPage();
    await ownerPage.goto('/');
    await ownerPage.getByRole('button', { name: 'Create an account' }).click();
    await ownerPage.getByLabel('Name', { exact: true }).fill('Rent Organizer');
    await ownerPage.getByLabel('Email').fill(randomUUID() + '@example.test');
    await ownerPage.getByLabel('Password').fill('correct-horse-battery-staple');
    await ownerPage.getByRole('button', { name: 'Create account', exact: true }).click();
    await expect(ownerPage.locator('header').getByText('Rent Organizer', { exact: true })).toBeVisible();

    const memberPage = await member.newPage();
    await memberPage.goto('/');
    await memberPage.getByRole('button', { name: 'Create an account' }).click();
    await memberPage.getByLabel('Name', { exact: true }).fill('Roommate Two');
    await memberPage.getByLabel('Email').fill(randomUUID() + '@example.test');
    await memberPage.getByLabel('Password').fill('correct-horse-battery-staple');
    await memberPage.getByRole('button', { name: 'Create account', exact: true }).click();
    await expect(memberPage.locator('header').getByText('Roommate Two', { exact: true })).toBeVisible();

    const groupRes = await owner.request.post('/api/groups', { data: { name: 'Apartment' } });
    expect(groupRes.status()).toBe(201);
    const { id: groupId } = await groupRes.json();
    const inviteRes = await owner.request.post(`/api/groups/${groupId}/invitations`, { data: {} });
    expect(inviteRes.status()).toBe(201);
    const token = new URLSearchParams(new URL((await inviteRes.json()).link).hash.slice(1)).get('invite');
    expect((await member.request.post('/api/invitations/accept', { data: { token } })).status()).toBe(200);

    const meOwner = await (await owner.request.get('/api/me')).json();
    const meMember = await (await member.request.get('/api/me')).json();

    // Fixed $1,200 rent split equally between the two roommates.
    const created = await owner.request.post(`/api/groups/${groupId}/recurring-templates`, {
      data: {
        title: 'Monthly rent', dayOfMonth: 1, startsOn: '2027-01-01', endsOn: null, timeZone: 'America/New_York',
        payerKey: `u:${meOwner.id}`, participantKeys: [`u:${meOwner.id}`, `u:${meMember.id}`],
        amount: { kind: 'fixed', cents: 120_000 }, allocation: { mode: 'equal' }, payoutMethodId: null,
      },
    });
    expect(created.status()).toBe(201);
    const templateId = (await created.json()).id as string;
    expect((await owner.request.post(`/api/groups/${groupId}/recurring-templates/${templateId}/decision`,
      { data: { expectedVersion: 1, decision: 'accept' } })).status()).toBe(200);
    expect((await member.request.post(`/api/groups/${groupId}/recurring-templates/${templateId}/decision`,
      { data: { expectedVersion: 1, decision: 'accept' } })).status()).toBe(200);

    // The dedicated section lives under the Recurring tab inside the group view.
    await ownerPage.goto('/groups');
    await ownerPage.getByRole('tab', { name: 'Recurring' }).click();
    const section = ownerPage.getByRole('region', { name: 'Recurring costs' });
    await expect(section.getByRole('heading', { name: 'Recurring costs', exact: true })).toBeVisible();

    // At-a-glance dashboard: one active agreement and the viewer's known fixed share.
    const glance = ownerPage.getByRole('list', { name: 'Recurring cost overview' });
    await expect(glance.getByText('Monthly rent')).toBeVisible();
    await expect(glance.getByText('Your share $600.00')).toBeVisible();
    await expect(glance.getByText('Payer Rent Organizer', { exact: false })).toBeVisible();

    // No horizontal overflow on a 390px mobile viewport.
    const overflow = await ownerPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    expect(overflow).toBe(false);

    // The Add control is reachable and operable by keyboard, and opens the create form.
    const addButton = section.getByRole('button', { name: 'Add recurring cost' });
    await addButton.focus();
    await expect(addButton).toBeFocused();
    await ownerPage.keyboard.press('Enter');
    await expect(ownerPage.getByRole('form', { name: 'Create recurring template' })).toBeVisible();
    await ownerPage.getByRole('button', { name: 'Cancel' }).click();

    // Manager pauses the fully consented agreement, then resumes it back to active.
    await section.getByRole('button', { name: 'Pause future expenses' }).click();
    await expect(section.getByText('Paused', { exact: false }).first()).toBeVisible();
    await section.getByRole('button', { name: 'Resume future expenses' }).click();
    await expect(section.getByText('Active', { exact: false }).first()).toBeVisible();
  } finally {
    await Promise.all([owner.close(), member.close()]);
  }
});
