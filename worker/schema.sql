/* Cloud register sync API — D1 schema (C1 / C2, gates GR1–GR5).
   Apply with:
     wrangler d1 execute site-diary-db --remote --file worker/schema.sql
   Every table is scoped by org_id; ledger rows are append-only. */

CREATE TABLE IF NOT EXISTS orgs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  email_hint TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS memberships (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'pm', 'supervisor', 'auditor')),
  all_sites INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_memberships_user ON memberships(user_id);

CREATE TABLE IF NOT EXISTS membership_sites (
  membership_id TEXT NOT NULL,
  site_id TEXT NOT NULL,
  PRIMARY KEY (membership_id, site_id)
);

CREATE TABLE IF NOT EXISTS invites (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  code_hash TEXT NOT NULL UNIQUE,
  code_hint TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'pm', 'supervisor', 'auditor')),
  all_sites INTEGER NOT NULL DEFAULT 0,
  site_ids TEXT NOT NULL DEFAULT '[]',
  display_name TEXT,
  email_hint TEXT,
  expires_at INTEGER NOT NULL,
  redeemed_at INTEGER,
  redeemed_user_id TEXT,
  revoked_at INTEGER,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  reason TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_invites_org ON invites(org_id, created_at DESC);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  idle_expires_at INTEGER NOT NULL,
  absolute_expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  label TEXT NOT NULL,
  credential_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);

CREATE TABLE IF NOT EXISTS stock_items (
  org_id TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  unit TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (org_id, id)
);

CREATE TABLE IF NOT EXISTS stock_locations (
  org_id TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'site',
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (org_id, id)
);

CREATE TABLE IF NOT EXISTS stock_levels (
  org_id TEXT NOT NULL,
  id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  location_id TEXT NOT NULL,
  reorder_level REAL NOT NULL DEFAULT 0,
  target_qty REAL NOT NULL DEFAULT 0,
  supplier TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (org_id, id)
);

CREATE TABLE IF NOT EXISTS stock_movements (
  org_id TEXT NOT NULL,
  id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  location_id TEXT NOT NULL,
  date TEXT NOT NULL,
  type TEXT NOT NULL,
  qty REAL NOT NULL,
  unit TEXT NOT NULL,
  direction TEXT,
  reference TEXT NOT NULL DEFAULT '',
  party TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  reason TEXT,
  report_id TEXT,
  transfer_id TEXT,
  count_id TEXT,
  created_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  recorded_by TEXT NOT NULL DEFAULT '',
  reverses_id TEXT,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, client_id)
);
CREATE INDEX IF NOT EXISTS idx_movements_site ON stock_movements(org_id, location_id, created_at);
CREATE INDEX IF NOT EXISTS idx_movements_pair ON stock_movements(org_id, item_id, location_id);
CREATE INDEX IF NOT EXISTS idx_movements_transfer ON stock_movements(org_id, transfer_id);

CREATE TABLE IF NOT EXISTS stock_counts (
  org_id TEXT NOT NULL,
  id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  location_id TEXT NOT NULL,
  date TEXT NOT NULL,
  counted_by TEXT NOT NULL DEFAULT '',
  base_movement_seq INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('draft', 'posted')),
  posted_at INTEGER,
  created_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, client_id)
);

CREATE TABLE IF NOT EXISTS stock_count_lines (
  org_id TEXT NOT NULL,
  count_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  expected REAL NOT NULL,
  counted REAL NOT NULL,
  variance REAL NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (org_id, count_id, item_id)
);

CREATE TABLE IF NOT EXISTS stock_balances (
  org_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  location_id TEXT NOT NULL,
  on_hand REAL NOT NULL DEFAULT 0,
  movement_seq INTEGER NOT NULL DEFAULT 0,
  last_movement_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (org_id, item_id, location_id)
);

CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  actor_user_id TEXT,
  actor_kind TEXT NOT NULL,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  site_id TEXT,
  request_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  detail TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_audit_org ON audit_log(org_id, created_at DESC);

CREATE TABLE IF NOT EXISTS receipts (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('count', 'report')),
  source_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  site_id TEXT,
  actor_user_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  totals TEXT NOT NULL,
  attachment_hashes TEXT NOT NULL DEFAULT '[]',
  signature TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (org_id, kind, source_id, revision)
);

/* Report ingest (G29): the latest submitted revision of each diary, plus its
   photos. A resubmission bumps revision; received_at drives the pull cursor.
   Photo bytes live in D1 for now (capped per photo); the API never returns
   them in list calls. */
CREATE TABLE IF NOT EXISTS reports (
  org_id TEXT NOT NULL,
  id TEXT NOT NULL,
  site_id TEXT NOT NULL,
  date TEXT NOT NULL,
  shift TEXT NOT NULL DEFAULT 'day',
  project TEXT NOT NULL DEFAULT '',
  site TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'submitted' CHECK (status IN ('draft', 'submitted')),
  revision INTEGER NOT NULL DEFAULT 1,
  recorded_by TEXT NOT NULL DEFAULT '',
  recorded_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  submitted_by TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  payload TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  PRIMARY KEY (org_id, id)
);
CREATE INDEX IF NOT EXISTS idx_reports_site ON reports(org_id, site_id, date);
CREATE INDEX IF NOT EXISTS idx_reports_received ON reports(org_id, received_at);

CREATE TABLE IF NOT EXISTS report_photos (
  org_id TEXT NOT NULL,
  id TEXT NOT NULL,
  report_id TEXT NOT NULL,
  site_id TEXT NOT NULL,
  mime TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  width INTEGER NOT NULL DEFAULT 0,
  height INTEGER NOT NULL DEFAULT 0,
  description TEXT NOT NULL DEFAULT '',
  taken_at INTEGER NOT NULL DEFAULT 0,
  uploaded_at INTEGER NOT NULL,
  data BLOB NOT NULL,
  PRIMARY KEY (org_id, id)
);
CREATE INDEX IF NOT EXISTS idx_report_photos_report ON report_photos(org_id, report_id);
