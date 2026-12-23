/* Register selectors — the single source for every stock sentence, status
   card, order quantity and order list. The Overview screen, the order list
   and (later) the rules assistant all read these functions; none of them
   formats its own numbers. Pure functions: arrays in, snapshot out. */
import type {
  CountVarianceReason,
  StockBalance,
  StockCount,
  StockItem,
  StockLevel,
  StockLocation,
  StockMovement,
} from "./types.ts";
import {
  REASON_LABEL,
  orderSuggestion,
  roundQty,
  stockStatus,
  type StockStatus,
} from "./ledger.ts";
import { fmtQty, fmtShortDate, fmtSigned } from "./format.ts";

export const VARIANCE_WINDOW_DAYS = 14;
export const VARIANCE_WINDOW_MS = VARIANCE_WINDOW_DAYS * 24 * 60 * 60 * 1000;
export const VARIANCE_KPI_DAYS = 30;
export const VARIANCE_KPI_MS = VARIANCE_KPI_DAYS * 24 * 60 * 60 * 1000;

export type SnippetTone = "out" | "low" | "variance" | "ok";

export interface RecentVariance {
  countId: string;
  /** Physical count date (YYYY-MM-DD) — printed in the sentence. */
  date: string;
  postedAt: number;
  variance: number;
  reason: CountVarianceReason | null;
}

export interface Snippet {
  itemId: string;
  locationId: string;
  itemName: string;
  locationName: string;
  unit: string;
  tone: SnippetTone;
  status: StockStatus;
  onHand: number;
  reorderLevel: number;
  targetQty: number;
  orderQty: number | null;
  sentence: string;
  /** Small second line: last movement or count info. */
  meta: string;
  variance: RecentVariance | null;
  /** Sample stock is shown badged but left out of the order list. */
  sample: boolean;
}

export interface OrderLine {
  itemId: string;
  itemName: string;
  unit: string;
  onHand: number;
  reorderLevel: number;
  targetQty: number;
  orderQty: number | null;
  out: boolean;
  text: string;
}

export interface OrderGroup {
  locationId: string;
  locationName: string;
  lines: OrderLine[];
}

export interface OrderList {
  groups: OrderGroup[];
  count: number;
  /** Low/out sample rows that were left out of the text. */
  sampleExcluded: number;
  text: string;
}

export interface SelectorReport {
  id: string;
  date: string;
  site: string;
  shift: string;
  syncState: string;
}

export interface DiarySummary {
  count: number;
  drafts: number;
  sentence: string;
  meta: string;
}

export interface VarianceKpi {
  total: number;
  rows: number;
  counts: number;
  unit: string | null;
  reasons: string[];
}

export interface LastCount {
  locationName: string;
  date: string;
  varianceLines: number;
}

export interface DashboardInput {
  items: readonly StockItem[];
  locations: readonly StockLocation[];
  levels: readonly StockLevel[];
  balances: readonly StockBalance[];
  movements: readonly StockMovement[];
  counts: readonly StockCount[];
  reports: readonly SelectorReport[];
  today: string;
  now: number;
}

export interface DashboardSnapshot {
  cards: Snippet[];
  okLocations: { locationId: string; locationName: string; sentence: string }[];
  orderList: OrderList;
  diaries: DiarySummary;
  variance30: VarianceKpi;
  lastCount: LastCount | null;
  totals: {
    lowOrOut: number;
    attention: number;
    locations: number;
    items: number;
  };
  briefing: string;
}

/* ---- one sentence per stock pair --------------------------------------- */

/** The stock sentence for one item at one location. This is the only place
 *  the dashboard wording is built. */
