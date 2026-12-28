/**
 * ESLint rule: require-timestamptz
 *
 * Safeguard for lesson #28 (docs/lessons.md): auth and expiry instants must be
 * stored as PostgreSQL `timestamptz`. A Drizzle `timestamp('col')` column
 * declared without `{ withTimezone: true }` maps to `timestamp without time
 * zone`, which silently discards offsets and shifted session expiry by five
 * hours on a non-UTC host, letting expired sessions be accepted.
 *
 * The pattern is identified purely from source syntax: a call to a function
 * named `timestamp` (the Drizzle import) whose options object argument is
 * missing, or lacks a `withTimezone: true` property. This does not inspect
 * types or runtime values, so it only reports the exact, reliably detectable
 * shape and does not guess intent.
 */

/** @type {import('eslint').Rule.RuleModule} */
export default {
  meta: {
    type: 'problem',
    docs: {
      description:
        'require Drizzle timestamp() columns to set { withTimezone: true } so instants are stored as timestamptz (lesson #28)',
    },
    schema: [],
    messages: {
      missingOptions:
        'Drizzle timestamp() column is missing { withTimezone: true }; store instants as timestamptz (lesson #28).',
      missingWithTimezone:
        'Drizzle timestamp() column must set withTimezone: true so instants are stored as timestamptz (lesson #28).',
      notTrue:
        'Drizzle timestamp() column must set withTimezone: true (not false) so instants are stored as timestamptz (lesson #28).',
    },
  },
  create(context) {
    function isWithTimezoneTrue(property) {
      if (property.type !== 'Property' || property.computed) return false;
      const key = property.key;
      const keyName =
        key.type === 'Identifier' ? key.name : key.type === 'Literal' ? key.value : null;
      if (keyName !== 'withTimezone') return false;
      const value = property.value;
      return value.type === 'Literal' && value.value === true;
    }

    function hasWithTimezoneKey(property) {
      if (property.type !== 'Property' || property.computed) return false;
      const key = property.key;
      const keyName =
        key.type === 'Identifier' ? key.name : key.type === 'Literal' ? key.value : null;
      return keyName === 'withTimezone';
    }

    return {
      CallExpression(node) {
        if (node.callee.type !== 'Identifier' || node.callee.name !== 'timestamp') return;
        // Drizzle signature: timestamp(name) or timestamp(name, options).
        // A spread options argument cannot be analyzed syntactically; skip it.
        const optionsArg = node.arguments[1];
        if (optionsArg === undefined) {
          context.report({ node, messageId: 'missingOptions' });
          return;
        }
        if (optionsArg.type !== 'ObjectExpression') return;
        if (optionsArg.properties.some(property => property.type === 'SpreadElement')) return;
        const withTimezone = optionsArg.properties.find(hasWithTimezoneKey);
        if (!withTimezone) {
          context.report({ node: optionsArg, messageId: 'missingWithTimezone' });
          return;
        }
        if (!isWithTimezoneTrue(withTimezone)) {
          context.report({ node: withTimezone, messageId: 'notTrue' });
        }
      },
    };
  },
};
