# NOTES — assumptions, verification and scope

## Grounded conversation — implemented 23 Dec 2026 (gate G32)

The assistant now holds a short, bounded conversation grounded in the live dashboard snapshot.

- **Conversation state (`src/assistant/conversation.ts`, pure):** `recentTurns()` keeps the newest
  complete turns within `MAX_HISTORY_TURNS = 6` and `MAX_HISTORY_CHARS = 2000` (the newest turn is
  always kept); `toMessages()` / `formatHistory()` flatten kept turns into user/assistant messages.
  The sheet keeps `turns` in component state, resets them on close and on any L0 action, and offers a
  Clear conversation chip (`assistant-ask-clear`). Earlier turns render as `assistant-turn` cards;
  the latest answer keeps the existing `assistant-ask-answer` / `assistant-ask-text` testids with
  `data-intent`, `data-source="model|rules"` and a source line (`assistant-ask-source`).
- **Multi-turn adapter (`src/assistant/model.ts`):** `chat(question, facts, history, opts)` sends
  hard rules, a read-only FACTS block, bounded HISTORY and the question last (`chatPrompt`), with
  temperature 0.2. One retry without history on a plain failure (e.g. context overflow); timeout
  and abort are not retried. `retain()` keeps the shared session alive while the sheet is open
  (`destroy()` on close still tears it down once); the 60 s idle timer remains a backstop only.
  `ModelBackend` (`types.ts`) is the backend contract and `model.ts` exports the shipped `backend`
  object, so a self-hosted or cloud adapter can be swapped in behind the same
  probe/prepare/tidy/summarise/draftMovement/chat/retain/destroy surface without touching the
  sheet, guard, validator or router. No self-hosted or cloud adapter is enabled: offline-first and
  privacy keep the Prompt API as the only shipped backend.
- **Grounded hybrid routing (`src/assistant/answer.ts`, pure):** `buildFacts(snapshot)` is built
  from the same selectors as the Overview (briefing, order list, shared `describeVariance`
  sentence, diaries, stock lines, totals). `finaliseAnswer()` accepts a model reply only when it is
  non-empty, ≤ `MAX_ANSWER_CHARS = 600`, not a refusal, has no spelled-out number words
  (`zero|one|…|million`, which would bypass the numeric guard), and every number in it appears in
  the facts (`isGrounded`); otherwise the exact rules answer from `router.ts` is shown and a quiet
  notice explains why. **Live-snapshot check:** `groundModelTurn()` validates a reply against the
  snapshot current at completion (not the one captured when the question was typed) and stores the
  facts block as `factsKey`; `turnMatchesSnapshot()` expires a model turn whenever the live facts
  differ, and the sheet recomputes that turn from the live snapshot as a rules answer. Rules turns
  always recompute live. An unclear rules question may be answered by the model when grounded
  (`intent: "model"`). Chat never writes: `recordMovement` is still called once inside
  `confirmDraft` only.
- **Sheet (`src/assistant/AssistantSheet.tsx`):** Ask stays in the same block after the L1 section
  (G24 Tab order unchanged); while the model is thinking, submit/examples are disabled and
  `assistant-ask-thinking` shows. Model timeout/failure appends the rules answer with a notice
  instead of blocking; abort on close cancels an in-flight chat. No network, no hard-coded colours,
  no motion, tokens only.
- **Tests:** `app/scripts/assistant-chat.test.ts` (9 tests: history bounds, facts, number guard,
  spelled-number rejection, refusals/length, prompt shape, retry without history,
  timeout/abort/unavailable, retained session and backend contract, live-snapshot validation and
  facts-key expiry, static guardrails) → `npm run test:unit` 67 tests. Gate G32
  (`app/e2e/g32-chat.spec.ts`): follow-up sends history, session reused, grounded model replies
  accepted, unclear question answered when grounded, invented number and model failure fall back
  to rules with notices, Clear conversation resets history, offline still answers with zero `/api/`
  calls, axe light/dark, 48/56 px targets, Escape destroys the session and returns focus. CI adds
  shard `chat`; `verify.mjs` `gateOrder` includes G32.
- **Not in this slice:** self-hosted weights (Qwen/Gemma via WebGPU/WASM), cloud inference through
  the Worker, persisted conversations across sheet close/reload. Evidence: `docs/evidence/G32.md`.
- **Deployed 23 Dec 2026:** CI run `51499163822` (19/19 jobs, new `chat` shard green); version
  `517ec2c0-3a99-4a82-add5-b0599a8456b5`; live smoke clean (`orgs: 0`), `AssistantSheet` chunk
  serves `assistant-conversation` / `assistant-ask-clear` / `assistant-ask-source`; `assistant-model`
  still excluded from `sw.js`.
- **Live-snapshot hardening deployed 23 Dec 2026:** commit `21d662e`, CI run `51502873365`
  (19/19 jobs green), version `996851a8-6a1a-4ece-a646-7bb5bc81752f`; live smoke clean
  (`orgs: 0`), `/` serves `index-DswFNns_.js`, sheet chunk `AssistantSheet-DPgpd2rn.js` serves
  the conversation markers and live-rules fallback copy, `assistant-model` still excluded from
  `sw.js`.

## Remaining cloud + assistant + overview work — implemented 23 Dec 2026 (gates G27–G31)

After G26 the remaining items were built on top of `65e21d6`:

- **G27 — Team & admin (`#/admin`, `app/src/cloud/AdminScreen.tsx`):** the owner's page on the existing invite-code
  sign-in (no Google auth). Generate a one-time invite code with role + site scope (all-sites needs a second
  confirmation), see the code once in a card, revoke invites and people, read the audit log, rebuild balances.
  Client helpers in `app/src/cloud/api.ts` (`cloudAdminInvites`, `cloudCreateInvite`, `cloudRevokeInvite`,
  `cloudAdminMembers`, `cloudRevokeMembership`, `cloudAdminSites`, `cloudAdminAudit`, `cloudRebuild`,
  `inviteStatus`). Entry chip `cloud-admin` on Sync & team (owners only). Gate G27 (`e2e/g27-admin.spec.ts`).
- **G28 — two-way pull merge (`app/src/cloud/outbox.ts` `applyPull`):** one Dexie transaction merges server
  items/locations/levels, movements, counts and reports; local `pending`/`failed` rows and local drafts are never
  overwritten; sample flags stay local; unknown references are skipped; `rebuildBalances()` runs after the
  transaction. Unit tests in `scripts/cloud.test.ts`.
- **G29 — report ingest + photo storage + diary exceptions:** D1 tables `reports` and `report_photos`
  (`worker/schema.sql`); `POST /api/reports` (revisioned, duplicate-safe, hashes, limits 600 KB payload / 1.5 MB
  photo / 20 photos), `GET /api/reports`, `GET /api/reports/:id`, `GET /api/reports/:id/photos/:photoId`;
  `GET /api/sync/pull` also returns `reports`. **Photos are stored in D1 BLOB (`report_photos.data`), not R2** — no
  new Cloudflare binding was needed; limits are enforced in the Worker. Exceptions gain `missing_diary` (default 7
  days) and `stuck_draft` (default 48 h). Client: `cloudSubmitReport` / `cloudReports` / `cloudReport`,
  `submitReportToCloud` (payload + base64 photos → signed report receipt), “Submit to office” chip on the diary
  (`diary-submit`, matched to a register site via `submitLocation`), Sync & team merges team diaries. Gate G29
  (`e2e/g29-reports.spec.ts`), worker tests 39, unit 58.