export function describeStock(args: {
  itemName: string;
  locationName: string;
  unit: string;
  onHand: number;
  reorderLevel: number;
  targetQty: number;
  variance?: RecentVariance | null;
}): {
  tone: SnippetTone;
  status: StockStatus;
  orderQty: number | null;
  sentence: string;
} {
  const { itemName, locationName, unit, onHand, reorderLevel, targetQty } = args;
  const status = stockStatus(onHand, reorderLevel);
  const orderQty = orderSuggestion(onHand, reorderLevel, targetQty);
  const who = `${itemName} · ${locationName}`;
  if (status === "out") {
    const tail =
      orderQty !== null
        ? `Order about ${fmtQty(orderQty)} ${unit} now.`
        : "Set an order-up-to quantity.";
    return {
      tone: "out",
      status,
      orderQty,
      sentence: `${who} — out of stock. ${tail}`,
    };
  }
  if (status === "low") {
    const tail =
      orderQty !== null
        ? `Order about ${fmtQty(orderQty)} ${unit}.`
        : "Set an order-up-to quantity.";
    return {
      tone: "low",
      status,
      orderQty,
      sentence: `${who} — ${fmtQty(onHand)} ${unit} left, below reorder level ${fmtQty(reorderLevel)}. ${tail}`,
    };
  }
  if (args.variance) {
    const v = args.variance;
    const dir = v.variance < 0 ? "short" : "over";
    const why = v.reason ? REASON_LABEL[v.reason].toLowerCase() : "no reason recorded";
    return {
      tone: "variance",
      status,
      orderQty: null,
      sentence: `${who} — count on ${fmtShortDate(v.date)} found ${fmtQty(Math.abs(v.variance))} ${unit} ${dir} (${why}).`,
    };
  }
  return {
    tone: "ok",
    status,
    orderQty: null,
    sentence: `All stocked at ${locationName}. No count variance posted in the last ${VARIANCE_WINDOW_DAYS} days.`,
  };
}

/* ---- order list -------------------------------------------------------- */

/** Plain-text order list for the low/out items, grouped by location. Never
 *  places an order and never invents a quantity. */
export function buildOrderList(input: {
  items: readonly StockItem[];
  locations: readonly StockLocation[];
  levels: readonly StockLevel[];
  balances: readonly StockBalance[];
  today: string;
}): OrderList {
  const itemsById = new Map(input.items.map((i) => [i.id, i]));
  const locById = new Map(input.locations.map((l) => [l.id, l]));
  const onHandBy = new Map(
    input.balances.map((b) => [`${b.itemId}\u0000${b.locationId}`, b.onHand])
  );
  const byLoc = new Map<string, OrderLine[]>();
  let sampleExcluded = 0;
  for (const level of input.levels) {
    if (!level.active) continue;
    const item = itemsById.get(level.itemId);
    const loc = locById.get(level.locationId);
    if (!item || !item.active) continue;
    if (!loc || !loc.active) continue;
    const onHand = onHandBy.get(`${item.id}\u0000${loc.id}`) ?? 0;
    const status = stockStatus(onHand, level.reorderLevel);
    if (status === "ok") continue;
    if (item.isSample || loc.isSample) {
      sampleExcluded += 1;
      continue;
    }
    const orderQty = orderSuggestion(onHand, level.reorderLevel, level.targetQty);
    const out = status === "out";
    let text: string;
    if (out) {
      text =
        orderQty !== null
          ? `• ${item.name} × ${fmtQty(orderQty)} ${item.unit} (out of stock)`
          : `• ${item.name} (out of stock — set an order-up-to quantity)`;
    } else {
      const detail = `${fmtQty(onHand)} on hand, reorder at ${fmtQty(level.reorderLevel)}`;
      text =
        orderQty !== null
          ? `• ${item.name} × ${fmtQty(orderQty)} ${item.unit} (${detail})`
          : `• ${item.name} (${detail} — set an order-up-to quantity)`;
    }
    const list = byLoc.get(loc.id) ?? [];
    list.push({
      itemId: item.id,
      itemName: item.name,
      unit: item.unit,
      onHand,
      reorderLevel: level.reorderLevel,
      targetQty: level.targetQty,
      orderQty,
      out,
      text,
    });
    byLoc.set(loc.id, list);
  }
  const groups: OrderGroup[] = [...byLoc.entries()]
    .map(([locationId, lines]) => ({
      locationId,
      locationName: locById.get(locationId)?.name ?? locationId,
      lines: lines.slice().sort((a, b) => a.itemName.localeCompare(b.itemName)),
    }))
    .sort((a, b) => a.locationName.localeCompare(b.locationName));
  const count = groups.reduce((n, g) => n + g.lines.length, 0);
  if (count === 0) {
    return {
      groups: [],
      count: 0,
      sampleExcluded,
      text:
        sampleExcluded > 0
          ? "Nothing to order — sample stock is left out of the order list."
          : "Nothing to order — all items are above their reorder level.",
    };
  }
  const blocks = groups.map(
    (g) => `${g.locationName}\n${g.lines.map((l) => l.text).join("\n")}`
  );
  return {
    groups,
    count,
    sampleExcluded,
    text: `ORDER LIST — ${fmtShortDate(input.today)}\n${blocks.join("\n\n")}`,
  };
}

