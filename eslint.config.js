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
);
