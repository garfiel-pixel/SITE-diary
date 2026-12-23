# GR5 — Signed Field Receipts (C2) evidence

- **Date:** 23 December 2026
- **Phase:** C2 · Manager exceptions + receipts (plan: `docs/architecture-map.html#plan`, `#access`)
- **Baseline:** `b752bcc` (A2). Same commit as GR1.
- **Result:** **PASS (server side)** — receipt unit tests + API handler tests + live smoke. Manager UI: in progress.

## What shipped

| Area | Files |
|---|---|
| `canonicalJson` (sorted keys, no whitespace, `undefined` dropped), `sha256Hex`, `hmacHex` (WebCrypto HMAC-SHA256), `timingSafeEqual` | `worker/src/receipts.ts` |
| `buildReceipt(input, key, now, id?)`: payload hash = `sha256(canonicalJson(payload))`; totals recomputed by the server (`computeTotals`); attachment hashes sorted; signature = `HMAC-SHA256(AUDIT_KEY, canonicalJson({ kind, sourceId, revision, siteId, actorUserId, payloadHash, totals, attachmentHashes }))`; refuses to sign without a key | `worker/src/receipts.ts` |
| `verifyReceipt(stored, key)`: recomputes the payload hash (mismatch → `payload_tampered`), then the signature over the stored metadata + recomputed hash (mismatch → `signature_invalid`); missing key → `missing_key` | `worker/src/receipts.ts` |
| `POST /api/receipts` (supervisor/owner): `kind: "count"` builds the payload from the stored count + lines (never from the client); `kind: "report"` requires a client payload + `siteId`; same `(org, kind, source, revision)` → `200 { duplicate: true, receipt }` (no `orgId` leak); new → `201` + `receipt.create` audit | `worker/src/index.ts` (`handleCreateReceipt`) |
| `GET /api/receipts` (scoped summary list, no signature), `GET /api/receipts/:id` (full receipt, scoped), `POST /api/receipts/:id/verify` (pm/auditor/owner): `200 { verified: true, payloadHash, receiptId }` or `422 { verified: false, error.code }` + `receipt.verify_failed` audit | `worker/src/index.ts` |
| Totals: count → `lines`, `varianceLines`, `expected`, `counted`, `variance`, `absVariance`; report → `workforce` (a + b), `hours`, `materials`, `photos` | `worker/src/receipts.ts` |

## Results

- `worker/tests/receipts.test.ts` (7): canonical JSON order-independence; known SHA-256 vector + HMAC + constant-time compare; count totals (incl. bad shapes); report totals; reproducible signature with sorted attachment hashes; empty-key refusal and `undefined` payload → `null`; tamper matrix — payload edited → `payload_tampered`; payload + hash recomputed → `signature_invalid`; totals / revision / actor / site / source / attachments / kind edited → `signature_invalid`; signature edited or truncated → `signature_invalid`; wrong key → `signature_invalid`; missing key → `missing_key`; re-ordered payload keys still verify.
- `worker/tests/api.test.ts`: count receipt payload matches stored count + lines (sorted by item); totals `{lines:2, varianceLines:1, expected:20, counted:18, variance:-2, absVariance:2}`; replay 200 duplicate; revision 2 is a new signed snapshot; report receipt `{workforce:3, hours:19.5, materials:2, photos:1}`; scoped list/get; pm/auditor verify 200; supervisor verify 403; tampered payload → 422 `payload_tampered` + audit; tampered signature / totals → `signature_invalid`; different `AUDIT_KEY` → `signature_invalid`; missing `AUDIT_KEY` → `500 not_configured`.
- Live smoke: count receipt 201, duplicate 200, verify 200 with matching hash, report receipt totals 2 people / 15.5 hours, supervisor revision 2 receipt 201, pm verify 200.

## Notes

- Receipts are snapshots, not a ledger: no blockchain, no proof-of-work. The trust anchor is the Worker's `AUDIT_KEY` secret plus the append-only `receipts` row; a database edit that changes the payload, totals, metadata or signature is detected.
- `AUDIT_KEY` rotation makes older receipts fail verification (`signature_invalid`) — keep the key stable in production.

- Follow-up: the client receipts panel + verify/tamper states are covered by gate G26 — `docs/evidence/G26.md`.
