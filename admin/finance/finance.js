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
import { renderSpending, renderAccounts, tipAttrs } from "./widgets.js";
import { renderNetWorth } from "./networth.js";
import { buildSnapshot, withDefaults } from "./model.js";
import { renderWeek, renderPlan, renderTaxes, appendInvestments, appendSubAudit } from "./plan.js";
import { renderSettings } from "./settings.js";
import { readJsonDoc, runAndWait, githubToken } from "./sync.js";
import { renderComp } from "./comp.js";
import { renderRefi } from "./refi.js";
import { renderCol } from "./col.js";
import { renderPerformance, forgetHoldings } from "./investments.js";
import { renderCash } from "./cash.js";

const $ = (id) => document.getElementById(id);
const PREFS = "finance-prefs";

// raw: pasted snapshot text (fallback); live: synced Plaid data; cfg: the owner's rules (private/finance_config).
const state = { user: null, snap: null, raw: "", budgets: null, live: null, cfg: null, status: null, hasToken: false };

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
  const houseAvg = persAvg + jointAvg;
  const you = settle(s.contributions?.you || [], owedMonthly);
  const partner = settle(s.contributions?.partner || [], owedMonthly);

  // What your joint transfers cost the personal ledger: what you owed (and catch-up on short months). Anything
  // above that is savings moved to joint, unless Settings says to count it.
  const extraBy = new Map(you.rows.map((r) => [r.m, r.extraM || 0]));
  const counted = (r) => (s.extraToJoint || !owedMonthly ? r.toJoint : Math.max(0, r.toJoint - (extraBy.get(r.m) || 0)));

  // Personal ledger: a shortfall must be made up; a surplus goes to emergency funds.
  let owed = 0,
    sur = 0;
  const personal = s.personal.map((r, i) => {
    const toJoint = counted(r);
    const net = r.pay + r.contract + r.other - r.spend - toJoint;
    const active = sinceIdx !== null && i >= sinceIdx;
    if (active) {
      if (net < 0) owed += -net;
      else {
        const c = Math.min(net, owed);
        owed -= c;
        sur += net - c;
      }
    }
    return { ...r, toJointAll: r.toJoint, toJoint, net, active, owedAfter: owed };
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
  const projTotal = cats.length ? sum(cats.map((c) => c.proj)) : houseAvg;

  // Household ledger: every dollar coming in (your pay and other income, the partner's money into joint, joint
  // income, contract checks) against every personal and joint expense. Your transfers to joint cancel out.
  // A shortfall must be made up; a surplus first pays it down and the rest is savings.
  let hOwed = 0,
    hSur = 0;
  const house = s.personal.map((r, i) => {
    const j = s.joint[i] || { partner: 0, other: 0, spend: 0 };
    const inc = r.pay + r.other + j.partner + j.other;
    const spend = r.spend + j.spend;
    const net = inc + r.contract - spend;
    const active = sinceIdx !== null && i >= sinceIdx;
    if (active) {
      if (net < 0) hOwed += -net;
      else {
        const c = Math.min(net, hOwed);
        hOwed -= c;
        hSur += net - c;
      }
    }
    return { m: r.m, pay: r.pay, partner: j.partner, other: r.other + j.other, contract: r.contract, spend, net, active, owedAfter: hOwed };
  });

  // Target: next month's household gap plus the catch-up. An expected surplus goes toward the catch-up first.
  // Contract pay is taxed, so the amount to bill is grossed up; checks already deposited this month come off it.
  const due = hOwed / spread;
  const nx = s.next;
  const inNext = nx.pay + (nx.partner ?? s.owed) + nx.other + (nx.jointOther || 0);
  const tax = Math.min(0.9, Math.max(0, +s.contractTax || 0));
  const got = nx.current ? +nx.contract || 0 : 0;
  const plan = (spend) => {
    const gap = spend - inNext;
    const keep = Math.max(0, gap + due); // contract income needed after tax
    const fromSurplus = Math.min(due, Math.max(0, -gap)); // catch-up that next month's pay surplus covers
    const bill = keep / (1 - tax); // what to bill for it, before tax
    return { gap, keep, fromSurplus, catchUp: due - fromSurplus, bill, tax: bill - keep, left: Math.max(0, bill - got) };
  };
  const m = plan(houseAvg),
    p = plan(projTotal);

  const jCash = sum(s.accounts.joint.map((a) => a.balance));
  const pCash = sum(s.accounts.personal.map((a) => a.balance));

  return {
    hrs, persAvg, jointAvg, houseAvg, house, hOwed, hSur, inNext, personal, joint, owed, sur, run, cats, projTotal, due, m, p, got, tax, jCash, pCash,
    persCost: persAvg + owedMonthly,
    you,
    partner,
  };
}

// ---------- rendering ----------

function render() {
  const s = state.snap;
  $("empty").hidden = !!s;
  $("content").hidden = !s;
  if (!s) return;

  if (!s.personal.length) {
    $("empty").hidden = false;
    $("content").hidden = true;
    $("empty").querySelector("p").textContent = "Your banks are linked, but there isn't a full month of history before the target month yet, or no account is marked personal. Check Settings → Accounts.";
    return;
  }

  const prefs = loadPrefs();
  const sinceSel = $("since");
  const sig = `${s.asOf}|${s.personal.length}|${s.carrySince}|${s.spread}`;
  if (!sinceSel.options.length || sinceSel.dataset.for !== sig) {
    sinceSel.replaceChildren(
      ...s.personal.map((r, i) => new Option(i === 0 ? `${r.m} (all data)` : r.m, String(i))),
      new Option("Don't carry over", "none"),
    );
    sinceSel.dataset.for = sig;
    const fromSnap = s.carrySince === "none" ? "none" : String(Math.max(0, s.personal.findIndex((r) => r.m === s.carrySince)));
    const def = s.live ? fromSnap : (prefs.since ?? fromSnap);
    sinceSel.value = [...sinceSel.options].some((o) => o.value === def) ? def : "0";
    $("spread").value = String(s.live ? s.spread || 1 : (prefs.spread ?? 1));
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

  drawUnusual(s);

  // Target: the projection (average without one-offs) leads; the plain average is the second column.
  const pct = Math.round(c.tax * 1000) / 10;
  const P = c.p,
    M = c.m;
  $("targetTitle").textContent = `Contract work target · ${s.next.label}`;
  $("targetAmt").textContent = money(P.left);
  $("targetSub").textContent =
    `${c.hrs(P.left)} hours at $${s.rate}/h${c.got ? ` still to bill (${money(c.got)} already deposited this month)` : ""}` +
    (P.gap < 0 ? ` · pay covers ${s.next.label.split(" ")[0]} with ${money(-P.gap)} to spare${c.due ? `, which goes to the catch-up first` : ""}` : "") +
    `${c.tax && P.tax ? ` · includes ${money(P.tax)} for tax` : ""}${P.catchUp > 0.005 ? ` · includes ${money(P.catchUp)} catch-up` : ""}` +
    ` · ${money(M.left)} (${c.hrs(M.left)} h) on the plain average`;
  const both = (f) => cell(f(P)) + cell(f(M));
  $("nextTbl").innerHTML =
    head(["", "Projection", "Average"]) +
    `<tr><td>Household expenses (personal + joint)</td>${cell(money(c.projTotal))}${cell(money(c.houseAvg))}</tr>` +
    `<tr><td>${esc(N.employer)} pay</td>${cell(money(-s.next.pay))}${cell(money(-s.next.pay))}</tr>` +
    `<tr><td>${esc(N.partner)}'s contribution</td>${cell(money(-(s.next.partner ?? s.owed)))}${cell(money(-(s.next.partner ?? s.owed)))}</tr>` +
    `<tr><td>Other income</td>${cell(money(-(s.next.other + (s.next.jointOther || 0))))}${cell(money(-(s.next.other + (s.next.jointOther || 0))))}</tr>` +
    `<tr class="tot"><td>Not covered (negative is a surplus)</td>${both((x) => money(x.gap))}</tr>` +
    (c.due ? `<tr><td>Catch-up</td>${cell(money(c.due))}${cell(money(c.due))}</tr>` : "") +
    (c.due && (P.fromSurplus || M.fromSurplus) ? `<tr><td>Catch-up covered by the pay surplus</td>${both((x) => money(-x.fromSurplus))}</tr>` : "") +
    `<tr><td>Contract income needed (after tax)</td>${both((x) => money(x.keep))}</tr>` +
    (c.tax ? `<tr><td>Plus tax on that income (${pct}%)</td>${both((x) => money(x.tax))}</tr>` : "") +
    (c.got ? `<tr><td>Already deposited</td>${cell(money(-c.got))}${cell(money(-c.got))}</tr>` : "") +
    `<tr class="tot"><td>${c.got ? "Still to bill (before tax)" : "Contract work to bill (before tax)"}</td>${both((x) => `${money(x.left)}<br><span class="muted">${c.hrs(x.left)} h</span>`)}</tr>`;
  $("nextNote").textContent = s.next.note || "";
  // Catch-up: what's due this month, less what next month's pay surplus covers (projection column).
  $("cAmt").textContent = money(P.catchUp);
  $("cHrs").textContent = P.catchUp > 0.005 ? `from contract work · ${c.hrs(P.catchUp / (1 - c.tax))} h at $${s.rate}/h before tax` : c.due ? "covered by your pay surplus" : "nothing to make up";
  $("catchTbl").innerHTML = rowsFor([
    ["Past household shortfall", money(c.hOwed)],
    ["Spread over", spread === 1 ? "1 month" : `${spread} months`],
    ["Due this month", money(c.due)],
    ...(P.fromSurplus ? [["Covered by the pay surplus", money(-P.fromSurplus)]] : []),
    ["From contract work", money(P.catchUp), "tot"],
    ["Left for later months", money(c.hOwed - c.due)],
  ]);

  // Last month
  const lp = c.personal.at(-1),
    lj = c.joint.at(-1);
  $("lastTitle").textContent = `${lp.m} result`;
  $("lastTiles").innerHTML = tiles([
    { value: signed(c.house.at(-1).net), cls: cls(c.house.at(-1).net), label: `Household, ${lp.m} (in minus out)` },
    { value: money(lp.contract), label: `Contract work, ${lp.m} · ${Math.round(lp.contract / s.rate)} h` },
    { value: money(c.house.at(-1).spend), label: `Household spending, ${lp.m}` },
    { value: signed(lj.net), cls: cls(lj.net), label: `Joint ledger, ${lj.m}` },
  ]);

  // Categories
  const cm = s.categories?.months || [];
  const cur = s.categories?.current || lp.m;
  $("catTitle").textContent = `Household spending by category · ${cur} vs ${cm[0] ?? ""}–${cm.at(-1) ?? ""}`;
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

  // Cash on hand
  renderCash($("cashPanel"), s.cash, {
    monthly: c.houseAvg,
    tip: tipAttrs,
    save: async (ids) => {
      await saveConfig({ ...state.cfg, cashAccounts: ids });
      render();
    },
  });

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
  $("hLedger").innerHTML =
    head(["Month", N.employer, N.partner, "Other", "Contract", "Spending", "Net", "Owed after"]) +
    c.house
      .map(
        (r) =>
          `<tr><td>${esc(r.m)}</td>${cell(money(r.pay))}${cell(money(r.partner))}${cell(money(r.other))}${cell(money(r.contract))}${cell(money(-r.spend))}${cell(signed(r.net), r.net < 0 ? "neg" : "pos")}${cell(r.active ? money(r.owedAfter) : "—")}</tr>`,
      )
      .join("");
  $("pLedger").innerHTML =
    head(["Month", N.employer, "Contract", "Other", "Spending", "To joint", "Net", "Owed after"]) +
    c.personal
      .map(
        (r) =>
          `<tr><td>${esc(r.m)}</td>${cell(money(r.pay))}${cell(money(r.contract))}${cell(money(r.other))}${cell(money(-r.spend))}${cell(money(-r.toJoint) + (r.toJointAll - r.toJoint > 0.005 ? `<br><span class="muted">+${money(r.toJointAll - r.toJoint)} extra, not counted</span>` : ""))}${cell(signed(r.net), r.net < 0 ? "neg" : "pos")}${cell(r.active ? money(r.owedAfter) : "—")}</tr>`,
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

// Synced data (if the finance sync has run) wins over a pasted snapshot.
async function loadData() {
  forgetHoldings();
  const [doc, cfg, index, status] = await Promise.all([
    owner.readDoc("private", "finance"),
    readJsonDoc("finance_config"),
    readJsonDoc("fin_index"),
    readJsonDoc("fin_status"),
  ]);
  state.raw = doc?.snapshot || "";
  state.cfg = cfg || {};
  state.status = status;
  state.live = null;
  if (index?.months?.length) {
    const [accounts, debts, balances, property, amazon, overrides, taxForms, receipts, notices, ...txs] = await Promise.all([
      readJsonDoc("fin_accounts"),
      readJsonDoc("fin_debts"),
      readJsonDoc("fin_balances"),
      readJsonDoc("fin_property"),
      readJsonDoc("fin_amazon"),
      readJsonDoc("fin_tx_overrides"),
      readJsonDoc("fin_taxforms"),
      readJsonDoc("fin_receipts"),
      readJsonDoc("fin_notices").catch(() => null),
      ...index.months.map((k) => readJsonDoc(`fin_tx_${k}`)),
    ]);
    // The main receipts doc may be trimmed to fit; each year's own doc has all of that year's receipts.
    // All years (up to six): yearly subscriptions are found in receipts older than the bank history.
    const years = (receipts?.years || []).slice(-6);
    if (years.length) {
      const perYear = await Promise.all(years.map((y) => readJsonDoc(`fin_receipts_${y}`).catch(() => null)));
      const all = new Map((receipts.receipts || []).map((r) => [r.g, r]));
      for (const doc of perYear) for (const r of doc?.receipts || []) all.set(r.g, r);
      receipts.receipts = [...all.values()].sort((a, b) => a.d.localeCompare(b.d));
    }
    state.live = {
      accounts: accounts || [],
      debts: debts || [],
      balances: balances || {},
      property: property || {},
      amazon: amazon || null,
      receipts: receipts || null,
      notices: notices || null,
      overrides: overrides || { tx: {} },
      taxForms: taxForms?.forms || [],
      months: Object.fromEntries(index.months.map((k, i) => [k, txs[i] || []])),
      syncedAt: index.syncedAt,
      status,
    };
  } else if (status && (await readJsonDoc("fin_accounts"))?.length) {
    state.live = { accounts: await readJsonDoc("fin_accounts"), debts: [], months: {}, syncedAt: status.finishedAt, status };
  }
  rebuild();
}

function rebuild() {
  state.snap = null;
  if (state.live) {
    try {
      state.snap = buildSnapshot(state.live, state.cfg);
    } catch (err) {
      console.error(err);
      $("importMsg").textContent = `Couldn't work out the numbers: ${err.message}`;
    }
  } else if (state.raw) {
    try {
      state.snap = parseSnapshot(state.raw);
    } catch (err) {
      $("importMsg").textContent = `The saved snapshot couldn't be read: ${err.message}`;
    }
  }
}

async function saveConfig(next) {
  await owner.writeDoc("private", "finance_config", { json: JSON.stringify(next) });
  state.cfg = next;
  rebuild();
}

// A per-charge category (null clears it). Kept in its own doc so the rules doc stays small.
async function saveOverride(id, code) {
  const o = { ...(state.live?.overrides || {}), tx: { ...(state.live?.overrides?.tx || {}) } };
  if (code) o.tx[id] = code;
  else delete o.tx[id];
  await owner.writeDoc("private", "fin_tx_overrides", { json: JSON.stringify(o) });
  state.live.overrides = o;
  rebuild();
}

// Unusual activity on the overview; "Looks fine" hides an item for good (kept with the per-charge fixes).
function drawUnusual(s) {
  const u = s.unusual;
  const el = $("unusual");
  if (!u) return void (el.innerHTML = "");
  const fine = (key) => (state.live ? `<button class="btn btn-sm" type="button" data-seen="${esc(key)}">Looks fine</button>` : "");
  const items = [
    ...u.charges.map(
      (c) => `<div class="fin-alert warn odd-row"><div><b>Unusual charge: ${esc(c.n)} ${money(c.amt)}</b> <span class="muted">${esc(fmtDay(c.d))} · ${esc(c.a)} · ${esc(c.cat)}</span><br>${esc(c.why)}.</div>${fine(c.key)}</div>`,
    ),
    ...u.swings.map(
      (w) => `<div class="fin-alert warn odd-row"><div><b>${esc(w.account)} moved ${signed(w.change)}</b> <span class="muted">${esc(fmtDay(w.d0))} to ${esc(fmtDay(w.d1))} · ${money(w.from)} → ${money(w.to)}</span><br>${esc(w.why)}</div>${fine(w.key)}</div>`,
    ),
  ];
  el.innerHTML =
    items.join("") +
    (u.dismissed && state.live ? `<p class="muted fin-sub">${u.dismissed} marked fine. <button class="link-btn" type="button" id="unseeAll">Show again</button></p>` : "");
  el.querySelectorAll("[data-seen]").forEach((b) => (b.onclick = () => ((b.disabled = true), saveSeen({ ...(state.live.overrides?.seen || {}), [b.dataset.seen]: 1 }))));
  const un = el.querySelector("#unseeAll");
  if (un) un.onclick = () => ((un.disabled = true), saveSeen({}));
}
const fmtDay = (d) => new Date(`${d}T12:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric" });

async function saveSeen(seen) {
  await saveOverrides({ seen });
  if (state.snap) render();
}

// Merge into private/fin_tx_overrides (per-charge fixes, dismissed alerts, charges marked "not for work").
async function saveOverrides(patch) {
  const o = { ...(state.live.overrides || {}), tx: { ...(state.live.overrides?.tx || {}) }, ...patch };
  await owner.writeDoc("private", "fin_tx_overrides", { json: JSON.stringify(o) });
  state.live.overrides = o;
  rebuild();
}

// Subscription corrections, kept with the per-charge fixes: a charge marked as repeating (subTx), a found
// subscription given another frequency or marked "not a subscription" (subs), and subscriptions added by hand.
function subActions(redraw) {
  const ov = () => state.live.overrides || {};
  return {
    markTx: async (id, freq) => {
      const subTx = { ...(ov().subTx || {}) };
      if (freq) subTx[id] = freq;
      else delete subTx[id];
      await saveOverrides({ subTx });
      redraw();
    },
    setSub: async (key, fix) => {
      // Type and frequency are set separately and kept together; "auto" clears one of them, null clears both.
      const subs = { ...(ov().subs || {}) };
      if (!fix) delete subs[key];
      else {
        const next = { ...(subs[key] || {}), ...fix };
        for (const [k, v] of Object.entries(next)) if (v === "auto" || v === null) delete next[k];
        if (fix.off === 0) delete next.off;
        if (Object.keys(next).length) subs[key] = next;
        else delete subs[key];
      }
      // A charge you marked yourself is simply unmarked.
      if (fix?.off && key.startsWith("tx:")) {
        const subTx = { ...(ov().subTx || {}) };
        delete subTx[key.slice(3)];
        delete subs[key];
        await saveOverrides({ subs, subTx });
      } else await saveOverrides({ subs });
      redraw();
    },
    // A bill that moved to a new servicer: the new servicer's charges (group key k) join the old bill's (key).
    // null undoes it. "Not it" on a suggestion is remembered so it isn't suggested again.
    moveBill: async (key, m) => {
      const moves = { ...(ov().moves || {}) };
      if (m) moves[key] = { k: m.k, fromName: m.fromName, toName: m.toName, on: m.on || new Date().toISOString().slice(0, 10) };
      else delete moves[key];
      await saveOverrides({ moves });
      redraw();
    },
    notMoved: async (key, k) => {
      await saveOverrides({ moveNo: { ...(ov().moveNo || {}), [`${key}|${k}`]: 1 } });
      redraw();
    },
    addManual: async (m) => {
      await saveOverrides({ manualSubs: [...(ov().manualSubs || []), { ...m, id: Math.random().toString(36).slice(2, 10) }] });
      redraw();
    },
    removeManual: async (id) => {
      await saveOverrides({ manualSubs: (ov().manualSubs || []).filter((m) => m.id !== id) });
      redraw();
    },
  };
}

async function saveAmazon(fresh) {
  // Add to what's saved: a re-uploaded order replaces its old copy.
  const byId = new Map((state.live?.amazon?.orders || []).map((o) => [o.id, o]));
  for (const o of fresh) byId.set(o.id, o);
  const orders = [...byId.values()].sort((a, b) => a.date.localeCompare(b.date));
  const doc = { orders, importedAt: new Date().toISOString() };
  const json = JSON.stringify(doc);
  if (json.length > 900000) throw new Error("That's more order history than fits; use a shorter date range.");
  await owner.writeDoc("private", "fin_amazon", { json });
  if (state.live) state.live.amazon = doc;
  rebuild();
}

async function saveSnapshot(text) {
  const s = parseSnapshot(text);
  const pretty = JSON.stringify(s, null, 2);
  if (state.raw) await owner.writeDoc("private", "finance_prev", { snapshot: state.raw });
  await owner.writeDoc("private", "finance", { snapshot: pretty });
  state.raw = pretty;
  rebuild();
}

// ---------- views & sign-in ----------

function show(view) {
  for (const id of ["gate", "dash", "spending", "accounts", "networth", "investments", "week", "plan", "taxes", "comp", "refi", "col", "update"]) $(id).hidden = id !== view;
  $("tabs").hidden = view === "gate";
  for (const a of $("tabs").querySelectorAll("a")) {
    if (a.dataset.view === view) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
}

function route() {
  if (!state.user) return;
  const view = { "#settings": "update", "#update": "update", "#spending": "spending", "#accounts": "accounts", "#networth": "networth", "#investments": "investments", "#week": "week", "#plan": "plan", "#taxes": "taxes", "#comp": "comp", "#refi": "refi", "#col": "col" }[location.hash] || "dash";
  if (view === "update") {
    $("importText").value = "";
    $("manual").open = !state.live && !state.raw;
    drawSettings();
    show("update");
  } else if (view === "comp") {
    // Works before any bank is linked: it has its own data (private/fin_comp, private/fin_market).
    show("comp");
    renderComp($("comp"), tipAttrs);
  } else if (view === "refi") {
    // Works before any bank is linked too; uses the linked mortgage, manual house loan and 1098s when there are any.
    show("refi");
    renderRefi($("refi"), refiCtx(), tipAttrs);
  } else if (view === "col") {
    // Uses the bank data when it's there; works from typed-in numbers without it.
    show("col");
    renderCol($("col"), refiCtx(), tipAttrs);
  } else if (view !== "dash") {
    show(view); // visible first, so charts can measure their width
    renderTab(view);
  } else {
    render();
    show("dash");
  }
  window.scrollTo(0, 0);
}

const refiCtx = () => ({ cfg: state.cfg, snap: state.snap, live: state.live });

function drawSettings() {
  renderSettings($("settingsRoot"), {
    cfg: state.cfg,
    accounts: state.live?.accounts || [],
    status: state.status,
    hasToken: state.hasToken,
    months: Object.keys(state.live?.months || {}).sort(),
    jointDeposits: state.snap?.jointDeposits || [],
    amazon: { ...(state.snap?.spending?.amazon || {}), importedAt: state.live?.amazon?.importedAt, range: state.live?.amazon?.orders?.length ? [state.live.amazon.orders[0].date, state.live.amazon.orders.at(-1).date] : null, receiptsAt: state.live?.receipts?.scannedAt },
    saveAmazon: async (orders) => {
      await saveAmazon(orders);
      drawSettings();
    },
    manualAccounts: state.snap?.manualAccounts || [],
    save: async (next) => {
      await saveConfig(next);
      drawSettings();
    },
    dispatch: async (task, progress) => {
      const st = await runAndWait(task, progress);
      await loadData();
      drawSettings();
      $("syncMsg").textContent = st.state === "ok" ? "Synced." : st.state === "partial" ? "Synced, but some banks failed (see above)." : `The sync failed: ${st.message || "see the Actions tab"}.`;
    },
  });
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
  // Saves from the Plan and Taxes tabs (only with live data), then redraws.
  const tabActions = state.live
    ? {
        saveCfg: async (patch) => {
          await saveConfig({ ...state.cfg, ...patch });
          draw();
        },
        toggleBiz: async (id, off) => {
          const notBiz = { ...(state.live.overrides?.notBiz || {}) };
          if (off) notBiz[id] = 1;
          else delete notBiz[id];
          await saveOverrides({ notBiz });
          draw();
        },
        // Tax forms: only type, year, payer name and dollar boxes (taxes.js builds each record).
        get taxForms() {
          return state.live.taxForms || [];
        },
        saveTaxForms: async (forms) => {
          await owner.writeDoc("private", "fin_taxforms", { json: JSON.stringify({ forms }) });
          state.live.taxForms = forms;
        },
        redraw: () => draw(),
        keep: async (key) => {
          await saveOverrides({ seen: { ...(state.live.overrides?.seen || {}), [`sub:${key}`]: 1 } });
          draw();
        },
        ...subActions(() => draw()),
      }
    : {};
  const draw = () => {
    const root = $(view);
    if (!state.snap) {
      root.innerHTML = `<div class="panel"><p>No numbers yet. Open <a href="admin/finance/#settings">Settings</a> to link your banks.</p></div>`;
      return;
    }
    if (view === "spending")
      renderSpending(
        root,
        state.snap,
        state.budgets,
        prefs,
        setPrefs,
        async (b) => {
          await owner.writeDoc("private", "finance_budgets", b);
          state.budgets = b;
          draw();
        },
        state.live
          ? {
              customCats: [...new Set([...withDefaults(state.cfg).catRules, ...withDefaults(state.cfg).amazonRules].map((r) => r.cat))],
              setCategory: async (id, code, after) => {
                await saveOverride(id, code);
                draw();
                after?.();
              },
              ...subActions(() => draw()),
              addRule: async (cat, match) => {
                const cfg = withDefaults(state.cfg);
                await saveConfig({ ...state.cfg, catRules: [...cfg.catRules, { cat, match }] });
                draw();
              },
            }
          : {},
      ),
        appendSubAudit(root, state.snap, tabActions);
    else if (view === "networth") {
      renderNetWorth(root, state.snap, tipAttrs, prefs, setPrefs);
      root.insertAdjacentHTML("beforeend", `<p class="fin-note">Holdings, performance and the investment breakdown are on the <a href="admin/finance/#investments">Investments</a> tab.</p>`);
    } else if (view === "investments") {
      // Performance (its own docs, loaded on first visit) on top, then the asset-mix breakdown and projection.
      root.innerHTML = `<div id="invPerfRoot"></div>`;
      appendInvestments(root, state.snap, prefs, setPrefs, tipAttrs);
      renderPerformance(root.querySelector("#invPerfRoot"), { snap: state.snap, live: state.live }, prefs, setPrefs, tipAttrs).catch((err) => {
        console.error(err);
        root.querySelector("#invPerfRoot").innerHTML = `<div class="panel"><p class="neg">Couldn't load holdings: ${String(err.message).replace(/[<&]/g, "")}</p></div>`;
      });
    } else if (view === "week") renderWeek(root, state.snap, prefs, setPrefs, tipAttrs);
    else if (view === "plan") renderPlan(root, state.snap, withDefaults(state.cfg), prefs, setPrefs, tabActions, tipAttrs);
    else if (view === "taxes") renderTaxes(root, state.snap, withDefaults(state.cfg), prefs, setPrefs, tabActions, tipAttrs);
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
    await loadData();
    state.budgets = await owner.readDoc("private", "finance_budgets");
    state.hasToken = !!(await githubToken());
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
      if (state.user && !$("networth").hidden) renderTab("networth");
      if (state.user && !$("investments").hidden) renderTab("investments");
      if (state.user && !$("plan").hidden) renderTab("plan");
      if (state.user && !$("comp").hidden) renderComp($("comp"), tipAttrs);
      if (state.user && !$("refi").hidden) renderRefi($("refi"), refiCtx(), tipAttrs);
    }, 200);
  });

  for (const id of ["since", "spread"])
    $(id).addEventListener("change", async () => {
      if (state.live) {
        // Saved with the rest of the rules, so every device sees the same target.
        const v = $("since").value;
        const carrySince = v === "none" ? "none" : state.snap.personal[+v]?.key || "";
        await saveConfig({ ...state.cfg, carrySince, spread: +$("spread").value }).catch(() => {});
      } else savePrefs({ since: $("since").value, spread: +$("spread").value });
      render();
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
