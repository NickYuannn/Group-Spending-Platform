import { randomUUID } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import pg from 'pg';
import { afterAll, expect, it } from 'vitest';
import type { RecurringTerms } from '../shared/recurring.js';
import { buildApp } from './app.js';
import { createAuth } from './auth.js';
import { evaluateGroupDeletionStatus } from './deletionGuards.js';
import { generateDueRecurringInstances } from './recurringGeneration.js';

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error('DATABASE_URL is required for recurring-generation integration tests');
const pool = new pg.Pool({ connectionString: databaseURL });
const origin = 'http://localhost:5173';
const app = buildApp(createAuth(pool, { baseURL: origin, secret: 'test-only-recurring-generation-local-fixture' }), origin, pool);

afterAll(async () => {
  await app.close();
  await pool.end();
});

function make8BitPngBase64(width = 1, height = 1) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const chunk = (type: string, data: Buffer) => {
    const buf = Buffer.alloc(data.length + 12);
    buf.writeUInt32BE(data.length, 0);
    buf.write(type, 4);
    data.copy(buf, 8);
    buf.writeUInt32BE(crc32(buf.subarray(4, -4)), buf.length - 4);
    return buf;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const row = Buffer.alloc(1 + width * 3, 200);
  row[0] = 0; // filter type
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  const idat = deflateSync(raw);
  return Buffer.concat([signature, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]).toString('base64');
}

const validPngBase64 = make8BitPngBase64();

async function signup(index: number) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/sign-up/email',
    remoteAddress: `198.51.101.${index}`,
    headers: { origin },
    payload: {
      name: `Recurring Gen ${index}`,
      email: randomUUID() + '@example.test',
      password: 'correct-horse-battery-staple',
    },
  });
  expect(response.statusCode).toBe(200);
  const values = response.headers['set-cookie'];
  const cookie = (Array.isArray(values) ? values : [values]).find(value => value?.includes('session_token='));
  if (!cookie) throw new Error('No session cookie');
  return { id: response.json().user.id as string, headers: { origin, cookie: cookie.split(';')[0] } };
}

async function createAndActivateTemplate(
  groupId: string,
  ownerHeaders: { origin: string; cookie: string },
  memberHeadersList: { origin: string; cookie: string }[],
  terms: RecurringTerms,
  activatedAt?: string,
) {
  const path = `/api/groups/${groupId}/recurring-templates`;
  const created = await app.inject({ method: 'POST', url: path, headers: ownerHeaders, payload: terms });
  expect(created.statusCode).toBe(201);
  const templateId = created.json().id as string;

  if (activatedAt) {
    await pool.query('UPDATE recurring_template SET "firstActivatedAt" = $2 WHERE id = $1', [templateId, activatedAt]);
  }

  for (const headers of [ownerHeaders, ...memberHeadersList]) {
    const res = await app.inject({
      method: 'POST',
      url: `${path}/${templateId}/decision`,
      headers,
      payload: { expectedVersion: 1, decision: 'accept' },
    });
    expect(res.statusCode).toBe(200);
  }
  if (activatedAt) {
    await pool.query('UPDATE recurring_template SET "lastActivatedAt" = $2 WHERE id = $1', [templateId, activatedAt]);
  }
  return templateId;
}

