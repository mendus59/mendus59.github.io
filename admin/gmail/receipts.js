// Purchase receipts from Gmail, boiled down to what the finance tab needs to match them to card charges.
// Only these fields are saved (private/fin_receipts): Gmail message id, date, merchant name and domain, order total,
// up to 12 item names with prices, and an Amazon order id when there is one. Email bodies, addresses, card digits
// and everything else are read in this browser and dropped.

import * as gm from "./api.js";
import { parseReceipt, RECEIPT_QUERY } from "./parse.js";

export { RECEIPT_QUERY };

// Scans receipts newer than `days` that aren't saved yet. Returns { receipts (new ones), looked }.
export async function scanReceipts(days, known, progress) {
  const ids = (await gm.listIds(`newer_than:${days}d ${RECEIPT_QUERY}`, 1500, (n) => progress(`Found ${n} possible receipts…`))).filter((id) => !known.has(id));
  const out = await gm.pool(
    ids,
    6,
    async (id) => {
      const m = await gm.full(id);
      const h = {};
      for (const x of m?.payload?.headers || []) h[x.name.toLowerCase()] = x.value;
      return parseReceipt(m, h);
    },
    (n) => n % 10 === 0 && progress(`Reading ${n} of ${ids.length}…`),
  );
  return { receipts: out.filter(Boolean), looked: ids.length };
}
