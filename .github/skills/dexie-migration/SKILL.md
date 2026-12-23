---
name: dexie-migration
description: Use for any change to app/src/db.ts Dexie version, schema, indexes or upgrade blocks.
---

# Dexie migration

- Bump `this.version(n)`; never edit an existing version block or its stores. Old clients must be able to upgrade from every prior version.
- Backfill defaults for every existing row in `.upgrade(async tx => ...)`: never leave a new required field undefined.
- v3 added `shift: "day"`, `siteKey = normalizeSiteKey(project, site)`, `siteKeyVersion: 1`, plus indexes `siteKey` and `[siteKey+date+shift]` on `reports`. Blank project/site rows become `__unassigned__`.
- Do not change report ids or photo `reportId` links. Photos and blobs must survive untouched.
- Before a version bump that rewrites rows, `src/lib/backup.ts` stores a pre-upgrade copy of reports/memo/settings in the separate `pavecon-site-diary-backup` database (key `pre-v3`). Keep that path working.
- Add a test that opens a real previous-version IndexedDB fixture (correct stores and indexes, IDB version = Dexie version × 10), loads the app, and asserts rows, indexes and photos survived.
- `scripts/dry-run-v3.mjs` reports planned field/index changes and slot collisions for a JSON export before shipping.
- IndexedDB cannot enforce compound uniqueness in Dexie: slot uniqueness lives inside the `createReport()` / `updateReportSlot()` read-write transaction. Compute `normalizeSiteKey()` before the transaction; re-check inside it.
- Only `updateReportSlot()` may write `project`, `site`, `siteKey`, `siteKeyVersion`, `date`, `shift`. Autosave uses `saveReportContent()` and writes content fields only.
