/* Manager exceptions queue rules (C2, gate GR4).
   Every exception comes from one named rule and links to its source row.
   No rule → no exception. Pure: the Worker scopes the rows before calling. */

export type ExceptionRule =
  | "out"
  | "low"
  | "variance"
  | "backdated_count"
  | "unreceived_transfer"
  | "missing_diary"
  | "stuck_draft";

export interface ExceptionRow {
  id: string;
  rule: ExceptionRule;
  siteId: string;
  entityType: "balance" | "count" | "movement" | "site" | "report";
  entityId: string;
  message: string;
  href: string;
}

export interface ExceptionInput {
  items: { id: string; name: string; unit: string; active: boolean }[];
  locations: { id: string; name: string; active: boolean; kind?: string }[];
  levels: { id: string; itemId: string; locationId: string; reorderLevel: number; targetQty: number; active: boolean }[];
  balances: { itemId: string; locationId: string; onHand: number; movementSeq: number; lastMovementAt: number }[];
  counts: {
    id: string;
    locationId: string;
    date: string;
    postedAt: number | null;
    lines: { itemId: string; expected: number; counted: number; variance: number; reason: string | null }[];
  }[];
  movements: {
    id: string;
    itemId: string;
    locationId: string;
    date: string;
    type: string;
    qty: number;
    createdAt: number;
    transferId?: string;
  }[];
  now: number;
  varianceThreshold?: number;
  backdateDays?: number;
  unreceivedHours?: number;
  /** Latest submitted revisions of diaries; omitted = no diary rows known. */
  reports?: {
    id: string;
    siteId: string;
    date: string;
    status: "draft" | "submitted";
    updatedAt: number;
  }[];
  /** Days without a submitted diary before a site is flagged (default 7). */
  missingDiaryDays?: number;
  /** Hours a draft diary may stay unsubmitted before it is flagged (default 48). */
  draftHours?: number;
  /** Allowed site ids; null/undefined = all sites (owner). */
  allowedSites?: readonly string[] | null;
}

const DAY = 24 * 60 * 60 * 1000;

function fmtQty(n: number): string {
  const rounded = Math.round((n + Number.EPSILON) * 1000) / 1000;
  return String(rounded);
}

function dateOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function dayNumber(iso: string): number {
  const [y, m, d] = iso.split("-").map(Number);
  return Math.floor(Date.UTC(y!, (m ?? 1) - 1, d ?? 1) / DAY);
}

