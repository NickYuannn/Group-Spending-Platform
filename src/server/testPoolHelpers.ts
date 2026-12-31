import type pg from 'pg';

/** Thrown when a TRUNCATE unexpectedly succeeds — the append-only invariant is broken. */
class TruncateNotRejectedError extends Error {
  constructor(table: string) {
    super(`TRUNCATE on "${table}" was not rejected by the append-only trigger`);
    this.name = 'TruncateNotRejectedError';
  }
}

/**
 * Assert that `TRUNCATE` on an append-only table is rejected by its
 * `BEFORE TRUNCATE` trigger, without flaking under the shared-database parallel
 * test runner.
 *
 * `TRUNCATE` takes an ACCESS EXCLUSIVE lock and its append-only trigger only
 * fires once that lock is held. When another test file's transaction holds a
 * conflicting lock, Postgres can abort the statement with a transient
 * `deadlock detected` (40P01) or lock-timeout (55P03) BEFORE the trigger raises
 * its append-only error. That is a false negative, not an invariant failure.
 *
 * This bounds the lock wait (so a contended attempt fails fast instead of
 * escalating into a suite-wide deadlock) and retries only genuine transient
 * lock errors. It still proves the invariant: it resolves ONLY when the trigger
 * raises its append-only error, and throws if a TRUNCATE ever actually succeeds
 * (a dropped trigger must fail the test, not pass it).
 */
export async function expectTruncateRejectedAsAppendOnly(
  pool: pg.Pool,
  table: string,
  { attempts = 8, lockTimeout = '2s' }: { attempts?: number; lockTimeout?: string } = {},
): Promise<void> {
  const transientLockError = /deadlock detected|canceling statement due to lock timeout|could not obtain lock/i;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL lock_timeout = '${lockTimeout}'`);
      await client.query(`TRUNCATE TABLE "${table}" CASCADE`);
      // No error means the TRUNCATE was NOT rejected: a real invariant failure.
      // Signal it with a dedicated error type so the catch below cannot mistake
      // it for the trigger's own append-only rejection.
      throw new TruncateNotRejectedError(table);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      // A successful TRUNCATE (our sentinel) is always a failure — never swallow it.
      if (error instanceof TruncateNotRejectedError) throw error;
      // The append-only trigger raises SQLSTATE P0001 with message "Table % is append-only".
      const pgError = error as { code?: string; message?: string };
      const message = pgError.message ?? String(error);
      if (pgError.code === 'P0001' && /is append-only/i.test(message)) return; // Invariant enforced.
      if (transientLockError.test(message) && attempt < attempts) continue; // Retry contention.
      throw error;
    } finally {
      client.release();
    }
  }
  throw new Error(`TRUNCATE on "${table}" never acquired its lock to assert the append-only rejection`);
}
