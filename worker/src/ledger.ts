/* Server-side ledger rules and balance projection (C1, gates GR1–GR3).
   Pure: the Worker applies these rules to every pushed movement and count;
   D1 stores the result. The client never sends an authoritative balance. */

export type MovementType =
  | "opening"
  | "receipt"
  | "issue"
  | "return"
  | "transfer_out"
  | "transfer_in"
  | "adjustment"
  | "reversal";

export const MOVEMENT_TYPES: readonly MovementType[] = [
  "opening",
  "receipt",
  "issue",
  "return",
  "transfer_out",
  "transfer_in",
  "adjustment",
  "reversal",
];

export interface MovementInput {
  clientId: string;
  id?: string;
  itemId: string;
  locationId: string;
  date: string;
  type: MovementType;
  qty: number;
  unit: string;
  direction?: "in" | "out";
  reference?: string;
  party?: string;
  note?: string;
  reason?: string;
  reportId?: string;
  transferId?: string;
  countId?: string;
  createdAt?: number;
  recordedBy?: string;
  reversesId?: string;
}

export interface MovementRow {
  id: string;
  clientId: string;
  itemId: string;
  locationId: string;
  date: string;
  type: MovementType;
  qty: number;
  unit: string;
  direction?: "in" | "out";
  reference: string;
  party: string;
  note: string;
  reason?: string;
  reportId?: string;
  transferId?: string;
  countId?: string;
  createdAt: number;
  receivedAt?: number;
  recordedBy: string;
  reversesId?: string;
}

export interface Balance {
  itemId: string;
  locationId: string;
  onHand: number;
  movementSeq: number;
  lastMovementAt: number;
}

export interface CountLineInput {
  itemId: string;
  expected: number;
  counted: number;
  variance?: number;
  reason?: string | null;
}

export interface CountInput {
  clientId: string;
  id?: string;
  locationId: string;
  date: string;
  countedBy?: string;
  baseMovementSeq: number;
  lines: CountLineInput[];
  status: "draft" | "posted";
  postedAt?: number | null;
  createdAt?: number;
}

export interface CountRow {
  id: string;
  clientId: string;
  locationId: string;
  date: string;
  countedBy: string;
  baseMovementSeq: number;
  status: "draft" | "posted";
  postedAt: number;
  createdAt: number;
  lines: {
    itemId: string;
    expected: number;
    counted: number;
    variance: number;
    reason: string | null;
  }[];
}

export interface LedgerState {
  balances: Map<string, Balance>;
  movements: Map<string, MovementRow>;
  byClientId: Map<string, string>;
  reversed: Set<string>;
  counts: Map<string, CountRow>;
  countByClientId: Map<string, string>;
}

export type MovementResult =
  | { ok: true; state: LedgerState; row: MovementRow; duplicate: boolean }
  | { ok: false; reason: string };

export type CountResult =
  | { ok: true; state: LedgerState; count: CountRow; adjustments: MovementRow[]; duplicate: boolean }
  | { ok: false; reason: string; currentSeq?: number };

export function pairKey(itemId: string, locationId: string): string {
  return `${itemId}|${locationId}`;
}

export function emptyLedger(): LedgerState {
  return {
    balances: new Map(),
    movements: new Map(),
    byClientId: new Map(),
    reversed: new Set(),
    counts: new Map(),
    countByClientId: new Map(),
  };
}

export function cloneLedger(state: LedgerState): LedgerState {
  return {
    balances: new Map(Array.from(state.balances, ([k, v]) => [k, { ...v }])),
    movements: new Map(state.movements),
    byClientId: new Map(state.byClientId),
    reversed: new Set(state.reversed),
    counts: new Map(state.counts),
    countByClientId: new Map(state.countByClientId),
  };
}

export function roundQty(n: number): number {
  return Math.round((n + Number.EPSILON) * 1000) / 1000;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_QTY = 1_000_000;

function validQty(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n) && n > 0 && n <= MAX_QTY;
}