- **G30 — stronger rules assistant:** `askAssistant(question, snapshot)` in `app/src/assistant/router.ts` answers
  typed questions (help, order overall/per location, variance, diaries today, briefing, stock by site/item/both,
  unclear with examples) using only selector text; `ASK_EXAMPLES`; the sheet gains an “Ask about your numbers”
  block (input + Ask + example chips, answer card `assistant-ask-answer` / `assistant-ask-text`) after the L1
  section so the G24 Tab order is unchanged. Note parser understands more verbs, unit spellings (`normaliseUnit`)
  and trailing punctuation; model prompts tightened (no new facts, no invented quantities). Gate G30
  (`e2e/g30-assistant.spec.ts`).
- **G31 — Overview redesign:** header with date kicker and large display title, black KPI band (attention /
  lines to order / diaries today), attention rows with a tone stripe, order list card with the copy (single accent
  button) + share controls inside it, 2-per-row quick action tiles (dark “New diary” tile), variance card.
  All G21 testids and wording preserved; new testids `overview-kpis`, `overview-kpi-attention|order|diaries`,
  `overview-quick`. Gate G31 (`e2e/g31-overview.spec.ts`).
- **CI/verify:** `verify.mjs` `gateOrder` adds G29, G30, G31; CI e2e shards add `admin`, `reports`, `ask`,
  `overview`.
- **Bundle headroom (same day):** route screens are now code-split in `src/App.tsx` (`React.lazy` for RegisterHome,
  ItemDetail, VarianceReport, RecoveryScreen, Overview, CloudScreen, AdminScreen, DiaryScreen, DateLanding; Home is
  the only screen in the initial chunk). Each screen loads its own chunk on first visit and Workbox precaches those
  chunks for offline use; `ScreenReady` moves focus to the screen heading after a lazy chunk resolves. Initial JS
  dropped from **178.1 KB to 113.2 KB gzip** (budget 180 KB). G26/G27 static checks now assert the lazy import of
  `CloudScreen` / `AdminScreen` instead of a static import. CI run `51481976430` (attempt 2 green; attempt 1 hit a
  G20 sheet-close flake that passed on rerun and 3 local repeats); deployed version
  `7598b7df-b0d7-4d84-9d82-68103aa11245`; live `/` serves `index-BgGwItKh.js` (374 KB / 113.2 KB gzip), the nine
  lazy chunks are served and precached in `sw.js` (33 entries, `assistant-model` still excluded).

## Cloud register sync + RBAC + receipts — implemented 23 Dec 2026 (C1 + C2, gates GR1–GR5 + G26)

The cloud phase started after A2. The **backend** (Cloudflare Worker + D1 + one Durable Object) and the **client**
(outbox, Sync & team screen, exceptions/receipts panel) are built, tested and deployed; report ingest, two-way
merge, the owner admin page, the stronger assistant and the Overview redesign followed in G27–G31 (see above).

- **Client (`app/src/cloud/`):** `api.ts` — fetch wrapper + `localStorage` session (`pavecon.cloud`), pause flag
  (`pavecon.cloud.paused`), `roleCan` mirroring the server matrix, `redeemInvite` / `cloudPush` / `cloudPull` /
  `cloudExceptions` / `cloudReceipts` / `cloudVerifyReceipt` / `cloudLogout`. `outbox.ts` — `pushOutbox` sends the
  non-sample catalogue + `pending` movements/counts with `clientId` (stored/duplicate → `uploaded`, rejected →
  `failed`, stale count → conflict + `failed`, 401 pauses, offline is reported without touching rows); `syncNow`
  pushes, pulls with the cursor, advances `since`, stamps `lastSyncAt`. `CloudScreen.tsx` — `#/cloud` “Sync & team”:
  invite sign-in, status pill, pending count, Sync now (owner/supervisor), Sign out, stale-count card → variance
  report, refused rows, and the manager panel (scoped exceptions with router-shaped links, receipts, verify).
  Entry chips: `register-cloud` on the Register home, `overview-cloud` in the Overview header. Pull is read-only in
  this step (cursor + counts only; no merge into Dexie yet). Sample rows never leave the device.
- **Tests:** `app/scripts/cloud.test.ts` 12 (api + outbox, fake-indexeddb + stub fetch) → `test:unit` 52; gate **G26**
  (`app/e2e/g26-cloud.spec.ts`, 3 tests, API mocked with `page.route`, axe light/dark, 56 px targets, static checks);
  CI shard `cloud` (eleventh). `SheetWrap` now focuses and traps Tab in `useLayoutEffect` (fixes the G23 focus race).
- **Worker follow-up:** exception `href`s use `#/register/item/<itemId>/<locationId>` (matches the app router).
- **Deployed 23 Dec 2026:** version `bb5378e9` (Worker 92.02 KiB / 19.54 KiB gzip, 25 assets) after CI run `51431302535`
  (15/15 jobs) on `b379703`; live checks passed with the database left clean (`orgs: 0`). Evidence:
  `docs/evidence/G26.md`.

- **Deployment:** `https://site-diary.garfieldprocis.workers.dev` — one Worker (`site-diary`, `worker/src/index.ts`)
  with the existing PWA as static assets. `assets.run_worker_first: ["/api/*"]` sends only `/api/*` to the Worker;
  every other path is the SPA as before. Bindings: D1 `DB` → `site-diary-db` (18 tables from `worker/schema.sql`, incl. `reports` and `report_photos` added in G29),
  Durable Object `AUTH_GATE` → `RedemptionGate` (migration `v1`, SQLite class), `ASSETS`. Secrets (Cloudflare only,
  never in the repo): `CODE_PEPPER`, `AUDIT_KEY`, `BOOTSTRAP_SECRET`.
- **Ledger (`worker/src/ledger.ts`, pure):** `applyMovement`, `applyTransferPair` (both legs or neither),
  `applyCount`, `projectBalances`. Rules: `client_id` replay → `duplicate` with the same server id; opening once;
  negative stock blocked; unit lock; adjustment needs reason + direction; return needs note; reversal needs a reason,
  must match item/location/qty, is allowed once, and count adjustments are never reversible
  (`count_adjustment_not_reversible`). A count's `baseMovementSeq` is the **location cursor** (sum of the location's
  balance row sequences — the same value as `locationMovementSeq()` in `app/src/register/ledger.ts`); stale →
  `count_stale` with `currentSeq`; posting writes one adjustment per non-zero variance line with
  `clientId = "<countClientId>:<itemId>"`.
- **API (`worker/src/index.ts`):** `/api/health`; `/api/admin/bootstrap` (`x-bootstrap-secret`, one org ever);
  `/api/auth/redeem`, `/api/auth/logout`, `/api/me`; `/api/sync/push` (≤1000 rows, whole batch refused on an
  out-of-scope site, new rows + changed balances + audit in one D1 batch, `409 count_stale` with `conflicts` while
  other rows still store); `/api/sync/pull?since=&siteId=`; `/api/register/balances`, `/api/register/movements`;
  `/api/manager/exceptions` (`out`, `low`, `variance`, `backdated_count`, `unreceived_transfer`); `/api/manager/export`
  (CSV, audited); `/api/receipts` (create count/report, list, get, verify); `/api/admin/invites` (create/list/revoke),
  `/api/admin/memberships/:id/revoke`, `/api/admin/audit`, `/api/admin/rebuild`.
