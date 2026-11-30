// Private finance dashboard: the contract income target, cash, savings and the household ledgers.
// This public file holds no numbers. The owner's snapshot lives in Firestore at private/finance (a JSON string), which
// admin/firestore.rules lets only the owner's Google account read or write. "Update numbers" asks Claude (with the
// owner's linked accounts) for a new snapshot and saves it; the old one is kept at private/finance_prev.
//
// Snapshot format (version 1). Money is plain numbers; month labels (like "Jan") just need to match across lists.
// {
//   version: 1, asOf: "<date and time of the data>", rate: <hourly contract rate>, owed: <monthly joint contribution each>,
//   names: { you, partner, partnerShort, employer },
//   alerts: [{ title, text, level: "warn" | "info" }],
//   avgMonths: ["<month>", …], carrySince: "<month>",
//   personal: [{ m, pay, contract, other, spend, toJoint }],
//   joint: [{ m, you, partner, other, spend }],
//   next: { label, pay, other, toJoint, note },
//   categories: { months: [...], current, sub, rows: [{ n, m: [..per month], cur, oneOff? }], notes: [...] },
//   accounts: { joint: [{ name, balance }], personal: [{ name, balance }], note },
//   outlook: { label, expenses?, contributions? },
//   investments: { sub, groups: [{ name, accounts: [{ name, balance }] }], note },
//   contributions: { you: [{ m, paid, d? }], partner: [{ m, paid, d? }], upcoming: [{ m, you, youStatus, partnerStatus }] },
//   partnerOther: [{ m, in, out, d }],
//   payForecast: [{ value, label }],
//   sections: [{ title, note?, tiles?: [{ value, label }], table?: { head: [...], rows: [[...]] } }],
//   rules: ["…"]
// }

import * as owner from "../owner.js";
import { renderSpending, renderAccounts } from "./widgets.js";

const $ = (id) => document.getElementById(id);
const PREFS = "finance-prefs";

const state = { user: null, snap: null, raw: "", budgets: null };

// ---------- formatting ----------

const money = (n) =>
  (n < 0 ? "−" : "") + "$" + Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const signed = (n) => (n > 0 ? "+" : "") + money(n);
const sum = (a) => a.reduce((s, v) => s + v, 0);
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const cls = (n) => (n < 0 ? "neg" : n > 0 ? "pos" : "");
const cell = (v, c = "") => `<td${c ? ` class="${c}"` : ""}>${v}</td>`;
const head = (cols) => `<tr>${cols.map((c) => `<th>${esc(c)}</th>`).join("")}</tr>`;
const rowsFor = (pairs) =>
  pairs
    .map(([k, v, c]) => (v === null ? `<tr class="sec"><td colspan="2">${k}</td></tr>` : `<tr${c === "tot" ? ' class="tot"' : ""}><td>${k}</td><td${c && c !== "tot" ? ` class="${c}"` : ""}>${v}</td></tr>`))
    .join("");

function loadPrefs() {
  try {
    return JSON.parse(localStorage.getItem(PREFS)) || {};
  } catch {
    return {};
  }
}
function savePrefs(p) {
  try {
    localStorage.setItem(PREFS, JSON.stringify(p));
  } catch {}
}

// ---------- calculations ----------

// Each person owes `owed` every month. A payment first covers past shortage, then this month; the rest is extra.
function settle(rows, owed) {
  let short = 0,
    extra = 0;
  return {
    rows: rows.map((r) => {
      let p = r.paid;
      const c = Math.min(p, short);
      short -= c;
      p -= c;
      const cur = Math.min(p, owed);
      p -= cur;
      short += owed - cur;
      extra += p;
      return { ...r, short, extraM: p };
    }),
    get short() {
      return short;
    },
    get extra() {
      return extra;
    },
  };
}

