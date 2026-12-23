/* Sample register — a small badged stock set so the Register and dashboard
   have something to show on first run. Cement at Site X sits at 10 bags with
   a reorder level of 15 (Low). Every sample row is flagged isSample, so it is
   excluded from real totals and can be deleted without touching real stock.

   Seeding is independent of the sample diary report: the diary seeds only
   when reports is empty, while this runs once per device and records
   registerSeededAt so deleted sample data is never re-created. */

import { db, shiftDate, todayISO } from "../db.ts";
import { normalizeSiteKey } from "../lib/siteKey.ts";
import type {
  StockBalance,
  StockItem,
  StockLevel,
  StockLocation,
  StockMovement,
} from "./types.ts";

export const SAMPLE_IDS = {
  locationSiteX: "sample-loc-site-x",
  itemCement: "sample-item-cement",
  levelCementSiteX: "sample-level-cement-site-x",
} as const;

export async function seedRegisterIfNeeded(): Promise<boolean> {
  return db.transaction(
    "rw",
    [
      db.settings,
      db.stockLocations,
      db.stockItems,
      db.stockLevels,
      db.stockMovements,
      db.stockBalances,
    ],
    async () => {
      const seeded = await db.settings.get("registerSeededAt");
      if (seeded) return false;
      const existing =
        (await db.stockItems.count()) + (await db.stockLocations.count());
      if (existing > 0) {
        await db.settings.put({ key: "registerSeededAt", value: Date.now() });
        return false;
      }

      const now = Date.now();
      const day = 86_400_000;
      const today = todayISO();
      const location: StockLocation = {
        id: SAMPLE_IDS.locationSiteX,
        name: "Site X",
        kind: "site",
        siteKey: normalizeSiteKey("", "Site X"),
        active: true,
        isSample: true,
        createdAt: now - 30 * day,
      };
      const item: StockItem = {
        id: SAMPLE_IDS.itemCement,
        name: "Cement",
        unit: "bags",
        category: "Material",
        active: true,
        isSample: true,
        createdAt: now - 22 * day,
      };
      const level: StockLevel = {
        id: SAMPLE_IDS.levelCementSiteX,
        itemId: item.id,
        locationId: location.id,
        reorderLevel: 15,
        targetQty: 40,
        supplier: "",
        active: true,
        updatedAt: now - 22 * day,
      };

      const rows: {
        clientId: string;
        type: StockMovement["type"];
        qty: number;
        daysAgo: number;
        reference?: string;
        party?: string;
        note?: string;
      }[] = [
        { clientId: "sample-mv-opening", type: "opening", qty: 40, daysAgo: 22 },
        {
          clientId: "sample-mv-receipt",
          type: "receipt",
          qty: 100,
          daysAgo: 18,
          reference: "Docket 8841",
          party: "Supplier",
        },
        {
          clientId: "sample-mv-issue-1",
          type: "issue",
          qty: 60,
          daysAgo: 14,
          note: "Issued to crews",
        },
        {
          clientId: "sample-mv-issue-2",
          type: "issue",
          qty: 40,
          daysAgo: 10,
          note: "Issued to crews",
        },
        {
          clientId: "sample-mv-issue-3",
          type: "issue",
          qty: 30,
          daysAgo: 3,
          note: "Issued to crews",
        },
      ];
      const movements: StockMovement[] = rows.map((r, i) => {
        const createdAt = now - r.daysAgo * day + i;
        return {
          id: `sample-mv-id-${i + 1}`,
          clientId: r.clientId,
          itemId: item.id,
          locationId: location.id,
          date: shiftDate(today, -r.daysAgo),
          type: r.type,
          qty: r.qty,
          unit: item.unit,
          reference: r.reference ?? "",
          party: r.party ?? "",
          note: r.note ?? "",
          createdAt,
          recordedBy: "Sample",
          syncState: "uploaded",
        };
      });
      const last = movements[movements.length - 1]!;
      const balance: StockBalance = {
        itemId: item.id,
        locationId: location.id,
        onHand: 10, // 40 + 100 − 60 − 40 − 30
        movementSeq: movements.length,
        lastMovementAt: last.createdAt,
      };

      await db.stockLocations.put(location);
      await db.stockItems.put(item);
      await db.stockLevels.put(level);
      await db.stockMovements.bulkPut(movements);
      await db.stockBalances.put(balance);
      await db.settings.put({ key: "registerSeededAt", value: now });
      return true;
    }
  );
}
