// Gmail tools: unsubscribe from mailing lists, clean up old clutter and big emails, and purchase receipts for the
// finance tab. This public file holds no mail. Two kinds of Gmail access:
//   - "Connect Gmail" on this page: a one-hour token (gmail.modify) kept in this tab only, for unsubscribing and cleanup;
//   - the daily receipt scan: a refresh token (read and label, no deleting) the "Gmail receipts" workflow keeps in secret/gmail, which no
//     browser can read (scripts/gmail/sync.mjs).
// Firestore docs (owner-only): private/gmail_state { done: { email: { at, how } }, keep: [email] } (no mail content),
// private/gmail_config { clientId }, private/gmail_status (last scan), private/fin_receipts (receipts, see parse.js).

import * as owner from "../owner.js";
import * as gm from "./api.js";
import { scanSenders, unsubscribe } from "./senders.js";
import { KEEP_RECEIPTS } from "./parse.js";
import { fileReceipts, LABEL } from "./file.js";
import { FIREBASE_CONFIG } from "../../assets/firebase-config.js";

const $ = (id) => document.getElementById(id);
const REPO = "mendus59/mendus59.github.io";
const WORKFLOW = "gmail-sync.yml";
// The daily job labels receipts, so its link asks for gmail.modify (read and label; it never deletes).
const DAILY_SCOPE = "https://www.googleapis.com/auth/gmail.modify";
const REDIRECT = `${location.origin}/admin/gmail/`;

const state = {
  user: null,
  gstate: { done: {}, keep: [] },
  config: {},
  status: null,
  receipts: null,
  rcYear: null,
  rcYears: {},
  rcQuery: "",
  senders: null,
  kind: "promo",
  picked: new Set(),
  showKept: false,
  big: null,
  clutter: null,
};

// ---------- helpers ----------

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const money = (n) => "$" + Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtDay = (ms) => new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
const fmtIso = (d) => (d ? new Date(`${String(d).slice(0, 10)}T12:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "never");
const mb = (b) => `${(b / 1048576).toFixed(1)} MB`;
const safeHttps = (u) => (/^https:\/\//i.test(u || "") ? esc(u) : "#");
const plural = (n, w) => `${n.toLocaleString()} ${w}${n === 1 ? "" : "s"}`;

async function readJsonDoc(id) {
  const d = await owner.readDoc("private", id);
  if (!d?.json) return null;
  try {
    return JSON.parse(d.json);
  } catch {
    return null;
  }
}
const writeJsonDoc = (id, data) => owner.writeDoc("private", id, { json: JSON.stringify(data) });
const saveState = () => writeJsonDoc("gmail_state", state.gstate);

function setMsg(id, text, isErr = false) {
  const el = $(id);
  if (!el) return;
  el.textContent = text;
  el.classList.toggle("error", isErr);
}

// Runs an action that needs the Gmail token, connecting first when needed, and shows errors in `msgId`.
async function withGmail(msgId, fn) {
  gm.setOnWait((s) => setMsg(msgId, `Gmail asked to slow down. Waiting ${s} seconds, then carrying on…`));
  try {
    if (!gm.connected()) await gm.connect();
    drawConnect();
    return await fn();
  } catch (err) {
    const e = gm.explain(err);
    setMsg(msgId, e.text + (e.setup === "api" || e.setup === "consent" ? " See the Setup tab." : ""), true);
    drawConnect();
  }
}

// ---------- GitHub workflow (daily receipt scan) ----------

async function startWorkflow(task) {
  const token = (await owner.readDoc("private", "github"))?.token;
  if (!token) throw new Error("No GitHub token saved yet. Connect GitHub on the admin page's Projects tab first.");
  const res = await fetch(`https://api.github.com/repos/${REPO}/actions/workflows/${WORKFLOW}/dispatches`, {
    method: "POST",
    headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28", "Content-Type": "application/json" },
    body: JSON.stringify({ ref: "main", inputs: { task } }),
  });
  if (res.status === 403 || res.status === 404) throw new Error("Your GitHub token can't start workflows. Give it Actions: Read and write for this repository.");
  if (!res.ok) throw new Error(`GitHub said ${res.status}.`);
}

async function runAndWait(task, progress) {
  let started = Date.now();
  // A scan already running (saved progress, under the job's 30-minute limit): follow it instead of restarting it.
  const cur = await readJsonDoc("gmail_status");
  if (task !== "link" && cur?.state === "running" && Date.now() - new Date(cur.startedAt).getTime() < 25 * 60000) started = new Date(cur.startedAt).getTime();
  else await startWorkflow(task);
  progress("Waiting for GitHub to start…");
  for (let i = 0; i < 240; i++) {
    await new Promise((r) => setTimeout(r, 4000));
    const st = await readJsonDoc("gmail_status");
    const begun = st && new Date(st.startedAt).getTime() > started - 30000;
    if (begun && st.state !== "running") return st;
    // Linking is done once the key is saved; reading carries on in the background.
    if (begun && task === "link" && st.linked) return { ...st, state: "ok", background: true };
    if (begun)
      progress(
        st.progress
          ? `Reading receipt emails: ${st.progress.done.toLocaleString()} of ${st.progress.of.toLocaleString()} this run, ${st.progress.count.toLocaleString()} receipts saved so far. Progress is saved as it goes, so you can leave this page.`
          : "Filing receipts and finding emails to read…",
      );
  }
  return { state: "ok", background: true };
}