export function buildExceptions(input: ExceptionInput): ExceptionRow[] {
  const varianceThreshold = input.varianceThreshold ?? 0;
  const backdateDays = input.backdateDays ?? 7;
  const unreceivedMs = (input.unreceivedHours ?? 24) * 60 * 60 * 1000;
  const allowed = input.allowedSites ?? null;
  const inScope = (siteId: string) => allowed === null || allowed.includes(siteId);

  const items = new Map(input.items.filter((i) => i.active).map((i) => [i.id, i]));
  const locations = new Map(input.locations.filter((l) => l.active).map((l) => [l.id, l]));
  const out: ExceptionRow[] = [];

  // 1. out / low — only where an active reorder level exists.
  for (const level of input.levels) {
    if (!level.active) continue;
    if (!inScope(level.locationId)) continue;
    const item = items.get(level.itemId);
    const location = locations.get(level.locationId);
    if (!item || !location) continue;
    const bal = input.balances.find(
      (b) => b.itemId === level.itemId && b.locationId === level.locationId
    );
    const onHand = bal?.onHand ?? 0;
    if (onHand <= 0) {
      out.push({
        id: `out:${level.itemId}:${level.locationId}`,
        rule: "out",
        siteId: level.locationId,
        entityType: "balance",
        entityId: `${level.itemId}:${level.locationId}`,
        message: `${item.name} · ${location.name} — out of stock. Order about ${fmtQty(
          Math.max(level.targetQty - onHand, 0)
        )} ${item.unit}.`,
        href: `#/register/item/${item.id}/${location.id}`,
      });
    } else if (level.reorderLevel > 0 && onHand <= level.reorderLevel) {
      out.push({
        id: `low:${level.itemId}:${level.locationId}`,
        rule: "low",
        siteId: level.locationId,
        entityType: "balance",
        entityId: `${level.itemId}:${level.locationId}`,
        message: `${item.name} · ${location.name} — ${fmtQty(onHand)} ${item.unit} left, below reorder level ${fmtQty(
          level.reorderLevel
        )}.`,
        href: `#/register/item/${item.id}/${location.id}`,
      });
    }
  }

  // 2. variance over threshold — posted counts only.
  for (const count of input.counts) {
    if (!inScope(count.locationId)) continue;
    if (count.postedAt === null) continue;
    const location = locations.get(count.locationId);
    for (const line of count.lines) {
      if (Math.abs(line.variance) <= varianceThreshold) continue;
      const item = items.get(line.itemId);
      if (!item || !location) continue;
      const dir = line.variance > 0 ? "over" : "short";
      out.push({
        id: `variance:${count.id}:${line.itemId}`,
        rule: "variance",
        siteId: count.locationId,
        entityType: "count",
        entityId: count.id,
        message: `Count on ${count.date} at ${location.name}: ${item.name} found ${fmtQty(
          Math.abs(line.variance)
        )} ${item.unit} ${dir}${line.reason ? ` (${line.reason.replace(/_/g, " ")})` : ""}.`,
        href: `#/register/variance`,
      });
    }
  }

  // 3. backdated count — posted more than backdateDays after the physical date.
  for (const count of input.counts) {
    if (!inScope(count.locationId)) continue;
    if (count.postedAt === null) continue;
    const postedDay = dayNumber(dateOf(count.postedAt));
    const countDay = dayNumber(count.date);
    if (postedDay - countDay > backdateDays) {
      const location = locations.get(count.locationId);
      out.push({
        id: `backdated_count:${count.id}`,
        rule: "backdated_count",
        siteId: count.locationId,
        entityType: "count",
        entityId: count.id,
        message: `Count for ${count.date}${location ? ` at ${location.name}` : ""} was posted on ${dateOf(
          count.postedAt
        )} — backdated by ${postedDay - countDay} days.`,
        href: `#/register/variance`,
      });
    }
  }

  // 4. unreceived transfer — a transfer_out with no matching transfer_in.
  const receivedTransfers = new Set(
    input.movements.filter((m) => m.type === "transfer_in" && m.transferId).map((m) => m.transferId!)
  );
  for (const m of input.movements) {
    if (m.type !== "transfer_out" || !m.transferId) continue;
    if (!inScope(m.locationId)) continue;
    if (receivedTransfers.has(m.transferId)) continue;
    if (input.now - m.createdAt < unreceivedMs) continue;
    const item = items.get(m.itemId);
    const location = locations.get(m.locationId);
    if (!item || !location) continue;
    out.push({
      id: `unreceived_transfer:${m.id}`,
      rule: "unreceived_transfer",
      siteId: m.locationId,
      entityType: "movement",
      entityId: m.id,
      message: `Transfer of ${fmtQty(m.qty)} ${item.unit} ${item.name} from ${location.name} on ${m.date} has not been received.`,
      href: `#/register/item/${item.id}/${location.id}`,
    });
  }

  // 5. missing_diary — an active site with no submitted diary in the window.
  const missingDays = Math.max(1, Math.floor(input.missingDiaryDays ?? 7));
  const today = dayNumber(dateOf(input.now));
  const lastSubmitted = new Map<string, string>();
  for (const r of input.reports ?? []) {
    if (r.status !== "submitted") continue;
    const prev = lastSubmitted.get(r.siteId);
    if (!prev || r.date > prev) lastSubmitted.set(r.siteId, r.date);
  }
  for (const location of locations.values()) {
    if (location.kind && location.kind !== "site") continue;
    if (!inScope(location.id)) continue;
    const last = lastSubmitted.get(location.id) ?? null;
    const gap = last === null ? Infinity : today - dayNumber(last);
    if (gap < missingDays) continue;
    out.push({
      id: `missing_diary:${location.id}`,
      rule: "missing_diary",
      siteId: location.id,
      entityType: "site",
      entityId: location.id,
      message: `${location.name} — no diary submitted in the last ${missingDays} day${
        missingDays === 1 ? "" : "s"
      }${last ? ` (last: ${last})` : ""}.`,
      href: "#/report",
    });
  }

  // 6. stuck_draft — a draft diary that has not been submitted within draftHours.
  const draftMs = Math.max(0, input.draftHours ?? 48) * 60 * 60 * 1000;
  for (const r of input.reports ?? []) {
    if (r.status !== "draft") continue;
    if (!inScope(r.siteId)) continue;
    const location = locations.get(r.siteId);
    if (!location) continue;
    const age = input.now - r.updatedAt;
    if (age <= draftMs) continue;
    out.push({
      id: `stuck_draft:${r.id}`,
      rule: "stuck_draft",
      siteId: r.siteId,
      entityType: "report",
      entityId: r.id,
      message: `Draft diary for ${location.name} on ${r.date} has not been submitted for ${Math.floor(
        age / (60 * 60 * 1000)
      )} h.`,
      href: `#/date/${r.date}`,
    });
  }

  const order: Record<ExceptionRule, number> = {
    out: 0,
    low: 1,
    variance: 2,
    backdated_count: 3,
    unreceived_transfer: 4,
    missing_diary: 5,
    stuck_draft: 6,
  };
  return out.sort((a, b) => order[a.rule] - order[b.rule] || a.id.localeCompare(b.id));
}
