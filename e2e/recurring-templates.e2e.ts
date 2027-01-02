import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';

test('returning group guests draft proposals and review recurring terms', async ({ browser }) => {
  await new Promise(resolve => setTimeout(resolve, 11_000));
  test.setTimeout(150_000);
  const owner = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const guest = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const secondGuest = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const returningGuests = await Promise.all([guest, secondGuest].map(() => browser.newContext({ viewport: { width: 390, height: 844 } })));
  try {
    const page = await owner.newPage();
    await page.goto('/');
    await page.getByRole('button', { name: 'Create an account' }).click();
    await page.getByLabel('Name', { exact: true }).fill('Recurring owner');
    await page.getByLabel('Email').fill(randomUUID() + '@example.test');
    await page.getByLabel('Password').fill('correct-horse-battery-staple');
    await page.getByRole('button', { name: 'Create account', exact: true }).click();
    await expect(page.locator('header').getByText('Recurring owner', { exact: true })).toBeVisible();
    const group = await owner.request.post('/api/groups', { data: { name: 'Household bills' } });
    expect(group.status()).toBe(201);
    const { id } = await group.json();
    await page.goto('/groups');
    await page.getByRole('tab', { name: 'Settings' }).click();
    await page.getByText('Private guest access', { exact: true }).click();
    await page.getByLabel('Approve each guest').check();
    await page.getByLabel('Maximum joins (optional)').fill('3');
    await page.getByRole('button', { name: 'Create private guest link' }).click();
    const inviteField = page.getByRole('textbox', { name: 'Private guest link' });
    await expect(inviteField).toHaveValue(/#group-guest=[A-Za-z0-9_-]{43}$/);
    const inviteLink = await inviteField.inputValue();
    const guestPassword = 'example-group-guest-password';
    for (const [index, context] of [guest, secondGuest].entries()) {
      const page = await context.newPage();
      await page.goto(inviteLink);
      const name = index === 0 ? 'Utility guest' : 'Second guest';
      await page.getByLabel('Display name').fill(name);
      await page.getByLabel('Guest username').fill(`guest-${index}`);
      await page.getByLabel('Password', { exact: true }).fill(guestPassword);
      await page.getByRole('button', { name: 'Join as a group guest' }).click();
      await expect(page.getByLabel('Group ID')).toHaveValue(id);
      await expect(page.getByLabel('Recovery key')).toHaveValue(/^[A-Za-z0-9_-]{43}$/);
      await page.getByRole('button', { name: 'Continue' }).click();
      await expect(page.getByText('The organizer has yet to approve your group membership.')).toBeVisible();
      const accessPanel = owner.pages()[0].locator('details').filter({ hasText: 'Private guest access' });
      await accessPanel.getByRole('button', { name: 'Refresh guest access' }).click();
      const admission = accessPanel.getByRole('listitem').filter({ hasText: name });
      await admission.getByRole('button', { name: 'Approve', exact: true }).click();
      await expect(admission.getByRole('button', { name: 'Remove guest' })).toBeVisible();
      await page.getByRole('button', { name: 'Refresh guest access' }).click();
      await expect(page.getByText('No recurring agreements assigned to you.')).toBeVisible();
      await page.getByRole('button', { name: 'Sign out as group guest' }).click();
      await expect(page.getByRole('link', { name: 'Guest sign-in' })).toBeVisible();
    }
    page.once('dialog', dialog => dialog.accept());
    await page.getByRole('button', { name: 'Revoke link' }).click();
    await expect(page.getByRole('button', { name: 'Revoke link' })).toHaveCount(0);
    const guestPage = await returningGuests[0].newPage();
    const secondGuestPage = await returningGuests[1].newPage();
    for (const [index, page] of [guestPage, secondGuestPage].entries()) {
      await page.goto('/');
      await page.getByRole('link', { name: 'Guest sign-in' }).click();
      await page.getByLabel('Group ID').fill(id);
      await page.getByLabel('Guest username').fill(`guest-${index}`);
      await page.getByLabel('Password', { exact: true }).fill(guestPassword);
      await page.getByRole('button', { name: 'Sign in as guest' }).click();
      await expect(page.getByText('No recurring agreements assigned to you.')).toBeVisible();
    }

    const draftTitles = ['Shared tool kit', 'Portable work light'];
    for (const [index, page] of [guestPage, secondGuestPage].entries()) {
      await page.getByText('Draft a proposal', { exact: true }).click();
      await page.getByLabel('Item', { exact: true }).fill(draftTitles[index]);
      await page.getByLabel('Budget ($)', { exact: true }).fill('100.00');
      await page.getByLabel('Estimated total ($)', { exact: true }).fill('80.00');
      await page.getByLabel('Product link', { exact: true }).fill('https://merchant.example/tools');
      await page.getByRole('button', { name: 'Save proposal draft' }).click();
      await expect(page.getByRole('button', { name: draftTitles[index], exact: true })).toBeVisible();
    }
    await expect(secondGuestPage.getByRole('button', { name: draftTitles[0], exact: true })).toHaveCount(0);
    const proposals = await owner.request.get(`/api/groups/${id}/proposals`);
    expect(proposals.ok()).toBeTruthy();
    const proposalId = (await proposals.json()).proposals.find((proposal: { item: string }) => proposal.item === draftTitles[0]).id;
    const proposalPath = `/api/proposals/${proposalId}`;
    const organizerId = (await (await owner.request.get('/api/me')).json()).id;
    const edited = { item: draftTitles[0], budgetCents: 10000, totalCents: 8000, requirements: '',
      productUrl: 'https://merchant.example/tools', participantIds: [organizerId] };
    expect((await owner.request.put(proposalPath + '/draft', { data: { ...edited, expectedVersion: 1 } })).status()).toBe(200);
    expect((await owner.request.post(proposalPath + '/submit', { data: { expectedVersion: 2 } })).status()).toBe(200);
    expect((await owner.request.put(proposalPath + '/revision', { data: {
      ...edited, expectedVersion: 3, buyerId: organizerId, allocation: { mode: 'equal' },
    } })).status()).toBe(200);
    const admissions = await owner.request.get(`/api/groups/${id}/guest-members`);
    const secondId = (await admissions.json()).guestMembers.find((member: { displayName: string }) => member.displayName === 'Second guest').id;
    const added = await owner.request.post(proposalPath + '/guests', { data: { groupGuestMemberId: secondId } });
    expect(added.status()).toBe(201);
    const firstSlot = (await (await owner.request.get(proposalPath + '/guests')).json()).guests
      .find((slot: { displayName: string }) => slot.displayName === 'Utility guest').participantId;
    for (const [index, participantId] of [firstSlot, (await added.json()).participant.id].entries()) {
      expect((await owner.request.post(proposalPath + '/guests/' + participantId + '/assign',
        { data: { expectedVersion: 4 + index } })).status()).toBe(200);
    }
    for (const page of [guestPage, secondGuestPage]) {
      await page.reload();
      await page.getByRole('button', { name: draftTitles[0], exact: true }).click();
      await page.getByRole('button', { name: 'Approve version 6' }).click();
      await expect(page.getByText('Approved version 6.')).toBeVisible();
    }
    const privateGroup = await owner.request.post('/api/groups', { data: { name: 'Other household' } });
    const otherId = (await privateGroup.json()).id;
    expect((await returningGuests[0].request.get(`/api/groups/${otherId}/proposals`)).status()).toBe(401);

    await page.goto('/groups');
    await page.getByRole('tab', { name: 'Recurring' }).click();
    await expect(page.getByRole('heading', { name: 'Recurring costs', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Add recurring cost' }).click();
    const form = page.getByRole('form', { name: 'Create recurring template' });
    await form.getByLabel('Expense name').fill('Internet');
    await form.getByLabel('Group time zone').fill('America/New_York');
    await form.getByLabel('Start date').fill('2027-01-01');
    await form.getByLabel('Fixed amount ($)').fill('60.00');
    await form.getByRole('checkbox', { name: 'Utility guest' }).check();
    await form.getByRole('button', { name: 'Create agreement' }).click();
    await expect(page.getByRole('heading', { name: 'Internet', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Accept recurring terms' }).click();
    await expect(page.getByText('Awaiting consent', { exact: false })).toBeVisible();

    await guestPage.getByRole('button', { name: 'Refresh guest access' }).click();
    await expect(guestPage.getByText('Fixed total $60.00')).toBeVisible();
    await expect(guestPage.getByText('Up to $30.00', { exact: false })).toHaveCount(2);
    await guestPage.getByRole('button', { name: 'Accept recurring terms' }).click();
    await expect(guestPage.getByText('Active', { exact: false })).toBeVisible();
    await expect(guestPage.getByRole('link', { name: /pay/i })).toHaveCount(0);
    await guestPage.reload();
    await expect(guestPage.getByRole('heading', { name: 'Internet', exact: true })).toBeVisible();
    await guestPage.getByRole('button', { name: 'Withdraw future consent' }).click();
    await expect(guestPage.getByText('Paused', { exact: false })).toBeVisible();
    const destinationEmail = randomUUID() + '@example.test';
    await guestPage.getByRole('button', { name: 'Link to a regular account' }).click();
    await guestPage.getByRole('button', { name: 'Create a regular account' }).click();
    await guestPage.getByLabel('Name', { exact: true }).fill('Linked utility guest');
    await guestPage.getByLabel('Email').fill(destinationEmail);
    await guestPage.getByLabel('Account password').fill('example-linked-account-password');
    await guestPage.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(guestPage.getByText(`Link your guest history to Linked utility guest (${destinationEmail}).`)).toBeVisible();
    await guestPage.getByLabel('Move my guest history to this account and end guest sign-in.').check();
    await guestPage.getByRole('button', { name: 'Link guest history' }).click();
    await expect(guestPage).toHaveURL(/\/account$/);
    await expect(guestPage.getByText(draftTitles[0], { exact: true })).toBeVisible();
    await guestPage.getByRole('link', { name: 'Recurring agreements for Household bills' }).click();
    await expect(guestPage.getByRole('heading', { name: 'Internet', exact: true })).toBeVisible();
  } finally {
    await Promise.all([owner, guest, secondGuest, ...returningGuests].map(context => context.close()));
  }
});
