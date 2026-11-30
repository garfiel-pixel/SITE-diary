# Architecture & Manager Access — revised plan (v2)

> **Superseded for implementation by build directive v3 (30 Nov 2026).** Where this file disagrees with the directive, the directive wins. The map and this plan are calibrated to it; the directive's own gates decide when work may advance.

**Project:** Masterbuilders Site Diary (Pave-Con Ltd)  
**Date:** 2026-11-30  
**Status:** Planning only — no cloud code is written by this document  
**Companions:** [`architecture-map.html`](./architecture-map.html) · [`SCALABILITY_PLAN.md`](./SCALABILITY_PLAN.md) · [`SCALABILITY_REVIEW.md`](./SCALABILITY_REVIEW.md) · [`backend/schema-v2.sql`](./backend/schema-v2.sql)

> **How to use this file**
> 1. `SCALABILITY_PLAN.md` is the original scope. `SCALABILITY_REVIEW.md` corrects eight blockers; **where they disagree, the review wins**.
> 2. This file narrows two open questions the earlier documents left unresolved: **how managers sign in** and **which 2026 platform pieces to use**.
> 3. Nothing here changes the local-only app. Cloud work stays behind `features.cloudSync` and `AUTH_MODE`, both off by default.
> 4. Do not start P1 until the decisions in §12 are answered. Do not invent a provider or a limit; verify it at build time.
> 5. The graph in `architecture-map.html` is the dependency map. When implementation changes a file relationship, update that graph in the same pull request.

---

## 0. What changed in the app on 2026-11-30

These are stabilisation fixes, not cloud work. They make the current app safe to build on.

| Fix | File | Why it matters |
|---|---|---|
| Stale PDF chunk recovery | `app/src/lib/lazy.ts`, `app/src/diary/DiaryScreen.tsx` | A page left open across a deploy, a stale service-worker cache, or an offline device can fail `import("../pdf/build")`. The helper flushes the autosave, unregisters the service worker, clears Cache Storage and reloads **once**; a 30-second guard stops reload loops. Offline it shows a clear retry message instead. |
| Update check on boot and tab focus | `app/src/App.tsx` | Browsers throttle service-worker update checks to roughly once a day. The app now calls `update()` on boot and when a hidden tab becomes visible, so the page and its lazy chunks stay paired. The update banner also gained a working **Reload** action. |
| No immutable caching for stable chunks | `app/public/_headers` | `pdf-builder.js` and `pdfmake.js` keep stable filenames so an old page can still find them, but they now revalidate (`no-cache`) instead of being cached for a year. Hashed assets stay immutable. |
| Offline / reconnect prompt | `app/src/App.tsx` | While offline the user sees “your report still saves”. On reconnect, a one-tap **Reload** (after flushing) appears. This is the specific “prompt me to reload when the internet is back” request. |
| CI fixtures | `.github/workflows/ci.yml` | The e2e job never generated `artifacts/fixtures`, so the PDF, photo and full-form gates failed with `ENOENT`. The job now runs `npm run make-fixtures` before the gates. |

