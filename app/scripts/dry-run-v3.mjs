// Dry run for the Dexie v2 → v3 migration.
// Usage: node scripts/dry-run-v3.mjs <export.json>
// Reads a JSON export ({ reports: [...] } or an array), reports the fields
// and indexes v3 will add, and flags slot collisions before shipping.
import fs from "node:fs";
import path from "node:path";
import { normalizeSiteKey, SITE_KEY_VERSION } from "../src/lib/siteKey.ts";

const file = process.argv[2];
if (!file) {
  console.error("usage: node scripts/dry-run-v3.mjs <export.json>");
  process.exit(2);
}
const raw = JSON.parse(fs.readFileSync(path.resolve(file), "utf8"));
const reports = Array.isArray(raw) ? raw : Array.isArray(raw.reports) ? raw.reports : [];

const slots = new Map();
const rows = reports.map((r) => {
  const shift = r.shift === "night" ? "night" : "day";
  const siteKey = normalizeSiteKey(r.project ?? "", r.site ?? "");
  const slot = `${siteKey}|${r.date}|${shift}`;
  const list = slots.get(slot) ?? [];
  list.push(r.id ?? "(no id)");
  slots.set(slot, list);
  return { id: r.id, date: r.date, shift, siteKey, siteKeyVersion: SITE_KEY_VERSION };
});
const collisions = [...slots.entries()].filter(([, ids]) => ids.length > 1);

console.log(`v2 → v3 dry run: ${rows.length} report(s)`);
console.log("reports index: id, date, syncState, updatedAt → + siteKey, + [siteKey+date+shift]");
console.log("fields added to every report: shift (default day), siteKey, siteKeyVersion (1)");
console.log("no ids change; photos keep reportId");
for (const row of rows) {
  console.log(`  ${row.id ?? "(no id)"}  ${row.date}  ${row.shift}  ${row.siteKey}`);
}
if (collisions.length) {
  console.log(`COLLISIONS (${collisions.length}) — resolve before upgrading:`);
  for (const [slot, ids] of collisions) console.log(`  ${slot}: ${ids.join(", ")}`);
  process.exitCode = 1;
} else {
  console.log("no slot collisions");
}
