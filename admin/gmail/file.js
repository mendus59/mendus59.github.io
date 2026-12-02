// Files receipts into a Gmail label named "Receipts" (shown in Gmail's sidebar like a folder). Shared by the Gmail page
// (with its one-hour token) and the daily job (scripts/gmail/sync.mjs). `call(path, { method, query, body })` is the
// caller's Gmail REST helper. Receipts are taken out of the inbox (like a filter's "Skip the inbox") and pulled back
// out of Trash; archived ones simply get the label. Nothing is read beyond message ids.

import { FILE_QUERY } from "./parse.js";

export const LABEL = "Receipts";

export async function receiptsLabelId(call) {
  const found = (await call("labels"))?.labels?.find((l) => l.name.toLowerCase() === LABEL.toLowerCase());
  if (found) return found.id;
  return (await call("labels", { method: "POST", body: { name: LABEL, labelListVisibility: "labelShow", messageListVisibility: "show" } })).id;
}

async function ids(call, q, max) {
  const out = [];
  let pageToken;
  do {
    const r = await call("messages", { query: { q, maxResults: 500, pageToken, includeSpamTrash: q.includes("in:trash") ? "true" : undefined } });
    out.push(...(r?.messages || []).map((m) => m.id));
    pageToken = r?.nextPageToken;
  } while (pageToken && out.length < max);
  return out;
}

// days: how far back to look. Returns { filed, untrashed }.
export async function fileReceipts(call, days, progress = () => {}) {
  const label = await receiptsLabelId(call);
  const window = `newer_than:${days}d ${FILE_QUERY}`;
  // Receipts in Trash (for example from an earlier cleanup) come back out first.
  const trashed = await ids(call, `in:trash ${window}`, 20000);
  for (let i = 0; i < trashed.length; i++) {
    progress(`Taking receipts out of Trash: ${i + 1} of ${trashed.length}…`);
    await call(`messages/${trashed[i]}/untrash`, { method: "POST" });
  }
  progress("Finding receipts…");
  const list = await ids(call, `${window} -label:${LABEL}`, 50000);
  for (let i = 0; i < list.length; i += 1000) {
    progress(`Filing receipts: ${Math.min(i + 1000, list.length)} of ${list.length}…`);
    await call("messages/batchModify", { method: "POST", body: { ids: list.slice(i, i + 1000), addLabelIds: [label], removeLabelIds: ["INBOX"] } });
  }
  return { filed: list.length, untrashed: trashed.length };
}
