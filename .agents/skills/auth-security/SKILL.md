---
name: auth-security
description: Security checks for authentication handlers, origin validation, session expiry, and anti-enumeration.
---
# Authentication and security

**Trigger:** Changes touching authentication, sessions, origins, permissions, invitations, social requests, or user-visible lookups. **Inputs:** diff, `docs/PRD.md` §7, and relevant integration tests.

1. Reject mismatched `Origin` headers on state-changing authentication and API requests both before and after a session exists; do not assume the provider enforces origin policy on every endpoint (evidence: lesson #2).
2. Store session/verification expiry instants as `timestamptz` and verify expiry behavior across differing database and API time zones without forcing UTC solely to hide a failure (evidence: lesson #28).
3. Enforce server-side authorization on every group and purchase operation: `401` unauthenticated, `404` for outsiders (avoid existence leaks), `403` for unauthorized participants/roles.
4. Verify anti-enumeration across **companion read/list endpoints**, not just write endpoints (e.g., `POST /api/friends/requests` returning `202` must not leak pending outgoing targets in `GET /api/friends`; evidence: lesson #50).
5. Treat merchant/AI/external content as untrusted, validate HTTP(S) URLs, avoid SSRF, never log tokens/URLs/headers containing secrets, and never expose credentials to models or client code.

**Exit:** Negative auth, origin, cross-group, expiry, and anti-enumeration tests pass on real DB, or documented blocker. **Example:** Sending an untrusted `Origin` on sign-in returns `403` instead of `200`, and `GET /api/friends` omits pending outgoing targets.
