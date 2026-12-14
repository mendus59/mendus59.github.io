// Documents vault: important numbers and documents (IDs, Known Traveler and membership numbers, license plates,
// warranties, insurance cards), found in Gmail or added by hand. Everything is encrypted in this browser with a key
// that only Pat's passphrase (or recovery key) unlocks, before anything is sent to Firestore. See crypto.js for the
// keys and store.js for the docs. This public file holds no data.

import * as owner from "../owner.js";
import * as gm from "../gmail/api.js";
import * as C from "./crypto.js";
import * as S from "./store.js";
import { scanMailbox, findingKey, DETECT_VERSION } from "./detect.js";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const plural = (n, w) => `${n.toLocaleString()} ${w}${n === 1 ? "" : "s"}`;
const fmtDay = (d) => (d ? new Date(typeof d === "number" ? d : `${String(d).slice(0, 10)}T12:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "");
const uid = () => C.toB64(C.rand(9)).replace(/[^a-z0-9]/gi, "").slice(0, 12) + Date.now().toString(36);
const norm = (s) => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const today = () => new Date().toISOString().slice(0, 10);

export const KINDS = {
  id: { label: "IDs", icon: "🪪" },
  travel: { label: "Travel", icon: "🛂" },
  loyalty: { label: "Memberships", icon: "🎟️" },
  vehicle: { label: "Vehicles", icon: "🚗" },
  insurance: { label: "Insurance", icon: "🛡️" },
  warranty: { label: "Warranties", icon: "🧾" },
  other: { label: "Other", icon: "📄" },
};

// Starting points for "Add": what the number is called and which extra fields to offer.
const PRESETS = [
  { key: "dl", kind: "id", title: "Driver's license", numberLabel: "License number", fields: ["State", "Class"], expires: true },
  { key: "passport", kind: "id", title: "Passport", numberLabel: "Passport number", fields: ["Country", "Issued"], expires: true },
  { key: "stateid", kind: "id", title: "State ID", numberLabel: "ID number", fields: ["State"], expires: true },
  { key: "ktn", kind: "travel", title: "TSA PreCheck", numberLabel: "Known Traveler Number", fields: [], expires: true },
  { key: "ge", kind: "travel", title: "Global Entry", numberLabel: "PASSID", fields: [], expires: true },
  { key: "redress", kind: "travel", title: "DHS Redress", numberLabel: "Redress number", fields: [] },
  { key: "air", kind: "loyalty", title: "", numberLabel: "Member number", fields: ["Status"], hint: "Airline program, e.g. Delta SkyMiles" },
  { key: "car", kind: "loyalty", title: "", numberLabel: "Member number", fields: [], hint: "Car rental program, e.g. National Emerald Club" },
  { key: "hotel", kind: "loyalty", title: "", numberLabel: "Member number", fields: [], hint: "Hotel program, e.g. Marriott Bonvoy" },
  { key: "plate", kind: "vehicle", title: "", numberLabel: "License plate", fields: ["State", "Vehicle", "VIN"], expires: true, expiresLabel: "Registration expires", hint: "Vehicle, e.g. 2021 RAV4" },
  { key: "ins", kind: "insurance", title: "", numberLabel: "Policy number", fields: ["Member ID", "Group", "Phone"], expires: true, hint: "Insurer and plan" },
  { key: "warranty", kind: "warranty", title: "", numberLabel: "Contract or serial number", fields: ["Seller", "Purchased", "Claim phone or link"], expires: true, expiresLabel: "Coverage ends", hint: "Product, e.g. LG fridge" },
  { key: "other", kind: "other", title: "", numberLabel: "Number", fields: [] },
];

const state = {
  user: null,
  meta: null,
  keys: null, // { dek, inbox } while unlocked, never stored
  pubOk: true,
  index: null, // decrypted vault while unlocked
  scan: null,
  kind: "all",
  q: "",
  urls: [],
  lastAct: Date.now(),
  recoveryShown: null, // recovery key to show once after setup
  usedRecovery: false,
  busy: false,
};

const emptyIndex = () => ({ v: 1, items: [], pending: [], dismissed: [], settings: { lockMin: 10 } });

// ---------- views ----------

const VIEWS = ["gate", "lock", "items", "found", "security"];
function show(view) {
  for (const v of VIEWS) $(v).hidden = v !== view;
  $("tabs").hidden = !["items", "found", "security"].includes(view);
  for (const a of $("tabs").querySelectorAll("a")) a.dataset.view === view ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current");
}
function gate(part) {
  for (const id of ["gate-loading", "gate-signin", "gate-denied"]) $(id).hidden = id !== part;
  show("gate");
}
function route() {
  if (!state.user) return;
  if (!state.keys) return drawLock();
  $("lock").innerHTML = "";
  const v = location.hash.slice(1);
  const view = ["found", "security"].includes(v) ? v : "items";
  ({ items: drawItems, found: drawFound, security: drawSecurity })[view]();
  show(view);
}
function setMsg(id, text, isErr = false) {
  const el = $(id);
  if (!el) return;
  el.textContent = text;
  el.classList.toggle("error", isErr);
}

// ---------- lock / unlock ----------

function drawLock(note = "") {
  const root = $("lock");
  if (state.recoveryShown) {
    root.innerHTML = `
      <h2>Save your recovery key</h2>
      <p>This is the only way back in if you forget the passphrase. Put it in your password manager or print it. It won't be shown again, and nobody (including Claude or Google) can recover the vault without one of the two.</p>
      <p class="vt-recovery" id="vtRk">${esc(state.recoveryShown)}</p>
      <div class="btn-row"><button class="btn" id="vtRkCopy" type="button">Copy</button><button class="btn" id="vtRkSave" type="button">Download as a text file</button></div>
      <label class="vt-check"><input type="checkbox" id="vtRkOk"> I saved the recovery key somewhere safe</label>
      <div class="btn-row"><button class="btn btn-primary" id="vtRkDone" type="button" disabled>Open the vault</button></div>`;
    $("vtRkCopy").onclick = () => copyText(state.recoveryShown, $("vtRkCopy"));
    $("vtRkSave").onclick = () => download(new Blob([`patmendus.com Documents vault recovery key\n\n${state.recoveryShown}\n\nCreated ${new Date().toString()}\n`], { type: "text/plain" }), "vault-recovery-key.txt");
    $("vtRkOk").onchange = (e) => ($("vtRkDone").disabled = !e.target.checked);
    $("vtRkDone").onclick = () => {
      state.recoveryShown = null;
      route();
    };
    return show("lock");
  }
  if (!state.meta) {
    root.innerHTML = `
      <h2>Set up the vault</h2>
      <p>Pick a passphrase. Everything in the vault is encrypted in this browser with a key made from it, so Firestore, Google and this site's code on GitHub only ever hold scrambled data. The passphrase is never saved or sent anywhere.</p>
      <ul class="vt-facts">
        <li>Use something long: four or more random words is ideal, and different from your Google password.</li>
        <li>You'll also get a one-time recovery key. Without the passphrase or the recovery key, the vault can't be opened by anyone.</li>
      </ul>
      <div class="vt-form">
        <label>Passphrase <input type="password" id="vtP1" autocomplete="new-password" minlength="12"></label>
        <label>Again <input type="password" id="vtP2" autocomplete="new-password"></label>
      </div>
      <p id="vtLockMsg" class="muted" role="status"></p>
      <div class="btn-row"><button class="btn btn-primary" id="vtCreate" type="button">Create the vault</button></div>`;
    const check = () => {
      const p = $("vtP1").value;
      const prob = C.passphraseProblem(p);
      setMsg("vtLockMsg", p ? prob || ($("vtP2").value && $("vtP2").value !== p ? "The two don't match yet." : "Looks good.") : "", !!prob);
    };
    $("vtP1").oninput = check;
    $("vtP2").oninput = check;
    $("vtCreate").onclick = async () => {
      const p = $("vtP1").value;
      const prob = C.passphraseProblem(p);
      if (prob) return setMsg("vtLockMsg", prob, true);
      if (p !== $("vtP2").value) return setMsg("vtLockMsg", "The two passphrases don't match.", true);
      $("vtCreate").disabled = true;
      setMsg("vtLockMsg", "Making keys…");
      try {
        const { meta, keys, recoveryKey } = await C.createVault(p);
        await S.writeMeta(meta);
        state.meta = meta;
        state.keys = keys;
        state.index = emptyIndex();
        await S.writeIndex(keys.dek, state.index);
        state.recoveryShown = recoveryKey;
        state.lastAct = Date.now();
        drawLock();
      } catch (err) {
        $("vtCreate").disabled = false;
        setMsg("vtLockMsg", err?.message || String(err), true);
      }
    };
    return show("lock");
  }
  const rec = root.dataset.mode === "recovery";
  root.innerHTML = `
    <h2>🔒 Locked</h2>
    <p class="muted">${rec ? "Type the recovery key you saved when you set up the vault." : "Type your vault passphrase. It's checked in this browser; it never leaves it."}</p>
    ${note ? `<p class="muted">${esc(note)}</p>` : ""}
    <form class="vt-form" id="vtUnlockForm">
      <label>${rec ? "Recovery key" : "Passphrase"} <input type="${rec ? "text" : "password"}" id="vtSecret" autocomplete="${rec ? "off" : "current-password"}" ${rec ? 'spellcheck="false" autocapitalize="characters"' : ""} autofocus></label>
    </form>
    <p id="vtLockMsg" class="muted" role="status"></p>
    <div class="btn-row"><button class="btn btn-primary" id="vtUnlock" type="button">Unlock</button><button class="btn" id="vtMode" type="button">${rec ? "Use the passphrase" : "Use the recovery key"}</button></div>
    <details class="vt-forgot"><summary>Forgot both?</summary>
      <p class="muted">Then the vault can't be decrypted by anyone. You can delete it and start over: type DELETE and press the button.</p>
      <div class="vt-form"><label>Type DELETE <input type="text" id="vtWipeText" autocomplete="off"></label></div>
      <button class="btn btn-danger" id="vtWipe" type="button">Delete the vault</button></details>`;
  const go = async () => {
    const secret = $("vtSecret").value;
    if (!secret) return;
    $("vtUnlock").disabled = true;
    setMsg("vtLockMsg", "Unlocking…");
    try {
      await openVault(secret, rec ? "recovery" : "pass");
      if (rec) {
        state.usedRecovery = true;
        location.hash = "#security";
      }
      root.dataset.mode = "";
      route();
    } catch (err) {
      $("vtUnlock").disabled = false;
      setMsg("vtLockMsg", err?.message === "wrong" ? `That ${rec ? "recovery key" : "passphrase"} didn't unlock it.` : err?.message || String(err), true);
    }
  };
  $("vtUnlockForm").onsubmit = (e) => (e.preventDefault(), go());
  $("vtSecret").onkeydown = (e) => e.key === "Enter" && (e.preventDefault(), go());
  $("vtUnlock").onclick = go;
  $("vtMode").onclick = () => {
    root.dataset.mode = rec ? "" : "recovery";
    drawLock();
  };
  $("vtWipe").onclick = async () => {
    if ($("vtWipeText").value !== "DELETE") return setMsg("vtLockMsg", "Type DELETE first.", true);
    await S.wipe();
    state.meta = null;
    drawLock();
  };
  show("lock");
  setTimeout(() => $("vtSecret")?.focus(), 0);
}

