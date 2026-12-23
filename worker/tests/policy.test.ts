/* Role × scope resolver tests (C1, gate GR2). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { can, checkAction, checkSite, isRole, scopeFor } from "../src/policy.ts";

test("GR2 policy — role matrix: no role gets more than its row", () => {
  assert.equal(isRole("owner"), true);
  assert.equal(isRole("pm"), true);
  assert.equal(isRole("supervisor"), true);
  assert.equal(isRole("auditor"), true);
  assert.equal(isRole("admin"), false);
  assert.equal(isRole(null), false);

  // Owner: everything.
  for (const a of ["invite", "revoke", "read", "sync_pull", "sync_push", "exceptions", "export", "receipt_create", "receipt_verify", "audit_read", "rebuild"] as const) {
    assert.equal(can("owner", a), true, `owner ${a}`);
  }
  // PM: reads, exceptions, exports, verifies receipts; never pushes or invites.
  assert.equal(can("pm", "read"), true);
  assert.equal(can("pm", "sync_pull"), true);
  assert.equal(can("pm", "exceptions"), true);
  assert.equal(can("pm", "export"), true);
  assert.equal(can("pm", "receipt_verify"), true);
  for (const a of ["sync_push", "invite", "revoke", "receipt_create", "audit_read", "rebuild"] as const) {
    assert.equal(can("pm", a), false, `pm ${a}`);
  }
  // Supervisor: pushes, pulls, reads, creates receipts; never invites, verifies, exports or sees exceptions.
  for (const a of ["read", "sync_pull", "sync_push", "receipt_create"] as const) {
    assert.equal(can("supervisor", a), true, `supervisor ${a}`);
  }
  for (const a of ["invite", "revoke", "exceptions", "export", "receipt_verify", "audit_read", "rebuild"] as const) {
    assert.equal(can("supervisor", a), false, `supervisor ${a}`);
  }
  // Auditor: read-only + export/verify/exceptions.
  for (const a of ["read", "sync_pull", "exceptions", "export", "receipt_verify"] as const) {
    assert.equal(can("auditor", a), true, `auditor ${a}`);
  }
  for (const a of ["sync_push", "invite", "revoke", "receipt_create", "audit_read", "rebuild"] as const) {
    assert.equal(can("auditor", a), false, `auditor ${a}`);
  }
});

test("GR2 policy — scope resolver: owners see all sites, scoped roles only their list", () => {
  const owner = scopeFor({
    role: "owner",
    orgId: "org",
    userId: "u1",
    membershipId: "m1",
    allSites: false,
    siteIds: ["sitex"],
  });
  assert.equal(owner.allSites, true);
  assert.deepEqual(owner.siteIds, []);
  assert.equal(checkSite(owner, "sync_push", "anything"), null);

  const pm = scopeFor({
    role: "pm",
    orgId: "org",
    userId: "u2",
    membershipId: "m2",
    allSites: false,
    siteIds: ["sitex", "sitex", "yard"],
  });
  assert.equal(pm.allSites, false);
  assert.deepEqual(pm.siteIds, ["sitex", "yard"]);
  assert.equal(checkSite(pm, "read", "sitex"), null);
  assert.equal(checkSite(pm, "read", "store"), "forbidden_site");
  assert.equal(checkSite(pm, "sync_push", "sitex"), "forbidden_action");
  assert.equal(checkSite(pm, "export", "store"), "forbidden_site");
  assert.equal(checkAction(pm, "invite"), "forbidden_action");
  assert.equal(checkAction(pm, "exceptions"), null);

  // An all-sites grant for a non-owner role is honoured.
  const allPm = scopeFor({
    role: "pm",
    orgId: "org",
    userId: "u3",
    membershipId: "m3",
    allSites: true,
    siteIds: [],
  });
  assert.equal(allPm.allSites, true);
  assert.equal(checkSite(allPm, "read", "store"), null);

  // Empty scope sees nothing.
  const empty = scopeFor({
    role: "supervisor",
    orgId: "org",
    userId: "u4",
    membershipId: "m4",
    allSites: false,
    siteIds: [],
  });
  assert.equal(checkSite(empty, "sync_push", "sitex"), "forbidden_site");
});