/* ---- diaries today ----------------------------------------------------- */

export function summarizeDiaries(
  reports: readonly SelectorReport[],
  today: string
): DiarySummary {
  const list = reports
    .filter((r) => r.date === today)
    .slice()
    .sort(
      (a, b) =>
        (a.shift === "night" ? 1 : 0) - (b.shift === "night" ? 1 : 0) ||
        a.site.localeCompare(b.site) ||
        a.id.localeCompare(b.id)
    );
  const count = list.length;
  if (count === 0) {
    return {
      count: 0,
      drafts: 0,
      sentence: "No diaries today",
      meta: "Start a new report to log today's work.",
    };
  }
  const drafts = list.filter((r) => r.syncState === "draft").length;
  const base = `${count} ${count === 1 ? "diary" : "diaries"} today`;
  const sentence =
    drafts > 0
      ? `${base} · ${drafts} draft${drafts === 1 ? "" : "s"} still on this phone`
      : `${base} · saved on this phone`;
  const meta = list
    .map((r) => `${r.site || "No site"} · ${r.shift === "night" ? "night" : "day"} shift`)
    .join(", ");
  return { count, drafts, sentence, meta };
}

/* ---- variance explanation ---------------------------------------------- */

export interface VarianceExplanation {
  /** Big line on the Overview KPI card. */
  headline: string;
  /** Small line under the headline. */
  detail: string;
  /** Quiet last-count line, or null when no count has been posted. */
  lastCountLine: string | null;
  /** One plain-text explanation for the rules assistant. */
  sentence: string;
}

/** The only place the 30-day variance KPI is worded. Overview and the rules
 *  assistant both read this, so they always say the same thing. */
export function describeVariance(
  kpi: VarianceKpi,
  lastCount: LastCount | null
): VarianceExplanation {
  const headline =
    kpi.rows === 0
      ? "No count variance posted."
      : `${fmtSigned(kpi.total)} ${kpi.unit ?? ""}`.trim();
  const detail =
    kpi.rows === 0
      ? "Posted counts from the last 30 days."
      : `${kpi.counts} posted ${kpi.counts === 1 ? "count" : "counts"} · ${
          kpi.reasons.map((r) => r.toLowerCase()).join(", ") || "no reason recorded"
        }`;
  const lastCountLine = lastCount
    ? `Last count: ${lastCount.locationName} · ${fmtShortDate(lastCount.date)} · ${
        lastCount.varianceLines
      } variance${lastCount.varianceLines === 1 ? "" : "s"}`
    : null;
  const sentence =
    kpi.rows === 0
      ? `No count variance posted in the last ${VARIANCE_KPI_DAYS} days.${
          lastCountLine ? ` ${lastCountLine}.` : ""
        }`
      : `Count variance over the last ${VARIANCE_KPI_DAYS} days: ${headline} — ${detail}.${
          lastCountLine ? ` ${lastCountLine}.` : ""
        }`;
  return { headline, detail, lastCountLine, sentence };
}

