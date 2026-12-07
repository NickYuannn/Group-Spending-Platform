# Collaborative Group Purchasing

> Find the best deal. Agree on the split. Buy together.

An AI-assisted group shopping platform for roommates, friends and families. Instead of buying first and chasing reimbursements later, groups decide what to buy, negotiate contributions and approve a shared purchase before checkout.

## Status

Planning / pre-MVP. No live payment processing, bank accounts, card storage or automated merchant checkout is implemented. The repository name is temporary; product branding is undecided.

## Example

Four roommates need a microwave. One creates a request with a budget. The shopping assistant compares available products and links to retailers. The group selects a $100 option and agrees to $25 each (or negotiates a different split). In sandbox mode, each member simulates funding their contribution. Once the funding rules pass, a designated buyer can simulate checkout and settlement. In a real shopping pilot, the buyer instead visits the merchant and members arrange payment externally; the app cannot verify or guarantee those funds.

## MVP scope

- Real: accounts, persistent groups, invitations, purchase proposals, product search, equal/custom splits, counteroffers, versioned approvals and purchase history.
- Manual: buyer selection, merchant checkout, receipt confirmation and external reimbursement reporting.
- Sandbox only: deposits, funding verification, settlement, failed transfers and refunds.
- Later: regulated money movement, purchase verification, personal-card rewards optimization, authorized automated checkout and merchant integrations.

## Proposed architecture

Responsive web app with React, TypeScript and Tailwind; Node.js/Fastify API; PostgreSQL and Drizzle; Supabase Auth; a server-side shopping provider; and a mock payment provider behind a replaceable interface. Vitest and Playwright for testing. These are proposed choices, not installed dependencies.

Keep approval, pricing arithmetic, permissions and funding rules deterministic on the server. AI recommends products; it cannot approve spending, change contributions or move funds. Never store raw card numbers or bank credentials.

## Documentation

- [Product requirements document](docs/PRD.md): requirements, acceptance criteria, lifecycle, validation and roadmap.

## Getting started

Application scaffolding has not yet been created. Setup commands and environment variable documentation will be added with the foundation implementation. Do not use real financial credentials in the sandbox.

Developers and coding agents should start with [AGENTS.md](AGENTS.md) and the [workflow and skill onboarding guide](docs/workflow.md). Lessons are recorded in [docs/lessons.md](docs/lessons.md). The review and merge gates described there are currently instruction-only.

## Development roadmap

1. Foundation: authentication, groups and invitations.
2. Purchase proposals, splits, negotiation and approvals.
3. Shopping discovery and retailer links.
4. Sandbox funding ledger and settlement state machine.
5. Manual checkout, history and pilot analytics.
6. Pilot validation; investigate financial partners only if results justify it.

## Business model

Test disclosed affiliate commissions from qualifying retailer referrals. Evaluate merchant partnerships and group-checkout APIs later. Affiliate eligibility, payment-provider approval and unit economics remain unvalidated.
