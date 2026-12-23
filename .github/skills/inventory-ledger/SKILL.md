---
name: inventory-ledger
description: Use for any Register stock item, movement, count, variance or dashboard-selector logic.
---

# Inventory ledger

- Diary and Register are separate ledgers. Diary "Materials delivered" rows are notes and never auto-deduct stock in v1.
- Balance identity: `On hand = Opening + Deliveries + Returns + Transfers in − Issues − Transfers out + Adjustments`. Tests must compare random ledgers against the independent sum.
- Movements are append-only. Corrections are reversal or adjustment rows, never edits. `qty` is positive; the movement type decides the sign.
- One unit per item, locked after creation. No negative stock: over-issue is blocked with a clear next step.
- Variance: `Expected = ledger balance at count start` (snapshot); `Variance = Counted − Expected`. Posting a count writes the count row plus one adjustment per non-zero line in one Dexie transaction, only if `movementSeq` still equals `baseMovementSeq`. Otherwise block with "recount or review".
- Reversal rules: never reverse a reversal; count-generated adjustments are never reversed (correct with a new count, reason "correcting prior count"); opening is reversible only while it is the only movement; manual adjustments are reversible once with a reason.
- Transfers: `transfer_out` + `transfer_in` linked by `transferId` in one transaction. No in-transit state in v1.
- Every movement/count gets a UUID `clientId` at creation. `clientId` uniqueness is enforced inside the same Dexie transaction as the write and the balance update. `rebuildBalances()` runs in that transaction and must equal incremental updates.
- `syncState` is transport only; ledger state is `stockCounts.status: draft|posted`. Sample register data is badged, deletable and excluded from real totals.
- Dashboard sentences come from `selectors.ts` / `describeStock()` only; no component invents a number.