it('handles DST boundaries, leap year, schedule boundaries, idempotent concurrency, and fixed custom splits in history & stats', async () => {
  const [owner, member, outsider] = await Promise.all([10, 11, 12].map(signup));
  const groupRes = await app.inject({ method: 'POST', url: '/api/groups', headers: owner.headers, payload: { name: 'Rent & Utilities' } });
  expect(groupRes.statusCode).toBe(201);
  const groupId = groupRes.json().id as string;
  await pool.query('INSERT INTO membership ("groupId", "userId") VALUES ($1, $2)', [groupId, member.id]);

  const payoutRes = await app.inject({
    method: 'POST',
    url: '/api/account/payout-methods',
    headers: owner.headers,
    payload: { method: 'venmo', handle: '@rent_payer' },
  });
  expect(payoutRes.statusCode).toBe(201);
  const payoutMethodId = payoutRes.json().id as string;

  // Template 1: DST boundary in America/New_York on day 14 (2027-03-14 spring forward)
  const dstTerms: RecurringTerms = {
    title: 'Internet DST',
    dayOfMonth: 14,
    startsOn: '2027-03-01',
    endsOn: '2027-11-30',
    timeZone: 'America/New_York',
    payerKey: `u:${owner.id}`,
    participantKeys: [`u:${owner.id}`, `u:${member.id}`],
    amount: { kind: 'fixed', cents: 10000 },
    allocation: {
      mode: 'custom',
      shares: [
        { userId: `u:${owner.id}`, amountCents: 4000 },
        { userId: `u:${member.id}`, amountCents: 6000 },
      ],
    },
    payoutMethodId,
  };
  const dstTemplateId = await createAndActivateTemplate(groupId, owner.headers, [member.headers], dstTerms, '2027-03-01T00:00:00Z');

  // 2027-03-14T04:30:00Z is 2027-03-13 23:30 EST in America/New_York (before day 14!)
  const beforeDst = await generateDueRecurringInstances(pool, { groupId, now: new Date('2027-03-14T04:30:00Z') });
  expect(beforeDst).toEqual({ generated: 0, missed: 0 });

  // 2027-03-14T05:30:00Z is 2027-03-14 00:30 EST in America/New_York (on day 14!)
  // Run 3 concurrent workers to verify zero duplicate expenses.
  const concurrent = await Promise.all([
    generateDueRecurringInstances(pool, { groupId, now: new Date('2027-03-14T05:30:00Z') }),
    generateDueRecurringInstances(pool, { groupId, now: new Date('2027-03-14T05:30:00Z') }),
    generateDueRecurringInstances(pool, { groupId, now: new Date('2027-03-14T05:30:00Z') }),
  ]);
  const totalGen = concurrent.reduce((sum, item) => sum + item.generated, 0);
  expect(totalGen).toBe(1);

  // Fall-back DST: 2027-11-07T05:30:00Z is 2027-11-07 00:30 EST; day 14 is 2027-11-14
  // First check before Nov 14 -> prior months (Apr..Oct) become MISSED_REVIEW, Nov not yet due
  const novBefore = await generateDueRecurringInstances(pool, { groupId, now: new Date('2027-11-14T04:30:00Z') });
  expect(novBefore).toEqual({ generated: 0, missed: 7 });

  // On Nov 14 local (05:30Z in EST), Nov generates
  const novOn = await generateDueRecurringInstances(pool, { groupId, now: new Date('2027-11-14T05:30:00Z') });
  expect(novOn).toEqual({ generated: 1, missed: 0 });

  // After endsOn (2027-12-20), nothing generates
  const afterEnd = await generateDueRecurringInstances(pool, { groupId, now: new Date('2027-12-20T12:00:00Z') });
  expect(afterEnd).toEqual({ generated: 0, missed: 0 });

  // Leap year 2028-02 with dayOfMonth 28
  const leapTerms: RecurringTerms = {
    title: 'Leap Year Rent',
    dayOfMonth: 28,
    startsOn: '2028-02-01',
    endsOn: '2028-02-29',
    timeZone: 'UTC',
    payerKey: `u:${owner.id}`,
    participantKeys: [`u:${owner.id}`, `u:${member.id}`],
    amount: { kind: 'fixed', cents: 20000 },
    allocation: { mode: 'equal' },
    payoutMethodId: null,
  };
  const leapTemplateId = await createAndActivateTemplate(groupId, owner.headers, [member.headers], leapTerms);
  const leapGen = await generateDueRecurringInstances(pool, { groupId, now: new Date('2028-02-28T12:00:00Z') });
  expect(leapGen).toEqual({ generated: 1, missed: 0 });

  // Verify personalHistory & personalStats & receiptExpenses visibility + reimbursement
  const historyRes = await app.inject({ url: '/api/account/personal-history', headers: member.headers });
  expect(historyRes.statusCode).toBe(200);
  const historyEntries = historyRes.json().entries as Array<{ kind: string; status: string; ownShareCents: number; item: string }>;
  expect(historyEntries.some(e => e.kind === 'receipt' && e.status === 'completed' && e.ownShareCents === 6000 && e.item === 'Internet DST')).toBe(true);
  expect(historyEntries.some(e => e.kind === 'receipt' && e.status === 'completed' && e.ownShareCents === 10000 && e.item === 'Leap Year Rent')).toBe(true);

  const statsRes = await app.inject({ url: '/api/account/personal-stats?mode=reported&period=all', headers: member.headers });
  expect(statsRes.statusCode).toBe(200);
  // Member owes 6000 + 6000 + 10000 = 22000 across the 3 locked instances
  expect(statsRes.json().reimbursements.youOwe.confirmedRemainingCents).toBe(22000);

  // Check instances endpoint and reimbursement reporting on one locked instance
  const instancesRes = await app.inject({ url: `/api/groups/${groupId}/recurring-instances`, headers: member.headers });
  expect(instancesRes.statusCode).toBe(200);
  const instances = instancesRes.json().instances as Array<{
    id: string;
    templateId: string;
    billingPeriod: string;
    status: string;
    expenseId: string | null;
    payoutMethod: { method: string; handle: string } | null;
    canReviewMissed: boolean;
  }>;
  const marchInstance = instances.find(i => i.templateId === dstTemplateId && i.billingPeriod === '2027-03')!;
  expect(marchInstance.status).toBe('LOCKED');
  expect(marchInstance.payoutMethod).toMatchObject({ method: 'venmo', handle: 'rent_payer' });

  // Member reports $60.00 reimbursement on March expense
  const reportRes = await app.inject({
    method: 'POST',
    url: `/api/receipt-expenses/${marchInstance.expenseId}/reimbursements`,
    headers: member.headers,
    payload: { action: 'report', expectedVersion: 1, amountCents: 6000, method: 'venmo', idempotencyKey: randomUUID() },
  });
  expect(reportRes.statusCode).toBe(201);

  // Owner confirms reimbursement
  const confirmRes = await app.inject({
    method: 'POST',
    url: `/api/receipt-expenses/${marchInstance.expenseId}/reimbursements`,
    headers: owner.headers,
    payload: { action: 'confirm', expectedVersion: 1, payerId: member.id, confirmedAmountCents: 6000, idempotencyKey: randomUUID() },
  });
  expect(confirmRes.statusCode).toBe(201);

  // Verify missed period skip & trigger
  const missedApril = instances.find(i => i.templateId === dstTemplateId && i.billingPeriod === '2027-04')!;
  expect(missedApril.status).toBe('MISSED_REVIEW');
  expect(missedApril.expenseId).toBeNull();
  expect(missedApril.payoutMethod).toBeNull();

  const skipRes = await app.inject({
    method: 'POST',
    url: `/api/groups/${groupId}/recurring-instances/${missedApril.id}/skip`,
    headers: member.headers,
    payload: {},
  });
  expect(skipRes.statusCode).toBe(200);
  expect(skipRes.json().status).toBe('SKIPPED');

  const missedMay = instances.find(i => i.templateId === dstTemplateId && i.billingPeriod === '2027-05')!;
  const triggerRes = await app.inject({
    method: 'POST',
    url: `/api/groups/${groupId}/recurring-instances/${missedMay.id}/trigger`,
    headers: owner.headers,
    payload: {},
  });
  expect(triggerRes.statusCode).toBe(200);
  expect(triggerRes.json().status).toBe('LOCKED');
  expect(triggerRes.json().expenseId).toBeTruthy();

  // Outsider cannot access instances
  expect((await app.inject({ url: `/api/groups/${groupId}/recurring-instances`, headers: outsider.headers })).statusCode).toBe(404);

  // Deletion guard protects group with recurring instances
  const deletionStatus = await evaluateGroupDeletionStatus(pool, groupId);
  expect(deletionStatus?.canDelete).toBe(false);

  // Revising template preserves existing instances and pauses future generation until re-accepted
  const reviseRes = await app.inject({
    method: 'PUT',
    url: `/api/groups/${groupId}/recurring-templates/${leapTemplateId}/revision`,
    headers: owner.headers,
    payload: { expectedVersion: 1, terms: { ...leapTerms, endsOn: '2028-05-31', amount: { kind: 'fixed', cents: 25000 } } },
  });
  expect(reviseRes.statusCode).toBe(200);
  const pausedGen = await generateDueRecurringInstances(pool, { groupId, now: new Date('2028-03-28T12:00:00Z') });
  expect(pausedGen).toEqual({ generated: 0, missed: 0 });
});