// ---------- connect bar ----------

function drawConnect() {
  const bar = $("connectBar");
  bar.innerHTML = gm.connected()
    ? `<span><span class="gm-dot ok"></span>Gmail connected in this tab for about an hour.</span><button class="btn btn-sm" id="gmDisconnect" type="button">Disconnect</button>`
    : `<span><span class="gm-dot"></span>Unsubscribing and cleanup need Gmail access in this tab. Nothing is saved; it lasts an hour.</span><button class="btn btn-sm btn-primary" id="gmConnect" type="button">Connect Gmail</button>`;
  bar.querySelector("#gmConnect")?.addEventListener("click", () => withGmail("gm-connect-msg", async () => {}));
  bar.querySelector("#gmDisconnect")?.addEventListener("click", () => {
    gm.disconnect();
    drawConnect();
  });
  bar.insertAdjacentHTML("beforeend", `<p class="error" id="gm-connect-msg" role="alert"></p>`);
}

// ---------- Unsubscribe ----------

const KINDS = { promo: "Promotions", notif: "Notifications", both: "Both" };
const HOW = { "one-click": "one-click", email: "sends an email", link: "opens their page" };

function visibleSenders(kind = state.kind) {
  const keep = new Set(state.gstate.keep);
  return (state.senders?.senders || []).filter((s) => {
    if (kind !== "both" && s.kind !== kind) return false;
    if (keep.has(s.email) && !state.showKept) return false;
    const done = state.gstate.done[s.email];
    // Already unsubscribed: hide, unless they kept emailing more than 3 days later.
    if (done && s.last < new Date(done.at).getTime() + 3 * 864e5) return false;
    return true;
  });
}

