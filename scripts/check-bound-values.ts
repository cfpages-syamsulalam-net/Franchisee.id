// D1 rejects a statement with more than 100 bound values. Profile pages count events for many listings.
import assert from "node:assert/strict";
// @ts-expect-error -- plain JavaScript module without declarations
import { loadProductEventCounts } from "../functions/_analytics.js";
// @ts-expect-error -- plain JavaScript module without declarations
import { loadOwnerAnalytics } from "../functions/_profile-owner-analytics.js";

let largest = 0;
const db: any = {
  prepare: () => ({
    bind(...values: any[]) {
      largest = Math.max(largest, values.length);
      if (values.length > 100) throw new Error("D1_ERROR: too many SQL variables");
      return { all: async () => ({ results: values.filter(v => String(v).startsWith("f_"))
        .map(franchise_id => ({ franchise_id, event_type: "save", count: 1, total_count: 1, last_30d_count: 1 })) }) };
    },
  }),
};
const ids = Array.from({ length: 220 }, (_: unknown, i: number) => `f_${i}`);
async function main() {
  const counts = await loadProductEventCounts(db, ids);
  assert.equal(counts.size, 220, "every listing is counted");
  await loadOwnerAnalytics(db, ids.map(id => ({ id })));
  assert.ok(largest <= 100);
  console.log(`Bound values stay within the database limit (largest ${largest}).`);
}
void main();
