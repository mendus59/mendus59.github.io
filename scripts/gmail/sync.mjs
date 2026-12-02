// Daily email-receipt scan for /admin/finance/ (run by .github/workflows/gmail-sync.yml). No dependencies: Node 22.
//
// TASK=link      swaps the one-time code the Gmail page saved (private/gmail_link) for a Gmail refresh token (gmail.modify,
//                so it can label receipts; older read-only links still read them),
//                keeps it in secret/gmail (no Firestore rule allows any browser to read it), then scans.
// TASK=receipts  (default, daily) files receipts into the Gmail "Receipts" label (5 years back the first time, out of
//                the inbox and out of Trash), then reads new ones and adds them to private/fin_receipts.
//
// Parsing is shared with the browser (admin/gmail/parse.js). Only merchant, date, total, item names and prices are
// saved, never email bodies. This repo is public, so the log shows only step names and counts, never contents.

import { createSign } from "node:crypto";
import { parseReceipt, RECEIPT_QUERY } from "../../admin/gmail/parse.js";
import { fileReceipts } from "../../admin/gmail/file.js";

const env = process.env;
const TASK = env.TASK || "receipts";
const FIRST_DAYS = 400; // first scan reaches back this far; later scans only cover what's new
const KEEP_DAYS = 760; // matches the finance sync's 24 months of transactions
const MAX_RECEIPTS = 4000;
const FILE_DAYS = 1830; // the first filing into the Receipts label reaches back 5 years
const log = (msg) => console.log(msg);

if (!env.FIREBASE_SERVICE_ACCOUNT) {
  log("Missing FIREBASE_SERVICE_ACCOUNT secret. Nothing to do.");
  process.exit(0);
}

// ---------- Firestore over REST, as the service account (same as scripts/finance/sync.mjs) ----------

const sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT);
const DB = `https://firestore.googleapis.com/v1/projects/${sa.project_id}/databases/(default)/documents`;
let saToken = null;

async function serviceToken() {
  if (saToken) return saToken;
  const now = Math.floor(Date.now() / 1000);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const unsigned = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iss: sa.client_email, scope: "https://www.googleapis.com/auth/datastore", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 })}`;
  const sig = createSign("RSA-SHA256").update(unsigned).sign(sa.private_key, "base64url");
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${sig}` }),
  });
  if (!res.ok) throw new Error(`Service account sign-in failed (HTTP ${res.status}).`);
  saToken = (await res.json()).access_token;
  return saToken;
}