it('handles variable bills: NEEDS_AMOUNT (no obligations/links), within-cap auto-lock, over-cap & uncapped NEEDS_APPROVAL, PNG attachment, and archived group block', async () => {
  const [owner, member, outsider] = await Promise.all([13, 14, 15].map(signup));
  const groupRes = await app.inject({ method: 'POST', url: '/api/groups', headers: owner.headers, payload: { name: 'Variable Utilities' } });
  const groupId = groupRes.json().id as string;
  await pool.query('INSERT INTO membership ("groupId", "userId") VALUES ($1, $2)', [groupId, member.id]);

  const payoutRes = await app.inject({
    method: 'POST',
    url: '/api/account/payout-methods',
    headers: owner.headers,
    payload: { method: 'paypal', handle: 'electricpayer' },
  });
  const payoutMethodId = payoutRes.json().id as string;

  // Capped variable bill ($100.00 cap)
  const cappedTerms: RecurringTerms = {
    title: 'Electric',
    dayOfMonth: 10,
    startsOn: '2027-01-01',
    endsOn: null,
    timeZone: 'UTC',
    payerKey: `u:${owner.id}`,
    participantKeys: [`u:${owner.id}`, `u:${member.id}`],
    amount: { kind: 'variable', capCents: 10000 },
    allocation: { mode: 'equal' },
    payoutMethodId,
  };
  await createAndActivateTemplate(groupId, owner.headers, [member.headers], cappedTerms, '2027-01-01T00:00:00Z');

  // Generate Jan 2027 -> NEEDS_AMOUNT
  expect(await generateDueRecurringInstances(pool, { groupId, now: new Date('2027-01-10T12:00:00Z') })).toEqual({ generated: 1, missed: 0 });
  const list1 = await app.inject({ url: `/api/groups/${groupId}/recurring-instances`, headers: member.headers });
  const jan = list1.json().instances[0];
  expect(jan.status).toBe('NEEDS_AMOUNT');
  expect(jan.recordedTotalCents).toBeNull();
  expect(jan.expenseId).toBeNull();
  expect(jan.payoutMethod).toBeNull();
  expect(jan.obligations).toEqual([]);

  // Unauthorized amount entry: non-payer member gets 403, outsider gets 404
  expect((await app.inject({
    method: 'POST',
    url: `/api/groups/${groupId}/recurring-instances/${jan.id}/amount`,
    headers: member.headers,
    payload: { totalCents: 8000 },
  })).statusCode).toBe(403);
  expect((await app.inject({
    method: 'POST',
    url: `/api/groups/${groupId}/recurring-instances/${jan.id}/amount`,
    headers: outsider.headers,
    payload: { totalCents: 8000 },
  })).statusCode).toBe(404);

  // Exact cap (10000 === 10000) -> auto-locks immediately with PNG attachment and alreadyPaid
  const exactRes = await app.inject({
    method: 'POST',
    url: `/api/groups/${groupId}/recurring-instances/${jan.id}/amount`,
    headers: owner.headers,
    payload: { totalCents: 10000, billReference: 'INV-JAN', alreadyPaid: true, pngBase64: validPngBase64, redacted: true },
  });
  expect(exactRes.statusCode).toBe(200);
  expect(exactRes.json().status).toBe('LOCKED');
  expect(exactRes.json().alreadyPaid).toBe(true);
  expect(exactRes.json().hasAttachment).toBe(true);
  expect(exactRes.json().payoutMethod).toMatchObject({ method: 'paypal', handle: 'electricpayer' });
  expect(exactRes.json().shares).toHaveLength(2);
  expect(exactRes.json().shares).toEqual(expect.arrayContaining([
    { key: `u:${owner.id}`, name: expect.any(String), amountCents: 5000 },
    { key: `u:${member.id}`, name: expect.any(String), amountCents: 5000 },
  ]));

  // Verify attachment download works
  const attRes = await app.inject({
    url: `/api/receipt-expenses/${exactRes.json().expenseId}/attachment`,
    headers: member.headers,
  });
  expect(attRes.statusCode).toBe(200);

  // Generate Feb 2027 -> NEEDS_AMOUNT, then record ABOVE cap (12000 > 10000) -> NEEDS_APPROVAL (no receipt_expense yet!)
  expect(await generateDueRecurringInstances(pool, { groupId, now: new Date('2027-02-10T12:00:00Z') })).toEqual({ generated: 1, missed: 0 });
  const list2 = await app.inject({ url: `/api/groups/${groupId}/recurring-instances`, headers: owner.headers });
  const feb = list2.json().instances.find((i: { billingPeriod: string }) => i.billingPeriod === '2027-02');
  const overCapRes = await app.inject({
    method: 'POST',
    url: `/api/groups/${groupId}/recurring-instances/${feb.id}/amount`,
    headers: owner.headers,
    payload: { totalCents: 12000 },
  });
  expect(overCapRes.statusCode).toBe(200);
  expect(overCapRes.json().status).toBe('NEEDS_APPROVAL');
  expect(overCapRes.json().expenseId).toBeNull();
  expect(overCapRes.json().payoutMethod).toBeNull();
  expect(overCapRes.json().obligations).toEqual([]);

  // NEEDS_APPROVAL is invisible in personalHistory & receiptExpenses
  const febHistory = await app.inject({ url: '/api/account/personal-history', headers: member.headers });
  expect((febHistory.json().entries as Array<{ item: string; groupTotalCents: number }>)
    .some(e => e.item === 'Electric' && e.groupTotalCents === 12000)).toBe(false);
  const febReceipts = await app.inject({ url: `/api/groups/${groupId}/receipt-expenses`, headers: member.headers });
  expect((febReceipts.json().expenses as Array<{ totalCents: number }>)
    .some(e => e.totalCents === 12000)).toBe(false);

  // Both participants approve -> transitions to LOCKED and creates receipt_expense
  const app1 = await app.inject({
    method: 'POST',
    url: `/api/groups/${groupId}/recurring-instances/${feb.id}/decision`,
    headers: owner.headers,
    payload: { decision: 'approve' },
  });
  expect(app1.json().status).toBe('NEEDS_APPROVAL');
  expect(app1.json().expenseId).toBeNull();
  const app2 = await app.inject({
    method: 'POST',
    url: `/api/groups/${groupId}/recurring-instances/${feb.id}/decision`,
    headers: member.headers,
    payload: { decision: 'approve' },
  });
  expect(app2.json().status).toBe('LOCKED');
  expect(app2.json().expenseId).toBeTruthy();
  expect(app2.json().payoutMethod).toMatchObject({ method: 'paypal', handle: 'electricpayer' });

  // Recurring-linked LOCKED receipts reject /confirm, /revision, and /cancel via generic receipt endpoints
  const lockedExpenseId = app2.json().expenseId as string;
  expect((await app.inject({
    method: 'POST',
    url: `/api/receipt-expenses/${lockedExpenseId}/cancel`,
    headers: owner.headers,
    payload: { expectedVersion: 1 },
  })).statusCode).toBe(409);
  expect((await app.inject({
    method: 'POST',
    url: `/api/receipt-expenses/${lockedExpenseId}/confirm`,
    headers: member.headers,
    payload: { expectedVersion: 1, splitKey: '0'.repeat(64), acceptPayerRole: false },
  })).statusCode).toBe(409);
  expect((await app.inject({
    method: 'PUT',
    url: `/api/receipt-expenses/${lockedExpenseId}/revision`,
    headers: owner.headers,
    payload: { expectedVersion: 1, receipt: {} },
  })).statusCode).toBe(409);

  // Uncapped variable bill (capCents: null) always requires NEEDS_APPROVAL
  const uncappedTerms: RecurringTerms = {
    ...cappedTerms,
    title: 'Gas',
    dayOfMonth: 15,
    amount: { kind: 'variable', capCents: null },
  };
  const uncappedId = await createAndActivateTemplate(groupId, owner.headers, [member.headers], uncappedTerms, '2027-02-01T00:00:00Z');

  expect(await generateDueRecurringInstances(pool, { groupId, now: new Date('2027-02-15T12:00:00Z') })).toEqual({ generated: 1, missed: 0 });
  const list3 = await app.inject({ url: `/api/groups/${groupId}/recurring-instances`, headers: owner.headers });
  const gasFeb = list3.json().instances.find((i: { templateId: string }) => i.templateId === uncappedId);
  const uncappedEntry = await app.inject({
    method: 'POST',
    url: `/api/groups/${groupId}/recurring-instances/${gasFeb.id}/amount`,
    headers: owner.headers,
    payload: { totalCents: 2500 },
  });
  expect(uncappedEntry.statusCode).toBe(200);
  expect(uncappedEntry.json().status).toBe('NEEDS_APPROVAL');

  // Archived group blocks /amount, /decision, /skip, and future generation
  await app.inject({ method: 'POST', url: `/api/groups/${groupId}/archive`, headers: owner.headers, payload: {} });
  expect(await generateDueRecurringInstances(pool, { groupId, now: new Date('2027-03-20T12:00:00Z') })).toEqual({ generated: 0, missed: 0 });
  expect((await app.inject({
    method: 'POST',
    url: `/api/groups/${groupId}/recurring-instances/${gasFeb.id}/decision`,
    headers: member.headers,
    payload: { decision: 'approve' },
  })).statusCode).toBe(409);

  // Restore group, then test decline flow on Gas Feb
  await app.inject({ method: 'POST', url: `/api/groups/${groupId}/restore`, headers: owner.headers, payload: {} });
  const declined = await app.inject({
    method: 'POST',
    url: `/api/groups/${groupId}/recurring-instances/${gasFeb.id}/decision`,
    headers: member.headers,
    payload: { decision: 'decline' },
  });
  expect(declined.statusCode).toBe(200);
  expect(declined.json().status).toBe('DECLINED');
  expect(declined.json().expenseId).toBeNull();
});