function drawUnsub() {
  const root = $("unsubscribe");
  const sc = state.senders;
  const rows = visibleSenders();
  const keep = new Set(state.gstate.keep);
  const doneCount = Object.keys(state.gstate.done).length;
  root.innerHTML = `
    <div class="panel">
      <h2 class="gm-h">Find mailing lists</h2>
      <p class="muted gm-sub">Reads only the sender, subject, date and unsubscribe link of recent emails, in this browser. ${doneCount ? `You've unsubscribed from ${plural(doneCount, "sender")} so far.` : ""}</p>
      <div class="gm-controls">
        <label>Look back <select id="unDays"><option value="30">30 days</option><option value="90" selected>90 days</option><option value="180">6 months</option><option value="365">1 year</option></select></label>
        <button class="btn btn-primary" id="unScan" type="button">${sc ? "Scan again" : "Find mailing lists"}</button>
      </div>
      <p id="unMsg" class="muted" role="status"></p>
    </div>
    ${
      sc
        ? `<div class="panel">
      <div class="gm-top">
        <div class="gm-seg" role="radiogroup" aria-label="Which kind">${Object.entries(KINDS)
          .map(([k, v]) => `<button type="button" role="radio" aria-checked="${state.kind === k}" data-kind="${k}">${v} <small>${visibleSenders(k).length}</small></button>`)
          .join("")}</div>
        <label class="gm-check"><input type="checkbox" id="unShowKept"${state.showKept ? " checked" : ""}> Show senders I kept</label>
      </div>
      <p class="muted gm-sub">${state.kind === "promo" ? "Sales, newsletters and deals (Gmail's Promotions tab)." : state.kind === "notif" ? "Account updates, social and forum mail (Gmail's Updates, Social and Forums tabs). Careful: this includes bank and security alerts you may want." : "Every sender with an unsubscribe link."} ${plural(sc.scanned, "email")} scanned.</p>
      ${
        rows.length
          ? `<div class="gm-scroll"><table class="gm-tbl"><thead><tr><th><input type="checkbox" id="unAll" aria-label="Select all"${rows.every((s) => state.picked.has(s.email)) ? " checked" : ""}></th><th>Sender</th><th class="gm-n">Emails</th><th>How</th><th></th></tr></thead><tbody>${rows
              .map(
                (s) => `<tr data-email="${esc(s.email)}"${keep.has(s.email) ? ' class="muted"' : ""}>
              <td><input type="checkbox" class="unPick"${state.picked.has(s.email) ? " checked" : ""} aria-label="Unsubscribe from ${esc(s.name)}"></td>
              <td><b>${esc(s.name)}</b>${state.gstate.done[s.email] ? ' <span class="gm-pill warn">still sending</span>' : ""}<small class="muted gm-cellsub">${esc(s.email)} · ${esc(s.subject.slice(0, 80))}</small></td>
              <td class="gm-n">${s.count}<small class="muted gm-cellsub">${s.inbox} in inbox · last ${esc(fmtDay(s.last))}</small></td>
              <td>${
                s.how === "link"
                  ? `<a class="gm-pill unOpen" href="${safeHttps(s.unsub.https)}" target="_blank" rel="noopener noreferrer" title="Their unsubscribe page; opening it marks this sender done">opens their page ↗</a>`
                  : `<span class="gm-pill">${HOW[s.how]}</span>`
              }${s.failed ? ' <span class="gm-pill warn">didn\'t work</span>' : ""}</td>
              <td class="gm-acts"><button class="btn btn-sm unKeep" type="button">${keep.has(s.email) ? "Unkeep" : "Keep"}</button><button class="btn btn-sm unArch" type="button" title="Archive every email from them that's in your inbox">${s.archived ? "Archived" : s.inbox ? `Archive ${s.inbox}` : "Archive"}</button><button class="btn btn-sm unTrash" type="button" title="Move every email from them to Trash (not receipts, starred or important)">${s.trashed ? "Trashed" : "Trash"}</button></td>
            </tr>`,
              )
              .join("")}</tbody></table></div>
      <div class="gm-controls gm-mt">
        <label class="gm-check"><input type="checkbox" id="unArchive" checked> Also archive their emails in my inbox</label>
        <button class="btn btn-primary" id="unGo" type="button"${state.picked.size ? "" : " disabled"}>Unsubscribe from ${plural([...state.picked].filter((e) => rows.some((s) => s.email === e)).length, "sender")}</button>
      </div>
      <div class="btn-row gm-mt">
        <button class="btn" id="unArchSel" type="button"${state.picked.size ? "" : " disabled"}>Just archive selected</button>
        <button class="btn" id="unTrashSel" type="button"${state.picked.size ? "" : " disabled"}>Just trash selected</button>
      </div>
      <p id="unGoMsg" role="status"></p>
      <div id="unLinks"></div>`
          : `<p class="gm-ok">Nothing to unsubscribe from here.</p>`
      }
    </div>`
        : ""
    }`;

  $("unScan").onclick = () =>
    withGmail("unMsg", async () => {
      $("unScan").disabled = true;
      try {
        state.senders = await scanSenders(+$("unDays").value, (t) => setMsg("unMsg", t));
        state.picked = new Set(state.senders.senders.filter((s) => s.kind === "promo" && !state.gstate.keep.includes(s.email)).map((s) => s.email));
        drawUnsub();
      } finally {
        if ($("unScan")) $("unScan").disabled = false;
      }
    });
  if (!sc) return;
  root.querySelectorAll("[data-kind]").forEach((b) =>
    b.addEventListener("click", () => {
      state.kind = b.dataset.kind;
      // Switching kinds selects every sender of that kind you haven't kept.
      const keepSet = new Set(state.gstate.keep);
      state.picked = new Set(visibleSenders().filter((s) => !keepSet.has(s.email)).map((s) => s.email));
      drawUnsub();
    }),
  );
  $("unShowKept").onchange = (e) => {
    state.showKept = e.target.checked;
    drawUnsub();
  };
  const unAll = $("unAll");
  if (unAll)
    unAll.onchange = () => {
      for (const s of rows) unAll.checked ? state.picked.add(s.email) : state.picked.delete(s.email);
      drawUnsub();
    };
  root.querySelectorAll(".unPick").forEach((cb) =>
    cb.addEventListener("change", () => {
      const email = cb.closest("tr").dataset.email;
      cb.checked ? state.picked.add(email) : state.picked.delete(email);
      const n = [...state.picked].filter((e) => rows.some((s) => s.email === e)).length;
      $("unGo").disabled = $("unArchSel").disabled = $("unTrashSel").disabled = !n;
      $("unGo").textContent = `Unsubscribe from ${plural(n, "sender")}`;
    }),
  );
  root.querySelectorAll(".unKeep").forEach((b) =>
    b.addEventListener("click", async () => {
      const email = b.closest("tr").dataset.email;
      const keepList = new Set(state.gstate.keep);
      keepList.has(email) ? keepList.delete(email) : keepList.add(email);
      state.gstate.keep = [...keepList];
      state.picked.delete(email);
      await saveState().catch(() => {});
      drawUnsub();
    }),
  );
  const senderOf = (el) => sc.senders.find((x) => x.email === el.closest("tr").dataset.email);
  root.querySelectorAll(".unArch").forEach((b) =>
    b.addEventListener("click", () =>
      withGmail("unGoMsg", async () => {
        b.disabled = true;
        const n = await archiveFrom(senderOf(b));
        b.textContent = "Archived";
        setMsg("unGoMsg", `Archived ${plural(n, "email")}.`);
      }),
    ),
  );
  // Trash asks for a second click, since it covers every email from that sender.
  root.querySelectorAll(".unTrash").forEach((b) =>
    b.addEventListener("click", () => {
      if (b.dataset.armed !== "1") {
        b.dataset.armed = "1";
        b.textContent = "Trash all?";
        return;
      }
      withGmail("unGoMsg", async () => {
        b.disabled = true;
        const n = await trashFrom(senderOf(b));
        b.textContent = "Trashed";
        setMsg("unGoMsg", `Moved ${plural(n, "email")} to Trash.`);
      });
    }),
  );
  root.querySelectorAll(".unOpen").forEach((a) =>
    a.addEventListener("click", () => {
      state.gstate.done[senderOf(a).email] = { at: new Date().toISOString(), how: "link" };
      saveState().catch(() => {});
      a.closest("tr").classList.add("muted");
    }),
  );
  const bulk = (fn, verb) =>
    withGmail("unGoMsg", async () => {
      const picked = rows.filter((s) => state.picked.has(s.email));
      $("unArchSel").disabled = $("unTrashSel").disabled = true;
      let n = 0;
      for (const [i, s] of picked.entries()) {
        setMsg("unGoMsg", `${verb} ${i + 1} of ${picked.length}: ${s.name}…`);
        n += await fn(s);
      }
      drawUnsub();
      setMsg("unGoMsg", `${verb === "Archiving" ? "Archived" : "Moved to Trash:"} ${plural(n, "email")} from ${plural(picked.length, "sender")}.`);
    });
  if ($("unArchSel")) $("unArchSel").onclick = () => bulk(archiveFrom, "Archiving");
  if ($("unTrashSel"))
    $("unTrashSel").onclick = () => {
      const b = $("unTrashSel");
      if (b.dataset.armed !== "1") return void ((b.dataset.armed = "1"), (b.textContent = "Trash every email from them?"));
      bulk(trashFrom, "Trashing");
    };
  if ($("unGo")) $("unGo").onclick = () => withGmail("unGoMsg", () => runUnsub(rows));
}

// Every email from a sender: archive what's in the inbox (any age), or trash all but starred and important ones.
async function archiveFrom(s) {
  const ids = await gm.listIds(`from:${s.email} in:inbox`, 5000);
  if (ids.length) await gm.archive(ids);
  s.inbox = 0;
  s.archived = true;
  return ids.length;
}
async function trashFrom(s) {
  const ids = await gm.listIds(`from:${s.email} -in:trash -is:starred -is:important ${KEEP_RECEIPTS}`, 5000);
  if (ids.length) await gm.trash(ids);
  s.inbox = 0;
  s.trashed = true;
  return ids.length;
}

async function runUnsub(rows) {
  const picked = rows.filter((s) => state.picked.has(s.email));
  const alsoArchive = $("unArchive").checked;
  $("unGo").disabled = true;
  const manual = [];
  let ok = 0,
    failed = 0;
  for (const [i, s] of picked.entries()) {
    setMsg("unGoMsg", `Unsubscribing ${i + 1} of ${picked.length}: ${s.name}…`);
    try {
      const how = await unsubscribe(s);
      if (how === "open") manual.push(s);
      else {
        state.gstate.done[s.email] = { at: new Date().toISOString(), how };
        ok++;
      }
      if (alsoArchive) await archiveFrom(s);
      state.picked.delete(s.email);
      s.failed = false;
    } catch (err) {
      if (err?.status === 401 || err?.status === 403) throw err;
      s.failed = true;
      failed++;
    }
  }
  await saveState().catch(() => {});
  drawUnsub();
  setMsg("unGoMsg", `Unsubscribed from ${plural(ok, "sender")}.${failed ? ` ${failed} didn't work (marked below); you can still archive or trash their mail.` : ""}${manual.length ? ` ${manual.length} need one click on their own page:` : ""}`, failed > 0);
  if (manual.length) {
    $("unLinks").innerHTML = `<ul class="gm-list">${manual
      .map((s) => `<li><a class="btn btn-sm" href="${safeHttps(s.unsub.https)}" target="_blank" rel="noopener noreferrer" data-email="${esc(s.email)}">Open</a> ${esc(s.name)} <small class="muted">${esc(s.email)}</small></li>`)
      .join("")}</ul><p class="muted gm-sub">Opening a link marks that sender as done.</p>`;
    $("unLinks").querySelectorAll("a[data-email]").forEach((a) =>
      a.addEventListener("click", () => {
        state.gstate.done[a.dataset.email] = { at: new Date().toISOString(), how: "link" };
        saveState().catch(() => {});
        a.closest("li").classList.add("muted");
      }),
    );
  }
}

// ---------- Receipts ----------

function drawReceipts() {
  const root = $("receipts");
  const st = state.status;
  const list = state.receipts?.receipts || [];
  const years = [...new Set([...(state.receipts?.years || []), ...list.map((r) => r.d.slice(0, 4))])].sort().reverse();
  if (!state.rcYear || !years.includes(state.rcYear)) state.rcYear = years[0];
  const linked = st && st.state === "ok" && !st.skipped;
  const ready = !!state.config.clientId;
  root.innerHTML = `
    <div class="panel">
      <h2 class="gm-h">Daily receipt scan</h2>
      <p class="muted gm-sub">Every morning a GitHub job files new purchase emails into a Gmail label called <b>Receipts</b> (out of the inbox, like a folder) and saves just the merchant (the real one behind PayPal, Apple or Square), date, total, item names, the subject line and whether it reads like a subscription. It also reads renewal, trial-ending and price-change emails from the last 13 months (merchant, date, amount, term) for the finance tab's upcoming renewals. The <a href="admin/finance/#spending">finance tab</a> matches them to card charges by amount and date, shows each charge's items, and uses them for categories. Amazon order emails count as Amazon orders.</p>
      <ul class="gm-facts">
        <li><b>${linked ? '<span class="gm-dot ok"></span>Linked' : st?.state === "error" ? '<span class="gm-dot bad"></span>Problem' : '<span class="gm-dot"></span>Not linked'}</b>${st?.finishedAt ? ` · last run ${esc(new Date(st.finishedAt).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }))}` : ""}${st?.state === "error" ? ` · ${esc(st.message)}` : ""}</li>
        <li>${
          st?.fileError === "relink"
            ? `<span class="gm-pill warn">Press Link again</span> so the daily job can file receipts into the ${LABEL} label (the current link is read-only).`
            : state.receipts?.filedAt
              ? `Receipts label kept up to date, last ${esc(fmtIso(state.receipts.filedAt))}${st?.filed != null ? ` (${plural(st.filed, "email")} filed${st.untrashed ? `, ${st.untrashed} taken out of Trash` : ""})` : ""}.`
              : `Receipts haven't been filed into the ${LABEL} label yet. The first run looks back 5 years.`
        }</li>
        <li>${plural(state.receipts?.count ?? list.length, "receipt")} saved${state.receipts?.scannedAt ? `, last scan ${esc(fmtIso(state.receipts.scannedAt))}` : ""}.${state.receipts?.backlog ? ` ${plural(state.receipts.backlog, "older email")} still to read; each run (daily or Scan now) reads up to 4,000.` : ""}</li>
      </ul>
      <div class="btn-row gm-mt">
        <button class="btn${linked ? "" : " btn-primary"}" id="rcLink" type="button"${ready ? "" : " disabled"}>${linked ? "Link again" : "Link Gmail for the daily scan"}</button>
        <button class="btn" id="rcRun" type="button"${linked ? "" : " disabled"}>Scan now</button>
        <button class="btn" id="rcFile" type="button" title="Uses this tab's Gmail connection">File 5 years of receipts now</button>
      </div>
      ${ready ? "" : `<p class="muted gm-sub">Finish the <a href="admin/gmail/#settings">Setup</a> steps first.</p>`}
      <p id="rcMsg" role="status"></p>
    </div>
    ${
      years.length
        ? `<div class="panel"><div class="gm-top"><h2 class="gm-h">Receipts</h2><div class="gm-controls"><label>Year <select id="rcYear">${years
            .map((y) => `<option${y === state.rcYear ? " selected" : ""}>${esc(y)}</option>`)
            .join("")}</select></label><label><input id="rcQ" type="search" placeholder="Search merchant, item or amount" value="${esc(state.rcQuery || "")}"></label></div></div>
            <p class="muted gm-sub" id="rcSum"></p><div class="gm-scroll"><table class="gm-tbl"><thead><tr><th>Date</th><th>Merchant</th><th>Items</th><th>Total</th><th></th></tr></thead><tbody id="rcRows"></tbody></table></div><p class="muted gm-sub">Totals and items are read from the email text, so an odd layout can be missed or misread. Every receipt email, read or not, is in the ${LABEL} label in Gmail.</p></div>`
        : ""
    }`;

  $("rcLink").onclick = () => {
    const s = crypto.getRandomValues(new Uint32Array(4)).join("-");
    try {
      sessionStorage.setItem("gmail-oauth-state", s);
    } catch {}
    const u = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    Object.entries({
      client_id: state.config.clientId,
      redirect_uri: REDIRECT,
      response_type: "code",
      scope: DAILY_SCOPE,
      access_type: "offline",
      prompt: "consent",
      login_hint: state.user?.email || "",
      state: s,
    }).forEach(([k, v]) => u.searchParams.set(k, v));
    location.assign(u.toString());
  };
  $("rcRun").onclick = () => runReceipts("receipts");
  $("rcFile").onclick = () =>
    withGmail("rcMsg", async () => {
      $("rcFile").disabled = true;
      const r = await fileReceipts(gm.api, 1830, (t) => setMsg("rcMsg", t));
      const store = (await readJsonDoc("fin_receipts")) || { receipts: [] };
      store.filedAt = new Date().toISOString();
      await writeJsonDoc("fin_receipts", store);
      state.receipts = store;
      drawReceipts();
      setMsg("rcMsg", `Filed ${plural(r.filed, "email")} into the ${LABEL} label${r.untrashed ? ` and took ${r.untrashed} out of Trash` : ""}. Find them under ${LABEL} in Gmail's sidebar.`);
    });
  const yearSel = $("rcYear");
  if (yearSel)
    yearSel.onchange = async () => {
      state.rcYear = yearSel.value;
      await loadYear(state.rcYear);
      drawReceipts();
    };
  if ($("rcQ"))
    $("rcQ").oninput = (e) => {
      state.rcQuery = e.target.value;
      drawReceiptRows();
    };
  drawReceiptRows();
  if (state.rcYear && !state.rcYears[state.rcYear]) loadYear(state.rcYear).then(drawReceiptRows);
}

