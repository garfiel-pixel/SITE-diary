# GR1 — Cloud register ledger + idempotent sync (C1) evidence

- **Date:** 23 December 2026
- **Phase:** C1 · Register cloud sync + RBAC (plan: `docs/architecture-map.html#access`, `#plan`)
- **Baseline:** `b752bcc` (A2, G24 green; CI run `51417860563` success on all 12 jobs).
- **Result:** **PASS (server side)** — `worker/tests` 35/35 (`npm test` in `worker/`), `tsc -p worker/tsconfig.json` clean, live smoke 55/55 against `https://site-diary.garfieldprocis.workers.dev`. Client sync + UI: in progress (see "Not in this step").

## What shipped

| Area | Files |
|---|---|
| D1 schema (16 tables, all `org_id`-scoped, append-only ledger): `orgs`, `users`, `memberships`, `membership_sites`, `invites`, `sessions`, `devices`, `stock_items`, `stock_locations`, `stock_levels`, `stock_movements` (`UNIQUE(org_id, client_id)`), `stock_counts` (`UNIQUE(org_id, client_id)`), `stock_count_lines`, `stock_balances`, `audit_log`, `receipts` | `worker/schema.sql` |
| Pure ledger rules: `applyMovement` (opening once, negative-stock block, unit lock, `client_id` replay → duplicate, adjustment needs reason + direction, return needs note, reversal needs reason + exact opposite + once, count adjustments never reversible), `applyTransferPair` (both legs or neither), `applyCount` (location cursor = sum of balance row sequences, same as the client's `locationMovementSeq`; stale → `count_stale` + current cursor; one adjustment per non-zero variance line; variance needs a reason), `projectBalances` (independent rebuild), `balanceRows`, `cloneLedger` | `worker/src/ledger.ts` |
| Worker API (`/api/*` runs first, everything else is the existing PWA): `GET /api/health`; `POST /api/sync/push` (≤1000 rows, scope-checked before any write, catalogue upserts, transfers paired first, plain movements in order, counts last, new rows + changed balances + audit rows in one D1 batch; replay = `duplicate` with the same server id; stale count → `409 count_stale` with `conflicts[{clientId,itemId,currentSeq}]` while other rows in the batch still store); `GET /api/sync/pull?since=&siteId=` (catalogue always, movements/counts newer than `since`, scoped); `GET /api/register/balances`, `GET /api/register/movements`; `POST /api/admin/rebuild` (owner; compares live vs projected, reports mismatches, repairs, audits) | `worker/src/index.ts`, `worker/src/http.ts` |
| Error envelope `{ ok:false, error:{ code, message, ...extra } }` for every failure; JSON `cache-control: no-store`; origin check on cookie writes (bearer device credentials are not ambient); `readJson` rejects arrays and bad JSON | `worker/src/http.ts` |
| Worker config: `main`, `assets.run_worker_first: ["/api/*"]`, `assets.binding: "ASSETS"`, D1 binding `DB` → `site-diary-db` (`66a2fcd8-b469-498d-9f6d-393c97c77422`), Durable Object `AUTH_GATE` → `RedemptionGate` (SQLite class, migration `v1`) | `wrangler.jsonc` |
| Tests: 5 ledger unit tests + 8 API handler tests against the real Worker fetch handler, an in-memory D1 built from `worker/schema.sql` via `node:sqlite`, and a storage-backed fake `RedemptionGate` | `worker/tests/ledger.test.ts`, `worker/tests/api.test.ts`, `worker/tests/helpers/memory-d1.ts` |

## Commands

```
cd worker && npm test                                   # 35 tests
cd app && npm run test:worker                           # same suite from the app folder
app/node_modules/.bin/tsc -p worker/tsconfig.json --noEmit
cd app && npm run deploy:worker                         # tsc --noEmit && vite build && wrangler deploy
npx wrangler d1 execute site-diary-db --remote --file ../worker/schema.sql --config ../wrangler.jsonc
```

## Results

- `worker/tests`: **35 tests, 35 pass** — ledger 5, policy 2, receipts 8, exceptions 6, http 6, api 8. No network, no Cloudflare account needed.
- Type-check: `tsc -p worker/tsconfig.json --noEmit` exit 0.
- Deploy: `Uploaded site-diary` — bundle 91.98 KiB (19.54 KiB gzip), assets 28 files, bindings `AUTH_GATE`, `DB`, `ASSETS`.
- Live smoke (55 checks, all PASS) on a freshly bootstrapped org: health; static PWA shell + SPA fallback + `sw.js` + manifest; bootstrap guards (403/400/409); one-time redeem (404/200/409, HttpOnly+SameSite=Lax+Secure cookie, hashed credential + token); `/api/me` bearer/cookie/401; catalogue push; opening + replay duplicate; mixed push with transfer pair + rejected over-issue; stale count 409 with cursor; count posted at the cursor; pull; balances; exceptions; CSV export; count + report receipts, idempotent replay, verify; audit; rebuild; role scoping for supervisor/pm/auditor; cross-origin cookie write 403; logout kills the session; unknown route 404.

## Notes

- The client sends `clientId` (UUID) on every register row; the server stores `id = input.id` when present, else `srv-<uuid>`. `client_id` is unique per org, so retries and duplicate tabs are safe.
- `baseMovementSeq` is a **location** cursor (sum of the location's balance row sequences), matching `locationMovementSeq()` in `app/src/register/ledger.ts`; the first draft of the server checked it per item and was corrected.
- A reversal requires a reason and refuses count-generated adjustments (`count_adjustment_not_reversible`) and reversals of reversals.
- Live database was wiped after the smoke run and the three secrets rotated; the deployment is left clean (`orgs: 0`).

## Not in this step

- The client half is now built and covered by **G26** (`docs/evidence/G26.md`): outbox/sync (`app/src/cloud/*`), redeem/sign-in screen, sync status, 409 review card, 401 pause, exceptions + receipts panel.