- **Auth (`worker/src/policy.ts`, `worker/src/http.ts`):** roles `owner | pm | supervisor | auditor` × site scope via
  one resolver (`scopeFor`, `checkSite`, `checkAction`). Invite codes `SD-XXXX-XXXX-XXXX` are stored only as
  `sha256(CODE_PEPPER:code)` + last-4 hint; redeem is claimed once by the `RedemptionGate` Durable Object (30
  attempts/min/IP) and then by a conditional `UPDATE` before any user row is written. Redeem returns a device
  credential once (hashed in `devices`) and sets an HttpOnly `SameSite=Lax; Secure` cookie `sd_session` (hashed in
  `sessions`, 14-day idle / 90-day absolute). Revoking a membership revokes all its sessions and devices; the next
  request gets `401`. Cookie-authenticated writes need a same-origin `Origin` (or `Sec-Fetch-Site: same-origin`);
  bearer device credentials are not ambient and skip that check. Every failure uses
  `{ ok:false, error:{ code, message, ...extra } }`.
- **Receipts (`worker/src/receipts.ts`, pure):** canonical JSON → SHA-256 payload hash; server-recomputed totals
  (count: lines/varianceLines/expected/counted/variance/absVariance; report: workforce/hours/materials/photos);
  sorted attachment hashes; HMAC-SHA256 signature with `AUDIT_KEY`; verification recomputes both and returns
  `payload_tampered` or `signature_invalid` (HTTP 422 + `receipt.verify_failed` audit). No blockchain.
- **Tests:** `worker/tests` — 35 tests (`cd worker && npm test`, or `npm run test:worker` from `app/`):
  `ledger.test.ts` 5, `policy.test.ts` 2, `receipts.test.ts` 8, `exceptions.test.ts` 6, `http.test.ts` 6,
  `api.test.ts` 8 (real Worker handler against `worker/schema.sql` in `node:sqlite` + a storage-backed fake
  `RedemptionGate`). CI job `worker` runs `tsc -p worker/tsconfig.json --noEmit` and `npm test`.
- **Verified live 23 Dec 2026:** deploy `741bfd08` (bundle 91.98 KiB / 19.54 KiB gzip, 28 assets), then a 55-check
  smoke script on a fresh org (health, static + SPA fallback, bootstrap guards, redeem/replay, me, catalogue push,
  opening + replay, transfer pair, over-issue rejection, stale count 409, count post, pull, balances, exceptions,
  export CSV, count + report receipts, verify, audit, rebuild, supervisor/pm/auditor scope checks, bad origin 403,
  logout, 404). Afterwards the database was wiped (`orgs: 0`) and the three secrets rotated; evidence in
  `docs/evidence/GR1.md`–`GR5.md`.
- **Follow-up (G27–G31, same day):** two-way merge of pulled rows into Dexie (`applyPull`, G28), owner admin screen
  for invites/audit/rebuild (`#/admin`, G27), `missing_diary` / `stuck_draft` exception rules + report ingest
  (G29), report-photo storage (D1 BLOB `report_photos`, G29), stronger rules assistant (G30) and the Overview
  redesign (G31) are built and covered by gates.

## On-device model adapter — implemented 23 Dec 2026 (A2, gate G24)

The assistant keeps its rules-only default (L0); the optional on-device model path (L1) now exists
behind `features.assistant = "on-device"` and a runtime probe.

- **Adapter (`src/assistant/model.ts`, lazy, the only module that touches `LanguageModel`):**
  `probe()` maps `LanguageModel.availability(SESSION_OPTIONS)` to `available | downloadable |
  downloading | unavailable` (no API, unknown answer or throw → `unavailable`); `prepare()` creates
  the session on a user gesture with `monitor` + `downloadprogress` and keeps one shared session;
  `tidy`, `summarise` and `draftMovement` prompt with `responseConstraint: MOVEMENT_SCHEMA` (JSON
  schema for type/item/qty/unit/location); 20 s timeout, external abort, idle destroy; `ModelError`
  codes `unavailable | empty | timeout | aborted | failed`. Input text is trimmed and capped at 1000
  chars before the prompt wrapper is built. No UA, version, memory or GPU checks.
- **Guard (`src/assistant/guard.ts`, pure):** `modelEnabled(mode)` is true only for `"on-device"`;
  `canOfferModel`; `MAX_INPUT_CHARS = 1000`; `MODEL_TIMEOUT_MS = 20_000`; `DRAFT_LABEL = "Draft from
  assistant"`; `fallbackMessage(code)`.
- **Validation (`src/assistant/validate.ts`, pure):** shape; type receipt/issue/return; positive
  quantity ≤ 1,000,000 that appears in the note (`numbersInNote`); item and location must match an
  active catalogue row (case-insensitive); optional unit must equal the item’s unit; `parseMovementDraft`
  and `draftFailText`. Extra keys are ignored; nothing is guessed or auto-corrected.
- **Rules fallback (`src/assistant/draft.ts`, pure):** `parseNoteDraft` understands fixed patterns
  only (`+40 cement Site X`, `−5 bags cement at Site X`, `received 40 bags of cement at Site X`,
  `issued 4 pcs Blocks to Yard`, `returned 2 bags cement from Site X`) and returns a validated draft;
  anything else is `unclear`. **Context (`src/assistant/context.ts`, pure):** `capInput`,
  `buildMinimalCatalogue` (active names + units only).
- **Confirm card (`src/assistant/ConfirmDraft.tsx`):** “Draft from assistant” label, view (Type,
  Item, Quantity, Location) and Edit mode (type/item/qty/location), `Confirm & save` (accent) and
  `Discard`. Nothing reaches Dexie until Confirm; Discard leaves no trace.
- **Sheet (`src/assistant/AssistantSheet.tsx`):** on open, only when the flag is `"on-device"`, the
  sheet dynamically imports `./model` and probes. `downloadable`/`downloading` show “Download
  on-device model” / “Finish download” with `Downloading… N%`; `available` shows the L1 block
  (note textarea, Tidy notes, Summarise today, Log from a note, text draft card with Before/After or
  Summary, “Use this text” in the diary or “Copy text” elsewhere, Discard, ConfirmDraft, status and
  error lines). Mode line reads “On-device · offline” only when the probe is available, otherwise
  “Rules · offline”. Closing aborts a running call, destroys the session and resets all state. A
  valid model draft says “Draft from the on-device model — check it before saving.”; a failed or
  invalid model answer falls back to the fixed-pattern draft (“Draft made from a fixed pattern —
  check it before saving.”, or “The model took too long — draft made from a fixed pattern instead.”);
  if the rules cannot read it either, the model’s reason plus “Couldn't read that note — use Add
  movement in the register.” is shown. Confirming an issue the ledger refuses shows “Not enough
  stock on hand for that issue — edit the draft or use the movement sheet.”
- **Diary wiring (`src/diary/DiaryScreen.tsx`):** `noteText={r.wip}` prefills the L1 input;
  `onUseNote={useAssistantNote}` writes the accepted tidy/summarise text once with `update({ wip })`
  and shows one Undo (“Notes tidied by assistant”) that restores the original.
- **Flag (`src/config.ts`):** compiled default stays `"rules"`. `assistantMode()` accepts an optional
  runtime override in `localStorage["pavecon.assistant.mode"]` (`off`, `rules`, `on-device`; other
  values ignored, storage errors fall back to the compiled flag) and `assistantEnabled()` defaults
  to it, so the kill switch works without a rebuild. Entry points call `assistantEnabled()`.
