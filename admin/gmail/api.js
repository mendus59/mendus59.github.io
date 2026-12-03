// Gmail REST calls made straight from this browser with a one-hour token (see owner.googleAccessToken).
// Nothing here is stored: senders, subjects and bodies are read into memory only. What gets saved to Firestore is
// decided by the callers (gmail.js keeps sender addresses you acted on; the daily job keeps receipt merchant, date, items, total).

import * as owner from "../owner.js";

export const SCOPE = "https://www.googleapis.com/auth/gmail.modify";
const KEY = "gmail-token";
const BASE = "https://gmail.googleapis.com/gmail/v1/users/me";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let token = null;

export const connected = () => !!token;
export async function connect() {
  token = await owner.googleAccessToken(SCOPE, KEY);
  return token;
}
export function disconnect() {
  token = null;
  owner.forgetAccessToken(KEY);
}

export class GmailError extends Error {
  constructor(status, reason, message) {
    super(message);
    this.status = status;
    this.reason = reason;
  }
}

// Plain-English messages for the setup problems a personal Google project usually hits.
export function explain(err) {
  const m = `${err?.reason || ""} ${err?.message || err || ""}`;
  if (/accessNotConfigured|has not been used|is disabled|SERVICE_DISABLED/i.test(m)) return { setup: "api", text: "The Gmail API is turned off for your Firebase project." };
  if (/quota|rateLimit|RESOURCE_EXHAUSTED/i.test(m)) return { text: "Gmail is still asking to slow down. Wait a minute and try again." };
  if (/insufficient|ACCESS_TOKEN_SCOPE_INSUFFICIENT|PERMISSION_DENIED/i.test(m)) return { setup: "scope", text: "Google didn't grant Gmail access. Connect again and leave the Gmail box ticked." };
  if (/access_denied|blocked|popup-closed|cancelled-popup|user-cancelled/i.test(m)) return { setup: "consent", text: "The Google window was closed or blocked." };
  if (err?.status === 401) return { setup: "expired", text: "The Gmail connection expired. Connect again." };
  return { text: err?.message || String(err) };
}

// Gmail allows 250 quota units a second per user (15,000 a minute). Reads cost 5, batchModify 50, send 100.
// Calls are spaced to stay near 150 units a second, so a big scan runs steadily instead of hitting the limit.
let unitsPerSec = 60; // adapts: down 30% when Gmail says slow down, back up while requests succeed
const COST = (path, method) => (/batchModify/.test(path) ? 50 : /send$/.test(path) ? 100 : method === "POST" ? 10 : 5);
let nextSlot = 0;
async function throttle(units) {
  const now = Date.now();
  const at = Math.max(now, nextSlot);
  nextSlot = at + (units / unitsPerSec) * 1000;
  if (at > now) await sleep(at - now);
}
// Shown while waiting out Gmail's per-minute limit (set by the page).
export let onWait = () => {};
export const setOnWait = (fn) => (onWait = fn || (() => {}));
const isQuota = (status, reason, msg) => status === 429 || (status === 403 && /rateLimit|quota|RESOURCE_EXHAUSTED/i.test(`${reason} ${msg}`));

export async function api(path, { method = "GET", body, query } = {}) {
  if (!token) throw new GmailError(401, "noToken", "Connect Gmail first.");
  const url = new URL(`${BASE}/${path}`);
  for (const [k, v] of Object.entries(query || {})) {
    if (Array.isArray(v)) v.forEach((x) => url.searchParams.append(k, x));
    else if (v !== undefined && v !== "") url.searchParams.set(k, v);
  }
  for (let attempt = 0; ; attempt++) {
    await throttle(COST(path, method));
    const res = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.ok) {
      unitsPerSec = Math.min(60, unitsPerSec * 1.01);
      return res.status === 204 ? null : res.json().catch(() => null);
    }
    const j = await res.json().catch(() => ({}));
    const reason = j?.error?.errors?.[0]?.reason || j?.error?.status || "";
    // Over the per-minute limit anyway (another app, or several tabs): pause everything, then retry.
    if (isQuota(res.status, reason, j?.error?.message) && attempt < 6) {
      unitsPerSec = Math.max(10, unitsPerSec * 0.7);
      const wait = Math.min(60000, 5000 * (attempt + 1));
      nextSlot = Math.max(nextSlot, Date.now() + wait);
      onWait(Math.round(wait / 1000));
      continue;
    }
    if (res.status === 401) disconnect();
    throw new GmailError(res.status, reason, j?.error?.message || `Gmail said ${res.status}.`);
  }
}

// All message ids matching a Gmail search, up to `max`.
export async function listIds(q, max = 2000, onPage = () => {}) {
  const ids = [];
  let pageToken;
  do {
    const r = await api("messages", { query: { q, maxResults: Math.min(500, max - ids.length), pageToken } });
    for (const m of r?.messages || []) ids.push(m.id);
    pageToken = r?.nextPageToken;
    onPage(ids.length);
  } while (pageToken && ids.length < max);
  return ids;
}

// Runs fn over items, `limit` at a time.
export async function pool(items, limit, fn, onDone = () => {}) {
  const out = new Array(items.length);
  let next = 0,
    done = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        try {
          out[i] = await fn(items[i], i);
        } catch (err) {
          if (err?.status === 401 || (err?.status === 403 && !isQuota(403, err.reason, err.message))) throw err;
          out[i] = null;
        }
        onDone(++done);
      }
    }),
  );
  return out;
}

const HEADERS = ["From", "Subject", "Date", "List-Unsubscribe", "List-Unsubscribe-Post"];
export async function metadata(id) {
  const m = await api(`messages/${id}`, { query: { format: "metadata", metadataHeaders: HEADERS, fields: "id,threadId,labelIds,sizeEstimate,internalDate,payload/headers" } });
  const h = {};
  for (const x of m?.payload?.headers || []) h[x.name.toLowerCase()] = x.value;
  return { id: m.id, threadId: m.threadId, labels: m.labelIds || [], size: m.sizeEstimate || 0, at: +m.internalDate || 0, h };
}

export const full = (id) => api(`messages/${id}`, { query: { format: "full", fields: "id,internalDate,labelIds,payload" } });

// Up to 1000 ids per call.
export async function batchModify(ids, add = [], remove = []) {
  for (let i = 0; i < ids.length; i += 1000)
    await api("messages/batchModify", { method: "POST", body: { ids: ids.slice(i, i + 1000), addLabelIds: add, removeLabelIds: remove } });
}
export const archive = (ids) => batchModify(ids, [], ["INBOX"]);
// Trash is recoverable for 30 days; nothing here deletes permanently.
export async function trash(ids) {
  try {
    await batchModify(ids, ["TRASH"], ["INBOX"]);
  } catch {
    await pool(ids, 8, (id) => api(`messages/${id}/trash`, { method: "POST" }));
  }
}

const b64url = (s) => {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
export function sendMail(to, subject, body) {
  const clean = (s) => String(s || "").replace(/[\r\n]+/g, " ");
  const raw = `To: ${clean(to)}\r\nSubject: ${clean(subject) || "unsubscribe"}\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n${body || "unsubscribe"}`;
  return api("messages/send", { method: "POST", body: { raw: b64url(raw) } });
}

export const openUrl = (threadOrMsgId) => `https://mail.google.com/mail/u/0/#all/${encodeURIComponent(threadOrMsgId)}`;
