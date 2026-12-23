/* Role × site scope resolver (C1, gates GR1–GR3).
   One resolver for sync push, pulls, receipts, exceptions and exports. Pure:
   no D1, no DOM. Email is never an identity key. */

export type Role = "owner" | "pm" | "supervisor" | "auditor";

export const ROLES: readonly Role[] = ["owner", "pm", "supervisor", "auditor"];

export type Action =
  | "invite"
  | "revoke"
  | "read"
  | "sync_pull"
  | "sync_push"
  | "exceptions"
  | "export"
  | "receipt_create"
  | "receipt_verify"
  | "audit_read"
  | "rebuild";

const MATRIX: Record<Role, readonly Action[]> = {
  owner: [
    "invite",
    "revoke",
    "read",
    "sync_pull",
    "sync_push",
    "exceptions",
    "export",
    "receipt_create",
    "receipt_verify",
    "audit_read",
    "rebuild",
  ],
  pm: ["read", "sync_pull", "exceptions", "export", "receipt_verify"],
  supervisor: ["read", "sync_pull", "sync_push", "receipt_create"],
  auditor: ["read", "sync_pull", "exceptions", "export", "receipt_verify"],
};

export function isRole(value: unknown): value is Role {
  return typeof value === "string" && (ROLES as readonly string[]).includes(value);
}

/** Whether a role may perform an action at all (scope is checked separately). */
export function can(role: Role, action: Action): boolean {
  return MATRIX[role].includes(action);
}

export interface Scope {
  role: Role;
  orgId: string;
  userId: string;
  membershipId: string;
  allSites: boolean;
  siteIds: string[];
}

/** Build the resolver input from a membership row + its site rows. */
export function scopeFor(input: {
  role: Role;
  orgId: string;
  userId: string;
  membershipId: string;
  allSites: boolean;
  siteIds: readonly string[];
}): Scope {
  const allSites = input.role === "owner" || input.allSites;
  return {
    role: input.role,
    orgId: input.orgId,
    userId: input.userId,
    membershipId: input.membershipId,
    allSites,
    siteIds: allSites ? [] : Array.from(new Set(input.siteIds)),
  };
}

export function canSeeSite(scope: Scope, siteId: string): boolean {
  return scope.allSites || scope.siteIds.includes(siteId);
}

/** Authorise an action on one site. Returns null when allowed, else a code. */
export function checkSite(
  scope: Scope,
  action: Action,
  siteId: string
): "forbidden_action" | "forbidden_site" | null {
  if (!can(scope.role, action)) return "forbidden_action";
  if (!canSeeSite(scope, siteId)) return "forbidden_site";
  return null;
}

/** Authorise an action with no specific site (admin, list, rebuild). */
export function checkAction(scope: Scope, action: Action): "forbidden_action" | null {
  return can(scope.role, action) ? null : "forbidden_action";
}