- **Build (`vite.config.ts`):** the adapter is emitted as `dist/assets/assistant-model-<hash>.js`
  (3.5 kB, 1.55 kB gzip) and excluded from the Workbox precache with
  `globIgnores: ["**/assistant-model-*.js"]`; precache stays at 27 entries and `dist/sw.js` never
  mentions it. The initial `index-*.js` has no model API.
- **Not in A2:** cloud AI, cloud register sync, exceptions queue and receipts (C1–C2 / GR1–GR5).
- **Tests:** `scripts/assistant-model.test.ts` (11 tests with a mocked `globalThis.LanguageModel`:
  probe states, guard/kill switch/fallback wording, storage override, context, prepare download
  progress + session reuse, tidy/summarise prompts and input cap, draftMovement schema constraint,
  timeout/abort/empty/failed/unavailable/destroy, validator, rules parser, static guardrails and
  confirm-only write path). `e2e/g24-model.spec.ts` (5 Playwright tests: real-browser record before
  any mock; unsupported device and kill switch; downloadable → progress → tidy/summarise → Use this
  text → Undo; note → draft → Confirm only write → Discard → negative stock → Edit → Confirm;
  malformed JSON / quantity mismatch / unknown item / timeout / abort on close; quality with unit
  tests, static and bundle/precache checks, keyboard, 56 px targets and axe light/dark). G23 tests
  were updated to allow the model API only in `assistant/model.ts`. CI adds a tenth e2e shard
  `model`; `verify.mjs` `gateOrder` includes G24.

**Verified 23 Dec 2026:** G24 (5 Playwright tests + 40 unit tests) passes; full `npm run verify`
exits 0 with G0–G25, G23 and G24 PASS (initial JS 163.4 KB gzip); see `docs/evidence/G24.md`.

## Rules assistant — implemented 23 Dec 2026 (A1, gate G23)

The tiny assistant is on by default as a **rules-only** helper (L0); A2 adds the opt-in on-device
model on top (see the A2 section above).

- **Router (`src/assistant/router.ts`, pure):** `L0_ACTIONS` lists the three buttons —
  Today’s briefing, What to order?, Explain variance. `runAssistantAction(id, snapshot)`
  returns `{ id, title, text, snapshot }`: briefing → `snapshot.briefing`; order →
  `snapshot.orderList.text`; variance → `describeVariance(snapshot.variance30,
  snapshot.lastCount).sentence`. `snapshot` is the same `DashboardSnapshot` object Overview
  renders (returned unchanged), and `text` is never reworded or recomputed here.
- **Variance wording (`src/register/selectors.ts`):** new `describeVariance(kpi, lastCount)`
  returns `{ headline, detail, lastCountLine, sentence }`. Overview now renders the KPI card
  from it (same text as before) and the assistant reads `sentence`, so the dashboard and the
  assistant always say the same thing. Examples: `No count variance posted in the last 30
  days.` / `Count variance over the last 30 days: −4 bags — 2 posted counts · wastage. Last
  count: Site X · 21 Dec · 1 variance.`
- **Sheet (`src/assistant/AssistantSheet.tsx`):** opened from three entry points — Register
  home chip `register-assistant`, Overview chip `overview-assistant`, and an in-flow
  `diary-assistant` chip at the top of the diary form. The sheet stays mounted so
  `SheetWrap` can return focus to its opener, but its live query only runs while the sheet is
  open (`useLiveQuery(..., [opened])` returns early when closed), so a closed sheet adds no
  reads or dashboard work to the diary. It loads the same tables as Overview with
  `useLiveQuery` and builds the snapshot with `buildDashboard` (the answer is recomputed from
  the live snapshot, so it updates when stock or diaries change while the sheet is open).
  Buttons use the shared `chip` style with `aria-pressed` on the selected action; the answer
  is a `role="status"` `aria-live="polite"` block with a `<pre>` of the exact selector text;
  the note line reads “Built from live numbers, not generated guesses.”; the mode line reads
  “Rules · offline”. Closing the sheet (Close, Escape, backdrop or Back) resets the answer
  and returns focus to the opener. No model API, no network, no writes.
- **Flag (`src/config.ts`):** `features.assistant` default is now `"rules"`.
  `assistantEnabled(mode)` returns `mode !== "off"`; every entry point is wrapped in
  `assistantEnabled()`, so switching the flag to `"off"` hides all three buttons and nothing else
  changes. (A2 added the runtime override `assistantMode()` and moved the only `LanguageModel`
  reference into the lazy adapter `src/assistant/model.ts`; no other file references it.)
- **Not in A1:** the on-device model adapter (`model.ts`), Tidy notes, Log from a note,
  download progress (A2, G24); cloud phases.
- **Tests:** `scripts/assistant.test.ts` (4 tests: exact selector answers and snapshot
  identity for all three actions, quiet snapshot, exact `describeVariance` wording with and
  without counts, flag helper and entry-point gating, no model API in `src`, no network or
  writes in the assistant module). `e2e/g23-assistant.spec.ts` (2 Playwright tests: all three
  actions from Register, Diary and Overview with exact strings, Overview order text match,
  live update after adding Blocks and posting a count, offline answers, no long task,
  keyboard-only use, focus return, axe light/dark, 56 px targets, static scans, bundle scan
  for model APIs). CI adds a ninth e2e shard `assistant`; `verify.mjs` `gateOrder` includes
  G23.

**Verified 23 Dec 2026:** G23 (2 Playwright tests + 29 unit tests) passes; full
`npm run verify` exits 0 with G0–G25 and G23 PASS; see `docs/evidence/G23.md`.

## Handover & recovery — implemented 23 Dec 2026 (R5, gate G25)

The register can now be handed over and recovered offline:

- **Handover pack (`src/register/handover.ts`, pure):** `buildHandoverPack` for one
  location and inclusive date range returns the movement ledger rows (including reversals and
  count-generated adjustments; rows before `from` fold into opening, rows after `to` are
  excluded, other locations ignored), the same variance report as
  `buildVarianceReport` for that range, per-item totals (`opening`, `inRange`, `closing`,
  `countVariance`, `ledgerAdjustments`, `reconciled`) and pack totals (`movements`,
  `reversals`, `countVariance`, `ledgerAdjustments`, `reconciled`). `handoverJson` and
  `handoverCsv` (sections: header, MOVEMENTS, VARIANCE with its TOTAL row, TOTALS per item
  and ALL) render it for download. `closing` reconciles to the ledger balance and the
  variance totals reconcile to the count-generated adjustments.
- **Safe Mode bundle (`src/register/recovery.ts`, pure; `recoveryDb.ts` for Dexie):**
  `buildRecoveryBundle` contains only the format/version, generated time, schema version
  (`db.verno`), online flag, table row counts, queue counts (reports draft/saved/uploading/
  uploaded; movements and counts pending/uploading/uploaded/failed), failed `clientId`s
  **redacted** (`abc…xyz`) and the storage estimate (`usage`, `quota`, `persisted`). No diary
  text, worker names, photo blobs, tokens or prompts are included. `collectRecoveryBundle`
  reads the local tables and `navigator.storage`.
- **Backup and restore:** `exportBackup` writes a JSON file (`pavecon-backup`, version 1,
  schema version, `photoCount`, and the `reports`, `memo` and six register tables; photo
  blobs are counted, not embedded). `restoreBackup` validates the file (`parseBackup`:
  `invalid_json` / `invalid_format` / `invalid_data`) before touching anything, then replaces
  those tables in one Dexie transaction and rebuilds `stockBalances` from the restored
  movements. Settings (activation) and photos are left untouched. Invalid files change
  nothing.
