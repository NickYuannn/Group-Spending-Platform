import { RuleTester } from 'eslint';
import { afterAll, describe, it } from 'vitest';
// The rule is authored as an ESM .js module; import it directly.
// @ts-expect-error -- local JS rule module without type declarations.
import rule from './require-timestamptz.js';

// Drive ESLint's RuleTester with vitest's test hooks so the cases run under
// `npm test` (and therefore CI) and fail if the rule stops rejecting its
// prohibited pattern, is removed, or is misconfigured.
RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;
RuleTester.afterAll = afterAll;

const ruleTester = new RuleTester({
  languageOptions: { ecmaVersion: 2022, sourceType: 'module' },
});

ruleTester.run('require-timestamptz', rule as never, {
  valid: [
    // Canonical correct Drizzle usage from src/server/db/schema.ts.
    { code: "timestamp('createdAt', { withTimezone: true })" },
    { code: "timestamp('expiresAt', { withTimezone: true }).notNull()" },
    // Extra options alongside withTimezone: true are fine.
    { code: "timestamp('createdAt', { withTimezone: true, mode: 'date' })" },
    // Quoted key spelling is still accepted.
    { code: "timestamp('createdAt', { 'withTimezone': true })" },
    // Unrelated calls named timestamp-like but not the Drizzle column builder
    // with an analyzable object are not our concern; a non-object second arg
    // (e.g. a shared options variable) is skipped rather than guessed at.
    { code: "timestamp('createdAt', sharedTimestampOptions)" },
    { code: "timestamp('createdAt', { ...base, withTimezone: true })" },
    // A spread-only options object cannot be analyzed syntactically; skip it
    // instead of producing a false positive.
    { code: "timestamp('createdAt', { ...base })" },
    // Member calls like foo.timestamp(...) are a different API, not flagged.
    { code: "builder.timestamp('createdAt')" },
  ],
  invalid: [
    {
      // The exact lesson #28 defect: no options object at all.
      code: "timestamp('expiresAt')",
      errors: [{ messageId: 'missingOptions' }],
    },
    {
      code: "timestamp('expiresAt').notNull()",
      errors: [{ messageId: 'missingOptions' }],
    },
    {
      // Options present but withTimezone omitted.
      code: "timestamp('expiresAt', { mode: 'date' })",
      errors: [{ messageId: 'missingWithTimezone' }],
    },
    {
      // withTimezone explicitly false still produces `timestamp without time zone`.
      code: "timestamp('expiresAt', { withTimezone: false })",
      errors: [{ messageId: 'notTrue' }],
    },
    {
      code: "timestamp('expiresAt', { 'withTimezone': false })",
      errors: [{ messageId: 'notTrue' }],
    },
  ],
});