async function openVault(secret, how) {
  const { keys, pubOk } = await C.unlock(state.meta, secret, how);
  state.keys = keys;
  state.pubOk = pubOk;
  state.index = { ...emptyIndex(), ...((await S.readIndex(keys.dek)) || {}) };
  state.index.settings = { lockMin: 10, ...(state.index.settings || {}) };
  state.lastAct = Date.now();
  state.scan = await S.readScan().catch(() => null);
  await pullInbox().catch(() => {});
}

function lock(note = "") {
  state.keys = null;
  state.index = null;
  for (const u of state.urls) URL.revokeObjectURL(u);
  state.urls = [];
  if ($("dlg").open) $("dlg").close();
  for (const id of ["items", "found", "security"]) $(id).innerHTML = "";
  if (state.user) drawLock(note);
}

// Locks after the chosen number of idle minutes (and when coming back to a tab that sat idle that long).
function watchIdle() {
  const touch = () => (state.lastAct = Date.now());
  for (const ev of ["pointerdown", "keydown", "wheel", "touchstart"]) document.addEventListener(ev, touch, { passive: true });
  const check = () => {
    if (!state.keys) return;
    const mins = state.index?.settings?.lockMin || 10;
    if (Date.now() - state.lastAct > mins * 60000) lock(`Locked after ${plural(mins, "minute")} without activity.`);
  };
  setInterval(check, 10000);
  document.addEventListener("visibilitychange", () => !document.hidden && check());
}