function compute(s, sinceIdx, spread) {
  const rate = s.rate,
    owedMonthly = s.owed;
  const hrs = (n) => Math.ceil(Math.round(n * 100) / 100 / rate);
  const inAvg = (r) => s.avgMonths.includes(r.m);
  const avgOf = (rows, key) => {
    const r = rows.filter(inAvg);
    return r.length ? sum(r.map((x) => x[key])) / r.length : 0;
  };
  const persAvg = avgOf(s.personal, "spend");
  const jointAvg = avgOf(s.joint, "spend");

  // Personal ledger: a shortfall must be made up; a surplus goes to emergency funds.
  let owed = 0,
    sur = 0;
  const personal = s.personal.map((r, i) => {
    const net = r.pay + r.contract + r.other - r.spend - r.toJoint;
    const active = sinceIdx !== null && i >= sinceIdx;
    if (active) {
      if (net < 0) owed += -net;
      else {
        const c = Math.min(net, owed);
        owed -= c;
        sur += net - c;
      }
    }
    return { ...r, net, active, owedAfter: owed };
  });

  // Joint ledger: surplus and shortfall net as a running total.
  let run = 0;
  const joint = s.joint.map((r, i) => {
    const net = r.you + r.partner + r.other - r.spend;
    const active = sinceIdx !== null && i >= sinceIdx;
    if (active) run += net;
    return { ...r, net, active, run };
  });

  const cats = (s.categories?.rows || []).map((c) => {
    const n = c.m.length || 1;
    return { ...c, avg: sum(c.m) / n, proj: (sum(c.m) - (c.oneOff || 0)) / n };
  });
  const projTotal = sum(cats.map((c) => c.proj));

  const due = owed / spread;
  const nx = s.next;
  const mGap = persAvg + nx.toJoint - nx.pay - nx.other;
  const pGap = projTotal + nx.toJoint - nx.pay - nx.other;
  const mAmt = Math.max(0, mGap) + due;
  const pAmt = Math.max(0, pGap) + due;

  const jCash = sum(s.accounts.joint.map((a) => a.balance));
  const pCash = sum(s.accounts.personal.map((a) => a.balance));

  return {
    hrs, persAvg, jointAvg, personal, joint, owed, sur, run, cats, projTotal, due, mGap, pGap, mAmt, pAmt, jCash, pCash,
    persCost: persAvg + owedMonthly,
    you: settle(s.contributions?.you || [], owedMonthly),
    partner: settle(s.contributions?.partner || [], owedMonthly),
  };
}

// ---------- rendering ----------