async function runReceipts(task) {
  setMsg("rcMsg", "Starting…");
  try {
    const st = await runAndWait(task, (t) => setMsg("rcMsg", t));
    state.status = st;
    state.receipts = await readJsonDoc("fin_receipts");
    state.rcYears = {};
    drawReceipts();
    if (st.background) setMsg("rcMsg", task === "link" ? "Gmail linked. Receipts are being read in the background; check back here in a few minutes." : "Still reading in the background. Progress is saved as it goes; check back in a few minutes.");
    else if (st.state === "ok") setMsg("rcMsg", task === "link" ? `Gmail linked. Saved ${plural(st.added || 0, "receipt")}.` : `Saved ${plural(st.added || 0, "new receipt")}.${st.backlog ? ` ${plural(st.backlog, "older email")} left; press Scan now again or let the daily run continue.` : ""}`);
    else setMsg("rcMsg", st.message || "The scan failed. See the Actions tab.", true);
  } catch (err) {
    setMsg("rcMsg", err.message || String(err), true);
  }
}

// One year's receipts (private/fin_receipts_YYYY, written by the daily job), cached for this visit.
async function loadYear(y) {
  if (!y || state.rcYears[y]) return;
  const doc = await readJsonDoc(`fin_receipts_${y}`).catch(() => null);
  state.rcYears[y] = doc?.receipts || (state.receipts?.receipts || []).filter((r) => r.d.startsWith(y));
}