const save = () => S.writeIndex(state.keys.dek, state.index);

// ---------- Gmail inbox from the daily job ----------

function isKnown(f) {
  const v = norm(f.value);
  const ix = state.index;
  if (ix.dismissed.includes(findingKey(f))) return true;
  if (ix.pending.some((p) => findingKey(p) === findingKey(f))) return true;
  if (v) return ix.items.some((it) => norm(it.number) === v || (it.fields || []).some((x) => norm(x.v) === v));
  return ix.items.some((it) => it.src?.msg === f.msg);
}
function addFindings(list) {
  let added = 0;
  for (const f of list)
    if (!isKnown(f)) {
      state.index.pending.push({ ...f, id: uid() });
      added++;
    }
  state.index.pending.sort((a, b) => (b.at || 0) - (a.at || 0));
  return added;
}

// Moves what the daily job sealed to the inbox key into the (encrypted) index, then removes it from the inbox.
async function pullInbox() {
  const boxes = await S.readInbox();
  if (!boxes.length) return 0;
  const list = [];
  for (const b of boxes)
    try {
      list.push(await C.openFrom(state.keys.inbox, b));
    } catch {}
  const added = addFindings(list);
  await save();
  const done = new Set(boxes.map((b) => b.id));
  const now = await S.readInbox();
  await S.writeInbox(now.filter((b) => !done.has(b.id)));
  return added;
}

// ---------- files ----------

// Photos are re-encoded (max 2400 px, JPEG): smaller to store, and it drops EXIF data such as GPS location.
async function prepareFile(file) {
  if (/^image\/(jpeg|png|webp)$/i.test(file.type))
    try {
      const bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
      const scale = Math.min(1, 2400 / Math.max(bmp.width, bmp.height));
      const c = document.createElement("canvas");
      c.width = Math.round(bmp.width * scale);
      c.height = Math.round(bmp.height * scale);
      c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
      const blob = await new Promise((r) => c.toBlob(r, "image/jpeg", 0.88));
      if (blob) return { bytes: new Uint8Array(await blob.arrayBuffer()), mime: "image/jpeg", name: file.name.replace(/\.(png|webp|jpe?g)$/i, "") + ".jpg" };
    } catch {}
  return { bytes: new Uint8Array(await file.arrayBuffer()), mime: file.type || "application/octet-stream", name: file.name };
}

async function storeBytes(bytes, name, mime) {
  if (bytes.length > 20e6) throw new Error(`${name} is over 20 MB. Shrink it first.`);
  const id = uid();
  await S.writeFile(state.keys.dek, id, bytes);
  return { id, name: String(name || "file").slice(0, 120), mime, size: bytes.length, added: today() };
}

async function fileUrl(f) {
  const bytes = await S.readFile(state.keys.dek, f.id);
  if (!bytes) throw new Error("File not found.");
  const url = URL.createObjectURL(new Blob([bytes], { type: f.mime }));
  state.urls.push(url);
  return url;
}

function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

// Copies, then clears the clipboard after a minute if it still holds the number.
async function copyText(text, btn) {
  try {
    await navigator.clipboard.writeText(text);
    if (btn) {
      const was = btn.textContent;
      btn.textContent = "Copied";
      setTimeout(() => (btn.textContent = was), 1500);
    }
    setTimeout(async () => {
      try {
        if (document.hasFocus() && (await navigator.clipboard.readText()) === text) await navigator.clipboard.writeText("");
      } catch {}
    }, 60000);
  } catch {}
}

const b64urlBytes = (s) => C.fromB64(String(s).replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "="));

// Saves an email's attachments into an item (needs Gmail connected in this tab).
async function saveAttachments(item, atts) {
  if (!gm.connected()) await gm.connect();
  for (const a of atts) {
    const r = await gm.api(`messages/${item.src.msg}/attachments/${a.att}`);
    const bytes = b64urlBytes(r.data);
    item.files = [...(item.files || []), await storeBytes(bytes, a.name, a.mime)];
  }
  item.pendingAtts = [];
  item.updated = today();
}

// ---------- items ----------

const mask = (n) => {
  const s = String(n || "");
  return s.length <= 4 ? "•".repeat(s.length) : "•••• " + s.slice(-4);
};
function expiry(it) {
  if (!it.expires) return null;
  const days = Math.round((new Date(`${it.expires}T12:00:00`) - Date.now()) / 864e5);
  return { days, cls: days < 0 ? "bad" : days <= 90 ? "warn" : "", text: days < 0 ? `expired ${fmtDay(it.expires)}` : days <= 90 ? `expires in ${plural(days, "day")}` : `expires ${fmtDay(it.expires)}` };
}
function matches(it) {
  if (state.kind !== "all" && it.kind !== state.kind) return false;
  if (!state.q) return true;
  const hay = [it.title, it.numberLabel, it.number, it.notes, ...(it.fields || []).flatMap((f) => [f.k, f.v]), it.src?.from].join(" ").toLowerCase();
  return state.q
    .toLowerCase()
    .split(/\s+/)
    .every((w) => hay.includes(w));
}