function render() {
  const s = state.snap;
  $("empty").hidden = !!s;
  $("content").hidden = !s;
  if (!s) return;

  const prefs = loadPrefs();
  const sinceSel = $("since");
  if (!sinceSel.options.length || sinceSel.dataset.for !== s.asOf) {
    sinceSel.replaceChildren(
      ...s.personal.map((r, i) => new Option(i === 0 ? `${r.m} (all data)` : r.m, String(i))),
      new Option("Don't carry over", "none"),
    );
    sinceSel.dataset.for = s.asOf;
    const def = prefs.since ?? String(Math.max(0, s.personal.findIndex((r) => r.m === s.carrySince)));
    sinceSel.value = [...sinceSel.options].some((o) => o.value === def) ? def : "0";
    $("spread").value = String(prefs.spread ?? 1);
  }
  const sinceIdx = sinceSel.value === "none" ? null : +sinceSel.value;
  const spread = +$("spread").value || 1;
  const c = compute(s, sinceIdx, spread);
  const N = { you: "You", partner: "Partner", partnerShort: "Partner", employer: "Pay", ...s.names };
  const sinceTxt = sinceIdx === null ? "not carried" : `since ${s.personal[sinceIdx].m}`;

  // Header
  $("asOf").textContent = s.asOf;
  $("alerts").innerHTML = (s.alerts || [])
    .map((a) => `<div class="fin-alert ${a.level === "warn" ? "warn" : ""}"><b>${esc(a.title)}</b> ${esc(a.text)}</div>`)
    .join("");

  // Target
  $("targetTitle").textContent = `Contract work target · ${s.next.label}`;
  $("targetAmt").textContent = money(c.mAmt);
  $("targetSub").textContent = `${c.hrs(c.mAmt)} hours at $${s.rate}/h on the average · ${money(c.pAmt)} (${c.hrs(c.pAmt)} h) on the category projection · includes ${money(c.due)} catch-up`;
  $("nextTbl").innerHTML =
    head(["", "Average", "Projection"]) +
    `<tr><td>Personal expenses</td>${cell(money(c.persAvg))}${cell(money(c.projTotal))}</tr>` +
    `<tr><td>Your joint contribution</td>${cell(money(s.next.toJoint))}${cell(money(s.next.toJoint))}</tr>` +
    `<tr><td>${esc(N.employer)} pay</td>${cell(money(-s.next.pay))}${cell(money(-s.next.pay))}</tr>` +
    `<tr><td>Other income</td>${cell(money(-s.next.other))}${cell(money(-s.next.other))}</tr>` +
    `<tr class="tot"><td>Gap to cover</td>${cell(money(c.mGap))}${cell(money(c.pGap))}</tr>` +
    `<tr class="tot"><td>Contract work</td>${cell(`${money(c.mAmt)}<br><span class="muted">${c.hrs(c.mAmt)} h</span>`)}${cell(`${money(c.pAmt)}<br><span class="muted">${c.hrs(c.pAmt)} h</span>`)}</tr>`;
  $("nextNote").textContent = s.next.note || "";
  $("cAmt").textContent = money(c.due);
  $("cHrs").textContent = `${c.hrs(c.due)} h at $${s.rate}/h`;
  $("catchTbl").innerHTML = rowsFor([
    ["Past personal shortfall", money(c.owed)],
    ["Spread over", spread === 1 ? "1 month" : `${spread} months`],
    ["Due this month", money(c.due), "tot"],
    ["Left for later months", money(c.owed - c.due)],
  ]);

  // Last month
  const lp = c.personal.at(-1),
    lj = c.joint.at(-1);
  $("lastTitle").textContent = `${lp.m} result`;
  $("lastTiles").innerHTML = tiles([
    { value: signed(lp.net), cls: cls(lp.net), label: `Personal ledger, ${lp.m}` },
    { value: money(lp.contract), label: `Contract work, ${lp.m} · ${Math.round(lp.contract / s.rate)} h` },
    { value: money(lp.spend), label: `Personal spending, ${lp.m}` },
    { value: signed(lj.net), cls: cls(lj.net), label: `Joint ledger, ${lj.m}` },
  ]);

  // Categories
  const cm = s.categories?.months || [];
  const cur = s.categories?.current || lp.m;
  $("catTitle").textContent = `Personal spending by category · ${cur} vs ${cm[0] ?? ""}–${cm.at(-1) ?? ""}`;
  let t = head(["Category", ...cm, "Avg", cur, `${cur} vs avg`, "Next proj."]);
  c.cats.forEach((r) => {
    const d = r.cur - r.avg;
    t += `<tr><td>${esc(r.n)}</td>${r.m.map((v) => cell(money(v))).join("")}${cell(money(r.avg))}${cell(`<b>${money(r.cur)}</b>`)}${cell(signed(d), d > 0 ? "neg" : "pos")}${cell(money(r.proj))}</tr>`;
  });
  const tAvg = sum(c.cats.map((r) => r.avg)),
    tCur = sum(c.cats.map((r) => r.cur || 0));
  t += `<tr class="tot"><td>Total</td><td colspan="${cm.length}"></td>${cell(money(tAvg))}${cell(money(tCur))}${cell(signed(tCur - tAvg), tCur - tAvg > 0 ? "neg" : "pos")}${cell(money(c.projTotal))}</tr>`;
  $("catTbl").innerHTML = t;
  $("catNotes").innerHTML = [s.categories?.sub, ...(s.categories?.notes || [])].filter(Boolean).map((n) => `<li>${esc(n)}</li>`).join("");

  // Emergency funds
  const out = s.outlook || {};
  const oExp = out.expenses ?? c.jointAvg,
    oCon = out.contributions ?? s.owed * 2;
  $("jCash").textContent = money(c.jCash);
  $("jCashSub").textContent = `Cash in joint accounts · about ${(c.jCash / (c.jointAvg || 1)).toFixed(1)} months of joint expenses`;
  $("jFundTbl").innerHTML = rowsFor([
    ...s.accounts.joint.map((a) => [esc(a.name), money(a.balance), cls(Math.min(0, a.balance))]),
    [`Joint cash flow (${sinceTxt})`, null],
    ["Surplus", money(Math.max(0, c.run)), "pos"],
    ["Shortfall still owed", money(Math.max(0, -c.run)), c.run < 0 ? "neg" : ""],
    [`Extra contributions above ${money(s.owed)}/month`, null],
    [esc(N.you), money(c.you.extra)],
    [esc(N.partner), money(c.partner.extra)],
    [esc(out.label || "Next month outlook"), null],
    ["Expected joint expenses", money(oExp)],
    ["Expected contributions", money(oCon)],
    ["Difference", `<span class="${cls(oCon - oExp)}">${signed(oCon - oExp)}</span>`, "tot"],
  ]);
  $("pCash").textContent = money(c.pCash);
  $("pCashSub").textContent = `Available in your bank accounts · about ${(c.pCash / (c.persCost || 1)).toFixed(1)} months of personal costs`;
  $("pFundTbl").innerHTML = rowsFor([
    ...s.accounts.personal.map((a) => [esc(a.name), money(a.balance), cls(Math.min(0, a.balance))]),
    [`Personal cash flow (${sinceTxt})`, null],
    ["Surplus", money(c.sur), "pos"],
    ["Shortfall still owed", money(c.owed), c.owed > 0 ? "neg" : ""],
  ]);
  $("fundNote").textContent = s.accounts.note || "";

  // Investments
  const inv = s.investments || { groups: [] };
  const all = inv.groups.flatMap((g) => g.accounts);
  $("invTotal").textContent = money(sum(all.map((a) => a.balance)));
  $("invSub").textContent = inv.sub || "";
  $("invTbl").innerHTML = rowsFor(
    inv.groups.flatMap((g) => [[esc(g.name), null], ...g.accounts.map((a) => [esc(a.name), money(a.balance)])]),
  );
  $("invNote").textContent = inv.note || "";

  // Extra widget sections (for example from the Personal Finance tab)
  $("extra").innerHTML = (s.sections || [])
    .map(
      (sec) =>
        `<div class="panel"><h2 class="fin-h">${esc(sec.title)}</h2>${sec.tiles ? tiles(sec.tiles.map((x) => ({ value: esc(x.value), label: x.label }))) : ""}${
          sec.table
            ? `<div class="fin-scroll"><table>${head(sec.table.head || [])}${(sec.table.rows || [])
                .map((r) => `<tr>${r.map((v) => cell(esc(v))).join("")}</tr>`)
                .join("")}</table></div>`
            : ""
        }${sec.note ? `<p class="fin-note">${esc(sec.note)}</p>` : ""}</div>`,
    )
    .join("");

  // Ledgers
  $("pLedger").innerHTML =
    head(["Month", N.employer, "Contract", "Other", "Spending", "To joint", "Net", "Owed after"]) +
    c.personal
      .map(
        (r) =>
          `<tr><td>${esc(r.m)}</td>${cell(money(r.pay))}${cell(money(r.contract))}${cell(money(r.other))}${cell(money(-r.spend))}${cell(money(-r.toJoint))}${cell(signed(r.net), r.net < 0 ? "neg" : "pos")}${cell(r.active ? money(r.owedAfter) : "—")}</tr>`,
      )
      .join("");
  $("jLedger").innerHTML =
    head(["Month", N.you, `${N.partnerShort} (net)`, "Other", "Spending", "Net", "Running"]) +
    c.joint
      .map(
        (r) =>
          `<tr><td>${esc(r.m)}</td>${cell(money(r.you))}${cell(money(r.partner))}${cell(money(r.other))}${cell(money(-r.spend))}${cell(signed(r.net), r.net < 0 ? "neg" : "pos")}${cell(r.active ? signed(r.run) : "—")}</tr>`,
      )
      .join("");

  // Contributions
  $("contribTitle").textContent = `Household contributions · ${money(s.owed)}/month each`;
  const status = (x) =>
    x.short > 0 ? `<span class="neg">short ${money(x.short)}</span>` : x.extraM > 0 ? `+${money(x.extraM)} extra` : "paid";
  let ct = "";
  c.you.rows.forEach((y, i) => {
    const w = c.partner.rows[i] || { paid: 0, short: 0, extraM: 0 };
    ct += `<tr><td>${esc(y.m)}</td>${cell(money(y.paid))}${cell(status(y))}${cell(money(w.paid))}${cell(status(w))}<td class="l">${esc(w.d || "")}</td></tr>`;
  });
  (s.contributions?.upcoming || []).forEach((u) => {
    ct += `<tr><td>${esc(u.m)}</td>${cell(u.you ? money(u.you) : "—")}${cell(esc(u.youStatus || ""))}<td>—</td>${cell(esc(u.partnerStatus || ""), "amb")}<td class="l"></td></tr>`;
  });
  $("contribTbl").innerHTML = head(["Month", N.you, "Status", N.partnerShort, "Status", `${N.partnerShort} payments`]) + ct;
  $("contribStatus").textContent =
    c.you.short === 0 && c.partner.short === 0 ? `Both up to date through ${lp.m}` : "Shortage outstanding";

  const other = s.partnerOther || [];
  $("otherTitle").textContent = other.length ? `Other money between joint and ${N.partnerShort.toLowerCase()} account` : "";
  let oTot = 0;
  $("otherTbl").innerHTML = other.length
    ? head(["Month", `From ${N.partnerShort.toLowerCase()}`, "Back", "Net", "Details"]) +
      other
        .map((o) => {
          const n = o.in - o.out;
          oTot += n;
          return `<tr><td>${esc(o.m)}</td>${cell(money(o.in))}${cell(money(-o.out))}${cell(signed(n))}<td class="l">${esc(o.d || "")}</td></tr>`;
        })
        .join("") +
      `<tr class="tot"><td>Total</td><td></td><td></td>${cell(signed(oTot))}<td></td></tr>`
    : "";

  $("payTiles").innerHTML = tiles((s.payForecast || []).map((p) => ({ value: esc(p.value), label: p.label })));
  $("rules").innerHTML = (s.rules || []).map((r) => `<li>${esc(r)}</li>`).join("");
}