- **Recovery screen (`src/register/RecoveryScreen.tsx`, `#/recovery`):** reached from Register
  home “Handover & recovery” (`register-recovery`). Safe Mode block shows schema version,
  row/queue summary, storage line, redacted failed IDs, and four guided steps: Export backup
  (the one accent button), Retry the queue (`flush()`), Clear cache without deleting drafts
  (Cache Storage only, IndexedDB untouched), Export diagnostics JSON. Restore is two-step
  (choose file → preview → “Replace local data”). Handover block has location chips,
  from/to dates (default last 30 days), live totals, per-item lines, Download JSON and
  Download CSV. All inline styles use existing tokens; no new colours or fonts.
- **Routing:** `recovery` screen, `RE_RECOVERY`, `openRecovery()`; document title “Handover &
  recovery — Pave-Con”.
- **Not in R5:** assistant (A1/A2); cloud phases.
- **Tests:** `scripts/handover.test.ts` (4 tests: filtering/reversals/totals reconcile;
  unreconciled when the adjustment is missing; empty range; JSON round-trip and CSV rows);
  `scripts/recovery.test.ts` (4 tests: redaction and no secrets; backup format validation;
  backup/restore reproduces diaries, memo and ledger with rebuilt balances; invalid restore
  changes nothing and failed IDs are redacted). `e2e/g25-handover.spec.ts` (2 Playwright
  tests: handover pack reconcile + JSON/CSV downloads + variance report agreement + offline
  download; Safe Mode diagnostics bundle, backup/restore drill, invalid file, guided steps,
  axe light/dark, 56 px targets, one accent button). CI adds an eighth e2e shard `handover`;
  `verify.mjs` `gateOrder` includes G25.

**Verified 23 Dec 2026:** G25 (2 Playwright tests + 25 unit tests) passes; full
`npm run verify` exits 0 with G0–G25 PASS; see `docs/evidence/G25.md`.

## Diary ↔ register link — implemented 23 Dec 2026 (R4, gate G22)

A diary material row can now take stock from the register without the diary ever
writing to the stock ledger:

- **Link helpers (`src/diary/stockLink.ts`):** pure functions with explicit `.ts` imports.
  `matchStockItem` matches an active stock item by `stockItemId` (stored on the row when it
  was added) or, for rows written before R4, by name + unit (case-insensitive). A different
  unit, an unknown name or a deactivated item leaves the row as a plain diary note with no
  chip. `pickLocation` prefers the active stock location sharing the diary's `siteKey` (real
  before sample), then the first real location, then any active location; the Issue sheet
  always names the location it will take from. `issueStatusText` returns the one-line status
  for movements linked to the report.
- **Diary screen (`src/diary/DiaryScreen.tsx`):** `MaterialRow` gains an optional
  `stockItemId` (additive, no Dexie version bump). A matching row shows a 56 px **Take from
  stock** chip (`mat-take-<rowId>`) that opens the shared `MovementSheet` in Issue mode with
  `reportId` and the row's quantity pre-filled (`initialQty`); the sheet shows a “Linked to
  this diary report” line. Cancel/close writes nothing. Saving writes one `issue` movement
  carrying `reportId`; the diary row is never edited. `mat-stock-status-<rowId>` shows
  `Issued N unit from stock`, or `Issue reversed — stock restored` once the linked issue is
  reversed (reversals are fetched by `reversesId` because they do not carry `reportId`).
  The diary imports no ledger write function and never writes the stock tables — saving the
  diary alone never moves stock.
- **MovementSheet (`src/register/MovementSheet.tsx`):** optional `initialQty` pre-fills the
  amount; `reportId` already flowed into `recordMovement` since R2. A linked sheet explains
  that saving issues stock while the diary row stays as written.
- **Small a11y fix:** `QtyStepper` in `src/components/core.tsx` now has a literal space
  between the number and unit spans so the visible text (“10 bags”) is part of its
  accessible name (`Quantity 10 bags — open numpad`), which axe flagged once a materials row
  was scanned.
- **Not in R4:** handover and recovery (R5, G25); assistant (A1/A2).
- **Tests:** `scripts/stock-link.test.ts` adds three G22 unit tests (matching by id and
  name + unit, location preference, issued/reversed status). `e2e/g22-diary-link.spec.ts`
  adds two Playwright tests (chip on matching rows only, unit change hides it, cancel
  changes nothing, diary save never moves stock, save writes `reportId`, reversal restores
  stock and keeps the diary text; unit run, static check that the diary has no ledger
  writes, axe on the diary materials section and linked sheet light/dark, 56 px chip). CI
  adds a seventh e2e shard `diarylink`; `verify.mjs` `gateOrder` includes G22.

**Verified 23 Dec 2026:** G22 (2 Playwright tests + 17 unit tests) passes; full
`npm run verify` exits 0 with G0–G22 PASS; see `docs/evidence/G22.md`.

## Dashboard and order list — implemented 23 Dec 2026 (R3, gate G21)

The stock register now has a one-screen dashboard and a copyable order list:

- **Selectors (`src/register/selectors.ts`):** the only place stock sentences and dashboard
  maths live. Pure functions with explicit `.ts` imports so `node --test` can load them directly
  (same module the future assistant will call). `describeStock` returns the exact out / low /
  variance / ok strings and the order quantity (`targetQty − onHand`); `buildOrderList` groups
  low/out real items by location; `summarizeDiaries` counts today's diaries and drafts;
  `buildDashboard` assembles cards, `okLocations`, order list, diary summary, 30-day variance
  KPI, last count and the one-paragraph briefing.
- **Sample stock:** sample items are shown as cards badged SAMPLE (sorted after real cards at
  the same tone) so a fresh phone is not blank, but they are left out of the order list (with
  the explicit sentence “Nothing to order — sample stock is left out of the order list.” when
  they are the only low rows), out of `okLocations` and out of `totals`. Count stock falls back
  to the first active location (sample included) when no real location exists yet.
- **Variance windows:** a count variance surfaces on the card when `now − postedAt ≤ 14 days`
  (`VARIANCE_WINDOW_MS`), and in the 30-day KPI when `≤ 30 days` (`VARIANCE_KPI_MS`). Both are
  measured by `postedAt`, not the physical count date, and the sentence prints the physical
  date (`count on 21 Dec found 2 tonnes short (wastage).`). The latest `postedAt` per
  item + location wins.
- **Overview screen (`src/dashboard/Overview.tsx`, `#/overview`):** reached from the Home
  “Overview” button (shown when `features.dashboard`). Live `useLiveQuery` over the register
  tables and reports; every snippet updates without a reload. Ranked list of one bordered
  surface (no card grid), one accent primary button (Copy order list; share falls back to copy
  when `navigator.share` is absent), status shown as text + icon + colour, inline styles with
  existing tokens only, no motion. Sections: attention cards (tap → item detail), all-stocked
  rows, sample note, order list (`<pre>`), diary summary with New diary / Log stock / Count
  stock quick actions, 30-day variance KPI with link to the variance report, last count.
- **Routing/config:** `overview` screen and `openOverview()` in `lib/route.ts`; title
  “Overview — Pave-Con”; `features.dashboard` is now `true`; Variance report back label is
  “← Back” because both Register and Overview open it. `features.assistant` is still `"off"`.
