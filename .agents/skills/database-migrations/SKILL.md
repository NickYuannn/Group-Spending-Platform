---
name: database-migrations
description: Safeguards for Drizzle migrations, PostgreSQL timestamps, locking, and transient test fixtures.
---
# Database migrations and concurrency

**Trigger:** Changes under `src/server/db/`, `drizzle/`, `drizzle.config.ts`, `scripts/verify_migrations.mjs`, or expiring/contended SQL records. **Inputs:** diff, schema, migration journal, and target test database URL.

1. Normalize Windows fixture schema paths so Drizzle globs handle separators consistently, and test generation plus repeated application against a disposable real PostgreSQL database (evidence: lesson #1, `npm run test:integration`).
2. Place transient integration fixtures outside linted and built source trees (e.g., ignored dependency directory) and confirm ESLint ignores them so concurrent checks do not race cleanup (evidence: lesson #1).
3. When branches add migrations concurrently, regenerate the later migration against the merged history and test on a fresh empty database; never reuse a mismatched Drizzle journal as evidence.
4. Store auth and expiry instants as `timestamptz` and test acceptance/rejection and expiry epochs across UTC and non-UTC process zones (evidence: lesson #28).
5. For expiring or contended records, acquire the row lock (`FOR UPDATE`) first, read current state in a separate statement after waiting (evidence: lesson #6), and compare expiry against `clock_timestamp()` rather than transaction-start `NOW()` (evidence: lesson #3).
6. For append-only/immutable ledger tables, order event queries by a monotonic sequence column (`seq`), never by `createdAt` + random UUID.

**Exit:** Fresh migration + idempotent reapplication + concurrency/expiry checks pass, or documented blocker. **Example:** An expiring invitation or funding window evaluates `expiresAt <= clock_timestamp()` after acquiring `FOR UPDATE`, failing closed on contention.