const tiles = (list) =>
  list.map((x) => `<div class="fin-tile"><b class="${x.cls || ""}">${x.value}</b><span>${esc(x.label)}</span></div>`).join("");

// ---------- snapshot load / save ----------

const REQUIRED = ["asOf", "rate", "owed", "avgMonths", "personal", "joint", "next", "accounts"];

function parseSnapshot(text) {
  // Accept a reply wrapped in a ```json fence.
  const m = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const s = JSON.parse((m ? m[1] : text).trim());
  const missing = REQUIRED.filter((k) => !(k in s));
  if (missing.length) throw new Error(`Missing ${missing.join(", ")}.`);
  if (!Array.isArray(s.personal) || !s.personal.length) throw new Error("personal needs at least one month.");
  if (!Array.isArray(s.accounts.joint) || !Array.isArray(s.accounts.personal))
    throw new Error("accounts needs joint and personal lists.");
  compute(s, 0, 1); // throws on bad shapes before anything is saved
  return s;
}

async function loadSnapshot() {
  const doc = await owner.readDoc("private", "finance");
  state.raw = doc?.snapshot || "";
  state.snap = null;
  if (state.raw) {
    try {
      state.snap = parseSnapshot(state.raw);
    } catch (err) {
      $("importMsg").textContent = `The saved snapshot couldn't be read: ${err.message}`;
    }
  }
}

