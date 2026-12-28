/**
 * ESLint rule: require-signup-ratelimit-guard
 *
 * Safeguard for lesson #79 (docs/lessons.md): every Playwright E2E spec that
 * registers accounts must begin with the shared rate-limit guard
 * `await new Promise(resolve => setTimeout(resolve, 11_000))`. Without it the
 * serialized single-IP suite trips Better Auth's three-sign-ups-per-IP-per-ten-
 * seconds limit (HTTP 429) depending on alphabetical run order.
 *
 * The pattern is identified from source syntax at file scope. A spec file
 * "registers accounts" when the sign-up button marker ('Create an account')
 * appears anywhere in the file; this holds whether the sign-up runs inline in a
 * test or through a module-scope helper (e.g. register()/openSession()), which
 * is how most specs are written. When a file registers accounts, the FIRST
 * top-level test()/test.beforeEach()/test.beforeAll() callback in source order
 * is the entry point of the serialized file and must begin with the ~11s guard.
 * The rule is scoped to e2e spec files via eslint.config.js, so it only sees
 * the intended Playwright API and does not guess at intent elsewhere.
 */

const SIGNUP_MARKER = 'Create an account';
const GUARD_DELAY_MS = 11000;

/** @type {import('eslint').Rule.RuleModule} */
export default {
  meta: {
    type: 'problem',
    docs: {
      description:
        'require an E2E spec that registers accounts to begin its first test/hook with the 11s Better Auth sign-up rate-limit guard (lesson #79)',
    },
    schema: [],
    messages: {
      missingGuard:
        "This E2E spec registers accounts, so its first test/hook must begin with the rate-limit guard `await new Promise(resolve => setTimeout(resolve, 11_000))` (lesson #79).",
      noTest:
        'This E2E spec registers accounts but defines no test/hook to carry the rate-limit guard (lesson #79).',
    },
  },
  create(context) {
    const sourceCode = context.sourceCode ?? context.getSourceCode();

    function isTestOrHookCall(node) {
      const callee = node.callee;
      if (callee.type === 'Identifier' && callee.name === 'test') return true;
      if (
        callee.type === 'MemberExpression' &&
        !callee.computed &&
        callee.object.type === 'Identifier' &&
        callee.object.name === 'test' &&
        callee.property.type === 'Identifier' &&
        (callee.property.name === 'beforeEach' || callee.property.name === 'beforeAll')
      ) {
        return true;
      }
      return false;
    }

    function getCallbackBody(node) {
      // The Playwright callback is the last function argument.
      for (let i = node.arguments.length - 1; i >= 0; i -= 1) {
        const arg = node.arguments[i];
        if (
          (arg.type === 'ArrowFunctionExpression' || arg.type === 'FunctionExpression') &&
          arg.body.type === 'BlockStatement'
        ) {
          return arg.body;
        }
      }
      return null;
    }

    /** True if the statement is `await <expression that calls setTimeout(_, 11_000)>`. */
    function isGuardStatement(statement) {
      if (!statement || statement.type !== 'ExpressionStatement') return false;
      const expression = statement.expression;
      if (expression.type !== 'AwaitExpression') return false;
      const stack = [expression.argument];
      while (stack.length > 0) {
        const current = stack.pop();
        if (!current || typeof current.type !== 'string') continue;
        if (
          current.type === 'CallExpression' &&
          current.callee.type === 'Identifier' &&
          current.callee.name === 'setTimeout'
        ) {
          const delay = current.arguments[1];
          if (delay && delay.type === 'Literal' && delay.value === GUARD_DELAY_MS) return true;
        }
        for (const key of Object.keys(current)) {
          if (key === 'parent') continue;
          const value = current[key];
          if (Array.isArray(value)) {
            for (const item of value) {
              if (item && typeof item.type === 'string') stack.push(item);
            }
          } else if (value && typeof value.type === 'string') {
            stack.push(value);
          }
        }
      }
      return false;
    }

    // Collect the first top-level test/hook call in source order, and whether
    // this file registers accounts at all. Reported once per file in Program:exit.
    let firstTestCall = null;
    let registersAccounts = false;

    return {
      Program() {
        registersAccounts = sourceCode.getText().includes(SIGNUP_MARKER);
      },
      CallExpression(node) {
        if (!registersAccounts) return;
        if (!isTestOrHookCall(node)) return;
        if (firstTestCall === null || node.range[0] < firstTestCall.range[0]) {
          firstTestCall = node;
        }
      },
      'Program:exit'(program) {
        if (!registersAccounts) return;
        if (firstTestCall === null) {
          context.report({ node: program, messageId: 'noTest' });
          return;
        }
        const body = getCallbackBody(firstTestCall);
        if (!body) {
          context.report({ node: firstTestCall, messageId: 'noTest' });
          return;
        }
        if (!isGuardStatement(body.body[0])) {
          context.report({ node: body.body[0] ?? body, messageId: 'missingGuard' });
        }
      },
    };
  },
};