/** Signed effect of a movement on its (item, location) balance. */
export function baseEffect(type: MovementType, qty: number, direction?: string): number {
  switch (type) {
    case "opening":
    case "receipt":
    case "transfer_in":
    case "return":
      return qty;
    case "issue":
    case "transfer_out":
      return -qty;
    case "adjustment":
      return direction === "out" ? -qty : qty;
    default:
      return 0;
  }
}

/** Apply one movement to a ledger state. Replays by clientId are ignored. */
export function applyMovement(
  state: LedgerState,
  input: MovementInput,
  itemUnit: string | undefined,
  now: number
): MovementResult {
  if (!input || typeof input !== "object") return { ok: false, reason: "invalid_shape" };
  if (typeof input.clientId !== "string" || !input.clientId.trim()) {
    return { ok: false, reason: "missing_client_id" };
  }
  const existingId = state.byClientId.get(input.clientId);
  if (existingId) {
    return {
      ok: true,
      state,
      row: state.movements.get(existingId)!,
      duplicate: true,
    };
  }
  if (
    typeof input.itemId !== "string" ||
    typeof input.locationId !== "string" ||
    typeof input.date !== "string" ||
    !DATE_RE.test(input.date)
  ) {
    return { ok: false, reason: "invalid_shape" };
  }
  if (!MOVEMENT_TYPES.includes(input.type)) return { ok: false, reason: "invalid_type" };
  if (input.type === "transfer_out" || input.type === "transfer_in") {
    return { ok: false, reason: "transfer_pair_required" };
  }
  if (!validQty(input.qty)) return { ok: false, reason: "invalid_qty" };
  if (itemUnit === undefined) return { ok: false, reason: "unknown_item" };
  if (String(input.unit ?? "").toLowerCase() !== itemUnit.toLowerCase()) {
    return { ok: false, reason: "unit_mismatch" };
  }
  const qty = roundQty(input.qty);
  const key = pairKey(input.itemId, input.locationId);
  const current = state.balances.get(key) ?? {
    itemId: input.itemId,
    locationId: input.locationId,
    onHand: 0,
    movementSeq: 0,
    lastMovementAt: 0,
  };
  let effect = baseEffect(input.type, qty, input.direction);
  let reversedId: string | undefined;

  if (input.type === "opening") {
    if (current.movementSeq > 0) return { ok: false, reason: "opening_exists" };
  } else if (input.type === "adjustment") {
    if (!String(input.reason ?? "").trim()) return { ok: false, reason: "reason_required" };
    if (input.direction !== undefined && input.direction !== "in" && input.direction !== "out") {
      return { ok: false, reason: "invalid_direction" };
    }
  } else if (input.type === "return") {
    if (!String(input.note ?? "").trim()) return { ok: false, reason: "note_required" };
  } else if (input.type === "reversal") {
    // A reversal always carries a reason (the client's reverse sheet enforces it).
    if (!String(input.reason ?? "").trim()) return { ok: false, reason: "reason_required" };
    if (typeof input.reversesId !== "string" || !input.reversesId) {
      return { ok: false, reason: "reversal_target_required" };
    }
    const original = state.movements.get(input.reversesId);
    if (!original) return { ok: false, reason: "reversal_target_missing" };
    if (original.type === "reversal") return { ok: false, reason: "reversal_of_reversal" };
    // Count-generated adjustments are corrected by a new count, never reversed.
    if (original.countId) return { ok: false, reason: "count_adjustment_not_reversible" };
    if (state.reversed.has(original.id)) return { ok: false, reason: "already_reversed" };
    if (original.itemId !== input.itemId || original.locationId !== input.locationId) {
      return { ok: false, reason: "reversal_pair_mismatch" };
    }
    if (roundQty(original.qty) !== qty) return { ok: false, reason: "reversal_qty_mismatch" };
    effect = -baseEffect(original.type, original.qty, original.direction);
    reversedId = original.id;
  }

  if (effect < 0 && roundQty(current.onHand + effect) < 0) {
    return { ok: false, reason: "negative_stock" };
  }

  const next = cloneLedger(state);
  const createdAt = typeof input.createdAt === "number" && Number.isFinite(input.createdAt)
    ? input.createdAt
    : now;
  const row: MovementRow = {
    id: input.id && typeof input.id === "string" ? input.id : `srv-${crypto.randomUUID()}`,
    clientId: input.clientId,
    itemId: input.itemId,
    locationId: input.locationId,
    date: input.date,
    type: input.type,
    qty,
    unit: itemUnit,
    ...(input.direction ? { direction: input.direction } : {}),
    reference: String(input.reference ?? "").trim(),
    party: String(input.party ?? "").trim(),
    note: String(input.note ?? "").trim(),
    ...(String(input.reason ?? "").trim() ? { reason: String(input.reason).trim() } : {}),
    ...(input.reportId ? { reportId: String(input.reportId) } : {}),
    ...(input.transferId ? { transferId: String(input.transferId) } : {}),
    ...(input.countId ? { countId: String(input.countId) } : {}),
    createdAt,
    receivedAt: now,
    recordedBy: String(input.recordedBy ?? ""),
    ...(reversedId ? { reversesId: reversedId } : {}),
  };
  next.movements.set(row.id, row);
  next.byClientId.set(row.clientId, row.id);
  if (reversedId) next.reversed.add(reversedId);
  next.balances.set(key, {
    itemId: input.itemId,
    locationId: input.locationId,
    onHand: roundQty(current.onHand + effect),
    movementSeq: current.movementSeq + 1,
    lastMovementAt: Math.max(current.lastMovementAt, createdAt),
  });
  return { ok: true, state: next, row, duplicate: false };
}

