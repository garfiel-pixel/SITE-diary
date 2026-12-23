# GR3 — Server balance projection, rebuild and scope-safe reads (C1) evidence

- **Date:** 23 December 2026
- **Phase:** C1 · Register cloud sync + RBAC (plan: `docs/architecture-map.html#access`)
- **Baseline:** `b752bcc` (A2). Same commit as GR1.
- **Result:** **PASS (server side)** — ledger projection tests, API handler tests, live smoke.

## What shipped

| Area | Files |
|---|---|
| The client never sends an authoritative balance. `stock_balances` is a projection the Worker recomputes from the append-only `stock_movements` inside the same D1 batch as the new rows (changed pairs only) | `worker/src/index.ts` (`handlePush`) |
| `projectBalances(movements)` rebuilds every `(item, location)` pair independently (sorted by `createdAt`, `id`; reversals take the negative of the original's effect; missing reversal targets contribute 0) | `worker/src/ledger.ts` |
| `POST /api/admin/rebuild` (owner only): compares live `stock_balances` with the projection, returns `{ rows, mismatches:[{itemId,locationId,live,rebuilt}] }`, upserts the projected rows, writes `balances.rebuild` audit | `worker/src/index.ts` (`handleRebuild`) |
| Every ledger write is replay-safe: `INSERT OR IGNORE` on `stock_movements` + `UNIQUE(org_id, client_id)`, duplicate detection by `clientId` before any state change, transfers paired atomically | `worker/src/index.ts`, `worker/src/ledger.ts` |
| Read endpoints scoped by the same resolver: `GET /api/sync/pull`, `GET /api/register/balances`, `GET /api/register/movements`, `GET /api/manager/export` (CSV, audited `export.csv` with row count) | `worker/src/index.ts` |

## Results

- `worker/tests/ledger.test.ts`: after every single movement the incremental balance map equals the independent projection (on-hand, sequence, last-movement time); reversal restores stock and stays consistent; count posting writes exactly one adjustment per non-zero variance line; zero-variance lines do not move the cursor; replay returns the same row and the same state object.
- `worker/tests/api.test.ts`: replay of a movement leaves `stock_movements` at 1 row and `movement.create` audit at 1; balance after opening 100 + receipt 40 − issue 35 + return 5 − 2 + 3 = 111 at sequence 6; reversal → 146 at sequence 7; count adjustment → 27 at sequence 3; drifted `stock_balances` (999 / seq 5) is reported as `{ live: 999, rebuilt: 100 }` and repaired, ledger rows untouched; export CSV header + scoped rows + audit counts (4 vs 5 rows).
- Live smoke: balances at Site X (cement 18, blocks 5), rebuild returns `mismatches: []` and 3 projected rows.

## Notes

- `lastMovementAt` is `max(existing, movement.createdAt)` so out-of-order client timestamps never move it backwards.
- Quantity rounding is 3 decimals (`roundQty`) on the server, matching the client ledger.

- Follow-up: the client outbox and stale-count review card are covered by gate G26 — `docs/evidence/G26.md`.