function drawItems() {
  const ix = state.index;
  const counts = {};
  for (const it of ix.items) counts[it.kind] = (counts[it.kind] || 0) + 1;
  const soon = ix.items.filter((it) => (expiry(it)?.days ?? 999) <= 90).sort((a, b) => a.expires.localeCompare(b.expires));
  $("items").innerHTML = `
    ${state.pubOk ? "" : `<div class="panel vt-alert"><b>Heads up:</b> the vault's public key in Firestore doesn't match the one sealed with your passphrase, so the daily Gmail scan may be encrypting to someone else's key. Open Security and press "Reset the Gmail inbox key".</div>`}
    ${ix.pending.length ? `<a class="panel vt-banner" href="admin/vault/#found">📬 ${plural(ix.pending.length, "new number")} found in Gmail. Review →</a>` : ""}
    ${
      soon.length
        ? `<div class="panel"><h2 class="vt-h">Expiring</h2><ul class="vt-soon">${soon
            .map((it) => `<li><button class="vt-link" data-open="${esc(it.id)}" type="button">${KINDS[it.kind]?.icon || ""} ${esc(it.title)}</button> <span class="vt-pill ${expiry(it).cls}">${esc(expiry(it).text)}</span></li>`)
            .join("")}</ul></div>`
        : ""
    }
    <div class="panel">
      <div class="vt-top">
        <input type="search" id="vtQ" placeholder="Search numbers, names, notes" value="${esc(state.q)}" aria-label="Search the vault">
        <div class="btn-row"><button class="btn btn-primary" id="vtAdd" type="button">Add</button><button class="btn" id="vtLockBtn" type="button" title="Forget the key in this tab">🔒 Lock</button></div>
      </div>
      <div class="vt-seg" role="radiogroup" aria-label="Kind">
        <button type="button" role="radio" data-kind="all" aria-checked="${state.kind === "all"}">All <small>${ix.items.length}</small></button>
        ${Object.entries(KINDS)
          .map(([k, v]) => `<button type="button" role="radio" data-kind="${k}" aria-checked="${state.kind === k}">${v.icon} ${v.label} <small>${counts[k] || 0}</small></button>`)
          .join("")}
      </div>
      <div id="vtList" class="vt-cards"></div>
    </div>`;
  drawList();
  $("vtQ").oninput = (e) => {
    state.q = e.target.value.trim();
    drawList();
  };
  $("vtAdd").onclick = () => pickPreset();
  $("vtLockBtn").onclick = () => lock();
  for (const b of $("items").querySelectorAll("[data-kind]"))
    b.onclick = () => {
      state.kind = b.dataset.kind;
      drawItems();
    };
  for (const b of $("items").querySelectorAll("[data-open]")) b.onclick = () => openItem(b.dataset.open);
}

function drawList() {
  const list = state.index.items.filter(matches).sort((a, b) => a.kind.localeCompare(b.kind) || a.title.localeCompare(b.title));
  const root = $("vtList");
  if (!state.index.items.length) {
    root.innerHTML = `<p class="muted">Nothing here yet. Press Add for a driver's license photo, a Known Traveler Number or a plate, or check <a href="admin/vault/#found">Found in Gmail</a>.</p>`;
    return;
  }
  root.innerHTML = list.length
    ? list
        .map((it) => {
          const ex = expiry(it);
          return `<article class="vt-card" data-id="${esc(it.id)}">
        <div class="vt-ic" aria-hidden="true">${KINDS[it.kind]?.icon || "📄"}</div>
        <div class="vt-body">
          <button class="vt-title" type="button" data-open="${esc(it.id)}">${esc(it.title || "Untitled")}</button>
          <small class="muted">${esc(it.numberLabel || "")}</small>
          ${it.number ? `<div class="vt-num"><code data-num="${esc(it.id)}">${esc(mask(it.number))}</code><button class="btn btn-sm" data-reveal="${esc(it.id)}" type="button">Show</button><button class="btn btn-sm" data-copy="${esc(it.id)}" type="button">Copy</button></div>` : ""}
          <div class="vt-pills">${ex ? `<span class="vt-pill ${ex.cls}">${esc(ex.text)}</span>` : ""}${it.files?.length ? `<span class="vt-pill">📎 ${it.files.length}</span>` : ""}${it.pendingAtts?.length ? `<span class="vt-pill warn">${plural(it.pendingAtts.length, "attachment")} to save</span>` : ""}</div>
        </div>
      </article>`;
        })
        .join("")
    : `<p class="muted">Nothing matches.</p>`;
  for (const b of root.querySelectorAll("[data-open]")) b.onclick = () => openItem(b.dataset.open);
  for (const b of root.querySelectorAll("[data-reveal]"))
    b.onclick = () => {
      const it = state.index.items.find((x) => x.id === b.dataset.reveal);
      const code = root.querySelector(`[data-num="${CSS.escape(it.id)}"]`);
      const showing = b.textContent === "Hide";
      code.textContent = showing ? mask(it.number) : it.number;
      b.textContent = showing ? "Show" : "Hide";
    };
  for (const b of root.querySelectorAll("[data-copy]")) b.onclick = () => copyText(state.index.items.find((x) => x.id === b.dataset.copy).number, b);
}

// ---------- dialogs ----------

function dialog(html, wire) {
  const d = $("dlg");
  d.innerHTML = `<div class="vt-dlg-in">${html}</div>`;
  if (!d.open) d.showModal();
  d.onclose = () => {
    for (const img of d.querySelectorAll("img[src^='blob:']")) URL.revokeObjectURL(img.src);
    d.innerHTML = "";
  };
  wire?.(d);
}

function pickPreset() {
  dialog(
    `<h2>Add to the vault</h2><div class="vt-presets">${PRESETS.map((p) => `<button class="btn" type="button" data-p="${p.key}">${KINDS[p.kind].icon} ${esc(p.title || p.hint?.split(",")[0] || p.numberLabel)}</button>`).join("")}</div>
    <div class="btn-row vt-mt"><button class="btn" type="button" data-close>Cancel</button></div>`,
    (d) => {
      for (const b of d.querySelectorAll("[data-p]")) b.onclick = () => editItem(null, PRESETS.find((p) => p.key === b.dataset.p));
      d.querySelector("[data-close]").onclick = () => d.close();
    },
  );
}