- **Not in R3:** diary ↔ register link (R4, G22); handover and recovery (R5, G25); assistant
  (A1/A2).
- **Tests:** `scripts/selectors.test.ts` adds four G21 tests (exact snippet strings and order
  quantities; order list text and no-target variants; 14-day window by `postedAt` with physical
  date printed and 30-day KPI; empty states and diary summary). `e2e/g21-dashboard.spec.ts` adds
  three Playwright tests (snippets, live update, order list copy/share, 14-day/30-day windows,
  out state; empty and offline states; unit run, anti-slop static checks, axe light/dark,
  56 px targets, CLS 0, one accent button). CI adds a sixth e2e shard `dashboard`;
  `verify.mjs` `gateOrder` includes G21.

**Verified 23 Dec 2026:** G21 (3 Playwright tests + 14 unit tests) passes; full `npm run verify`
exits 0 with G0–G21 PASS; see `docs/evidence/G21.md`.

## Movements, count and variance — implemented 23 Dec 2026 (R2, gate G20)

The register can now record stock and reconcile it with a physical count:

- **Quick movement sheet (`src/register/MovementSheet.tsx`):** one sheet for Delivery, Issue,
  Return, Adjust and Move (transfer). The type comes from the button that opened it; the common
  path is three taps (button → qty chip 1/5/10/40 → Save) with no typing. “Other” opens a 56 px
  number pad. Adjustments need a direction (+ Add / − Remove) and a reason chip; returns need a
  note; moves pick a destination location and write a linked `transfer_out` + `transfer_in` pair.
  Reference, docket, supplier and date sit behind “Add reference or note”. The Save button states
  the result (`Save delivery · 10 bags`). Row-level **− Issue** / **+ Delivery** buttons on
  Register home and the full action row (Delivery, Issue, Return, Adjust, Move, Count stock,
  Edit) on item detail open the same sheet.
- **6 s undo (`undoUnsyncedMovement`):** after a save the app-wide snackbar offers Undo for 6
  seconds while the row is still `syncState: "pending"`. Undo deletes the row (and a transfer's
  partner) and rebuilds the affected balances from the remaining movements in one transaction.
  If any row is already synced it refuses with `already_synced` and the snackbar says “Already
  synced — use Reverse instead”. `clearUndoIf(key)` only clears the snackbar it owns.
- **Reversal (`ReverseSheet.tsx`):** posted mistakes are corrected with a reversal row and a
  reason, never an edit. The Reverse button appears on ledger rows where `checkReversible`
  allows it: not on reversals, not on count-generated adjustments (`countId`), not on rows
  already reversed, and on opening stock only while it is the only movement. Quick reason chips
  plus a free-text reason.
- **Stock count (`CountSheet.tsx`, `startCount` / `postCount` / `cancelCount`):** opening the
  sheet snapshots the active items at the location with `expected = balance` and
  `baseMovementSeq = locationMovementSeq(...)`. The counter changes only the lines that differ;
  variance updates live and every non-zero line needs a reason chip (wastage, unrecorded use,
  counting error, other, correcting prior count). Posting runs in one transaction over the
  register tables: it re-checks the location cursor (a movement since the count started returns
  `count_stale` with “Stock moved since this count started — recount or review.”), requires a
  valid reason, rejects a duplicate `clientId` (`<count.clientId>:<itemId>`) and negative
  stock, writes one adjustment row per non-zero line (with `countId`), updates balances and
  flips the count to `posted` with `postedAt`. Closing or cancelling deletes the draft; a
  posted count cannot be cancelled or posted again. “Recount now” cancels the stale draft and
  starts a fresh snapshot.
- **Variance report (`VarianceReport.tsx`, `buildVarianceReport`, `varianceReportCsv`):**
  `#/register/variance`, reached from Register home. For one location and date range it lists
  each posted-count line with opening, received, issued (from the ledger up to the count date,
  excluding count-generated adjustments), expected, counted, variance, variance %, reason and
  counted by. Totals reconcile the summed variance against the ledger's count-generated
  adjustments (`Matches ledger` / `Does not match ledger`). Copy CSV or download
  `variance-<location>-<from>-<to>.csv` (TOTAL row included). Draft counts are ignored and the
  posted snapshot is never recomputed.
- **Sheet history (`closeSheet` in `components/SheetWrap.tsx`):** the R2 sheets unmount when
  they close, so their success paths pop the sheet's history entry (same as the Close button)
  instead of unmounting with a stale entry behind them.
- **Not in R2:** dashboard, snippets, order list (R3, G21); diary link (R4, G22); handover (R5,
  G25); assistant (A1/A2). `features.dashboard` is still `false` and `features.assistant` still
  `"off"`.
- **Tests:** `scripts/ledger.test.ts` adds three G20 tests (counts/stale/reasons/atomic
  post/duplicate `clientId`; undo only when unsynced and balance rebuild; variance report totals
  and CSV). `e2e/g20-register-flows.spec.ts` adds three Playwright tests (movements/undo/move/
  reversal; count/stale/post/variance/CSV; axe on every new sheet + variance light/dark, 56 px
  targets, no hard-coded colours). The `register` CI shard runs both `g19` and `g20` specs;
  `verify.mjs` `gateOrder` includes G20.

**Verified 23 Dec 2026:** G20 (3 Playwright tests + 10 unit tests) passes; full `npm run verify`
exits 0 with G0–G20 PASS; see `docs/evidence/G20.md`.

## Register foundation — implemented 23 Dec 2026 (R1, gate G19)

The stock register now exists as a second local ledger beside the diary:

- **Dexie v4 (additive):** six new tables — `stockItems`, `stockLocations`, `stockLevels`,
  `stockMovements` (`&clientId`), `stockCounts` (`&clientId`), `stockBalances`
  (`[itemId+locationId]`). Reports, photos, memo, settings and the old `register` table are
  untouched. v3 was already taken by the multi-site fix, so the register tables are v4.
- **Ledger module (`src/register/ledger.ts`):** the only home of stock arithmetic.
  `On hand = Opening + Deliveries + Returns + Transfers in − Issues − Transfers out + Adjustments`.
  Movements are append-only; `qty` is positive and the type (plus `direction` for adjustments)
  gives the sign; reversals derive the opposite of the original row.
- **Transactional writes:** `recordMovement`, `recordTransfer`, `reverseMovement` and
  `createItem` each run in one Dexie transaction over the tables they touch. The duplicate
  `clientId` check, the movement row and the incremental `stockBalances` update commit together
  or not at all. `rebuildBalances()` recomputes every balance row from `stockMovements` alone and
  is tested equal to the incremental cache after every step of a random ledger.
- **Guards:** no negative stock (`negative_stock` with the current on-hand); one opening per
  item + location; unit locked after any movement for the item; transfers are two linked rows
  (`transferId`) in one transaction with no in-transit balance; returns need a note; adjustments
  and reversals need a reason; reversals cannot target a reversal, a count-generated adjustment
  (`countId`) or an opening that is not the only movement, and each row reverses once; items with
  movements can only be deactivated, not deleted.
- **Sample register (`src/register/seed.ts`):** Site X + Cement at 10 bags (reorder 15, order up
  to 40) from 5 seeded movements. Flagged `isSample`, badged SAMPLE in the UI, excluded from
  `realStockTotals`, deletable from Register home, and never re-seeded (`registerSeededAt`).
  Seeding is independent of the sample diary report and its `reports.count() > 0` guard.