/** Apply a transfer pair atomically: both legs or neither. */
export function applyTransferPair(
  state: LedgerState,
  outInput: MovementInput,
  inInput: MovementInput,
  unitOf: (itemId: string) => string | undefined,
  now: number
): MovementResult {
  if (outInput.type !== "transfer_out" || inInput.type !== "transfer_in") {
    return { ok: false, reason: "transfer_pair_required" };
  }
  if (
    !outInput.transferId ||
    outInput.transferId !== inInput.transferId ||
    outInput.itemId !== inInput.itemId ||
    outInput.locationId === inInput.locationId ||
    roundQty(outInput.qty) !== roundQty(inInput.qty)
  ) {
    return { ok: false, reason: "transfer_pair_invalid" };
  }
  const unit = unitOf(outInput.itemId);
  if (unit === undefined) return { ok: false, reason: "unknown_item" };
  const unitCheck = (m: MovementInput) =>
    String(m.unit ?? "").toLowerCase() === unit.toLowerCase();
  if (!unitCheck(outInput) || !unitCheck(inInput)) return { ok: false, reason: "unit_mismatch" };
  if (!validQty(outInput.qty)) return { ok: false, reason: "invalid_qty" };

  // Apply as two internal legs through the same rules (opening/reversal checks
  // do not apply to transfer legs).
  const leg = (st: LedgerState, m: MovementInput, type: MovementType): MovementResult => {
    if (typeof m.clientId !== "string" || !m.clientId.trim()) {
      return { ok: false, reason: "missing_client_id" };
    }
    const existingId = st.byClientId.get(m.clientId);
    if (existingId) {
      return { ok: true, state: st, row: st.movements.get(existingId)!, duplicate: true };
    }
    if (!DATE_RE.test(m.date)) return { ok: false, reason: "invalid_shape" };
    const qty = roundQty(m.qty);
    const key = pairKey(m.itemId, m.locationId);
    const current = st.balances.get(key) ?? {
      itemId: m.itemId,
      locationId: m.locationId,
      onHand: 0,
      movementSeq: 0,
      lastMovementAt: 0,
    };
    const effect = baseEffect(type, qty);
    if (effect < 0 && roundQty(current.onHand + effect) < 0) {
      return { ok: false, reason: "negative_stock" };
    }
    const createdAt = typeof m.createdAt === "number" && Number.isFinite(m.createdAt)
      ? m.createdAt
      : now;
    const row: MovementRow = {
      id: m.id && typeof m.id === "string" ? m.id : `srv-${crypto.randomUUID()}`,
      clientId: m.clientId,
      itemId: m.itemId,
      locationId: m.locationId,
      date: m.date,
      type,
      qty,
      unit,
      reference: String(m.reference ?? "").trim(),
      party: String(m.party ?? "").trim(),
      note: String(m.note ?? "").trim(),
      ...(String(m.reason ?? "").trim() ? { reason: String(m.reason).trim() } : {}),
      transferId: m.transferId,
      createdAt,
      receivedAt: now,
      recordedBy: String(m.recordedBy ?? ""),
    };
    const next = cloneLedger(st);
    next.movements.set(row.id, row);
    next.byClientId.set(row.clientId, row.id);
    next.balances.set(key, {
      itemId: m.itemId,
      locationId: m.locationId,
      onHand: roundQty(current.onHand + effect),
      movementSeq: current.movementSeq + 1,
      lastMovementAt: Math.max(current.lastMovementAt, createdAt),
    });
    return { ok: true, state: next, row, duplicate: false };
  };

  const a = leg(state, outInput, "transfer_out");
  if (!a.ok) return a;
  const b = leg(a.state, inInput, "transfer_in");
  if (!b.ok) return { ok: false, reason: b.reason };
  return { ok: true, state: b.state, row: b.row, duplicate: a.duplicate && b.duplicate };
}

