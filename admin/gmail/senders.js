// Mailing lists in the inbox, grouped by sender, and how to leave each one.
// A sender counts as "promotions" when most of its mail lands in Gmail's Promotions tab, and as "notifications" when
// it lands in Updates, Social or Forums. Unsubscribing uses the List-Unsubscribe header the sender provides:
//   one-click (RFC 8058): a POST to the sender's https link, sent from this browser;
//   mailto: an "unsubscribe" email sent from your Gmail;
//   web link only: opened in a new tab for you to confirm, since those pages need a click.

import * as gm from "./api.js";
import { parseFrom } from "./parse.js";

export { parseFrom };


// "<mailto:a@b?subject=x>, <https://…>" → { mailto, https, oneClick }
export function parseUnsub(h) {
  const links = [...String(h["list-unsubscribe"] || "").matchAll(/<([^>]+)>/g)].map((m) => m[1].trim());
  const https = links.find((l) => /^https:\/\//i.test(l)) || null;
  const mailto = links.find((l) => /^mailto:/i.test(l)) || null;
  const oneClick = !!https && /List-Unsubscribe=One-Click/i.test(h["list-unsubscribe-post"] || "");
  return { https, mailto, oneClick };
}

const kindOf = (labels) =>
  labels.includes("CATEGORY_PROMOTIONS") ? "promo" : labels.some((l) => ["CATEGORY_UPDATES", "CATEGORY_SOCIAL", "CATEGORY_FORUMS"].includes(l)) ? "notif" : "other";

// Reads the headers of recent mail and returns one row per sender that offers a way to unsubscribe.
export async function scanSenders(days, progress) {
  const ids = await gm.listIds(`newer_than:${days}d -in:sent -in:chats -in:drafts`, 3000, (n) => progress(`Found ${n} emails…`));
  const metas = await gm.pool(ids, 10, gm.metadata, (n) => n % 25 === 0 && progress(`Reading ${n} of ${ids.length}…`));
  const by = new Map();
  for (const m of metas) {
    if (!m) continue;
    const u = parseUnsub(m.h);
    const f = parseFrom(m.h.from);
    if (!f.email) continue;
    if (!by.has(f.email)) by.set(f.email, { ...f, count: 0, promo: 0, notif: 0, other: 0, inbox: 0, last: 0, subject: "", ids: [], unsub: null });
    const s = by.get(f.email);
    s.count++;
    s[kindOf(m.labels)]++;
    if (m.labels.includes("INBOX")) s.inbox++;
    s.ids.push(m.id);
    if (m.at > s.last) {
      s.last = m.at;
      s.subject = m.h.subject || "";
      s.threadId = m.threadId;
    }
    // Prefer the newest header that offers one-click.
    if ((u.https || u.mailto) && (!s.unsub || (u.oneClick && !s.unsub.oneClick) || (m.at >= s.unsubAt && (u.oneClick || !s.unsub.oneClick)))) {
      s.unsub = u;
      s.unsubAt = m.at;
    }
  }
  const rows = [...by.values()].filter((s) => s.unsub);
  for (const s of rows) {
    s.kind = s.promo >= s.notif + s.other ? "promo" : "notif";
    s.how = s.unsub.oneClick ? "one-click" : s.unsub.mailto ? "email" : "link";
  }
  return { scanned: ids.length, senders: rows.sort((a, b) => b.count - a.count) };
}

// Unsubscribes from one sender. Resolves with how it was done, or "open" when you need to finish on their page.
export async function unsubscribe(s) {
  const u = s.unsub;
  if (u.oneClick) {
    // The sender's server can't answer a cross-site request in a way a page may read ("no-cors"), so this is sent and
    // trusted, as every mail app does for one-click. A thrown error means the network refused it.
    await fetch(u.https, { method: "POST", mode: "no-cors", credentials: "omit", referrerPolicy: "no-referrer", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click" });
    return "one-click";
  }
  if (u.mailto) {
    const url = new URL(u.mailto);
    const to = decodeURIComponent(url.pathname);
    if (!/^[^@\s]+@[^@\s]+$/.test(to)) throw new Error("Their unsubscribe address looks wrong.");
    await gm.sendMail(to, url.searchParams.get("subject") || "unsubscribe", url.searchParams.get("body") || "unsubscribe");
    return "email";
  }
  return "open";
}
