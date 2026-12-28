import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import globals from 'globals';
import local from './eslint-rules/index.js';

export default tseslint.config(
  { ignores: ['dist/**', 'node_modules/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  { languageOptions: { globals: { ...globals.browser, ...globals.node } } },
  {
    // Enforce the timestamptz safeguard (lesson #28) where Drizzle's
    // timestamp() column builder is used. Scoped to the schema so the rule
    // only sees the intended API and not unrelated `timestamp` identifiers.
    files: ['src/server/db/schema.ts'],
    plugins: { local },
    rules: { 'local/require-timestamptz': 'error' },
  },
  {
    // Enforce the Better Auth sign-up rate-limit guard (lesson #79) in E2E
    // specs that register accounts. Scoped to e2e spec files so the rule only
    // inspects the Playwright test/hook structure.
    files: ['e2e/**/*.e2e.ts'],
    plugins: { local },
    rules: { 'local/require-signup-ratelimit-guard': 'error' },
  },
);
