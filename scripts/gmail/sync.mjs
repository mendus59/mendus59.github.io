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
import { parseReceipt, parseNotice, RECEIPT_QUERY, NOTICE_QUERY, PARSER_VERSION, TOTALS_VERSION, serviceOf } from "../../admin/gmail/parse.js";
import { fileReceipts } from "../../admin/gmail/file.js";
import { scanMailbox, DETECT_VERSION } from "../../admin/vault/detect.js";
import { sealTo } from "../../admin/vault/crypto.js";
import { randomUUID } from "node:crypto";

const env = process.env;
const TASK = env.TASK || "receipts";
const READ_DAYS = 1830; // receipt details are read for the last 5 years
const READ_CAP = 6000; // emails read per run; a bigger backlog continues on the next run
const WORKERS = 2; // Gmail also limits simultaneous requests per user; two at a time avoids most slow-downs
const CHUNK = 250; // progress is saved after every chunk
const TIME_BUDGET = 18 * 60000; // stop reading receipts after 18 minutes (the job's limit is 30)
const NOTICE_DAYS = 400; // renewal, trial-ending and price-change notices from the last ~13 months
const NOTICE_CAP = 800; // notice emails read per run
const NOTICE_BUDGET = 5 * 60000;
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
// Gmail's per-user quota is in units per minute (reads cost 5). The pace adapts: it starts at 60 units a second, slows
// by 30% whenever Gmail says slow down, and creeps back up while requests succeed.
let rate = 60;
let nextSlot = 0;
async function pace(units) {
  const now = Date.now();
  const at = Math.max(now, nextSlot);
  nextSlot = at + (units / rate) * 1000;
  if (at > now) await new Promise((r) => setTimeout(r, at - now));
}
const tally = { receipt: 0, none: 0, failed: 0, waits: 0 };
async function call(path, { method = "GET", query = {}, body } = {}) {
  const url = new URL(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`);
  for (const [k, v] of Object.entries(query)) if (v !== undefined) url.searchParams.set(k, v);
  for (let attempt = 0; ; attempt++) {
    await pace(/batchModify/.test(path) ? 50 : 5);
    let res;
    try {
      // A request that hangs would stall the whole run, so each one gets 30 seconds.
      res = await fetch(url, { signal: AbortSignal.timeout(30000), method, headers: { Authorization: `Bearer ${gmailToken}`, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
    } catch (err) {
      if (attempt < 2) continue;
      throw err;
    }
    if (res.ok) {
      rate = Math.min(60, rate * 1.01);
      return res.status === 204 ? null : res.json().catch(() => null);
    }
    // Per-minute quota (429, or 403 "rateLimitExceeded"/"Quota exceeded"): wait it out.
    const errText = res.status === 403 ? await res.text() : "";
    if ((res.status === 429 || /rateLimit|quota/i.test(errText)) && attempt < 6) {
      tally.waits++;
      // Google's reason (generic text, no mail content) shows whether it's the per-minute or the concurrent-request limit.
      if (tally.waits <= 2) log(`Gmail slow-down: ${errText.match(/"message":\s*"([^"]{0,160})/)?.[1] || res.status}`);
      rate = Math.max(10, rate * 0.7);
      const wait = Math.min(60000, 5000 * (attempt + 1));
      nextSlot = Math.max(nextSlot, Date.now() + wait);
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

  // Receipt details: every candidate email from the last 5 years that hasn't been read yet. Emails with no receipt in
  // them are remembered (private/gmail_seen) so they aren't read again until the parser changes; emails that failed
  // to load aren't, so the next run retries them. Each run reads up to READ_CAP, so a big backlog fills in over a few runs.
  const years = Object.fromEntries(await Promise.all((store.years || []).map(async (y) => [y, (await readJson(`private/fin_receipts_${y}`))?.receipts || []])));
  for (const r of store.receipts) (years[r.d.slice(0, 4)] ||= []).some((x) => x.g === r.g) || years[r.d.slice(0, 4)].push(r);
  const known = new Set(Object.values(years).flat().map((r) => r.g));
  const seenDoc = (await readJson("private/gmail_seen")) || {};
  const seen = new Set(seenDoc.v === TOTALS_VERSION ? seenDoc.ids || [] : []);
  const ids = [];
  let pageToken;
  do {
    const r = await gmail("messages", { q: `newer_than:${READ_DAYS}d ${RECEIPT_QUERY}`, maxResults: 500, pageToken });
    ids.push(...(r.messages || []).map((m) => m.id).filter((id) => !known.has(id) && !seen.has(id)));
    pageToken = r.nextPageToken;
  } while (pageToken);
  // Receipts saved by an older parser are read again after the new emails, payment services (PayPal, Apple…) first,
  // newest first, so they gain the merchant behind the payment, the subject and the subscription signs.
  const stale = Object.values(years)
    .flat()
    .filter((r) => (r.pv || 0) < PARSER_VERSION)
    .sort((a, b) => !!serviceOf(b.dom) - !!serviceOf(a.dom) || b.d.localeCompare(a.d))
    .map((r) => r.g);
  const savedById = new Map(Object.values(years).flat().map((r) => [r.g, r]));
  const fresh = ids.length;
  ids.push(...stale);
  const todo = ids.slice(0, READ_CAP);
  log(`${fresh} new emails and ${stale.length} saved receipts to read again; reading ${todo.length} this run.`);

  const found = [];
  // Saves what's been read so far: every receipt in its year's doc (private/fin_receipts_YYYY); the main doc keeps the
  // last ~2 years, which is all the finance tab can match against its 24 months of card charges.
  const save = async (done) => {
    const byYear = {};
    for (const [y, list] of Object.entries(years)) byYear[y] = [...list];
    const newer = new Map(found.map((r) => [r.g, r])); // a receipt read again by a newer parser replaces the old one
    for (const [y, list] of Object.entries(byYear)) byYear[y] = list.map((x) => newer.get(x.g) || x);
    const have = new Set(Object.values(byYear).flat().map((x) => x.g));
    for (const r of found) if (!have.has(r.g)) (byYear[r.d.slice(0, 4)] ||= []).push(r);
    for (const [y, list] of Object.entries(byYear)) {
      list.sort((a, b) => a.d.localeCompare(b.d));
      while (JSON.stringify(list).length > 900000) list.splice(0, 50);
      await writeJson(`private/fin_receipts_${y}`, { receipts: list });
    }
    const cutoff = new Date(Date.now() - KEEP_DAYS * 864e5).toISOString().slice(0, 10);
    store.receipts = Object.values(byYear).flat().filter((r) => r.d >= cutoff).sort((a, b) => a.d.localeCompare(b.d)).slice(-MAX_RECEIPTS);
    while (JSON.stringify(store).length > 900000) store.receipts.splice(0, 100);
    store.years = Object.keys(byYear).sort();
    store.count = Object.values(byYear).reduce((n, l) => n + l.length, 0);
    store.backlog = ids.length - done;
    store.scannedAt = new Date().toISOString();
    store.by = "daily";
    await writeJson("private/fin_receipts", store);
    await writeJson("private/gmail_seen", { v: TOTALS_VERSION, ids: [...seen] });
    Object.assign(status, { progress: { done, of: todo.length, backlog: store.backlog, count: store.count } });
    await saveStatus();
  };

  // Reads in chunks, saving after each, and stops cleanly before the job's time limit; the rest waits for the next run.
  const started = Date.now();
  let done = 0;
  for (; done < todo.length; ) {
    if (Date.now() - started > TIME_BUDGET) {
      log("Time's up for this run; the rest continues next run.");
      break;
    }
    const chunk = todo.slice(done, done + CHUNK);
    const t0 = Date.now();
    await Promise.all(
      Array.from({ length: WORKERS }, async (_, w) => {
        for (let i = w; i < chunk.length; i += WORKERS) {
          try {
            const m = await gmail(`messages/${chunk[i]}`, { format: "full", fields: "id,internalDate,payload" });
            const h = {};
            for (const x of m.payload?.headers || []) h[x.name.toLowerCase()] = x.value;
            const r = parseReceipt(m, h);
            const old = savedById.get(chunk[i]);
            if (r) found.push(r), tally.receipt++;
            else if (old) found.push({ ...old, pv: PARSER_VERSION }), tally.none++; // keep it, don't read it again
            else seen.add(chunk[i]), tally.none++;
          } catch {
            tally.failed++;
          }
        }
      }),
    );
    done += chunk.length;
    await save(done);
    log(`Read ${done} of ${todo.length} (${Math.round((chunk.length / (Date.now() - t0)) * 1000)}/s): ${tally.receipt} receipts, ${tally.none} without a total, ${tally.failed} failed, ${tally.waits} slow-downs.`);
  }
  if (!todo.length) await save(0);
  log(`Saved ${found.length} receipts (${store.count} total, ${store.backlog} emails left for later runs).`);
  return { added: found.length, total: store.count, backlog: store.backlog, ...filing };
}

// Renewal, trial-ending and price-change emails: merchant, kind, amount, term and the date they name, saved to
// private/fin_notices for the finance tab's upcoming renewals. Emails that aren't notices are remembered so they
// aren't read again.
async function notices() {
  const doc = (await readJson("private/fin_notices")) || { notices: [], seen: [] };
  const have = new Set([...doc.notices.map((n) => n.g), ...(doc.seen || [])]);
  const ids = [];
  let pageToken;
  do {
    const r = await gmail("messages", { q: `newer_than:${NOTICE_DAYS}d ${NOTICE_QUERY}`, maxResults: 500, pageToken });
    ids.push(...(r.messages || []).map((m) => m.id).filter((id) => !have.has(id)));
    pageToken = r.nextPageToken;
  } while (pageToken && ids.length < 5000);
  const todo = ids.slice(0, NOTICE_CAP);
  const started = Date.now();
  const seen = new Set(doc.seen || []);
  let found = 0,
    done = 0;
  await Promise.all(
    Array.from({ length: WORKERS }, async (_, w) => {
      for (let i = w; i < todo.length; i += WORKERS) {
        if (Date.now() - started > NOTICE_BUDGET) return;
        try {
          const m = await gmail(`messages/${todo[i]}`, { format: "full", fields: "id,internalDate,payload" });
          const h = {};
          for (const x of m.payload?.headers || []) h[x.name.toLowerCase()] = x.value;
          const n = parseNotice(m, h);
          if (n) doc.notices.push(n), found++;
          else seen.add(todo[i]);
          done++;
        } catch {}
      }
    }),
  );
  const cutoff = new Date(Date.now() - NOTICE_DAYS * 864e5).toISOString().slice(0, 10);
  doc.notices = doc.notices.filter((n) => n.d >= cutoff).sort((a, b) => a.d.localeCompare(b.d));
  doc.seen = [...seen].slice(-20000);
  doc.scannedAt = new Date().toISOString();
  doc.backlog = ids.length - done;
  await writeJson("private/fin_notices", doc);
  log(`Notices: read ${done} emails, ${found} renewal/trial/price notices (${doc.notices.length} kept, ${doc.backlog} left).`);
  return { notices: doc.notices.length };
}

// Documents vault (/admin/vault/): membership, Known Traveler, plate, VIN, policy and warranty numbers. Each find is
// encrypted to the vault's public key (private/vault_meta.inboxPublic) before it's saved to private/vault_inbox; this
// job can't decrypt anything there or in the vault. Emails already read are remembered by id in private/vault_scan.
// The log shows counts only.
async function vaultScan() {
  const meta = await readJson("private/vault_meta");
  if (!meta?.inboxPublic) {
    log("Documents vault isn't set up yet; skipping its scan.");
    return {};
  }
  const prev = (await readJson("private/vault_scan")) || {};
  const seen = new Set(prev.v === DETECT_VERSION ? prev.seen || [] : []);
  const list = async (q, max) => {
    const ids = [];
    let pageToken;
    do {
      const r = await gmail("messages", { q, maxResults: Math.min(500, max - ids.length), pageToken });
      ids.push(...(r.messages || []).map((m) => m.id));
      pageToken = r.nextPageToken;
    } while (pageToken && ids.length < max);
    return ids;
  };
  const r = await scanMailbox({ list, get: (id) => gmail(`messages/${id}`, { format: "full", fields: "id,internalDate,payload" }), seen, budgetMs: 5 * 60000, workers: WORKERS });
  const sealed = [];
  for (const f of r.findings) sealed.push({ id: randomUUID(), ...(await sealTo(meta.inboxPublic, f)) });
  if (sealed.length) {
    const inbox = (await readJson("private/vault_inbox")) || { items: [] };
    inbox.items = [...(inbox.items || []), ...sealed].slice(-1500);
    await writeJson("private/vault_inbox", inbox);
  }
  await writeJson("private/vault_scan", { v: DETECT_VERSION, seen: [...seen].slice(-30000), scannedAt: new Date().toISOString(), by: "daily", read: r.read });
  log(`Documents: read ${r.read} emails (${r.failed} failed, ${r.left} left), added ${sealed.length} encrypted finds.`);
  return { vaultRead: r.read };
}

// ---------- run ----------

const status = { task: TASK, state: "running", startedAt: new Date().toISOString() };
const saveStatus = () => writeJson("private/gmail_status", status);

try {
  await saveStatus();
  if (TASK === "link") {
    await link();
    // The page stops waiting here; reading carries on in this run.
    status.linked = true;
    await saveStatus();
  }
  const rc = await receipts();
  if (!rc.skipped)
    try {
      Object.assign(status, await notices());
    } catch (err) {
      log(`Notices skipped: ${err.message}`);
    }
  if (!rc.skipped)
    try {
      Object.assign(status, await vaultScan());
    } catch (err) {
      log(`Documents scan skipped: ${err.message}`);
    }
  Object.assign(status, rc, { state: "ok" });
} catch (err) {
  status.state = "error";
  status.message = err.message;
  log(`Failed: ${err.message}`);
}
status.finishedAt = new Date().toISOString();
await saveStatus();
if (status.state === "error") process.exit(1);
