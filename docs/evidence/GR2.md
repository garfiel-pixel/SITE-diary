# GR2 — Invites, role × site scope, revocation and audit (C1) evidence

- **Date:** 23 December 2026
- **Phase:** C1 · Register cloud sync + RBAC (plan: `docs/architecture-map.html#access`)
- **Baseline:** `b752bcc` (A2). Same commit as GR1.
- **Result:** **PASS (server side)** — policy unit tests + API handler tests + live smoke.

## What shipped

| Area | Files |
|---|---|
| One pure scope resolver: roles `owner` (all sites), `pm` (assigned sites: read, pull, exceptions, export, verify receipts), `supervisor` (assigned sites: read, pull, push, create receipts), `auditor` (assigned sites: read, pull, exceptions, export, verify receipts); `scopeFor`, `canSeeSite`, `checkSite` → `forbidden_action` / `forbidden_site`, `checkAction` | `worker/src/policy.ts` |
| Identity is `(issuer, subjectId)` — never email. Invites carry `role`, `allSites`/`site_ids`, optional `display_name` + `email_hint` (delivery hint only), `expires_at` (default 72 h, max 720 h), `reason`, `created_by`; the plaintext code (`SD-XXXX-XXXX-XXXX`) is returned once and stored only as `sha256(CODE_PEPPER:code)` + last-4 `code_hint` | `worker/src/index.ts` (`handleBootstrap`, `handleCreateInvite`, `handleListInvites`, `handleRevokeInvite`, `handleRedeem`), `worker/src/http.ts` (`inviteCode`, `normaliseCode`) |
| One-time redemption: `RedemptionGate` Durable Object claims `invite:<id>` once and rate-limits 30 attempts/min/IP (`429 rate_limited`); D1 claim is a conditional `UPDATE … WHERE redeemed_at IS NULL AND revoked_at IS NULL AND expires_at >= ?` that runs before any user row is inserted | `worker/src/index.ts` (`RedemptionGate`, `handleRedeem`) |
| Sessions + devices: redeem returns a device credential **once** (stored hashed in `devices`) and sets an HttpOnly `SameSite=Lax; Secure` cookie `sd_session` (stored hashed in `sessions`); idle 14 days sliding, absolute ceiling 90 days; `POST /api/auth/logout` revokes the session | `worker/src/index.ts` (`authenticate`, `handleLogout`, `handleMe`), `worker/src/http.ts` |
| Revocation: `POST /api/admin/memberships/:id/revoke` (owner; cannot revoke self → `409 cannot_revoke_self`) marks the membership revoked and revokes all of that user's sessions and devices in one batch; the next request fails `401 invalid_credential` (device) / `401 session_revoked` (cookie) / `401 membership_revoked` (dead membership) | `worker/src/index.ts` (`handleRevokeMembership`) |
| Append-only `audit_log`: `org.bootstrap`, `invite.create`, `invite.redeem`, `invite.revoke`, `membership.revoke`, `session.revoke`, `movement.create`, `movement.reverse`, `count.post`, `export.csv`, `receipt.create`, `receipt.verify_failed`, `balances.rebuild` — each with actor, entity, site (when relevant), request id and JSON detail; owner-only `GET /api/admin/audit` | `worker/src/index.ts` |
| Scope applied on every read/write: push refuses the whole batch if any row names a site outside scope (`403 forbidden_site`, nothing written); pull, balances, movements, exceptions, export and receipts filter by the same resolver; a named `siteId` outside scope is `403` | `worker/src/index.ts` |

## Results (automated)

- `worker/tests/policy.test.ts` (2): matrix — no role gets more than its row; owners see all sites, scoped roles only their list.
- `worker/tests/api.test.ts`: invite lifecycle (validation, 720 h cap, 72 h default, list never exposes code/hash, revoke unredeemed, revoke redeemed 404, expired 410, replay 409); role matrix (12 forbidden-action checks across supervisor/pm/auditor); scoped pull/balances/movements/exceptions/export; cross-site push refused without partial writes; revoke self 409; revoked device + session fail on the next request; audit rows asserted for bootstrap, invite create/redeem/revoke, membership revoke.
- Live smoke: supervisor push to Site Y → 403; supervisor pull only Site X; supervisor exceptions/export/verify → 403; supervisor creates a receipt for Site X → 201; pm push → 403, pm exceptions → 200, pm audit → 403, pm verify → 200; auditor export contains only Site X rows; auditor invite → 403; auditor naming Site Y → 403 forbidden_site.

## Notes

- The Worker is on the Cloudflare free tier shape: D1 + SQLite-backed Durable Object + static assets; no R2/Queues yet.
- `x-bootstrap-secret` bootstrap is a one-time path: once an org exists every further call is `409 already_bootstrapped`.
- Rotating `CODE_PEPPER` invalidates all outstanding invite codes, sessions and device credentials (they are hashed with it).

- Follow-up: the client half (outbox, invite redeem, 409/401 UX, team panel) is covered by gate G26 — `docs/evidence/G26.md`.