async function saveSnapshot(text) {
  const s = parseSnapshot(text);
  const pretty = JSON.stringify(s, null, 2);
  if (state.raw) await owner.writeDoc("private", "finance_prev", { snapshot: state.raw });
  await owner.writeDoc("private", "finance", { snapshot: pretty });
  state.raw = pretty;
  state.snap = s;
}

function claudeRequest() {
  const rules = (state.snap?.rules || []).map((r) => `- ${r}`).join("\n");
  return [
    "Using my linked financial accounts, build an updated snapshot for my finance dashboard with data through today.",
    "Keep exactly the same JSON structure and field names as the current snapshot below. Update every balance, the ledgers (add the new month when one starts), the category table, contributions, alerts, the pay forecast and the 'next' month. Keep the rules unless I've told you they changed, and set asOf to the time of the data.",
    'Also fill these fields for the Spending and Accounts tabs (Plaid categories; spend = purchases + pending − refunds by purchase date, no transfers or card payments, loan payments count; income = only transactions tagged as income): spending: { months: [{ key: "YYYY-MM", spend, count, income }] for the last 12 months, categories: { "YYYY-MM": [{ cat, amount, count, subs: [{ n, amount }] }] }, merchants: { "YYYY-MM": [{ name, amount, count }] } (top 25), daily: { "YYYY-MM": [{ day, amount, cats: { "<cat>": amount } }] } (last 3 months) }, recurring: [{ name, amount, kind: "subscription" | "bill", freq, next: "YYYY-MM-DD" }], allAccounts: [{ name, institution, type: "checking" | "savings" | "credit" | "brokerage" | "retirement" | "loan", balance, balanceKind: "available" | "current" }], debts: [{ name, institution, balance, apr, minPayment, due }].',
    rules ? `Rules:\n${rules}` : "",
    "Reply with only the JSON in one ```json code block.",
    "Current snapshot:",
    "```json\n" + (state.raw || "{}") + "\n```",
  ]
    .filter(Boolean)
    .join("\n\n");
}

