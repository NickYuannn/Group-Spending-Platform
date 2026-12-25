import { expect, test } from '@playwright/test';

const randomEmail = () => `guest-e2e-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.test`;

test('organizer creates guest and preview links; signed-out guest joins on mobile with URL scrubbing', async ({ browser, baseURL }) => {
  // Better Auth limits sign-ups per IP per 10 seconds across serialized E2E specs (lesson #79).
  await new Promise(resolve => setTimeout(resolve, 11_000));

  const organizerContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const guestContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const organizer = await organizerContext.newPage();
  const guest = await guestContext.newPage();

  try {
    await organizer.goto(baseURL!);
    await organizer.getByRole('button', { name: 'Create an account' }).click();
    await organizer.getByLabel('Name').fill('Maya Organizer');
    await organizer.getByLabel('Email').fill(randomEmail());
    await organizer.getByLabel('Password').fill('correct-horse-battery-staple');
    await organizer.getByRole('button', { name: 'Create account' }).click();
    await expect(organizer.getByRole('button', { name: 'Sign out' })).toBeVisible();

    await organizer.getByRole('button', { name: 'New group', exact: true }).click();
    await organizer.getByLabel('Group name').fill('Weekend Crew');
    await organizer.getByRole('button', { name: 'Create group' }).click();
    await expect(organizer.getByRole('button', { name: 'Weekend Crew', exact: true })).toBeVisible();

    await organizer.getByRole('button', { name: 'Weekend Crew', exact: true }).click();
    await organizer.getByRole('button', { name: 'New proposal' }).click();
    await organizer.getByLabel('Item', { exact: true }).fill('Camping Cooler');
    await organizer.getByLabel('Budget ($)').fill('120.00');
    await organizer.getByLabel('Product link').fill('https://merchant.example/cooler');
    await organizer.getByLabel('Estimated total ($)').fill('90.00');
    await organizer.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(organizer.getByRole('heading', { name: 'Camping Cooler' })).toBeVisible();

    // Create a named guest invitation link.
    await organizer.getByLabel('Guest name').fill('Jordan');
    await organizer.getByRole('button', { name: 'Create guest link' }).click();
    const guestLinkInput = organizer.getByLabel('Guest link for Jordan');
    await expect(guestLinkInput).toBeVisible();
    const guestLink = await guestLinkInput.inputValue();
    expect(guestLink).toContain('/#guest=');

    // Create a separate read-only preview link.
    await organizer.getByRole('button', { name: 'Create preview link' }).click();
    const previewInput = organizer.getByLabel('Read-only preview link');
    await expect(previewInput).toBeVisible();
    const previewLink = await previewInput.inputValue();
    expect(previewLink).toContain('/#preview=');

    // Ensure organizer mobile layout does not overflow horizontally.
    const orgOverflow = await organizer.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(orgOverflow).toBeLessThanOrEqual(0);

    // Signed-out guest opens read-only preview link first.
    await guest.goto(previewLink);
    await expect(guest.getByRole('heading', { name: 'Camping Cooler' })).toBeVisible();
    await expect(guest.getByText('Read-only preview.')).toBeVisible();
    expect(guest.url()).not.toContain('#preview=');

    // Signed-out guest opens personal invite link, edits display name, joins with one tap.
    await guest.goto(guestLink);
    await expect(guest.getByRole('heading', { name: 'Camping Cooler' })).toBeVisible();
    await expect(guest.getByText('No account or password required.')).toBeVisible();
    const nameField = guest.getByLabel('Your display name');
    await expect(nameField).toHaveValue('Jordan');
    await nameField.fill('Jordan K');
    await guest.getByRole('button', { name: 'Join as guest' }).click();

    await expect(guest.getByText('Signed in as')).toBeVisible();
    await expect(guest.getByText('Jordan K', { exact: true }).first()).toBeVisible();
    // Secret token MUST be scrubbed from URL after exchange.
    expect(guest.url()).not.toContain('#guest=');

    // Mobile guest layout must not overflow horizontally.
    const guestOverflow = await guest.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(guestOverflow).toBeLessThanOrEqual(0);

    // Reload keeps the guest session active without needing the token in the URL.
    await guest.reload();
    await expect(guest.getByRole('heading', { name: 'Camping Cooler' })).toBeVisible();
    await expect(guest.getByText('Jordan K', { exact: true }).first()).toBeVisible();

    // Forwarded invite link opened on a DIFFERENT device/context is rejected.
    const otherContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const other = await otherContext.newPage();
    try {
      await other.goto(guestLink);
      await expect(other.getByRole('heading', { name: 'Invitation unavailable' })).toBeVisible();
      await expect(other.getByText(/already been redeemed/i)).toBeVisible();
      expect(other.url()).not.toContain('#guest=');
    } finally {
      await otherContext.close();
    }
  } finally {
    await organizerContext.close();
    await guestContext.close();
  }
});
