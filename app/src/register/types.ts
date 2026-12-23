/* Register row shapes. Shared by db.ts (Dexie tables) and the ledger
   module so the schema and the arithmetic cannot drift apart. */

import type { Unit } from "../config.ts";

export type MovementType =
  | "opening"
  | "receipt"
  | "issue"
  | "return"
  | "transfer_out"
  | "transfer_in"
  | "adjustment"
  | "reversal";

export type AdjustmentDirection = "in" | "out";

/** Transport only. Ledger state lives on the movement type / count status. */
export type RegisterSyncState = "pending" | "uploading" | "uploaded" | "failed";

export type LocationKind = "site" | "yard" | "store";

export type CountStatus = "draft" | "posted";

export type CountVarianceReason =
  | "wastage"
  | "unrecorded_use"
  | "counting_error"
  | "other"
  | "correcting_prior_count";

export interface StockItem {
  id: string;
  name: string;
  unit: Unit;
  category: string;
  active: boolean;
  isSample: boolean;
  createdAt: number;
}

export interface StockLocation {
  id: string;
  name: string;
  kind: LocationKind;
  /** Site identity shared with the diary (normalizeSiteKey). */
  siteKey?: string;
  active: boolean;
  isSample: boolean;
  createdAt: number;
}

export interface StockLevel {
  id: string;
  itemId: string;
  locationId: string;
  reorderLevel: number;
  targetQty: number;
  supplier: string;
  active: boolean;
  updatedAt: number;
}

export interface StockMovement {
  id: string;
  clientId: string;
  itemId: string;
  locationId: string;
  date: string; // "YYYY-MM-DD"
  type: MovementType;
  /** Always positive; the type (and direction for adjustments) gives the sign. */
  qty: number;
  unit: Unit;
  /** Only meaningful for adjustments: "out" is a negative correction. */
  direction?: AdjustmentDirection;
  reference: string;
  party: string;
  note: string;
  reason?: string;
  reportId?: string;
  transferId?: string;
  countId?: string;
  createdAt: number;
  recordedBy: string;
  reversesId?: string;
  syncState: RegisterSyncState;
}

export interface StockCountLine {
  itemId: string;
  expected: number;
  counted: number;
  variance: number;
  reason: CountVarianceReason | null;
}

export interface StockCount {
  id: string;
  clientId: string;
  locationId: string;
  date: string;
  countedBy: string;
  baseMovementSeq: number;
  lines: StockCountLine[];
  status: CountStatus;
  postedAt: number | null;
  createdAt: number;
  syncState: RegisterSyncState;
}

/** Derived cache, rebuildable from stockMovements alone. */
export interface StockBalance {
  itemId: string;
  locationId: string;
  onHand: number;
  movementSeq: number;
  lastMovementAt: number;
}