async function openItem(id) {
  const it = state.index.items.find((x) => x.id === id);
  if (!it) return;
  const ex = expiry(it);
  dialog(
    `<h2>${KINDS[it.kind]?.icon || ""} ${esc(it.title || "Untitled")}</h2>
    <dl class="vt-dl">
      ${it.number ? `<dt>${esc(it.numberLabel || "Number")}</dt><dd><code>${esc(it.number)}</code> <button class="btn btn-sm" type="button" data-cp="${esc(it.number)}">Copy</button></dd>` : ""}
      ${(it.fields || [])
        .filter((f) => f.v)
        .map((f) => `<dt>${esc(f.k)}</dt><dd>${esc(f.v)} <button class="btn btn-sm" type="button" data-cp="${esc(f.v)}">Copy</button></dd>`)
        .join("")}
      ${ex ? `<dt>${esc(it.expiresLabel || "Expires")}</dt><dd><span class="vt-pill ${ex.cls}">${esc(fmtDay(it.expires))}</span></dd>` : ""}
      ${it.notes ? `<dt>Notes</dt><dd class="vt-notes">${esc(it.notes)}</dd>` : ""}
      ${it.src?.msg ? `<dt>From email</dt><dd><a href="${esc(gm.openUrl(it.src.msg))}" target="_blank" rel="noopener noreferrer">${esc(it.src.subject || "Open in Gmail")}</a> <small class="muted">${esc(it.src.from || "")} · ${esc(fmtDay(it.src.at))}</small></dd>` : ""}
    </dl>
    ${it.pendingAtts?.length ? `<p><button class="btn" type="button" id="vtAtt">Save ${plural(it.pendingAtts.length, "attachment")} from the email</button> <small class="muted">${esc(it.pendingAtts.map((a) => a.name).join(", "))}</small></p><p id="vtAttMsg" class="muted" role="status"></p>` : ""}
    <div class="vt-files" id="vtFiles">${(it.files || []).map((f) => `<figure data-f="${esc(f.id)}"><div class="vt-thumb">${/^image\//.test(f.mime) ? "Decrypting…" : "📄"}</div><figcaption>${esc(f.name)} <button class="btn btn-sm" type="button" data-dl="${esc(f.id)}">Download</button></figcaption></figure>`).join("")}</div>
    <div class="btn-row vt-mt"><button class="btn btn-primary" type="button" id="vtEdit">Edit</button><button class="btn" type="button" data-close>Close</button><button class="btn btn-danger" type="button" id="vtDel">Delete</button></div>`,
    async (d) => {
      d.querySelector("[data-close]").onclick = () => d.close();
      for (const b of d.querySelectorAll("[data-cp]")) b.onclick = () => copyText(b.dataset.cp, b);
      d.querySelector("#vtEdit").onclick = () => editItem(it);
      d.querySelector("#vtDel").onclick = async () => {
        if (!confirm(`Delete "${it.title}" and its files from the vault?`)) return;
        for (const f of it.files || []) await S.deleteFile(f.id).catch(() => {});
        state.index.items = state.index.items.filter((x) => x.id !== it.id);
        await save();
        d.close();
        drawItems();
      };
      const att = d.querySelector("#vtAtt");
      if (att)
        att.onclick = async () => {
          att.disabled = true;
          setMsg("vtAttMsg", "Downloading and encrypting…");
          try {
            await saveAttachments(it, it.pendingAtts);
            await save();
            openItem(it.id);
            drawItems();
          } catch (err) {
            att.disabled = false;
            setMsg("vtAttMsg", gm.explain(err).text, true);
          }
        };
      for (const b of d.querySelectorAll("[data-dl]"))
        b.onclick = async () => {
          const f = it.files.find((x) => x.id === b.dataset.dl);
          const bytes = await S.readFile(state.keys.dek, f.id);
          download(new Blob([bytes], { type: f.mime }), f.name);
        };
      for (const f of it.files || []) {
        if (!/^image\//.test(f.mime)) continue;
        const box = d.querySelector(`[data-f="${CSS.escape(f.id)}"] .vt-thumb`);
        try {
          const url = await fileUrl(f);
          if (!box.isConnected) return;
          box.innerHTML = `<img alt="${esc(f.name)}" src="${url}">`;
        } catch (err) {
          box.textContent = "Couldn't decrypt this file.";
        }
      }
    },
  );
}

function editItem(it, preset) {
  const isNew = !it;
  const p = preset || PRESETS.find((x) => x.kind === it.kind) || PRESETS.at(-1);
  const draft = it
    ? structuredClone(it)
    : { id: uid(), kind: p.kind, title: p.title, numberLabel: p.numberLabel, number: "", fields: p.fields.map((k) => ({ k, v: "" })), expires: "", expiresLabel: p.expiresLabel || "", notes: "", files: [], created: today() };
  const newFiles = [];
  const removed = new Set();
  const fieldRow = (f, i) => `<div class="vt-field" data-i="${i}"><input type="text" class="vt-fk" value="${esc(f.k)}" aria-label="Field name" placeholder="Field"><input type="text" class="vt-fv" value="${esc(f.v)}" aria-label="${esc(f.k || "Value")}" placeholder="Value"><button class="btn btn-sm" type="button" data-rm="${i}" aria-label="Remove field">✕</button></div>`;
  dialog(
    `<h2>${isNew ? "Add" : "Edit"} ${KINDS[draft.kind].icon}</h2>
    <form class="vt-form" id="vtForm" autocomplete="off">
      <label>Kind <select id="fKind">${Object.entries(KINDS).map(([k, v]) => `<option value="${k}"${k === draft.kind ? " selected" : ""}>${v.label}</option>`).join("")}</select></label>
      <label>Name <input type="text" id="fTitle" value="${esc(draft.title)}" placeholder="${esc(p.hint || "Name")}" required></label>
      <div class="vt-two"><label>What the number is <input type="text" id="fNumLabel" value="${esc(draft.numberLabel)}"></label><label>Number <input type="text" id="fNum" value="${esc(draft.number)}" spellcheck="false"></label></div>
      <div id="fFields">${draft.fields.map(fieldRow).join("")}</div>
      <button class="btn btn-sm" type="button" id="fAddField">+ Field</button>
      ${p.expires || draft.expires ? "" : `<p class="muted vt-small">No expiry date? Leave it blank.</p>`}
      <div class="vt-two"><label>${esc(draft.expiresLabel || "Expires")} <input type="date" id="fExp" value="${esc(draft.expires || "")}"></label><span></span></div>
      <label>Notes <textarea id="fNotes" rows="3">${esc(draft.notes)}</textarea></label>
      <div><b class="vt-small">Photos and files</b>
        <ul class="vt-filelist" id="fFiles">${(draft.files || []).map((f) => `<li data-fid="${esc(f.id)}">${esc(f.name)} <small class="muted">${(f.size / 1024).toFixed(0)} KB</small> <button class="btn btn-sm" type="button" data-rmf="${esc(f.id)}">Remove</button></li>`).join("")}</ul>
        <label class="btn btn-sm vt-upload">Add photo or PDF<input type="file" id="fUp" accept="image/*,application/pdf" multiple hidden></label>
        <small class="muted vt-small">Photos are shrunk and their location data removed, then encrypted before upload.</small>
      </div>
    </form>
    <p id="fMsg" class="muted" role="status"></p>
    <div class="btn-row vt-mt"><button class="btn btn-primary" type="button" id="fSave">Save</button><button class="btn" type="button" data-close>Cancel</button></div>`,
    (d) => {
      d.querySelector("[data-close]").onclick = () => (isNew ? d.close() : openItem(it.id));
      const readFields = () => [...d.querySelectorAll(".vt-field")].map((r) => ({ k: r.querySelector(".vt-fk").value.trim(), v: r.querySelector(".vt-fv").value.trim() }));
      const wireRm = () => {
        for (const b of d.querySelectorAll("[data-rm]"))
          b.onclick = () => {
            const f = readFields();
            f.splice(+b.dataset.rm, 1);
            d.querySelector("#fFields").innerHTML = f.map(fieldRow).join("");
            wireRm();
          };
        for (const b of d.querySelectorAll("[data-rmf]"))
          b.onclick = () => {
            removed.add(b.dataset.rmf);
            const i = newFiles.findIndex((x) => x.tmp === b.dataset.rmf);
            if (i >= 0) newFiles.splice(i, 1);
            b.closest("li").remove();
          };
      };
      wireRm();
      d.querySelector("#fAddField").onclick = () => {
        const f = [...readFields(), { k: "", v: "" }];
        d.querySelector("#fFields").innerHTML = f.map(fieldRow).join("");
        wireRm();
      };
      d.querySelector("#fUp").onchange = (e) => {
        for (const file of e.target.files) {
          const tmp = uid();
          newFiles.push({ tmp, file });
          d.querySelector("#fFiles").insertAdjacentHTML("beforeend", `<li>${esc(file.name)} <small class="muted">${(file.size / 1024).toFixed(0)} KB, new</small> <button class="btn btn-sm" type="button" data-rmf="${tmp}">Remove</button></li>`);
        }
        e.target.value = "";
        wireRm();
      };
      d.querySelector("#fSave").onclick = async () => {
        const btn = d.querySelector("#fSave");
        draft.kind = d.querySelector("#fKind").value;
        draft.title = d.querySelector("#fTitle").value.trim();
        draft.numberLabel = d.querySelector("#fNumLabel").value.trim();
        draft.number = d.querySelector("#fNum").value.trim();
        draft.fields = readFields().filter((f) => f.k || f.v);
        draft.expires = d.querySelector("#fExp").value;
        draft.notes = d.querySelector("#fNotes").value.trim();
        if (!draft.title) return setMsg("fMsg", "Give it a name.", true);
        btn.disabled = true;
        try {
          draft.files = (draft.files || []).filter((f) => !removed.has(f.id));
          for (const [i, nf] of newFiles.entries()) {
            setMsg("fMsg", `Encrypting ${nf.file.name} (${i + 1} of ${newFiles.length})…`);
            const pf = await prepareFile(nf.file);
            draft.files.push(await storeBytes(pf.bytes, pf.name, pf.mime));
          }
          for (const id of removed) await S.deleteFile(id).catch(() => {});
          draft.updated = today();
          const i = state.index.items.findIndex((x) => x.id === draft.id);
          if (i >= 0) state.index.items[i] = draft;
          else state.index.items.push(draft);
          setMsg("fMsg", "Saving…");
          await save();
          drawItems();
          openItem(draft.id);
        } catch (err) {
          btn.disabled = false;
          setMsg("fMsg", err?.message || String(err), true);
        }
      };
    },
  );
}

// ---------- Found in Gmail ----------

function drawFound() {
  const ix = state.index;
  const sc = state.scan;
  $("found").innerHTML = `
    <div class="panel">
      <h2 class="vt-h">Numbers found in your email</h2>
      <p class="muted vt-sub">Looks for membership numbers (airlines, car rental, hotels), Known Traveler and Global Entry numbers, plates, VINs, policy numbers and warranty emails. Finds are encrypted before they're saved and wait here for you to add or dismiss them.</p>
      <ul class="vt-facts">
        <li><b>Daily:</b> the morning Gmail job (the same one that files receipts) checks new emails. It holds only the vault's public key, so it can lock finds for you but can't read the vault or what it already found.</li>
        <li><b>Now:</b> scan from this browser with a one-hour Gmail connection. Nothing leaves the page unencrypted.</li>
      </ul>
      <p class="muted vt-small">${sc?.scannedAt ? `Last scan ${esc(new Date(sc.scannedAt).toLocaleString())} (${sc.by === "daily" ? "daily job" : "this browser"}): ${plural(sc.read || 0, "email")} read.` : "No scan yet."}</p>
      <div class="btn-row"><button class="btn btn-primary" id="vtScan" type="button">Scan Gmail now</button>${ix.dismissed.length ? `<button class="btn" id="vtUndismiss" type="button">Show ${plural(ix.dismissed.length, "dismissed find")} again next scan</button>` : ""}</div>
      <p id="vtScanMsg" class="muted" role="status"></p>
    </div>
    <div class="panel">
      <div class="vt-top"><h2 class="vt-h">To review <small>${ix.pending.length}</small></h2>${ix.pending.length > 1 ? `<div class="btn-row"><button class="btn btn-sm" id="vtAddAll" type="button">Add all</button><button class="btn btn-sm" id="vtDismissAll" type="button">Dismiss all</button></div>` : ""}</div>
      ${
        ix.pending.length
          ? `<div class="vt-scroll"><table class="vt-tbl"><thead><tr><th>What</th><th>Number</th><th>Email</th><th></th></tr></thead><tbody>${ix.pending
              .map(
                (f) => `<tr data-pid="${esc(f.id)}"><td>${KINDS[f.kind]?.icon || ""} <b>${esc(f.title || f.program)}</b><small class="muted vt-cellsub">${esc(f.field)}</small></td>
              <td>${f.value ? `<code>${esc(f.value)}</code>` : `<span class="muted">—</span>`}${f.atts?.length ? `<small class="muted vt-cellsub">📎 ${esc(f.atts.map((a) => a.name).join(", "))}</small>` : ""}</td>
              <td><a href="${esc(gm.openUrl(f.msg))}" target="_blank" rel="noopener noreferrer">${esc(f.subject || "(no subject)")}</a><small class="muted vt-cellsub">${esc(f.from)} · ${esc(fmtDay(f.at))}</small></td>
              <td class="vt-acts"><button class="btn btn-sm btn-primary" data-add="${esc(f.id)}" type="button">Add</button><button class="btn btn-sm" data-dis="${esc(f.id)}" type="button">Not needed</button></td></tr>`,
              )
              .join("")}</tbody></table></div>`
          : `<p class="muted">Nothing waiting.</p>`
      }
      <p id="vtFoundMsg" class="muted" role="status"></p>
    </div>`;
  $("vtScan").onclick = scanNow;
  if ($("vtUndismiss"))
    $("vtUndismiss").onclick = async () => {
      ix.dismissed = [];
      state.scan = { ...(state.scan || {}), seen: [] };
      await S.writeScan(state.scan);
      await save();
      drawFound();
    };
  const accept = async (ids) => {
    for (const id of ids) {
      const f = ix.pending.find((x) => x.id === id);
      if (!f) continue;
      const item = {
        id: uid(),
        kind: f.kind,
        title: f.title || f.program,
        numberLabel: f.field,
        number: f.value,
        fields: f.kind === "warranty" ? [{ k: "Seller", v: f.program }] : [],
        expires: "",
        notes: "",
        files: [],
        src: { msg: f.msg, from: f.from, subject: f.subject, at: f.at },
        pendingAtts: f.atts || [],
        created: today(),
      };
      if (item.pendingAtts.length && gm.connected())
        try {
          await saveAttachments(item, item.pendingAtts);
        } catch {}
      ix.items.push(item);
      ix.pending = ix.pending.filter((x) => x.id !== id);
    }
    await save();
    drawFound();
  };
  const dismiss = async (ids) => {
    for (const id of ids) {
      const f = ix.pending.find((x) => x.id === id);
      if (f) ix.dismissed.push(findingKey(f));
      ix.pending = ix.pending.filter((x) => x.id !== id);
    }
    await save();
    drawFound();
  };
  for (const b of $("found").querySelectorAll("[data-add]")) b.onclick = () => ((b.disabled = true), accept([b.dataset.add]));
  for (const b of $("found").querySelectorAll("[data-dis]")) b.onclick = () => dismiss([b.dataset.dis]);
  if ($("vtAddAll")) $("vtAddAll").onclick = () => accept(ix.pending.map((f) => f.id));
  if ($("vtDismissAll")) $("vtDismissAll").onclick = () => confirm(`Dismiss all ${ix.pending.length}?`) && dismiss(ix.pending.map((f) => f.id));
}

async function scanNow() {
  if (state.busy) return;
  state.busy = true;
  $("vtScan").disabled = true;
  gm.setOnWait((s) => setMsg("vtScanMsg", `Gmail asked to slow down. Waiting ${s} seconds…`));
  try {
    if (!gm.connected()) await gm.connect();
    const prev = state.scan?.v === DETECT_VERSION ? state.scan : { seen: [] };
    const seen = new Set(prev.seen || []);
    const r = await scanMailbox({
      list: (q, max) => gm.listIds(q, max),
      get: (id) => gm.full(id),
      seen,
      budgetMs: 15 * 60000,
      onProgress: (p) => {
        state.lastAct = Date.now(); // a long scan isn't idleness
        setMsg("vtScanMsg", p.phase === "search" ? `Searching: ${p.rule}… (${p.queued} emails to read)` : `Reading ${p.read} of ${p.of}: ${plural(p.found, "number")} found`);
      },
    });
    if (!state.keys) return; // locked meanwhile: drop the results
    const added = addFindings(r.findings);
    await save();
    state.scan = { v: DETECT_VERSION, seen: [...seen].slice(-30000), scannedAt: new Date().toISOString(), by: "browser", read: r.read };
    await S.writeScan(state.scan);
    drawFound();
    setMsg("vtScanMsg", `Read ${plural(r.read, "email")}; ${plural(added, "new find")} to review.${r.left ? ` ${r.left} left for the next scan.` : ""}`);
  } catch (err) {
    setMsg("vtScanMsg", gm.explain(err).text + (gm.explain(err).setup ? " The Gmail page's Setup tab has the steps." : ""), true);
  } finally {
    state.busy = false;
    if ($("vtScan")) $("vtScan").disabled = false;
  }
}

// ---------- Security ----------

function drawSecurity() {
  const ix = state.index;
  $("security").innerHTML = `
    ${state.usedRecovery ? `<div class="panel vt-alert">You opened the vault with the recovery key. Set a new passphrase below (and consider a new recovery key).</div>` : ""}
    <div class="panel">
      <h2 class="vt-h">How it's protected</h2>
      <ul class="vt-facts">
        <li><b>Encrypted before upload.</b> Items, numbers, photos and PDFs are encrypted in this browser with AES-256-GCM. The key is a random 256-bit key that's stored only wrapped by your passphrase (PBKDF2-SHA256, 600,000 rounds) and by your recovery key. Firestore holds ciphertext; nobody at Google, GitHub or with this site's public code can read it.</li>
        <li><b>Gmail finds.</b> The daily job encrypts what it finds to the vault's public key (ECDH P-256 + AES-GCM) and saves only that. It never sees the vault, and the GitHub log shows counts only. While it runs, it reads your email on GitHub's servers like the receipt scan does.</li>
        <li><b>On this device.</b> The key lives only in this tab's memory and is dropped when you lock, sign out, close the tab, or after ${plural(ix.settings.lockMin, "minute")} idle. Copied numbers are cleared from the clipboard after a minute.</li>
        <li><b>What it doesn't stop:</b> someone using this device while it's unlocked, malware on the device, or a malicious change to this site's code (it's served from your GitHub repo, so keep that account secured with 2FA). A weak passphrase can be guessed offline by anyone who gets the ciphertext, so make it long.</li>
        <li><b>No recovery without you.</b> Lose both the passphrase and the recovery key and the vault is gone for good.</li>
      </ul>
    </div>
    <div class="panel">
      <h2 class="vt-h">Change passphrase</h2>
      <form class="vt-form" id="vtPwForm" autocomplete="off">
        <label>Current passphrase or recovery key <input type="password" id="sCur" autocomplete="current-password"></label>
        <label>New passphrase <input type="password" id="sNew1" autocomplete="new-password"></label>
        <label>Again <input type="password" id="sNew2" autocomplete="new-password"></label>
        <label class="vt-check"><input type="checkbox" id="sNewRk"> Also make a new recovery key (the old one stops working)</label>
      </form>
      <div class="btn-row"><button class="btn btn-primary" id="sChange" type="button">Change</button></div>
      <p id="sMsg" class="muted" role="status"></p>
      <div id="sRk"></div>
    </div>
    <div class="panel">
      <h2 class="vt-h">Auto-lock</h2>
      <label class="vt-inline">Lock after <select id="sLock">${[1, 5, 10, 15, 30, 60].map((m) => `<option value="${m}"${m === ix.settings.lockMin ? " selected" : ""}>${plural(m, "minute")}</option>`).join("")}</select> without activity</label>
    </div>
    <div class="panel">
      <h2 class="vt-h">Backup</h2>
      <p class="muted vt-sub">Downloads every vault document as it's stored: still encrypted, opened with the same passphrase or recovery key. Restoring replaces the vault in Firestore with the file's.</p>
      <div class="btn-row"><button class="btn" id="sBackup" type="button">Download encrypted backup</button><label class="btn">Restore from a backup<input type="file" id="sRestore" accept="application/json,.json" hidden></label></div>
      <p id="sBkMsg" class="muted" role="status"></p>
    </div>
    <div class="panel">
      <h2 class="vt-h">Gmail inbox key</h2>
      <p class="muted vt-sub">${state.pubOk ? "The public key the daily job encrypts to matches the one sealed with your passphrase. ✓" : "The public key in Firestore doesn't match. Reset it."} Resetting makes a new key pair; finds still waiting in the inbox under the old key are dropped.</p>
      <div class="btn-row"><button class="btn" id="sRekey" type="button">Reset the Gmail inbox key</button></div>
      <p id="sKeyMsg" class="muted" role="status"></p>
    </div>
    <div class="panel">
      <h2 class="vt-h">Delete the vault</h2>
      <p class="muted vt-sub">Deletes every item, file and key from Firestore. There's no undo unless you have a backup.</p>
      <div class="vt-form"><label>Type DELETE <input type="text" id="sWipeText" autocomplete="off"></label></div>
      <button class="btn btn-danger" id="sWipe" type="button">Delete everything</button>
    </div>`;

  $("sChange").onclick = async () => {
    const cur = $("sCur").value;
    const n1 = $("sNew1").value;
    const prob = C.passphraseProblem(n1);
    if (prob) return setMsg("sMsg", prob, true);
    if (n1 !== $("sNew2").value) return setMsg("sMsg", "The new passphrases don't match.", true);
    $("sChange").disabled = true;
    setMsg("sMsg", "Re-wrapping the key…");
    try {
      let res;
      try {
        res = await C.rewrap(state.meta, cur, "pass", n1, $("sNewRk").checked);
      } catch {
        res = await C.rewrap(state.meta, cur, "recovery", n1, $("sNewRk").checked);
      }
      await S.writeMeta(res.meta);
      state.meta = res.meta;
      state.usedRecovery = false;
      setMsg("sMsg", "Passphrase changed.");
      $("vtPwForm").reset();
      if (res.recoveryKey)
        $("sRk").innerHTML = `<p><b>New recovery key</b> (save it now; it won't be shown again):</p><p class="vt-recovery">${esc(res.recoveryKey)}</p>`;
    } catch (err) {
      setMsg("sMsg", err?.message === "wrong" ? "The current passphrase or recovery key is wrong." : err?.message || String(err), true);
    } finally {
      $("sChange").disabled = false;
    }
  };
  $("sLock").onchange = async (e) => {
    ix.settings.lockMin = +e.target.value;
    await save();
  };
  $("sBackup").onclick = async () => {
    setMsg("sBkMsg", "Collecting…");
    try {
      const b = await S.backup();
      download(new Blob([JSON.stringify(b)], { type: "application/json" }), `vault-backup-${today()}.json`);
      setMsg("sBkMsg", `Downloaded ${plural(Object.keys(b.docs).length, "document")}, all encrypted.`);
    } catch (err) {
      setMsg("sBkMsg", err?.message || String(err), true);
    }
  };
  $("sRestore").onchange = async (e) => {
    const file = e.target.files[0];
    e.target.value = "";
    if (!file || !confirm("Replace the vault in Firestore with this backup? Anything added since the backup is lost.")) return;
    try {
      const data = JSON.parse(await file.text());
      await S.restore(data);
      state.meta = await S.readMeta();
      lock("Restored. Unlock with the backup's passphrase.");
    } catch (err) {
      setMsg("sBkMsg", err?.message || String(err), true);
    }
  };
  $("sRekey").onclick = async () => {
    if (!confirm("Make a new inbox key? Finds waiting under the old key are dropped.")) return;
    try {
      const { fields, inbox } = await C.newInboxKey(state.keys.dek);
      state.meta = { ...state.meta, ...fields };
      await S.writeMeta(state.meta);
      await S.writeInbox([]);
      state.keys.inbox = inbox;
      state.pubOk = true;
      drawSecurity();
      setMsg("sKeyMsg", "New inbox key saved.");
    } catch (err) {
      setMsg("sKeyMsg", err?.message || String(err), true);
    }
  };
  $("sWipe").onclick = async () => {
    if ($("sWipeText").value !== "DELETE") return setMsg("sKeyMsg", "Type DELETE first.", true);
    await S.wipe();
    state.meta = null;
    lock();
  };
}

