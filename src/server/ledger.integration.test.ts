import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import {
  LedgerConflictError,
  hashIdempotencyPayload,
  readProposalLedger,
  recordAuditEvent,
  recordFundingEventAndLedger,
} from './ledger.js';
import { MockSandboxPaymentProvider } from './sandboxProvider.js';

const databaseURL = process.env.DATABASE_URL;
if (!databaseURL) throw new Error('DATABASE_URL is required for ledger integration tests');
const pool = new pg.Pool({ connectionString: databaseURL });
const provider = new MockSandboxPaymentProvider();

async function seedProposalFixture() {
  const buyerId = randomUUID();
  const memberId = randomUUID();
  const groupId = randomUUID();
  const proposalId = randomUUID();
  const v1Id = randomUUID();
  const v2Id = randomUUID();

  await pool.query(
    'INSERT INTO "user" (id, name, email) VALUES ($1, $2, $3), ($4, $5, $6)',
    [buyerId, 'Buyer', `buyer-${buyerId}@example.test`, memberId, 'Member', `member-${memberId}@example.test`],
  );
  await pool.query('INSERT INTO "group" (id, name, "ownerId") VALUES ($1, $2, $3)', [groupId, 'Ledger Group', buyerId]);
  await pool.query('INSERT INTO "membership" ("groupId", "userId") VALUES ($1, $2), ($1, $3)', [groupId, buyerId, memberId]);
  await pool.query(
    'INSERT INTO "proposal" (id, "groupId", "createdBy", status, "currentVersion") VALUES ($1, $2, $3, \'APPROVED\', 2)',
    [proposalId, groupId, buyerId],
  );
  await pool.query(
    `INSERT INTO "proposal_version" (id, "proposalId", version, item, "budgetCents", requirements, "productUrl", "totalCents", "allocationMode", "buyerId", "createdBy")
     VALUES
       ($1, $3, 1, 'Microwave', 12000, '', 'https://merchant.example/m', 10000, 'custom', $4, $4),
       ($2, $3, 2, 'Microwave', 12000, '', 'https://merchant.example/m', 10000, 'custom', $4, $4)`,
    [v1Id, v2Id, proposalId, buyerId],
  );
  const buyerParticipantId = randomUUID();
  const memberParticipantId = randomUUID();
  await pool.query(
    `INSERT INTO "transaction_participant" (id, "subjectType", "subjectId", kind, "userId", "displayName", status, "createdBy")
     VALUES ($1, 'proposal', $3, 'registered', $4, 'Buyer', 'active', $4),
            ($2, 'proposal', $3, 'registered', $5, 'Member', 'active', $4)`,
    [buyerParticipantId, memberParticipantId, proposalId, buyerId, memberId],
  );
  await pool.query(
    'INSERT INTO "proposal_participant" ("versionId", "participantId", "userId", "amountCents") VALUES ($1, $5, $3, 3000), ($1, $6, $4, 7000), ($2, $5, $3, 3000), ($2, $6, $4, 7000)',
    [v1Id, v2Id, buyerId, memberId, buyerParticipantId, memberParticipantId],
  );
  return { buyerId, memberId, groupId, proposalId, v1Id, v2Id };
}