**Verified locally:** `npm run build` passes. The three previously failing gates (`export-full-form`, `g4-photos`, `g5-pdf`) pass after fixtures are generated (34 s, 3 passed), and the complete Playwright suite passes (35 passed, 4.4 min), including the offline/service-worker and accessibility gates.  
**Verified on GitHub:** run [`46502417242`](https://github.com/garfiel-pixel/SITE-diary/actions/runs/46502417242) passed the build and all 35 e2e gates; CodeQL run `46502417402` passed. The first green attempt exposed two additional timing flakes (an axe scan sampled mid-transition theme colours, and the equipment count read before the live query rendered), fixed in `fda45d2`.  
**Deployed:** Worker `site-diary`, version `e2addd47-773a-4e5c-87e6-d1428c3b5f42`. Live `/assets/pdf-builder.js` returns `200`, `text/javascript`, `Cache-Control: no-cache`; the live bundle contains the recovery and reconnect code. The original error was a cache/pairing problem, not a missing deploy.

---

## 1. What the client asked for (plain reading)

- The manager wants to **open the app, enter a code, and be in** — no email/password ceremony.
- Once in, the manager wants to **see every report made by supervisors and others**, across sites, and search by person, site or date.
- They want the architecture to be clear enough that an engineer can implement it **without guessing how the pieces connect**.
- They want to know **where bugs are likely** before building.

This is a server feature. A code compared in the browser is another demo gate; a code verified by the Worker, bound to a role and scope, is a real login.

---

## 2. Verdict on the existing plan

**Keep:** the phase order, the offline-first rule, `role` + `scope` as separate concepts, the site registry before sync, one active report per site/day, revisions, idempotency, and the reviewed D1 schema.

**Change:**

| Existing plan | Revised position | Reason |
|---|---|---|
| §5.1 recommends app-native email + password first | **Manager access code first**, passkeys second, SSO third, password last | The client asked for a code. Passwords cost 4–6 weeks to do safely (Review B3) and create reset/support work. A single-use, expiring, rate-limited code is smaller and matches the office hand-off. |
| §5 treats auth as one login for everyone | **Two entry paths:** field activation (demo today, account later) and manager code/passkey | Field users should not type a long password with gloves on; managers should not share a field device code. |
| §12 estimates P1 at 2–3 weeks | **P1 at 3–4 weeks** including code login, sessions, registry, scope resolver and tests | Review B3 is right that auth is under-costed. Code login trims it, but does not remove session, CSRF, rate-limit and audit work. |
| §3 “why Cloudflare” is a list | Keep the platform, but **name the 2026 primitives** (Hono, Zod, Queues, Rate Limiting binding, Browser Rendering, D1 Sessions API) | Less custom plumbing, fewer invented behaviours, easier hand-off. |
| §6.2 schema + §7 API | Use `schema-v2.sql`; add `login_codes`, passkey credentials and device binding | The reviewed DDL already fixes tenancy, the partial unique index, archived PDFs and payload validation. |
| §9 dashboard | Keep routes and read-only default; **queries must come from the API**, never from the device’s Dexie | “See all reports” cannot be built from one phone’s local database. |
| §14 decisions | Replaced by §12 of this document, which adds the login decisions | Those choices block P1. |

The eight review blockers remain authoritative:

1. No R2 presigning through the Worker binding — upload through the Worker.
2. Do not run pdfmake in the Worker — archive the client PDF, regenerate with Browser Rendering only if needed.
3. Buy vs build auth — this plan chooses **build a narrow code/passkey login**, not a full password system.
4. Tenancy (`org_id`) from day one.
5. Partial unique index for the active site/date slot.
6. Server-authoritative derived fields and payload validation.
7. Report dates use the org timezone.
8. Tested backups.

---

## 3. Platform choices for 2026

Use what is already paid for or free at pilot scale. Do not add a second vendor for identity, storage or search.

| Layer | Choice | Why | Avoid |
|---|---|---|---|
| Hosting / API | Cloudflare Workers **Static Assets + one Worker entry** | Already deployed there; static requests are free; D1/R2/Queues bind to the same Worker | A second Node/Postgres server at pilot scale |
| API routing | **Hono** | Tiny, Workers-native, typed middleware, easy to unit-test | Hand-rolled regex routing across one 2,000-line handler |
| Validation | **Zod** schemas shared by form, API and PDF input | One `Report` contract; rejects bad payloads at the edge; prevents “server trusts client totals” | Duplicated TypeScript interfaces that drift |
| Database | **D1** + `schema-v2.sql` + D1 Sessions API for read replication | Relational, FTS5, Time Travel, no extra vendor | Mirroring all reports into every device |
| Photos / PDFs | **R2**, content-addressed, uploaded **through the Worker** | No presign credentials, no CORS, ≤400 KB photos already | Direct presigned uploads in v1 (Review B1) |
| Async work | **Queues + Cron Triggers** | Email, thumbnails, retention and summary reconciliation off the request path | Sending email or generating thumbnails inside login/report requests |
| Search | **D1 FTS5** | Names, sites, notes; bm25 ranking | `LIKE '%name%'` (D1’s LIKE pattern is capped at 50 bytes) |
| Rate limits | **Workers Rate Limiting binding** + D1 failure counters | Login/sync/export protection that survives isolates | In-memory counters |
| PDF regeneration | **Browser Rendering `/pdf`** against a server-rendered report, only on demand | Keeps pdfmake out of the Worker; archived device PDF is the fast path | Bundling the 1.7 MB client builder into a Worker |
| Frontend | React 19 + existing Dexie; **TanStack Query only for the manager dashboard** | Field app stays local-first; dashboard gets caching, retries and request states without a second sync engine | A global state library for a read-only dashboard |
| Passkeys | **WebAuthn** verified with SimpleWebAuthn in the Worker | Phishing-resistant, no shared secret, phone/desktop native | Password-only for executives |
| Email | One transactional provider (decide in §12) | Invites and resets need deliverability | Sending mail from the Worker directly |
| Observability | Workers Logs + Tail Worker; alert on login failure rate and sync backlog | The client should not be the first to notice an outage | No alerting |

**Deliberately not chosen:** Supabase/Firebase, a separate auth SaaS, a native app, GraphQL, a microservice split, or a second database. Revisit only on measured need.

---

## 4. Manager access — the design

### 4.1 Roles and scopes (unchanged, enforced server-side)

| Role | Default scope | Sees | Can write |
|---|---|---|---|
| `worker` | `own` + assigned sites | own reports | own report |
| `supervisor` | `site` | all reports on assigned sites | own + assigned site reports |
| `pm` | `project` (can be `global`) | assigned projects; **set `global` to see every site** | read-only by default |
| `executive` | `global` | every site, company-wide | read-only |
| `admin` | `global` | every site + users/sites/audit | admin tasks |

The label is not the permission. A `pm` with `scope = 'global'` satisfies “the manager sees everything”; an `executive` with `scope = 'project'` sees one project. One `resolveScope(user)` function serves every endpoint: sync push, list, detail, photos, PDF, CSV and audit.

### 4.2 Login methods

| Method | When | What the user does | Server checks |
|---|---|---|---|
| **Manager code (v1)** | First login, replacement device, office hand-off | Enters an 8–10 character code on `#/manager` | Hash match, expiry, unused, device binding, attempt limit, role/scope |
| **Passkey (v1.1)** | Recurring manager after first code login | Face ID / fingerprint / Windows Hello | WebAuthn challenge, origin, RP ID, signature counter |
| **Cloudflare Access (optional)** | Company already has Google/Microsoft SSO | Normal company sign-in at the edge | Access JWT issuer/audience/signature; email mapped to an invited user |
| **Email + password (fallback)** | Only if a user cannot use codes/passkeys | Email + password | PBKDF2-HMAC-SHA256 (Review B3), TOTP where required |

Do not build all four in P1. Ship code login; add passkeys in P1.1; add Access when the client confirms an identity provider.

### 4.3 Manager code lifecycle

**Format:** 8–10 characters from an unambiguous alphabet (no `0/O`, `1/I`). Example display grouping `ABCD-EFGH`. The code is a bearer secret for one login, not a permanent password.

1. **Issue** — an `admin` creates or invites the manager with `role = pm|executive`, `scope = global|project`. The Worker generates 32 random bytes, derives a display code, stores **only `SHA-256(code)`**, sets `expires_at = now + 24 h`, `max_uses = 1`, `org_id`, `user_id`, and returns the plaintext code once to the admin.
2. **Deliver** — office prints/hands it over, or the invite email contains a link that pre-fills it. Never log the plaintext code. Never send it in the same channel as the account email if avoidable.
3. **Redeem** — `POST /api/v1/auth/code` with `{ code }`. The Worker:
   - applies IP and code-family rate limits (10 attempts / 15 min, then lock);
   - looks up the hash, rejects expired/used/revoked/disabled users with the **same generic error**;
   - conditionally marks the code used (`UPDATE ... WHERE used_at IS NULL`) so two parallel submissions cannot both win;
   - creates a session, rotates the CSRF token, resolves role/scope, writes `auth.login` to audit;
   - sets `sd_session` `HttpOnly; Secure; SameSite=Lax; Path=/` and returns the CSRF token + user summary.
4. **Bind** — first successful redemption records the `device_id` (a random id in the app, not a fingerprint). Reuse from another device requires a new code. This is a speed bump, not device attestation; say so in the UI.
5. **Expire / revoke** — 30-day idle and 90-day absolute session limits; admin can revoke all sessions; password/role change revokes other sessions.
6. **Re-issue** — a new code invalidates the old unused one for that user. Codes are never reused.

**What the code must not be:** a value checked in the browser, a permanent shared office code, a code stored in plaintext, a code with unlimited attempts, or a code that survives a role change.

### 4.4 Sign-in flow

```
Manager                App (#/manager)              Worker API                 D1 / R2
  |                         |                           |                        |
  |-- opens app ----------->|                           |                        |
  |-- enters code --------->|-- POST /auth/code ------->|                        |
  |                         |                           |-- rate limit --------->|
  |                         |                           |-- hash lookup -------->|
  |                         |                           |-- mark used (atomic) ->|
  |                         |                           |-- create session ----->|
  |                         |                           |-- audit auth.login --->|
  |<-- HttpOnly cookie + CSRF + user/scope -------------|                        |
  |-- opens dashboard ----->|-- GET /reports?q=... ---->|-- resolve scope ------>|
  |                         |                           |-- FTS / keyset query ->|
  |<-- only permitted rows -|<--------------------------|                        |
  |-- opens a report ------>|-- GET /reports/:id ------>|-- scope check -------->|
  |-- downloads PDF ------->|-- GET /reports/:id/pdf -->|-- archived R2 object ->|
```

The full interactive version is the **Manager login flow** tab in [`architecture-map.html`](./architecture-map.html).

### 4.5 API additions

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/api/v1/auth/code` | Redeem a manager/supervisor code; sets session |
| `POST` | `/api/v1/auth/passkey/challenge` | Start a WebAuthn assertion |
| `POST` | `/api/v1/auth/passkey/verify` | Verify assertion; sets session |
| `POST` | `/api/v1/auth/logout` | Revoke the current session |
| `GET` | `/api/v1/auth/me` | User, role, scope, allowed projects/sites |
| `POST` | `/api/v1/admin/users/:id/code` | Issue a new single-use code (admin only) |
| `GET` | `/api/v1/reports` | Scoped search/list with keyset cursor |
| `GET` | `/api/v1/reports/:id` | Scoped detail + photos + revision |
| `GET` | `/api/v1/reports/:id/pdf` | Archived PDF; regenerate only on request |
| `GET` | `/api/v1/export.csv` | Scoped CSV of the current filter; audited |
| `POST` | `/api/v1/sync/reports` | Idempotent batch push (field devices) |
| `POST` | `/api/v1/reports/:id/photos` | Upload through the Worker to R2 |

Every response carries `X-Request-Id`. Errors use the existing shape (`{ error: { code, message, details } }`). `401` = no/expired session; `403` = authenticated but outside scope; both are audited.

### 4.6 Schema additions

Use `docs/backend/schema-v2.sql` as the base. Add:

```sql
CREATE TABLE login_codes (
  id           TEXT PRIMARY KEY NOT NULL,
  org_id       TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash    TEXT NOT NULL UNIQUE,          -- SHA-256 of the display code
  device_id    TEXT,                           -- bound on first use
  max_uses     INTEGER NOT NULL DEFAULT 1,
  uses         INTEGER NOT NULL DEFAULT 0,
  expires_at   INTEGER NOT NULL,
  used_at      INTEGER,
  revoked_at   INTEGER,
  created_by   TEXT REFERENCES users(id),
  created_at   INTEGER NOT NULL
);
CREATE INDEX idx_login_codes_user ON login_codes(org_id, user_id, expires_at);

CREATE TABLE passkey_credentials (
  id             TEXT PRIMARY KEY NOT NULL,
  user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  credential_id  TEXT NOT NULL UNIQUE,        -- base64url
  public_key     TEXT NOT NULL,                -- COSE key, base64url
  counter        INTEGER NOT NULL DEFAULT 0,
  transports     TEXT,
  aaguid         TEXT,
  created_at     INTEGER NOT NULL,
  last_used_at   INTEGER,
  revoked_at     INTEGER
);
CREATE INDEX idx_passkeys_user ON passkey_credentials(user_id);
```

`org_memberships` already carries role/scope. `sessions` already has `csrf_hash`, idle and absolute expiry. Do not add a second auth table set in the client.

### 4.7 What the manager sees

- `#/manager` route, added to `lib/route.ts` (one router, not two).
- Default filter: today. Cards: active sites, reports submitted/expected, workers on site, equipment hours, time lost, photos.
- Search field: **Recorded by**, **any workforce name**, **site**, **project**, **date range**.
- Results: Date · Site · Project · Recorded by · People · Equip. hrs · Time lost · Photos · Updated. Keyset “Load more”, no page numbers.
- Report detail reuses the diary sections in a `readOnly` prop — not a second renderer.
- Archived PDF download; scoped CSV; copy link. All audited.
- Read-only by default. Editing is a separate decision (§12).
- Offline: a clear “you need a connection for the manager view” state. Do not mirror the whole cloud into Dexie in v1.

### 4.8 Security rules (non-negotiable)

1. Scope is resolved on the server for **every** request; UI hiding is convenience only.
2. Parameterised SQL only; no string interpolation.
3. CSRF double-submit on every mutation; reject missing/wrong tokens.
4. No session token or raw code in `localStorage`/IndexedDB; the session is an HttpOnly cookie.
5. Codes are stored hashed; one use; expiry; rate-limited; audited. Never log them.
6. `403` for another site’s report even when the id is guessed.
7. Audit: login, failed login, view, export, edit, delete, role change, site change.
8. CSP stays strict; `connect-src` grows only for the API and the chosen email/weather endpoints.
9. Test a restore, not just a backup.

---

## 5. Architecture map

Open [`architecture-map.html`](./architecture-map.html). It contains:

- **As built** — every current module and dependency, including the PDF chunk path and the service worker.
- **Cloud target** — the planned Worker, D1, R2, queues, identity providers and dashboard.
- **Manager login flow** — code → rate limit → hash lookup → session → scope → dashboard.
- **Shared contracts** — the ten seams where a change on one side breaks the other.
- **Bug-risk register** — severity, symptom, root cause and guard, including the issues fixed today.

Use it in code review: if a pull request adds a dependency that is not on the map, the map is stale.

---

## 6. Data and migration

1. **Dexie v3:** add `siteId`, `projectId`, `recordedByUserId`, `clientId`, `serverRevision`, `lastSyncedAt`, `deletedAt`, `syncError`, `payloadHash`; index `(siteId, date)`.
2. **Registry first:** map every free-text `project`/`site` pair to a registry row; unmapped reports go to `legacy-default`.
3. **Keep the old route:** `#/report/YYYY-MM-DD` redirects to the default site’s report, so old links and home-screen shortcuts keep working.
4. **Photos:** never lose blobs; dry-run export before migration; enforce `(siteId, date)` in code because Dexie does not enforce compound uniqueness.
5. **Timezone:** derive `date` from the org timezone on the server; reject impossible future dates.
6. **Server validation:** the Worker validates the full `Report` with Zod, recomputes headcount/equipment/time-lost/photo counts, and stores the canonical payload + hash. Client totals are advisory.

---

## 7. Revised delivery plan

| Phase | Deliverable | Gate | Effort |
|---|---|---|---|
| **P0 — Decisions** | §12 answered; one report per site/day; manager scope; code delivery; retention; budget | Signed decision record | 1 week |
| **P1 — Identity + registry** | Worker entry, Hono API, org/project/site registry, manager code login, sessions, CSRF, rate limits, scope resolver, audit, route guard | G18 extended (code login, expiry, reuse, 403, audit) | 3–4 weeks |
| **P1.1 — Passkeys** | WebAuthn enrolment + assertion; recovery via a new code | Passkey login + lost-device drill | 1 week |
| **P2 — Cloud reports** | Dexie v3, `/sync/reports`, idempotency, revisions, photos through Worker, FTS row, archived PDF upload | G19 (retry 5× = one row; photo no-op) | 3–4 weeks |
| **P3 — Manager dashboard** | `#/manager`, overview, search, detail, PDF/CSV, audit of exports | G20 (name search, scope, pagination, deep link) | 2–3 weeks |
| **P4 — Pull + conflicts** | Cursor, tombstones, conflict sheet, offline queue polish | Conflict choices; tombstone banner | 2 weeks |
| **P5 — Hardening** | SSO/Access optional, MFA, backups + restore drill, load test, UAT | G21–G24 | 2–3 weeks |

**Total:** roughly **12–16 weeks** for one experienced full-stack developer, including test time. The code login does not remove auth work; it removes password reset/support work from v1.

**Rollout:** registry → Dexie v3 with `cloudSync` off → one pilot site → one manager code → compare cloud PDF with device PDF → expand. Rollback is `cloudSync = off`; local reports remain.

---

## 8. Cost envelope (pilot)

Same platform, same order of magnitude: **$5–10/month**, dominated by the Workers Paid minimum. D1 text reports fit for years; R2 photos are the growing cost ($0.015/GB-month after 10 GB free). Code login and passkeys add no per-user vendor fee. Browser Rendering is per-use and only for on-demand regeneration. Re-verify pricing before quoting the client.

---

## 9. Where bugs will occur (top five)

1. **Scope drift:** one endpoint forgets `resolveScope` → cross-site leak. Guard: one resolver, one middleware, a test per route.
2. **Idempotency:** retry without `clientReportId` → duplicate reports. Guard: unique index + payload hash + the existing retry loop.
3. **Site identity:** free-text typo → report invisible to the manager. Guard: registry + migration + required site picker.
4. **Stale client:** old page + new chunk → PDF button dead. Guard: the 2026-11-30 recovery, boot update check, revalidating stable chunks, and a pre-deploy-page export test in CI.
5. **Code handling:** reusable/expiring-forever code, plaintext logs, unlimited attempts. Guard: single use, 24 h, hashed, rate-limited, audited, generic errors.

The full register, with symptoms and existing guards, is in the HTML map.

---

## 10. What the implementation agent must not do

- Do not put pdfmake inside the Worker.
- Do not add R2 presigning in v1.
- Do not store a session token or a raw login code in the browser.
- Do not mirror the cloud report set into Dexie for the manager dashboard in v1.
- Do not trust client-supplied totals, dates or site ids.
- Do not hard-delete a synced report (tombstone it).
- Do not replace the demo activation gate without an explicit `demoMode` path.
- Do not add payroll, GPS, client portal, chat, AI summaries, or native apps under this plan.

---

## 11. Test gates added to the existing suite

| Gate | Must show |
|---|---|
| **G18a — manager code** | Valid code logs in; expired/used/wrong code gives the same 401; 10 failures lock; code cannot be reused on a second device; audit row exists. |
| **G18b — scope** | A site-scoped supervisor gets 403 for another site by id and by list filter; a global manager sees all; a project manager sees only assigned projects. |
| **G18c — session** | Missing/wrong CSRF → 403; logout revokes; expired session → 401; token never appears in localStorage. |
| **G19–G24** | As in `SCALABILITY_PLAN.md` §13 (sync integrity, dashboard, scale, security, accessibility, recovery). |
| **G25 — stale page** | Build, open the app, redeploy with a changed PDF chunk, export from the old page: it either succeeds or reloads once into a working page, never a dead Create PDF button. |

---

## 12. Decisions the client must answer before P1

| # | Decision | Recommended default | Why it blocks |
|---|---|---|---|
| 1 | Manager login: code, passkey, or both? | **Code first; passkeys after first login** | Shapes the screens, schema and support script |
| 2 | Who issues the code and how is it delivered? | Office admin; printed/WhatsApp hand-off; email optional | Determines admin UI and email vendor |
| 3 | Code lifetime and reuse | **24 hours, one use, device-bound** | Security vs office convenience |
| 4 | Session length | **30-day idle / 90-day absolute** | Manager convenience vs exposure on a lost phone |
| 5 | Is the manager read-only? | **Read-only + PDF/CSV in v1** | Editing adds conflict and audit work |
| 6 | Manager scope | `pm` with **global** scope for the main manager | “See all reports” vs project-only |
| 7 | One report per site/day? | **Yes, one active report** | Unique key, conflict rules, dashboard rows |
| 8 | Passkeys for executives? | **Yes, in P1.1** | MFA and lost-device policy |
| 9 | SSO available? | Only if the company already uses Google/Microsoft | Access integration effort |
| 10 | Retention | Reports 7 years; photos 2 years; configurable | Storage cost and legal exposure |
| 11 | PDF archive mandatory? | **Yes** — upload the device PDF | Dispute evidence and fast downloads |
| 12 | Monthly ceiling | Approve Workers Paid; expect $5–10/month | Prevents a surprise bill |
| 13 | Report edit after submission? | No in v1; add a correction revision in v2 | Audit and conflict scope |
| 14 | Email vendor | Decide in P1 (e.g. Resend/Postmark) | Invites and resets |
| 15 | Keep the demo gate? | **Yes**, behind `demoMode` | Avoids breaking the showcase |

---

## 13. Definition of done for the manager request

- [ ] A manager enters a code on a phone and reaches `#/manager`.
- [ ] The dashboard lists **all reports the manager’s scope allows**, from the server.
- [ ] Search by recorded-by, workforce name, site and date range works and is shareable by URL.
- [ ] Opening a report shows the same content as the field PDF.
- [ ] An unauthorised site or report id returns 403 and is audited.
- [ ] Downloading a PDF/CSV is audited.
- [ ] The field app still works offline with cloud sync off.
- [ ] `main` CI is green.

---

## 14. Change log

- **2026-11-30** — stabilisation fixes (PDF chunk recovery, update-on-boot, stable-chunk cache headers, reconnect banner, CI fixtures); manager code/passkey login chosen; platform choices named; architecture map published; P1 estimate corrected. Pushed as `393881e`, CI flakes fixed in `fda45d2`, `main` CI and CodeQL green, Worker `site-diary` deployed.
- **2026-11-23** — technical review and corrected D1 schema.
- **2026-11-09** — original scalability plan.