- **Screens:** Home → **Stock register** (`#/register`); location chips; item rows with on-hand,
  unit, status pill (text + icon + colour: OK / Low / Out), reorder line and Sample badge;
  **Add item**, **Add location**, and **Delete sample data** (two-step confirm). Item detail
  (`#/register/item/:itemId/:locationId`) shows on-hand, status, thresholds, supplier and the
  running ledger (In / Out / Balance after each row, newest first), plus opening stock and
  edit item + level. Empty states say what to do next.
- **Feature flags (`config.ts`):** `features.register = true`, `features.dashboard = false`,
  `features.assistant = "off"`. Register routes render Home when the flag is off.
- **Not in R1:** quick Delivery / Issue / Return / Transfer / Adjust sheets, 6 s undo, the stock
  count sheet and posting, reversal UI, variance report (R2, G20); dashboard (R3, G21); diary
  link (R4, G22); handover (R5, G25); assistant (A1/A2).
- **CI:** a fifth e2e shard `register` runs `e2e/g19-register.spec.ts`; `npm run test:unit` now
  runs `scripts/site-key.test.ts` and `scripts/ledger.test.ts` (fake-indexeddb, exact devDependency).

**Verified 23 Dec 2026:** G19 (3 Playwright tests + 7 unit tests) passes; full `npm run verify`
exits 0 with G0–G19 PASS, Lighthouse 100 / 98 / 100; initial JS 141.4 KB gzip (budget 180 KB).
See `docs/evidence/G19.md` and `../artifacts/gates.txt`.

## Multi-site diaries — implemented 23 Dec 2026 (M1, gate G18)

The diary can now hold **several reports per date** — one active report per
`(siteKey, date, shift)`:

- Routes: `#/report/:reportId` opens one report; `#/date/YYYY-MM-DD` is a day landing
  listing that date's reports with a **New report for this date** button. Legacy
  `#/report/YYYY-MM-DD` links resolve to the id route when exactly one report exists,
  otherwise to the day landing.
- Business key: `siteKey = normalizeSiteKey(project, site)` (NFKC, trim, lowercase,
  `&` → ` and `, runs outside letters/numbers → one space, `project::site`,
  `::site` with a blank project, `__unassigned__` when both are blank) plus `shift`
  (`"day" | "night"`, default day) and `siteKeyVersion: 1`.
- New report sheet: Site is required (recent chips or free text), Project prefilled,
  Date defaults to today, Day/Night shift chips, template Blank or **Copy last at this
  site**. A duplicate slot shows a clash view: **Open existing**, **Use night shift**
  (day clashes only) or **Cancel**.
- Home groups rows by date with a count; every row opens by id; the primary button is
  always **New report**.
- `createReport()` and `updateReportSlot()` are the only writers of `project`, `site`,
  `siteKey`, `siteKeyVersion`, `date` and `shift`; the slot check and the write share
  one Dexie read-write transaction. Ordinary autosave goes through
  `saveReportContent()` (content fields only), and the editor compares slot edits
  against the slot it last loaded, so a stale tab's content save never changes a slot
  field renamed elsewhere.
- Rename clash: the whole slot update aborts, the old name/key stay, and a clash sheet
  offers Open existing, Use night shift or Keep old name. Clearing the site is refused
  with a visible note and the previous site is kept.
- Copy (date-landing button or sheet template) carries project, site, workforce and
  equipment with fresh ids; weather, time lost, materials, visitors, instructions,
  toolbox, photos and (by default) work in progress are never carried. The landing
  button offers only the most recent earlier report (one site); the sheet's copy option
  is scoped to the same `siteKey`, ordered date then day → night.
- Dexie v3 is additive: existing rows keep ids and photos; `shift`/`siteKey`/
  `siteKeyVersion` are backfilled. Before Dexie opens, `src/lib/backup.ts` copies
  reports, memo and settings from a v2 (IndexedDB version 20) database to
  `pavecon-site-diary-backup`; Settings offers it as a JSON download. Photos are not
  copied because the migration does not touch them.
- `scripts/dry-run-v3.mjs <export.json>` reports the v3 field/index changes and slot
  collisions before shipping; `npm run test:unit` covers `normalizeSiteKey` and the
  shift helpers.
- CI is split: `build` (type-check + build + dist artifact), `unit`, and parallel e2e shards —
  `core`, `ui`, `flows`, `multisite` (a fifth shard `register` was added with R1) — instead of one
  serial e2e job.

**Verified 23 Dec 2026:** G18 (8 Playwright tests + 4 unit tests) passes; full
`npm run verify` exits 0 (see `docs/evidence/G18.md` and `../artifacts/gates.txt`).
Existing specs were updated for the agreed spec change: the old `start-blank` button
and the one-per-date Home/empty-day flow were replaced by the New report sheet and the
day landing.

## Workforce by name — implemented 4 Nov 2026

The diary now records **people first**, with a role on each person:

- Two large tabs, **Own crew** and **Subcontractors**. Group names are editable from
  **Rename**. Each tab shows its live count and derived role totals.
- **Add person** opens a sheet with **Name** and **Role** only. One row is one person.
  The role input is a native combobox backed by the memo-ranked trade catalogue and
  quick role chips. Duplicate names are allowed; ids keep rows distinct.
- Rows can be edited through **Edit person** and removed with the existing 6 s Undo.
  Undo restores the tab and position. Removing a person also clears their toolbox
  attendance.
- Copy-from-yesterday carries names, roles and groups with fresh ids. The sticky
  People total and section summary are derived from the rows.
- Toolbox-talk attendance now uses the same named people instead of a separate
  `register`.
- The PDF prints both groups as name/role tables, derived role totals and the people
  total. The toolbox PDF prints the present names.
- Existing v1 reports are upgraded in Dexie v2. Each old `{ role, count }` row expands
  to that many **Unnamed** people with the old role, never invented names. The section
  summary shows `N named · U unnamed` while those rows remain. The first expanded id
  keeps old toolbox attendance valid.

**Verified 4 Nov 2026:** G14 (two Playwright tests: fresh named flow and v1 migration)
passes; G5/G11 refreshed; full `npm run verify` exits 0 with G0–G14 PASS. Initial JS
121.6 KB gzip; Lighthouse 100 / 98 / 96, installable; typing audit unchanged at 11 taps
and 0 typed characters.

## Logo

- The supplied file `Gemini_Generated_Image_81zzia81zzia81zz.jpg` (1308 × 816,
  white background) is copied **byte-for-byte** to `src/assets/brand/logo.jpg` and
  `public/brand/logo.jpg`. Gate G1 compares SHA-256:
  `52b5cc496587f4dbc91440fd1154dc82e69c59c64299f52322b1a00742b47059`.
- It is **not** redrawn, traced, recoloured, cropped or re-encoded. The JPG's white
  background is solved by layout, not editing: a white rounded plate (6 px padding)
  on the black header band. The PDF places the unmodified JPG on white paper.
- A hard-hat-only crop would be a crop of the supplied pixels (approx. x 410–870,
  y 0–335). It was **not** done; it remains an owner decision.
- The UI and gate show the same public file. It is referenced as a CSS background
  on a `role="img"` plate so the accessible text (not the 366 KB JPG) is the LCP;
  the artwork is still preloaded with high priority. This is why Lighthouse
  performance moved from 85 to 100 without touching the image.
- Yellow measured from the artwork (pixels R>220, G>190, B<90, median):
  `#FCE501`. Black-on-yellow ≈ 15.5:1; yellow is never used as text on white.

## Sample data

