/**
 * Local ESLint plugin holding project-specific rules that enforce verified
 * safeguards from docs/lessons.md where the problematic pattern is reliably
 * detectable from source syntax.
 *
 * Each rule maps to a lesson and is covered by positive/negative tests in the
 * matching `*.test.ts` file (run under `npm test`). See README.md
 * ("Custom ESLint rules") for the rule-to-lesson index and test command.
 */
import requireTimestamptz from './require-timestamptz.js';
import requireSignupRatelimitGuard from './require-signup-ratelimit-guard.js';

export const rules = {
  'require-timestamptz': requireTimestamptz,
  'require-signup-ratelimit-guard': requireSignupRatelimitGuard,
};

export default { rules };