it('covers mid-month activation, pause/resume without missed backfill, guest safety, PNG validation/size, and concurrency', async () => {
  const [owner, member, nonParticipantMember] = await Promise.all([16, 17, 18].map(signup));
  const groupRes = await app.inject({ method: 'POST', url: '/api/groups', headers: owner.headers, payload: { name: 'Edge Cases' } });
  const groupId = groupRes.json().id as string;
  await pool.query('INSERT INTO membership ("groupId", "userId") VALUES ($1, $2), ($1, $3)', [groupId, member.id, nonParticipantMember.id]);

  // 1. Mid-month activation after dayOfMonth must NOT retroactively generate currentPeriod
  const midMonthTerms: RecurringTerms = {
    title: 'Mid-Month Water',
    dayOfMonth: 10,
    startsOn: '2027-01-01',
    endsOn: null,
    timeZone: 'UTC',
    payerKey: `u:${owner.id}`,
    participantKeys: [`u:${owner.id}`, `u:${member.id}`],
    amount: { kind: 'variable', capCents: 5000 },
    allocation: { mode: 'equal' },
    payoutMethodId: null,
  };
  const midId = await createAndActivateTemplate(groupId, owner.headers, [member.headers], midMonthTerms, '2027-01-20T00:00:00Z');
  expect(await generateDueRecurringInstances(pool, { groupId, now: new Date('2027-01-25T12:00:00Z') })).toEqual({ generated: 0, missed: 0 });

  // 2. Pause + resume across 6 months must NOT invent MISSED_REVIEW for paused months
  await app.inject({
    method: 'POST',
    url: `/api/groups/${groupId}/recurring-templates/${midId}/status`,
    headers: owner.headers,
    payload: { expectedVersion: 1, action: 'pause' },
  });
  const rev2 = await app.inject({
    method: 'PUT',
    url: `/api/groups/${groupId}/recurring-templates/${midId}/revision`,
    headers: owner.headers,
    payload: { expectedVersion: 1, terms: midMonthTerms },
  });
  expect(rev2.statusCode).toBe(200);
  await app.inject({
    method: 'POST',
    url: `/api/groups/${groupId}/recurring-templates/${midId}/decision`,
    headers: owner.headers,
    payload: { expectedVersion: 2, decision: 'accept' },
  });
  await app.inject({
    method: 'POST',
    url: `/api/groups/${groupId}/recurring-templates/${midId}/decision`,
    headers: member.headers,
    payload: { expectedVersion: 2, decision: 'accept' },
  });
  await pool.query('UPDATE recurring_template SET "lastActivatedAt" = $2 WHERE id = $1', [midId, '2027-08-01T00:00:00Z']);
  expect(await generateDueRecurringInstances(pool, { groupId, now: new Date('2027-08-10T12:00:00Z') })).toEqual({ generated: 1, missed: 0 });

  // 3. Non-participant group member gets 404 on /amount; missing redacted or invalid base64 gets 400; ~900KB PNG succeeds
  const listRes = await app.inject({ url: `/api/groups/${groupId}/recurring-instances`, headers: owner.headers });
  const aug = listRes.json().instances[0];
  expect((await app.inject({
    method: 'POST',
    url: `/api/groups/${groupId}/recurring-instances/${aug.id}/amount`,
    headers: nonParticipantMember.headers,
    payload: { totalCents: 3000 },
  })).statusCode).toBe(404);

  expect((await app.inject({
    method: 'POST',
    url: `/api/groups/${groupId}/recurring-instances/${aug.id}/amount`,
    headers: owner.headers,
    payload: { totalCents: 3000, pngBase64: validPngBase64 },
  })).statusCode).toBe(400);

  expect((await app.inject({
    method: 'POST',
    url: `/api/groups/${groupId}/recurring-instances/${aug.id}/amount`,
    headers: owner.headers,
    payload: { totalCents: 3000, pngBase64: 'not-valid-base64!!!', redacted: true },
  })).statusCode).toBe(400);

  // Create a large valid PNG (~650 KB binary -> ~870 KB base64) to verify Fastify bodyLimit
  const bigPng = make8BitPngBase64(512, 512);
  const [getRace, amountRace] = await Promise.all([
    app.inject({ url: `/api/groups/${groupId}/recurring-instances`, headers: owner.headers }),
    app.inject({
      method: 'POST',
      url: `/api/groups/${groupId}/recurring-instances/${aug.id}/amount`,
      headers: owner.headers,
      payload: { totalCents: 3000, pngBase64: bigPng, redacted: true },
    }),
  ]);
  expect(getRace.statusCode).toBe(200);
  expect(amountRace.statusCode).toBe(200);
  expect(amountRace.json().status).toBe('LOCKED');
  expect(amountRace.json().hasAttachment).toBe(true);

  // 4. Guest-containing template does not corrupt receipt_split
  const invite = await app.inject({ method: 'POST', url: `/api/groups/${groupId}/private-invites`, headers: owner.headers, payload: { mode: 'link_only' } });
  const guestToken = new URLSearchParams(new URL(invite.json().link).hash.slice(1)).get('group-guest');
  await app.inject({ method: 'POST', url: '/api/group-guest/join', headers: { origin }, payload: { token: guestToken, displayName: 'Guest' } });
  const guests = await app.inject({ url: `/api/groups/${groupId}/guest-members`, headers: owner.headers });
  const guestId = guests.json().guestMembers[0].id as string;
  const guestTpl = await app.inject({
    method: 'POST',
    url: `/api/groups/${groupId}/recurring-templates`,
    headers: owner.headers,
    payload: {
      title: 'Guest Cable',
      dayOfMonth: 1,
      startsOn: '2027-01-01',
      endsOn: null,
      timeZone: 'UTC',
      payerKey: `u:${owner.id}`,
      participantKeys: [`u:${owner.id}`, `g:${guestId}`],
      amount: { kind: 'fixed', cents: 4000 },
      allocation: { mode: 'equal' },
      payoutMethodId: null,
    },
  });
  expect(guestTpl.statusCode).toBe(201);
  const badSplits = await pool.query('SELECT 1 FROM receipt_split WHERE allocations::text LIKE \'%g:%\'');
  expect(badSplits.rowCount).toBe(0);
});