/** Independent rebuild: sum every movement directly (no incremental state). */
export function projectBalances(movements: readonly MovementRow[]): Map<string, Balance> {
  const byId = new Map(movements.map((m) => [m.id, m]));
  const out = new Map<string, Balance>();
  const sorted = movements.slice().sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  for (const m of sorted) {
    const key = pairKey(m.itemId, m.locationId);
    const cur = out.get(key) ?? {
      itemId: m.itemId,
      locationId: m.locationId,
      onHand: 0,
      movementSeq: 0,
      lastMovementAt: 0,
    };
    let effect: number;
    if (m.type === "reversal") {
      const orig = m.reversesId ? byId.get(m.reversesId) : undefined;
      effect = orig ? -baseEffect(orig.type, orig.qty, orig.direction) : 0;
    } else {
      effect = baseEffect(m.type, m.qty, m.direction);
    }
    out.set(key, {
      itemId: m.itemId,
      locationId: m.locationId,
      onHand: roundQty(cur.onHand + effect),
      movementSeq: cur.movementSeq + 1,
      lastMovementAt: Math.max(cur.lastMovementAt, m.createdAt),
    });
  }
  return out;
}

/** Post a stock count: stale-cursor check, then one adjustment per variance line. */
export function applyCount(
  state: LedgerState,
  input: CountInput,
  unitOf: (itemId: string) => string | undefined,
  now: number
): CountResult {
  if (!input || typeof input !== "object") return { ok: false, reason: "invalid_shape" };
  if (typeof input.clientId !== "string" || !input.clientId.trim()) {
    return { ok: false, reason: "missing_client_id" };
  }
  const existingId = state.countByClientId.get(input.clientId);
  if (existingId) {
    return {
      ok: true,
      state,
      count: state.counts.get(existingId)!,
      adjustments: [],
      duplicate: true,
    };
  }
  if (
    typeof input.locationId !== "string" ||
    typeof input.date !== "string" ||
    !DATE_RE.test(input.date) ||
    !Array.isArray(input.lines) ||
    input.lines.length === 0
  ) {
    return { ok: false, reason: "invalid_shape" };
  }
  if (input.status !== "posted") return { ok: false, reason: "count_not_posted" };
  if (typeof input.baseMovementSeq !== "number" || !Number.isInteger(input.baseMovementSeq) || input.baseMovementSeq < 0) {
    return { ok: false, reason: "invalid_shape" };
  }

  // Normalise and validate every line before any write.
  const lines: CountRow["lines"] = [];
  const seen = new Set<string>();
  for (const raw of input.lines) {
    if (!raw || typeof raw.itemId !== "string" || seen.has(raw.itemId)) {
      return { ok: false, reason: "invalid_shape" };
    }
    seen.add(raw.itemId);
    if (
      typeof raw.expected !== "number" ||
      typeof raw.counted !== "number" ||
      !Number.isFinite(raw.expected) ||
      !Number.isFinite(raw.counted) ||
      raw.expected < 0 ||
      raw.counted < 0
    ) {
      return { ok: false, reason: "invalid_shape" };
    }
    if (unitOf(raw.itemId) === undefined) return { ok: false, reason: "unknown_item" };
    const expected = roundQty(raw.expected);
    const counted = roundQty(raw.counted);
    const variance = roundQty(counted - expected);
    const reason = raw.reason ? String(raw.reason) : null;
    if (variance !== 0 && !reason) return { ok: false, reason: "reason_required" };
    lines.push({ itemId: raw.itemId, expected, counted, variance, reason });
  }

  // Stale cursor: the location cursor is the sum of every balance row sequence
  // at that location (the same value the client computes with
  // locationMovementSeq), so any movement at the location since the count
  // started blocks the post.
  let cursor = 0;
  for (const bal of state.balances.values()) {
    if (bal.locationId === input.locationId) cursor += bal.movementSeq;
  }
  if (cursor !== input.baseMovementSeq) {
    return { ok: false, reason: "count_stale", currentSeq: cursor };
  }

  const countId = input.id && typeof input.id === "string" ? input.id : `srv-${crypto.randomUUID()}`;
  const postedAt = typeof input.postedAt === "number" && Number.isFinite(input.postedAt)
    ? input.postedAt
    : now;
  const createdAt = typeof input.createdAt === "number" && Number.isFinite(input.createdAt)
    ? input.createdAt
    : now;
  const count: CountRow = {
    id: countId,
    clientId: input.clientId,
    locationId: input.locationId,
    date: input.date,
    countedBy: String(input.countedBy ?? ""),
    baseMovementSeq: input.baseMovementSeq,
    status: "posted",
    postedAt,
    createdAt,
    lines,
  };

  let next = cloneLedger(state);
  const adjustments: MovementRow[] = [];
  for (const line of lines) {
    if (line.variance === 0) continue;
    const res = applyMovement(
      next,
      {
        clientId: `${input.clientId}:${line.itemId}`,
        itemId: line.itemId,
        locationId: input.locationId,
        date: input.date,
        type: "adjustment",
        qty: Math.abs(line.variance),
        unit: unitOf(line.itemId)!,
        direction: line.variance > 0 ? "in" : "out",
        reason: line.reason ?? "count",
        note: `Count ${input.date}`,
        countId,
        createdAt: postedAt,
      },
      unitOf(line.itemId),
      now
    );
    if (!res.ok) return { ok: false, reason: res.reason };
    next = res.state;
    if (!res.duplicate) adjustments.push(res.row);
  }
  next.counts.set(count.id, count);
  next.countByClientId.set(count.clientId, count.id);
  return { ok: true, state: next, count, adjustments, duplicate: false };
}

/** Convert a stored balance map to sorted rows. */
export function balanceRows(balances: Map<string, Balance>): Balance[] {
  return Array.from(balances.values()).sort(
    (a, b) => a.itemId.localeCompare(b.itemId) || a.locationId.localeCompare(b.locationId)
  );
}