function drawReceiptRows() {
  const body = $("rcRows");
  if (!body) return;
  const all = state.rcYears[state.rcYear] || (state.receipts?.receipts || []).filter((r) => r.d.startsWith(state.rcYear || ""));
  const q = (state.rcQuery || "").trim().toLowerCase();
  const rows = all.filter((r) => !q || `${r.m} ${r.dom} ${r.via || ""} ${r.s || ""} ${r.items.map((x) => x.t).join(" ")} ${r.total.toFixed(2)}`.toLowerCase().includes(q)).slice().reverse();
  $("rcSum").textContent = `${plural(rows.length, "receipt")}, ${money(rows.reduce((s, r) => s + r.total, 0))} in all.`;
  body.innerHTML = rows
    .slice(0, 500)
    .map(
      (r) =>
        `<tr><td class="nw">${esc(fmtIso(r.d))}</td><td>${esc(r.m)}${r.amz ? ' <span class="gm-pill">Amazon order</span>' : ""}${r.via ? ` <span class="gm-pill">via ${esc(r.via)}</span>` : ""}${r.sub ? ' <span class="gm-pill">subscription</span>' : ""}${r.s ? `<br><small class="muted">${esc(r.s)}</small>` : ""}</td><td><small>${esc(r.items.map((x) => x.t).slice(0, 4).join("; ")) || '<span class="muted">none found</span>'}${r.items.length > 4 ? ` +${r.items.length - 4}` : ""}</small></td><td>${money(r.total)}</td><td><a class="btn btn-sm" href="${esc(gm.openUrl(r.g))}" target="_blank" rel="noopener noreferrer">Open</a></td></tr>`,
    )
    .join("") + (rows.length > 500 ? `<tr><td colspan="5" class="muted">Showing 500 of ${rows.length}. Search to narrow it down.</td></tr>` : "");
}