// ---------- views & sign-in ----------

function show(view) {
  for (const id of ["gate", "dash", "spending", "accounts", "update"]) $(id).hidden = id !== view;
  $("tabs").hidden = view === "gate";
  for (const a of $("tabs").querySelectorAll("a")) {
    if (a.dataset.view === view) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
}

function route() {
  if (!state.user) return;
  const view = { "#update": "update", "#spending": "spending", "#accounts": "accounts" }[location.hash] || "dash";
  if (view === "update") {
    $("importText").value = "";
    show("update");
  } else if (view !== "dash") {
    renderTab(view);
    show(view);
  } else {
    render();
    show("dash");
  }
  window.scrollTo(0, 0);
}

// Spending and Accounts tabs keep their own options (per browser) and re-render on change.
function renderTab(view) {
  const key = `finance-${view}`;
  let prefs = {};
  try {
    prefs = JSON.parse(localStorage.getItem(key)) || {};
  } catch {}
  const setPrefs = (p) => {
    try {
      localStorage.setItem(key, JSON.stringify({ ...prefs, ...p }));
    } catch {}
    prefs = { ...prefs, ...p };
    draw();
  };
  const draw = () => {
    const root = $(view);
    if (!state.snap) {
      root.innerHTML = `<div class="panel"><p>No numbers yet. Open <a href="admin/finance/#update">Update numbers</a> first.</p></div>`;
      return;
    }
    if (view === "spending")
      renderSpending(root, state.snap, state.budgets, prefs, setPrefs, async (b) => {
        await owner.writeDoc("private", "finance_budgets", b);
        state.budgets = b;
        draw();
      });
    else renderAccounts(root, state.snap, prefs, setPrefs);
  };
  draw();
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
    await loadSnapshot();
    state.budgets = await owner.readDoc("private", "finance_budgets");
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
  route();
}

async function copy(text, msg) {
  try {
    await navigator.clipboard.writeText(text);
    $("copyMsg").textContent = msg;
  } catch {
    $("importText").value = text;
    $("copyMsg").textContent = "Couldn't copy. The text is in the box below; copy it from there.";
  }
}

async function boot() {
  $("google-signin").addEventListener("click", () =>
    owner.signInWithGoogle().catch((err) => ($("gate-error").textContent = err?.message || String(err))),
  );
  $("gate-signout").addEventListener("click", () => owner.signOutGoogle());
  $("signout").addEventListener("click", () => owner.signOutGoogle());
  window.addEventListener("hashchange", route);
  let resizeTimer;
  let lastW = window.innerWidth;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (window.innerWidth === lastW) return;
      lastW = window.innerWidth;
      if (state.user && !$("spending").hidden) renderTab("spending");
    }, 200);
  });

  for (const id of ["since", "spread"])
    $(id).addEventListener("change", () => {
      savePrefs({ since: $("since").value, spread: +$("spread").value });
      render();
    });

  $("copyPrompt").addEventListener("click", async () => {
    await copy(claudeRequest(), "Request copied. Paste it into the Claude chat that just opened.");
    window.open("https://claude.ai/new", "_blank", "noopener");
  });
  $("copyJson").addEventListener("click", () => copy(state.raw || "{}", "Current snapshot copied."));
  $("restore").addEventListener("click", async () => {
    const prev = await owner.readDoc("private", "finance_prev");
    if (!prev?.snapshot) return ($("importMsg").textContent = "There's no previous snapshot to restore.");
    $("importText").value = prev.snapshot;
    $("importMsg").textContent = "Previous snapshot loaded into the box. Press Save to restore it.";
  });
  $("importForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const msg = $("importMsg");
    msg.className = "";
    msg.textContent = "Saving…";
    try {
      await saveSnapshot($("importText").value);
      msg.textContent = "Saved.";
      location.hash = "#dashboard";
    } catch (err) {
      msg.className = "error";
      msg.textContent = err instanceof SyntaxError ? `That isn't valid JSON: ${err.message}` : err.message || String(err);
    }
  });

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
