# GR4 — Manager exceptions queue (C2) evidence

- **Date:** 23 December 2026
- **Phase:** C2 · Manager exceptions + receipts (plan: `docs/architecture-map.html#plan`, `#access`)
- **Baseline:** `b752bcc` (A2). Same commit as GR1.
- **Result:** **PASS (server side)** — exception rule tests + API handler tests + live smoke. Manager UI: in progress.

## What shipped

| Area | Files |
|---|---|
| Pure rule engine `buildExceptions(input)`: every exception comes from one named rule, links to its source row and carries `{ id, rule, siteId, entityType, entityId, message, href }`; no rule → no exception | `worker/src/exceptions.ts` |
| Rules: `out` (active level, on-hand ≤ 0; suggests ordering `targetQty − onHand`), `low` (active level with `reorderLevel > 0`, on-hand ≤ reorder level), `variance` (posted counts, `|variance| > varianceThreshold`), `backdated_count` (posted more than `backdateDays` after the count date), `unreceived_transfer` (`transfer_out` with a `transferId` and no matching `transfer_in`, older than `unreceivedHours`). Inactive items, locations and levels are ignored; draft counts are ignored | `worker/src/exceptions.ts` |
| One scope filter (`allowedSites`) applies to every rule; results sorted by rule order then id | `worker/src/exceptions.ts` |
| `GET /api/manager/exceptions?siteId=&varianceThreshold=&backdateDays=&unreceivedHours=` — `pm`, `auditor`, `owner` only; supervisor → `403 forbidden_action`; `siteId` outside scope → `403 forbidden_site`; invalid numeric params fall back to defaults (0 / 7 / 24) | `worker/src/index.ts` (`handleExceptions`) |

## Results

- `worker/tests/exceptions.test.ts` (6): out/low only from active levels (missing balance → out, negative on hand → target + deficit, zero reorder level never low, inactive item/location/level ignored); variance strict `>` threshold and draft counts skipped; backdated boundary (7 days allowed, 8 flagged, draft never); unreceived transfer grace window and matching by `transferId`; scope filter across all rules; fixed ordering.
- `worker/tests/api.test.ts`: owner/pm/auditor see `low:blocks:sitex`, `low:cement:sitex`, `variance:cnt-x:cement`; supervisor 403; auditor `siteId=sitey` 403; `varianceThreshold=2` hides the −2 line; garbage params → defaults.
- Live smoke: `low,low,variance` for the seeded org.

## Follow-up (built later, same day)

- `missing_diary` and `stuck_draft` rules were added with the report ingest in **G29** (`docs/evidence/G29.md`): `missing_diary` for an active site without a submitted diary in the last `missingDiaryDays` (default 7), `stuck_draft` for a draft older than `draftHours` (default 48); both are covered by `worker/tests/exceptions.test.ts` and the G29 API test.
- Manager exceptions UI in the app was built as part of the “Sync & team” screen (gate G26, `docs/evidence/G26.md`), with the two diary rules listed alongside the original five.