/* ---- the dashboard snapshot -------------------------------------------- */

const TONE_RANK: Record<SnippetTone, number> = { out: 0, low: 1, variance: 2, ok: 3 };

const MOVE_VERB: Record<string, string> = {
  opening: "opened with",
  receipt: "received",
  issue: "issued",
  return: "returned",
  transfer_out: "moved out",
  transfer_in: "moved in",
  adjustment: "adjusted",
  reversal: "reversed",
};

function lastMovementMeta(
  movements: readonly StockMovement[],
  itemId: string,
  locationId: string
): string {
  let last: StockMovement | undefined;
  for (const m of movements) {
    if (m.itemId !== itemId || m.locationId !== locationId) continue;
    if (!last || m.date > last.date || (m.date === last.date && m.createdAt > last.createdAt)) {
      last = m;
    }
  }
  if (!last) return "No movements yet";
  return `Last movement: ${MOVE_VERB[last.type] ?? last.type} ${fmtQty(last.qty)} ${last.unit} · ${fmtShortDate(last.date)}`;
}

function recentVarianceFor(
  counts: readonly StockCount[],
  itemId: string,
  locationId: string,
  now: number
): RecentVariance | null {
  let best: RecentVariance | null = null;
  for (const c of counts) {
    if (c.status !== "posted" || c.locationId !== locationId) continue;
    const postedAt = c.postedAt ?? 0;
    if (now - postedAt > VARIANCE_WINDOW_MS) continue;
    for (const line of c.lines) {
      if (line.itemId !== itemId || line.variance === 0) continue;
      if (!best || postedAt > best.postedAt) {
        best = {
          countId: c.id,
          date: c.date,
          postedAt,
          variance: line.variance,
          reason: line.reason,
        };
      }
    }
  }
  return best;
}

/** Build everything the Overview shows from the local tables. `now` is passed
 *  in so the 14-day variance window is deterministic in tests. */
