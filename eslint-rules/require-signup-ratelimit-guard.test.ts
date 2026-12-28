import { RuleTester } from 'eslint';
import { afterAll, describe, it } from 'vitest';
// The rule is authored as an ESM .js module; import it directly.
// @ts-expect-error -- local JS rule module without type declarations.
import rule from './require-signup-ratelimit-guard.js';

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

const GUARD = 'await new Promise(resolve => setTimeout(resolve, 11_000));';
// Module-scope sign-up helper, mirroring how most real specs factor sign-up
// out of the test body (the marker lives here, not in the test callback).
const HELPER = `async function register(browser) {
  const page = await browser.newPage();
  await page.getByRole('button', { name: 'Create an account' }).click();
}`;

ruleTester.run('require-signup-ratelimit-guard', rule as never, {
  valid: [
    // Canonical: sign-up inline in the test, guard first.
    {
      code: `test('signs up', async () => {
        ${GUARD}
        await page.getByRole('button', { name: 'Create an account' }).click();
      });`,
    },
    // Plain numeric form (11000) is accepted.
    {
      code: `test('signs up', async () => {
        await new Promise(resolve => setTimeout(resolve, 11000));
        await page.getByRole('button', { name: 'Create an account' }).click();
      });`,
    },
    // Sign-up via a module-scope helper; the FIRST test carries the guard.
    // This is the common real-spec shape the rule must cover.
    {
      code: `${HELPER}
      test('does the flow', async ({ browser }) => {
        ${GUARD}
        await register(browser);
      });`,
    },
    // Multiple tests: only the first (serialized entry point) must carry the
    // guard; a later test that also signs up does not need its own.
    {
      code: `${HELPER}
      test('first', async ({ browser }) => {
        ${GUARD}
        await register(browser);
      });
      test('second', async ({ browser }) => {
        await register(browser);
      });`,
    },
    // Guard in a beforeEach hook that precedes the sign-up tests.
    {
      code: `${HELPER}
      test.beforeEach(async () => { ${GUARD} });
      test('flow', async ({ browser }) => { await register(browser); });`,
    },
    // A spec that does NOT register accounts needs no guard.
    {
      code: `test('reads health', async () => {
        await page.goto('/');
        await page.getByText('Create a group').click();
      });`,
    },
  ],
  invalid: [
    {
      // The exact lesson #79 defect: inline sign-up spec with no leading guard.
      code: `test('signs up', async () => {
        await page.getByRole('button', { name: 'Create an account' }).click();
      });`,
      errors: [{ messageId: 'missingGuard' }],
    },
    {
      // Sign-up via helper, first test missing the guard — the regression the
      // earlier (body-only) detection missed.
      code: `${HELPER}
      test('flow', async ({ browser }) => {
        await register(browser);
      });`,
      errors: [{ messageId: 'missingGuard' }],
    },
    {
      // First test lacks the guard even though a LATER test has it; the early
      // sign-up still trips the limit.
      code: `${HELPER}
      test('first', async ({ browser }) => {
        await register(browser);
      });
      test('second', async ({ browser }) => {
        ${GUARD}
        await register(browser);
      });`,
      errors: [{ messageId: 'missingGuard' }],
    },
    {
      // Guard present but not the first statement.
      code: `test('signs up', async () => {
        await page.goto('/');
        ${GUARD}
        await page.getByRole('button', { name: 'Create an account' }).click();
      });`,
      errors: [{ messageId: 'missingGuard' }],
    },
    {
      // Wrong delay is not the shared guard.
      code: `test('signs up', async () => {
        await new Promise(resolve => setTimeout(resolve, 5000));
        await page.getByRole('button', { name: 'Create an account' }).click();
      });`,
      errors: [{ messageId: 'missingGuard' }],
    },
    {
      // Registers accounts (helper present) but defines no test/hook at all.
      code: HELPER,
      errors: [{ messageId: 'noTest' }],
    },
  ],
});