describe('sandbox payment provider and immutable ledger', () => {
  afterAll(async () => {
    await pool.end();
  });

  it('records all simulated event types with exact ledger mappings and isolates versions', async () => {
    const f = await seedProposalFixture();
    const contributionId = randomUUID();
    const client = await pool.connect();
    try {
      const pending = provider.createContribution({ contributionId, amountCents: 7000, currency: 'USD', outcome: 'pending' });
      const r1 = await recordFundingEventAndLedger(client, {
        proposalId: f.proposalId, versionId: f.v1Id, contributionId, userId: f.memberId,
        idempotencyKey: `key-pend-${randomUUID()}`, requestHash: hashIdempotencyPayload({ step: 'pending' }),
        providerRef: pending.providerRef, eventType: pending.eventType, amountCents: 7000,
        reason: pending.reason, createdBy: f.memberId,
      });
      expect(r1.replayed).toBe(false);
      expect(r1.ledgerEntry).toMatchObject({ entryKind: 'deposit_pending', direction: 'memo', environment: 'sandbox', isSimulated: true });

      const failed = provider.createContribution({ contributionId: randomUUID(), amountCents: 7000, currency: 'USD', outcome: 'failed' });
      const r2 = await recordFundingEventAndLedger(client, {
        proposalId: f.proposalId, versionId: f.v1Id, contributionId: randomUUID(), userId: f.memberId,
        idempotencyKey: `key-fail-${randomUUID()}`, requestHash: hashIdempotencyPayload({ step: 'failed' }),
        providerRef: failed.providerRef, eventType: failed.eventType, amountCents: 7000,
        reason: failed.reason, createdBy: f.memberId,
      });
      expect(r2.ledgerEntry).toMatchObject({ entryKind: 'deposit_failed', direction: 'memo' });

      const succeeded = provider.settlePending({ contributionId, amountCents: 7000, currency: 'USD', outcome: 'succeeded' });
      const r3 = await recordFundingEventAndLedger(client, {
        proposalId: f.proposalId, versionId: f.v1Id, contributionId, userId: f.memberId,
        idempotencyKey: `key-succ-${randomUUID()}`, requestHash: hashIdempotencyPayload({ step: 'succeeded' }),
        providerRef: succeeded.providerRef, eventType: succeeded.eventType, amountCents: 7000,
        reason: succeeded.reason, createdBy: f.memberId,
      });
      expect(r3.ledgerEntry).toMatchObject({ entryKind: 'deposit_succeeded', direction: 'credit' });

      const refPending = provider.createRefund({ contributionId, amountCents: 7000, currency: 'USD', delayed: true, reason: 'Delayed cancel' });
      const r4 = await recordFundingEventAndLedger(client, {
        proposalId: f.proposalId, versionId: f.v1Id, contributionId, userId: f.memberId,
        idempotencyKey: `key-refp-${randomUUID()}`, requestHash: hashIdempotencyPayload({ step: 'refund_pending' }),
        providerRef: refPending.providerRef, eventType: refPending.eventType, amountCents: 7000,
        reason: refPending.reason, createdBy: f.memberId,
      });
      expect(r4.ledgerEntry).toMatchObject({ entryKind: 'refund_pending', direction: 'memo' });

      const refDone = provider.completeRefund({ contributionId, amountCents: 7000, currency: 'USD', reason: 'Completed cancel' });
      const r5 = await recordFundingEventAndLedger(client, {
        proposalId: f.proposalId, versionId: f.v1Id, contributionId, userId: f.memberId,
        idempotencyKey: `key-refd-${randomUUID()}`, requestHash: hashIdempotencyPayload({ step: 'refunded' }),
        providerRef: refDone.providerRef, eventType: refDone.eventType, amountCents: 7000,
        reason: refDone.reason, createdBy: f.memberId,
      });
      expect(r5.ledgerEntry).toMatchObject({ entryKind: 'refund_succeeded', direction: 'debit' });

      const v1Ledger = await readProposalLedger(client, f.proposalId, f.v1Id);
      const v2Ledger = await readProposalLedger(client, f.proposalId, f.v2Id);
      expect(v1Ledger.events).toHaveLength(5);
      expect(v1Ledger.ledgerEntries).toHaveLength(5);
      expect(v2Ledger.events).toHaveLength(0);
      expect(v2Ledger.ledgerEntries).toHaveLength(0);
    } finally {
      client.release();
    }
  });

  it('replays identical idempotency keys safely, rejects mismatched payloads, and handles concurrent races', async () => {
    const f = await seedProposalFixture();
    const contributionId = randomUUID();
    const key = `key-race-${randomUUID()}`;
    const payload = { proposalId: f.proposalId, versionId: f.v1Id, amountCents: 7000, outcome: 'succeeded' };
    const hash = hashIdempotencyPayload(payload);
    const created = provider.createContribution({ contributionId, amountCents: 7000, currency: 'USD', outcome: 'succeeded' });

    const attempt = async () => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const res = await recordFundingEventAndLedger(client, {
          proposalId: f.proposalId, versionId: f.v1Id, contributionId, userId: f.memberId,
          idempotencyKey: key, requestHash: hash, providerRef: created.providerRef,
          eventType: 'succeeded', amountCents: 7000, createdBy: f.memberId,
        });
        await client.query('COMMIT');
        return res;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    };

    const results = await Promise.all([attempt(), attempt(), attempt(), attempt()]);
    expect(results.filter(r => !r.replayed)).toHaveLength(1);
    expect(results.filter(r => r.replayed)).toHaveLength(3);
    const eventIds = new Set(results.map(r => r.event.id));
    expect(eventIds.size).toBe(1);

    const client = await pool.connect();
    try {
      await expect(
        recordFundingEventAndLedger(client, {
          proposalId: f.proposalId, versionId: f.v1Id, contributionId, userId: f.memberId,
          idempotencyKey: key, requestHash: hashIdempotencyPayload({ ...payload, amountCents: 5000 }),
          providerRef: created.providerRef, eventType: 'succeeded', amountCents: 5000, createdBy: f.memberId,
        }),
      ).rejects.toThrow(LedgerConflictError);

      const ledger = await readProposalLedger(client, f.proposalId, f.v1Id);
      expect(ledger.events).toHaveLength(1);
      expect(ledger.ledgerEntries).toHaveLength(1);
      const audits = await client.query('SELECT COUNT(*)::int AS cnt FROM "audit_event" WHERE "proposalId" = $1', [f.proposalId]);
      expect(audits.rows[0].cnt).toBe(1);
    } finally {
      client.release();
    }
  });

  it('preserves exact monotonic ordering for multiple transitions inside a single transaction', async () => {
    const f = await seedProposalFixture();
    const contributionId = randomUUID();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const sequence: Array<'pending' | 'succeeded' | 'refund_pending' | 'refunded'> = [
        'pending',
        'succeeded',
        'refund_pending',
        'refunded',
      ];
      for (const step of sequence) {
        await recordFundingEventAndLedger(client, {
          proposalId: f.proposalId,
          versionId: f.v1Id,
          contributionId,
          userId: f.memberId,
          idempotencyKey: `seq-${step}-${randomUUID()}`,
          requestHash: hashIdempotencyPayload({ step }),
          providerRef: `sim_seq_${step}`,
          eventType: step,
          amountCents: 7000,
          createdBy: f.memberId,
        });
      }
      await client.query('COMMIT');

      const ledger = await readProposalLedger(client, f.proposalId, f.v1Id);
      expect(ledger.events.map(e => e.eventType)).toEqual(sequence);
      expect(ledger.ledgerEntries.map(e => e.entryKind)).toEqual([
        'deposit_pending',
        'deposit_succeeded',
        'refund_pending',
        'refund_succeeded',
      ]);
      // All events inside a single transaction share createdAt, proving seq ordering is essential
      expect(new Set(ledger.events.map(e => e.createdAt)).size).toBe(1);
    } finally {
      client.release();
    }
  });

  it('enforces database-level immutability and sandbox CHECK constraints', async () => {
    const f = await seedProposalFixture();
    const contributionId = randomUUID();
    const client = await pool.connect();
    try {
      const created = provider.createContribution({ contributionId, amountCents: 7000, currency: 'USD', outcome: 'succeeded' });
      const rec = await recordFundingEventAndLedger(client, {
        proposalId: f.proposalId, versionId: f.v1Id, contributionId, userId: f.memberId,
        idempotencyKey: `key-imm-${randomUUID()}`, requestHash: hashIdempotencyPayload({ imm: true }),
        providerRef: created.providerRef, eventType: 'succeeded', amountCents: 7000, createdBy: f.memberId,
      });
      await recordAuditEvent(client, {
        proposalId: f.proposalId, versionId: f.v1Id, actorId: f.memberId, action: 'funding.test_audit',
      });

      await expect(client.query('UPDATE "funding_event" SET "amountCents" = 1 WHERE id = $1', [rec.event.id])).rejects.toThrow(/append-only/i);
      await expect(client.query('DELETE FROM "funding_event" WHERE id = $1', [rec.event.id])).rejects.toThrow(/append-only/i);
      await expect(client.query('UPDATE "ledger_entry" SET "amountCents" = 1 WHERE id = $1', [rec.ledgerEntry.id])).rejects.toThrow(/append-only/i);
      await expect(client.query('DELETE FROM "ledger_entry" WHERE id = $1', [rec.ledgerEntry.id])).rejects.toThrow(/append-only/i);
      await expect(client.query('UPDATE "audit_event" SET action = \'mutated\' WHERE "proposalId" = $1', [f.proposalId])).rejects.toThrow(/append-only/i);
      await expect(client.query('DELETE FROM "audit_event" WHERE "proposalId" = $1', [f.proposalId])).rejects.toThrow(/append-only/i);

      await expect(
        client.query(
          `INSERT INTO "funding_event" (id, "proposalId", "versionId", "contributionId", "userId", "idempotencyKey", "requestHash", "providerRef", "eventType", "amountCents", currency, environment, "isSimulated", "createdBy")
           VALUES ($1, $2, $3, $4, $5, $6, 'h', 'sim_1', 'succeeded', 100, 'USD', 'sandbox', false, $5)`,
          [randomUUID(), f.proposalId, f.v1Id, randomUUID(), f.memberId, `chk-sim-${randomUUID()}`],
        ),
      ).rejects.toThrow();

      await expect(
        client.query(
          `INSERT INTO "funding_event" (id, "proposalId", "versionId", "contributionId", "userId", "idempotencyKey", "requestHash", "providerRef", "eventType", "amountCents", currency, environment, "isSimulated", "createdBy")
           VALUES ($1, $2, $3, $4, $5, $6, 'h', 'sim_1', 'succeeded', 0, 'USD', 'sandbox', true, $5)`,
          [randomUUID(), f.proposalId, f.v1Id, randomUUID(), f.memberId, `chk-amt-${randomUUID()}`],
        ),
      ).rejects.toThrow();

      await expect(
        client.query(
          `INSERT INTO "funding_event" (id, "proposalId", "versionId", "contributionId", "userId", "idempotencyKey", "requestHash", "providerRef", "eventType", "amountCents", currency, environment, "isSimulated", "createdBy")
           VALUES ($1, $2, $3, $4, $5, $6, 'h', 'sim_1', 'succeeded', 100, 'EUR', 'sandbox', true, $5)`,
          [randomUUID(), f.proposalId, f.v1Id, randomUUID(), f.memberId, `chk-cur-${randomUUID()}`],
        ),
      ).rejects.toThrow();

      await expect(
        client.query(
          `INSERT INTO "funding_event" (id, "proposalId", "versionId", "contributionId", "userId", "idempotencyKey", "requestHash", "providerRef", "eventType", "amountCents", currency, environment, "isSimulated", "createdBy")
           VALUES ($1, $2, $3, $4, $5, $6, 'h', 'sim_1', 'succeeded', 100, 'USD', 'production', true, $5)`,
          [randomUUID(), f.proposalId, f.v1Id, randomUUID(), f.memberId, `chk-env-${randomUUID()}`],
        ),
      ).rejects.toThrow();

      await expect(
        client.query(
          `INSERT INTO "ledger_entry" (id, "proposalId", "versionId", "contributionId", "eventId", "userId", "entryKind", direction, "amountCents", currency, environment, "isSimulated")
           VALUES ($1, $2, $3, $4, $5, $6, 'deposit_succeeded', 'debit', 100, 'USD', 'sandbox', true)`,
          [randomUUID(), f.proposalId, f.v1Id, randomUUID(), rec.event.id, f.memberId],
        ),
      ).rejects.toThrow();

      await expect(client.query('TRUNCATE TABLE "ledger_entry"')).rejects.toThrow(/append-only/i);
    } finally {
      client.release();
    }
  });
});