async function fs(method, path, body) {
  const res = await fetch(`${DB}/${path}`, {
    method,
    headers: { Authorization: `Bearer ${await serviceToken()}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 404 && method === "GET") return null;
  if (!res.ok) throw new Error(`Firestore ${method} ${path.split("/")[0]}/… failed (HTTP ${res.status}).`);
  return res.status === 204 ? null : res.json();
}
const stamp = () => ({ updatedAt: { timestampValue: new Date().toISOString() } });
async function readJson(path) {
  const s = (await fs("GET", path))?.fields?.json?.stringValue;
  return s ? JSON.parse(s) : null;
}
const writeJson = (path, data) => fs("PATCH", path, { fields: { json: { stringValue: JSON.stringify(data) }, ...stamp() } });
async function readFields(path) {
  const doc = await fs("GET", path);
  return Object.fromEntries(Object.entries(doc?.fields || {}).map(([k, v]) => [k, v.stringValue ?? v.timestampValue ?? null]));
}

// ---------- Google OAuth (the owner's own web client) ----------

async function oauth(params) {
  const res = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(params) });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Google said ${j.error || res.status}${j.error === "invalid_grant" ? " (the Gmail link expired or was removed; link it again on the Gmail page)" : ""}.`);
  return j;
}

async function clientCreds() {
  const cfg = (await readJson("private/gmail_config")) || {};
  if (!cfg.clientId) throw new Error("No OAuth client ID saved on the Gmail page yet.");
  if (!env.GMAIL_CLIENT_SECRET) throw new Error("Missing the GMAIL_CLIENT_SECRET repository secret.");
  return { client_id: cfg.clientId, client_secret: env.GMAIL_CLIENT_SECRET };
}

async function link() {
  const pending = await readFields("private/gmail_link");
  if (!pending.code) throw new Error("No sign-in code waiting. Start again from the Gmail page.");
  const j = await oauth({ ...(await clientCreds()), code: pending.code, redirect_uri: pending.redirect, grant_type: "authorization_code" });
  await fs("DELETE", "private/gmail_link");
  if (!j.refresh_token) throw new Error("Google didn't send a long-lived key. Remove the app at myaccount.google.com/permissions, then link again.");
  if (!/gmail\.(readonly|modify)/.test(j.scope || "")) throw new Error("Gmail access wasn't granted. Link again and leave the Gmail box ticked.");
  await writeJson("secret/gmail", { refreshToken: j.refresh_token, linkedAt: new Date().toISOString() });
  log("Gmail linked.");
}

// ---------- Gmail ----------

let gmailToken = null;
class GmailError extends Error {
  constructor(status, body) {
    super(`Gmail said ${status}.`);
    this.status = status;
    this.body = body;
  }
}
async function gmail(path, query = {}) {
  return call(path, { query });
}
async function call(path, { method = "GET", query = {}, body } = {}) {
  const url = new URL(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`);
  for (const [k, v] of Object.entries(query)) if (v !== undefined) url.searchParams.set(k, v);
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, { method, headers: { Authorization: `Bearer ${gmailToken}`, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
    if (res.ok) return res.status === 204 ? null : res.json().catch(() => null);
    // Per-minute quota (429, or 403 "rateLimitExceeded"/"Quota exceeded"): wait it out.
    const errText = res.status === 403 ? await res.text() : "";
    if ((res.status === 429 || /rateLimit|quota/i.test(errText)) && attempt < 6) {
      await new Promise((r) => setTimeout(r, Math.min(65000, 10000 * (attempt + 1))));
      continue;
    }
    throw new GmailError(res.status, errText);
  }
}

async function receipts() {
  const secret = await readJson("secret/gmail");
  if (!secret?.refreshToken) {
    log("Gmail isn't linked yet. Nothing to do.");
    return { skipped: true };
  }
  gmailToken = (await oauth({ ...(await clientCreds()), refresh_token: secret.refreshToken, grant_type: "refresh_token" })).access_token;

  const store = (await readJson("private/fin_receipts")) || { receipts: [] };

  // File receipts into the Gmail "Receipts" label: the last 5 years the first time, then just what's new.
  const fileDays = store.filedAt ? Math.ceil((Date.now() - new Date(store.filedAt)) / 864e5) + 3 : FILE_DAYS;
  let filing = {};
  try {
    const r = await fileReceipts(call, fileDays);
    store.filedAt = new Date().toISOString();
    filing = { filed: r.filed, untrashed: r.untrashed };
    log(`Filed ${r.filed} receipts into the Receipts label (${r.untrashed} taken out of Trash).`);
  } catch (err) {
    if (err.status !== 403) throw err;
    filing = { fileError: "relink" };
    log("Can't file receipts: the Gmail link is read-only. Link again on the Gmail page.");
  }

  const known = new Set(store.receipts.map((r) => r.g));
  const since = store.scannedAt ? Math.ceil((Date.now() - new Date(store.scannedAt)) / 864e5) + 3 : FIRST_DAYS;
  const ids = [];
  let pageToken;
  do {
    const r = await gmail("messages", { q: `newer_than:${Math.min(since, FIRST_DAYS)}d ${RECEIPT_QUERY}`, maxResults: 500, pageToken });
    ids.push(...(r.messages || []).map((m) => m.id).filter((id) => !known.has(id)));
    pageToken = r.nextPageToken;
  } while (pageToken && ids.length < 3000);
  log(`${ids.length} new possible receipts.`);

  const found = [];
  for (let i = 0; i < ids.length; i += 5) {
    const batch = await Promise.all(
      ids.slice(i, i + 5).map(async (id) => {
        try {
          const m = await gmail(`messages/${id}`, { format: "full", fields: "id,internalDate,payload" });
          const h = {};
          for (const x of m.payload?.headers || []) h[x.name.toLowerCase()] = x.value;
          return parseReceipt(m, h);
        } catch {
          return null;
        }
      }),
    );
    found.push(...batch.filter(Boolean));
    await new Promise((r) => setTimeout(r, 200)); // ~25 reads a second, well under Gmail's per-user limit
  }
  const cutoff = new Date(Date.now() - KEEP_DAYS * 864e5).toISOString().slice(0, 10);
  store.receipts = [...store.receipts, ...found].filter((r) => r.d >= cutoff).sort((a, b) => a.d.localeCompare(b.d)).slice(-MAX_RECEIPTS);
  store.scannedAt = new Date().toISOString();
  store.by = "daily";
  // Firestore caps a document at 1 MiB; drop the oldest receipts if this one would be close.
  while (JSON.stringify(store).length > 900000) store.receipts.splice(0, 100);
  await writeJson("private/fin_receipts", store);
  log(`Saved ${found.length} receipts (${store.receipts.length} total).`);
  return { added: found.length, total: store.receipts.length, ...filing };
}

// ---------- run ----------

const status = { task: TASK, state: "running", startedAt: new Date().toISOString() };
const saveStatus = () => writeJson("private/gmail_status", status);

try {
  await saveStatus();
  if (TASK === "link") await link();
  Object.assign(status, await receipts(), { state: "ok" });
} catch (err) {
  status.state = "error";
  status.message = err.message;
  log(`Failed: ${err.message}`);
}
status.finishedAt = new Date().toISOString();
await saveStatus();
if (status.state === "error") process.exit(1);