// Back from Google's consent screen with ?code=…: hand the code to the workflow, which swaps it for the key.
async function finishLink() {
  const q = new URLSearchParams(location.search);
  if (!q.has("code") && !q.has("error")) return false;
  history.replaceState(null, "", `${location.pathname}#receipts`);
  let expected = null;
  try {
    expected = sessionStorage.getItem("gmail-oauth-state");
    sessionStorage.removeItem("gmail-oauth-state");
  } catch {}
  route();
  if (q.get("error")) return setMsg("rcMsg", `Google said: ${q.get("error")}.`, true), true;
  if (!expected || q.get("state") !== expected) return setMsg("rcMsg", "That sign-in didn't start here. Press Link again.", true), true;
  await owner.writeDoc("private", "gmail_link", { code: q.get("code"), redirect: REDIRECT });
  await runReceipts("link");
  return true;
}

// ---------- Cleanup ----------

const CATS = { promotions: "Promotions", social: "Social", updates: "Updates", forums: "Forums" };

function drawCleanup() {
  const root = $("cleanup");
  const c = state.clutter;
  const big = state.big;
  root.innerHTML = `
    <div class="panel">
      <h2 class="gm-h">Old clutter</h2>
      <p class="muted gm-sub">Archive or trash old emails by Gmail tab. Receipts, starred and important emails are never trashed. Trash keeps the rest for 30 days.</p>
      <div class="gm-controls">
        ${Object.entries(CATS).map(([k, v]) => `<label class="gm-check"><input type="checkbox" name="clCat" value="${k}"${k === "promotions" || k === "social" ? " checked" : ""}> ${v}</label>`).join("")}
      </div>
      <div class="gm-controls gm-mt">
        <label>Older than <select id="clAge"><option value="30">1 month</option><option value="90" selected>3 months</option><option value="180">6 months</option><option value="365">1 year</option><option value="730">2 years</option></select></label>
        <label>Then <select id="clAct"><option value="archive">archive (out of the inbox)</option><option value="trash">move to Trash (frees space)</option></select></label>
        <button class="btn" id="clFind" type="button">Count</button>
      </div>
      <p id="clMsg" role="status">${c ? `${plural(c.ids.length, "email")} match${c.ids.length >= 10000 ? " (first 10,000)" : ""}.` : ""}</p>
      ${c?.ids.length ? `<div class="btn-row"><button class="btn btn-primary" id="clGo" type="button">${c.act === "trash" ? "Move" : "Archive"} ${plural(c.ids.length, "email")}${c.act === "trash" ? " to Trash" : ""}</button></div>` : ""}
    </div>
    <div class="panel">
      <h2 class="gm-h">Big emails</h2>
      <p class="muted gm-sub">Emails with large attachments use the most of your 15 GB. Pick the ones to move to Trash.</p>
      <div class="gm-controls">
        <label>Bigger than <select id="bgSize"><option value="5M">5 MB</option><option value="10M" selected>10 MB</option><option value="25M">25 MB</option></select></label>
        <button class="btn" id="bgFind" type="button">Find</button>
      </div>
      <p id="bgMsg" role="status"></p>
      ${
        big
          ? big.length
            ? `<div class="gm-scroll"><table class="gm-tbl"><thead><tr><th></th><th>Email</th><th>Size</th><th></th></tr></thead><tbody>${big
                .map(
                  (m) =>
                    `<tr><td><input type="checkbox" class="bgPick" value="${esc(m.id)}" aria-label="Trash this email"></td><td><b>${esc(m.from)}</b><small class="muted gm-cellsub">${esc(m.subject.slice(0, 90))} · ${esc(fmtDay(m.at))}</small></td><td>${mb(m.size)}</td><td><a class="btn btn-sm" href="${esc(gm.openUrl(m.threadId))}" target="_blank" rel="noopener noreferrer">Open</a></td></tr>`,
                )
                .join("")}</tbody></table></div>
              <div class="btn-row gm-mt"><button class="btn btn-primary" id="bgGo" type="button" disabled>Move selected to Trash</button></div>`
            : `<p class="gm-ok">No emails that big.</p>`
          : ""
      }
    </div>`;

  $("clFind").onclick = () =>
    withGmail("clMsg", async () => {
      const cats = [...root.querySelectorAll('[name="clCat"]:checked')].map((x) => x.value);
      if (!cats.length) return setMsg("clMsg", "Pick at least one tab.", true);
      const act = $("clAct").value;
      const q = `(${cats.map((k) => `category:${k}`).join(" OR ")}) older_than:${$("clAge").value}d -is:starred -is:important ${act === "archive" ? "in:inbox" : `-in:trash ${KEEP_RECEIPTS}`}`;
      setMsg("clMsg", "Counting…");
      state.clutter = { act, ids: await gm.listIds(q, 10000, (n) => setMsg("clMsg", `Counting… ${n}`)) };
      drawCleanup();
    });
  if ($("clGo"))
    $("clGo").onclick = () =>
      withGmail("clMsg", async () => {
        $("clGo").disabled = true;
        setMsg("clMsg", "Working…");
        const { act, ids } = state.clutter;
        await (act === "trash" ? gm.trash(ids) : gm.archive(ids));
        state.clutter = null;
        drawCleanup();
        setMsg("clMsg", `${act === "trash" ? "Moved" : "Archived"} ${plural(ids.length, "email")}${act === "trash" ? " to Trash" : ""}.`);
      });

  $("bgFind").onclick = () =>
    withGmail("bgMsg", async () => {
      setMsg("bgMsg", "Searching…");
      const ids = await gm.listIds(`larger:${$("bgSize").value} -in:trash ${KEEP_RECEIPTS}`, 300);
      const metas = (await gm.pool(ids, 8, gm.metadata)).filter(Boolean);
      state.big = metas
        .map((m) => ({ id: m.id, threadId: m.threadId, size: m.size, at: m.at, subject: m.h.subject || "(no subject)", from: (m.h.from || "").replace(/<.*>/, "").replace(/"/g, "").trim() || m.h.from }))
        .sort((a, b) => b.size - a.size);
      drawCleanup();
      setMsg("bgMsg", state.big.length ? `${plural(state.big.length, "email")}, ${mb(state.big.reduce((s, m) => s + m.size, 0))} in all.` : "");
    });
  root.querySelectorAll(".bgPick").forEach((cb) =>
    cb.addEventListener("change", () => {
      const n = root.querySelectorAll(".bgPick:checked").length;
      $("bgGo").disabled = !n;
      $("bgGo").textContent = n ? `Move ${plural(n, "email")} to Trash` : "Move selected to Trash";
    }),
  );
  if ($("bgGo"))
    $("bgGo").onclick = () =>
      withGmail("bgMsg", async () => {
        const ids = [...root.querySelectorAll(".bgPick:checked")].map((x) => x.value);
        await gm.trash(ids);
        state.big = state.big.filter((m) => !ids.includes(m.id));
        drawCleanup();
        setMsg("bgMsg", `Moved ${plural(ids.length, "email")} to Trash.`);
      });
}

// ---------- Setup ----------

function drawSettings() {
  const root = $("settings");
  const pid = FIREBASE_CONFIG?.projectId || "";
  const gcp = (path) => `https://console.cloud.google.com/${path}?project=${encodeURIComponent(pid)}`;
  root.innerHTML = `
    <div class="panel">
      <h2 class="gm-h">1. Turn on the Gmail API (once)</h2>
      <p>Needed for everything on this page. Free.</p>
      <ol class="steps">
        <li>Open <a href="${esc(gcp("apis/library/gmail.googleapis.com"))}" target="_blank" rel="noopener">Gmail API in your Firebase project</a> and press <b>Enable</b>.</li>
        <li>When you first press Connect Gmail, Google warns that the app isn't verified. It's your own app: choose <b>Advanced → Go to ${esc(pid)}</b> and tick the Gmail box.</li>
      </ol>
    </div>
    <form class="panel stack-form" id="setForm">
      <h2 class="gm-h">2. Daily receipt scan (once)</h2>
      <ol class="steps">
        <li>Open <a href="${esc(gcp("auth/clients"))}" target="_blank" rel="noopener">Google Auth Platform → Clients</a> and pick <b>Web client (auto created by Google Service)</b>.</li>
        <li>Under <b>Authorized redirect URIs</b> add <code>${esc(REDIRECT)}</code> and save.</li>
        <li>Paste its <b>Client ID</b> below and save.</li>
        <li>Copy its <b>Client secret</b> into a new repository secret named <code>GMAIL_CLIENT_SECRET</code> on <a href="https://github.com/${REPO}/settings/secrets/actions/new" target="_blank" rel="noopener">GitHub</a>.</li>
        <li>On <a href="${esc(gcp("auth/audience"))}" target="_blank" rel="noopener">Audience</a>, if the status is <b>Testing</b>, press <b>Publish app</b>. In Testing, Google ends the daily scan's access every 7 days. Publishing doesn't make anything public; it only lets the link last.</li>
        <li>On the <a href="admin/gmail/#receipts">Receipts</a> tab press <b>Link Gmail for the daily scan</b>.</li>
      </ol>
      <label>OAuth client ID<input name="clientId" value="${esc(state.config.clientId || "")}" placeholder="…apps.googleusercontent.com" autocomplete="off" spellcheck="false"></label>
      <div class="btn-row"><button class="btn btn-primary" type="submit">Save</button></div>
      <p id="setMsg" role="status"></p>
    </form>
    <div class="panel">
      <h2 class="gm-h">What's kept</h2>
      <ul class="gm-list">
        <li>This tab's Gmail connection is never saved to your account; it ends after an hour or when you close the tab.</li>
        <li>The daily job's key (it can read and label mail, never delete) is in a Firestore spot no browser can read, only the GitHub job.</li>
        <li>Saved: senders you unsubscribed from or kept, and for receipts only merchant, date, total, item names and the subject line. No email bodies.</li>
        <li>To cut access entirely, remove the app at <a href="https://myaccount.google.com/connections" target="_blank" rel="noopener">Google account → Third-party connections</a>.</li>
      </ul>
    </div>`;
  $("setForm").onsubmit = async (e) => {
    e.preventDefault();
    const id = e.target.clientId.value.trim();
    if (id && !/^[\w.-]+\.apps\.googleusercontent\.com$/.test(id)) return setMsg("setMsg", "That doesn't look like a client ID (it ends in .apps.googleusercontent.com).", true);
    state.config = { ...state.config, clientId: id };
    try {
      await writeJsonDoc("gmail_config", state.config);
      setMsg("setMsg", "Saved.");
    } catch (err) {
      setMsg("setMsg", err.message || String(err), true);
    }
  };
}

// ---------- views & sign-in ----------

const VIEWS = ["gate", "unsubscribe", "receipts", "cleanup", "settings"];
function show(view) {
  for (const id of VIEWS) $(id).hidden = id !== view;
  $("tabs").hidden = view === "gate";
  $("connectBar").hidden = !["unsubscribe", "cleanup"].includes(view);
  for (const a of $("tabs").querySelectorAll("a")) a.dataset.view === view ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current");
}

function route() {
  if (!state.user) return;
  const v = location.hash.slice(1);
  const view = ["receipts", "cleanup", "settings"].includes(v) ? v : "unsubscribe";
  ({ unsubscribe: drawUnsub, receipts: drawReceipts, cleanup: drawCleanup, settings: drawSettings })[view]();
  drawConnect();
  show(view);
}

function gate(part) {
  for (const id of ["gate-loading", "gate-signin", "gate-denied"]) $(id).hidden = id !== part;
  show("gate");
}

async function onUser(user) {
  state.user = null;
  $("gate-error").textContent = "";
  if (!user) return gate("gate-signin");
  gate("gate-loading");
  try {
    const [gs, cfg, st, rc] = await Promise.all([readJsonDoc("gmail_state"), readJsonDoc("gmail_config"), readJsonDoc("gmail_status"), readJsonDoc("fin_receipts")]);
    state.gstate = { done: {}, keep: [], ...(gs || {}) };
    state.config = cfg || {};
    state.status = st;
    state.receipts = rc;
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
    // A token from earlier in this tab is reused until it expires.
    const saved = JSON.parse(sessionStorage.getItem("gmail-token") || "null");
    if (saved?.exp > Date.now() + 60000) await gm.connect();
  } catch {}
  if (!(await finishLink().catch((err) => (setMsg("rcMsg", err.message || String(err), true), true)))) route();
}

async function boot() {
  $("google-signin").addEventListener("click", () => owner.signInWithGoogle().catch((err) => ($("gate-error").textContent = err?.message || String(err))));
  $("gate-signout").addEventListener("click", () => owner.signOutGoogle());
  $("signout").addEventListener("click", () => {
    gm.disconnect();
    owner.signOutGoogle();
  });
  window.addEventListener("hashchange", route);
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
