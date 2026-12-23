---
name: diary-gates
description: Use before claiming any phase or fix is done in the Pave-Con Site Diary app; explains the build, targeted Playwright, verify and evidence routine.
---

# Diary gates

Never say "done" without evidence.

1. `cd app && npm run build` — type-check and production build must pass.
2. `npm run test:unit` — pure domain tests (site keys, ledger maths).
3. Targeted Playwright first: `npx playwright test e2e/<gate>.spec.ts` (gates run against the built `dist` via `npm run preview` on port 4173; build before running).
4. Full gate run when the phase is ready: `npm run verify` — runs build, all Playwright gates, artifacts, Lighthouse and writes `artifacts/gates.txt`.
5. Write phase evidence to `docs/evidence/<GATE>.md`: date, commit, commands, results, deviations. Add a short entry to `app/NOTES.md` and update `docs/architecture-map.html` status.

Rules:

- One phase per change. Do not bundle R1 into M1.
- If an existing gate fails, fix the cause; do not delete or weaken the assertion. Update a test only when the agreed spec deliberately changed, and say so in the evidence.
- Screenshots/traces on failure are in `app/test-results/`; upload paths in CI are `app/playwright-report` and `app/test-results`.
- CI runs Playwright in parallel shards (core / ui / flows / multisite) plus a unit job. A shard failure is a gate failure.
- `app/NOTES.md` is the running decisions log; `docs/architecture-map.html` is the spec.