export function buildDashboard(input: DashboardInput): DashboardSnapshot {
  const itemsById = new Map(input.items.map((i) => [i.id, i]));
  const locById = new Map(input.locations.map((l) => [l.id, l]));
  const onHandBy = new Map(
    input.balances.map((b) => [`${b.itemId}\u0000${b.locationId}`, b.onHand])
  );
  const cards: Snippet[] = [];
  const okLocations: DashboardSnapshot["okLocations"] = [];
  const locsWithItems = new Set<string>();
  const trackedItems = new Set<string>();
  const activeLocations = input.locations
    .filter((l) => l.active)
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name));

  const byLoc = new Map<string, Snippet[]>();
  for (const level of input.levels) {
    if (!level.active) continue;
    const item = itemsById.get(level.itemId);
    const loc = locById.get(level.locationId);
    if (!item || !item.active) continue;
    if (!loc || !loc.active) continue;
    const sample = !!(item.isSample || loc.isSample);
    const onHand = onHandBy.get(`${item.id}\u0000${loc.id}`) ?? 0;
    const variance = recentVarianceFor(input.counts, item.id, loc.id, input.now);
    const described = describeStock({
      itemName: item.name,
      locationName: loc.name,
      unit: item.unit,
      onHand,
      reorderLevel: level.reorderLevel,
      targetQty: level.targetQty,
      variance,
    });
    if (!sample) {
      locsWithItems.add(loc.id);
      trackedItems.add(item.id);
    }
    if (described.tone === "ok") continue;
    const card: Snippet = {
      itemId: item.id,
      locationId: loc.id,
      itemName: item.name,
      locationName: loc.name,
      unit: item.unit,
      tone: described.tone,
      status: described.status,
      onHand,
      reorderLevel: level.reorderLevel,
      targetQty: level.targetQty,
      orderQty: described.orderQty,
      sentence: described.sentence,
      meta:
        described.tone === "variance" && variance
          ? `Count posted ${fmtShortDate(variance.date)}`
          : lastMovementMeta(input.movements, item.id, loc.id),
      variance,
      sample,
    };
    cards.push(card);
    const list = byLoc.get(loc.id) ?? [];
    list.push(card);
    byLoc.set(loc.id, list);
  }
  cards.sort(
    (a, b) =>
      TONE_RANK[a.tone] - TONE_RANK[b.tone] ||
      Number(a.sample) - Number(b.sample) ||
      a.locationName.localeCompare(b.locationName) ||
      a.itemName.localeCompare(b.itemName)
  );
  for (const loc of activeLocations) {
    if (!locsWithItems.has(loc.id)) continue;
    if (byLoc.has(loc.id)) continue;
    okLocations.push({
      locationId: loc.id,
      locationName: loc.name,
      sentence: `All stocked at ${loc.name}. No count variance posted in the last ${VARIANCE_WINDOW_DAYS} days.`,
    });
  }

  const orderList = buildOrderList({
    items: input.items,
    locations: input.locations,
    levels: input.levels,
    balances: input.balances,
    today: input.today,
  });
  const diaries = summarizeDiaries(input.reports, input.today);

  // Variance KPI: posted counts within 30 days, windowed by postedAt.
  let total = 0;
  let rows = 0;
  const countIds = new Set<string>();
  const reasons = new Set<string>();
  let kpiUnit: string | null = null;
  for (const c of input.counts) {
    if (c.status !== "posted") continue;
    const postedAt = c.postedAt ?? 0;
    if (input.now - postedAt > VARIANCE_KPI_MS) continue;
    for (const line of c.lines) {
      if (line.variance === 0) continue;
      total += line.variance;
      rows += 1;
      countIds.add(c.id);
      if (line.reason) reasons.add(REASON_LABEL[line.reason]);
      const item = itemsById.get(line.itemId);
      if (!kpiUnit && item) kpiUnit = item.unit;
    }
  }
  const variance30: VarianceKpi = {
    total: roundQty(total),
    rows,
    counts: countIds.size,
    unit: kpiUnit,
    reasons: [...reasons],
  };

  // Most recent posted count (any age) for the quiet "Last count" line.
  let lastCount: LastCount | null = null;
  let lastPosted = -Infinity;
  for (const c of input.counts) {
    if (c.status !== "posted") continue;
    const postedAt = c.postedAt ?? 0;
    if (postedAt <= lastPosted) continue;
    lastPosted = postedAt;
    lastCount = {
      locationName: locById.get(c.locationId)?.name ?? c.locationId,
      date: c.date,
      varianceLines: c.lines.filter((l) => l.variance !== 0).length,
    };
  }

  // Briefing: the same sentences, joined. Used by the rules assistant (A1).
  const briefingParts = cards.map((c) => c.sentence);
  if (diaries.drafts > 0) {
    briefingParts.push(
      `${diaries.drafts} ${diaries.drafts === 1 ? "diary is" : "diaries are"} still a draft on this phone.`
    );
  }
  const briefing =
    briefingParts.length > 0
      ? briefingParts.join(" ")
      : okLocations.length > 0
        ? okLocations.map((o) => o.sentence).join(" ")
        : "No stock tracked yet — add cement at Site X.";

  return {
    cards,
    okLocations,
    orderList,
    diaries,
    variance30,
    lastCount,
    totals: {
      lowOrOut: cards.filter(
        (c) => !c.sample && (c.tone === "out" || c.tone === "low")
      ).length,
      attention: cards.length,
      locations: locsWithItems.size,
      items: trackedItems.size,
    },
    briefing,
  };
}