// ---------- boot ----------

async function onUser(user) {
  state.user = null;
  lock();
  $("gate-error").textContent = "";
  if (!user) return gate("gate-signin");
  gate("gate-loading");
  try {
    state.meta = await S.readMeta();
  } catch (err) {
    if (err?.code === "permission-denied") {
      $("gate-email").textContent = user.email ?? user.uid;
      return gate("gate-denied");
    }
    gate("gate-signin");
    $("gate-error").textContent = err?.message || String(err);
    return;
  }
  state.user = user;
  try {
    const saved = JSON.parse(sessionStorage.getItem("gmail-token") || "null");
    if (saved?.exp > Date.now() + 60000) await gm.connect();
  } catch {}
  route();
}

async function boot() {
  $("google-signin").addEventListener("click", () => owner.signInWithGoogle().catch((err) => ($("gate-error").textContent = err?.message || String(err))));
  $("gate-signout").addEventListener("click", () => owner.signOutGoogle());
  $("signout").addEventListener("click", () => {
    lock();
    gm.disconnect();
    owner.signOutGoogle();
  });
  window.addEventListener("hashchange", route);
  window.addEventListener("pagehide", () => lock());
  watchIdle();
  if (!owner.configured) {
    gate("gate-signin");
    $("gate-error").textContent = "Firebase isn't set up yet. Finish the setup on the admin page first.";
    return;
  }
  gate("gate-loading");
  try {
    await owner.initOwner(onUser);
  } catch (err) {
    gate("gate-signin");
    $("gate-error").textContent = `Google sign-in couldn't load: ${err?.message || err}`;
  }
}

boot();