- Sample project names and people are **fictional**.
- The sample report is dated **yesterday** so the demo's “Copy from …” path is
  available on first open. “New report” is always on Home; a day landing offers
  “New report for this date”.
- Sample photos are neutral placeholders generated in code (diagonal bands +
  label); no stock photography or third-party imagery.

## VERIFY results (against installed packages, 4 Nov 2026)

| Item | Result |
|---|---|
| Konsta 5.5 | `konsta/react/theme.css` imported. The app uses hand-built sheets/cards instead of Konsta components; no Konsta v5 component props are relied on. Deliberate deviation to match the paper form and the custom controls. |
| pdfmake 0.3.13 | Verified by generating real PDFs: promise `getBlob()`, `addVirtualFileSystem`, `addFonts`. Bookmarks are `outline: true` + `outlineText` on the text node (not a document-level `outlines` array — that property is ignored by 0.3). |
| Barlow `m³` | Present in the embedded TTF; the G5 PDF text extraction asserts `m³`. |
| `field-sizing: content` | Used with `@supports not (field-sizing: content)` → JS height fallback in `Lined`. |
| View Transitions | Feature-detected in `src/lib/vt.ts`; reduced motion exits before calling it. G12 spies on `startViewTransition`. |
| Web Share with files | Code path uses `navigator.canShare({files})` and keeps the built Blob in memory so `navigator.share` is called directly in the tap handler (no `await` first). Not exercisable in headless Chromium; **Save to phone** is the tested fallback. |
| iOS install / haptics | Manual “Share → Add to Home Screen” hint shown on iPhone. The hidden-checkbox iOS haptic trick was **not** built (needs a real iPhone). `navigator.vibrate` only. |
| Open-Meteo / weatherSuggest | Not built; flag is `false`. Workbox has a network-only route ready if enabled. |
| In-app dictation | Not built; flag is `false`. Text areas are dictation-friendly (keyboard mic works offline). |
| Background Sync | Not used (not on Safari). Online + visibilitychange listeners are the contract. |

## Behaviour decisions

- Autosave debounces 400 ms. Content goes through `saveReportContent()`; slot fields
  (project, site, date, shift) go through `updateReportSlot()` only. There is no Save
  button.
- One active report per `(siteKey, date, shift)`; two different sites or a day and a
  night shift can share a date. Copying creates the row immediately; Undo deletes it.
- Deleting a row/person/photo is immediate with a 6 s Undo that restores the item at
  its original position (no “Are you sure?” dialog). People are one row per person;
  role totals are derived, never stored.
- Legacy role-count rows expand to unnamed people in the Dexie v2 upgrade. The UI
  labels them **Unnamed** and never pretends they are named.
- “Copy from yesterday” carries project, site, named workforce and equipment. Weather,
  time lost, materials, visitors, instructions, toolbox, photos and recorded-at are
  always left behind. Work in progress is carried only when the
  “Include work in progress” chip is on.
- Recorded by is required for the PDF. Report time is stamped **before** rendering
  so the first PDF prints it, not only later PDFs.
- The sticky action bar puts the four status chips above a full-width Create PDF
  button. On 400 px they wrap to two rows; the form has bottom padding so the last
  card can always scroll clear of the bar.
- Closed sections mount only when first opened. This keeps tape dragging cheap
  (55 fps budget) without changing what is saved.
- Tape drag previews in the DOM and commits once on release, via
  `startTransition`. The ruler ticks are memoised. This is what removed long tasks
  at 4× CPU throttle.
- Dark theme is true black. Theme is stored in Dexie `settings`; a tiny
  localStorage key is used only for pre-paint to avoid a flash.

## What is not here

- No backend, real auth, accounts, payments, analytics, ads or third-party scripts.
- The upload is a mock (`sync.ts`, ~10% simulated failure, backoff 2 s / 8 s / 30 s
  then 2 min).
- Weather suggestion and in-app speech recognition are intentionally not built.
- There is no PDF editor/preview beyond the result sheet; no cloud sync.
- Lighthouse 13 no longer has a PWA category. Installability is checked via CDP
  `Page.getInstallabilityErrors` (empty = installable) plus manifest/service-worker
  facts in `artifacts/pwa.txt`.

## Evidence map (`../artifacts`)

- `bundle.txt` — build output, gzip initial JS, pinned versions, asset sizes.
- `g1-logo.txt` — three SHA-256 values.
- `icons.png` — every icon at 24/48 px, light and dark.
- `light-400.png`, `dark-400.png`, `light-1280.png`, `dark-1280.png` — viewport
  screenshots of the sample report.
- `sample-site-diary.pdf`, `stress-site-diary.pdf`, `g14-named-workforce.pdf`,
  `pdf-gate.txt`, `pdf-page1.png`.
- `lighthouse.txt`, `lighthouse.json`, `pwa.txt`.
- `playwright.json` — raw gate results; `gates.txt` — final table.
- `g18-pre-v3-backup.json`, `g18-v2-fixture.json`, `g18-v2-collision.json` — G18
  pre-upgrade backup download and the v2→v3 dry-run fixtures.
- `fixtures/` — 30 synthetic 12 MP JPEGs (including EXIF orientation 6).

## Gate notes

- G4 verifies each stored blob ≤ 500 KB, long edge ≤ 1600 px, and that the four
  EXIF orientation-6 fixtures decode portrait. Measured output: 56–64 KB each.
- G5 sample: 2 pages / ~402 KB (19 named people). Stress (30 photos): 6 pages /
  ~1.69 MB, text on every page contains the recorded-by footer, page counter and
  header. Page 1 is rendered to `pdf-page1.png` and visually confirmed to use the
  supplied artwork.
- G14: named add/edit/remove/Undo/reload/copy-forward/toolbox/PDF/axe/overflow, plus a
  v1 IndexedDB migration test. The fresh flow ends at 21 people; the migration expands
  3 Raker + 2 Steel fixer into five unnamed rows and keeps toolbox attendance.
- G8 runs axe WCAG 2.0/2.1/2.2 A/AA on gate, sample form, blank form, toolbox,
  photos, result sheet and settings, light and dark: 0 serious/critical.
- G15: radiogroups (weather, time lost, shift) have one roving tab stop, arrow keys move
  focus and selection, and every selected chip fills, badges and keeps contrast in light
  and dark.
- G18: two sites same date (URLs, reload, Home grouping, landing order), duplicate
  day slot with Open existing, night shift allowed and night duplicate blocked,
  same-site copy (sheet and landing, no weather/wip/toolbox), legacy redirect for
  0/1/2 reports, rename clash + blank-site refusal, stale-tab autosave, static proof
  that `updateReportSlot()` is the only slot writer, and a real v2 (IndexedDB 20)
  fixture upgraded to v3 with photos, pre-upgrade backup download and dry-run output.
- G9 mobile Lighthouse: Performance 100, Accessibility 98, Best Practices 96;
  installability errors `[]`.
- G12 reduced motion: `.roll` animation and section transition compute to
  0.00001 s, and no view transition is called. Normal motion: 0.18 s / 0.25 s and
  one view transition. A 3 s drag at 4× CPU throttle has no long task over 50 ms.
- Typing audit: 11 taps, 0 typed characters.
- G0 initial JS is 113.2 KB gzip (budget 180 KB) after route-level code splitting (was 178.1 KB); Home is the
  only screen in the initial chunk, every other route screen is a lazy chunk precached for offline use, and pdfmake
  stays a separate lazy chunk.
