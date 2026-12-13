// Settings tab: sync status and buttons, the Contract Income Target rules, and which account is whose.
// Rules are saved to the owner-only doc private/finance_config; the dashboard recomputes from them at once.

import { DEFAULT_CONFIG, withDefaults, accountType, roleOf, ROLE_NAMES, BALANCE_KINDS } from "./model.js";
const money0 = (v) => "$" + Math.round(+v || 0).toLocaleString("en-US");
const money2 = (v) => (v < 0 ? "−$" : "$") + Math.abs(+v || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
import { MANUAL_KINDS, isDebtKind, AVG_MILES } from "./networth.js";
import { rulesToText, textToRules, parseAmazonOrders } from "./categorize.js";

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const when = (iso) => (iso ? new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "never");

// ctx: { cfg, accounts, status, syncedAt, hasToken, save(cfg), dispatch(task), months: [YYYY-MM] }
export function renderSettings(root, ctx) {
  const cfg = withDefaults(ctx.cfg);
  const st = ctx.status;
  const monthOpts = (val, blank) =>
    `<option value="">${esc(blank)}</option>` +
    [...ctx.months]
      .reverse()
      .map((k) => `<option value="${k}"${k === val ? " selected" : ""}>${new Date(+k.slice(0, 4), +k.slice(5) - 1, 1).toLocaleString("en-US", { month: "long", year: "numeric" })}</option>`)
      .join("");
  const stateText = !st
    ? "No sync has run yet."
    : st.state === "running"
      ? `Running since ${when(st.startedAt)}…`
      : `${st.state === "ok" ? "Last sync" : st.state === "partial" ? "Last sync (some banks failed)" : "Last sync failed"}: ${when(st.finishedAt)}${st.message ? ` · ${st.message}` : ""}`;

  root.innerHTML = `
  <div class="panel">
    <h2>Banks &amp; sync</h2>
    <p class="muted">${esc(stateText)}</p>
    ${
      st?.items?.length
        ? `<ul class="fin-banks">${st.items
            .map(
              (i) =>
                `<li><b>${esc(i.institution)}</b> <span class="${i.ok ? "pos" : "neg"}">${i.ok ? "✓ synced" : `✕ ${esc(i.errors?.join(", "))}`}</span>${
                  !i.ok && i.itemId && i.itemId !== "coinbase" ? ` <a class="btn btn-sm" href="admin/finance/link.html?mode=update&amp;item=${encodeURIComponent(i.itemId)}">Reconnect</a>` : ""
                }</li>`,
            )
            .join("")}</ul>`
        : ""
    }
    <div class="btn-row">
      <button class="btn btn-primary" type="button" id="syncNow"${ctx.hasToken ? "" : " disabled"}>Sync now</button>
      <a class="btn" href="admin/finance/link.html">Link a bank</a>
      <a class="btn" href="admin/finance/link.html?mode=investments">Link an investment or crypto account</a>
    </div>
    <p class="muted fin-sub" id="syncMsg" role="status">${
      ctx.hasToken ? "Syncs run every morning on their own. A sync takes about a minute." : 'Sync now needs your GitHub token from the <a href="admin/#projects">admin page</a>, with Actions: Read and write.'
    }</p>
  </div>

  <form class="panel stack-form" id="rulesForm">
    <h2>Contract income rules</h2>
    <div class="set-grid">
      <label>Contract rate ($/hour)<input name="rate" type="number" min="1" step="0.01" value="${esc(cfg.rate)}" required></label>
      <label>Joint contribution each ($/month)<input name="owed" type="number" min="0" step="0.01" value="${esc(cfg.owed)}"></label>
      <label>Your name<input name="names.you" value="${esc(cfg.names.you)}"></label>
      <label>Partner's name<input name="names.partner" value="${esc(cfg.names.partner)}"></label>
      <label>Partner, short ("Her", "His")<input name="names.partnerShort" value="${esc(cfg.names.partnerShort)}"></label>
      <label>Employer name<input name="names.employer" value="${esc(cfg.names.employer)}"></label>
    </div>
    <fieldset><legend>Income</legend><div class="set-grid">
      <label>Paycheck deposits contain<small class="muted">Comma-separated. Blank: anything Plaid tags as wages.</small><input name="employerMatch" value="${esc(cfg.employerMatch)}"></label>
      <label>Paid<select name="payFrequency">${["weekly", "biweekly"].map((f) => `<option${f === cfg.payFrequency ? " selected" : ""}>${f}</option>`).join("")}</select></label>
      <label>Expected paycheck ($)<small class="muted">Blank: the latest one.</small><input name="payAmount" type="number" min="0" step="0.01" value="${esc(cfg.payAmount ?? "")}"></label>
      <label>Contract check deposits contain<input name="contractMatch" value="${esc(cfg.contractMatch)}"></label>
      <label class="check"><input name="contractMultiple" type="checkbox"${cfg.contractMultiple ? " checked" : ""}> Contract checks are whole hours at the rate</label>
      <label>Ignore other income under ($)<input name="minOther" type="number" min="0" step="0.01" value="${esc(cfg.minOther)}"></label>
    </div></fieldset>
    <fieldset><legend>Joint contributions</legend><div class="set-grid">
      <label>Counts toward next month from day<input name="cutoffDay" type="number" min="1" max="31" value="${esc(cfg.cutoffDay)}"></label>
      <label>Partner's contribution amounts ($)<small class="muted">Comma-separated. Other transfers from them are listed as other money.</small><input name="partnerAmounts" value="${esc(cfg.partnerAmounts.join(", "))}"></label>
      <label>Transfers with partner's account contain<small class="muted">Only needed if their account isn't linked.</small><input name="partnerMatch" value="${esc(cfg.partnerMatch)}"></label>
      <label>Your transfers to joint contain<small class="muted">Only needed if joint isn't linked.</small><input name="jointMatch" value="${esc(cfg.jointMatch)}"></label>
    </div></fieldset>
    <fieldset><legend>Target &amp; averages</legend><div class="set-grid">
      <label>Target switches to next month from day<input name="planNextFromDay" type="number" min="1" max="31" value="${esc(cfg.planNextFromDay)}"></label>
      <label>Ledger starts<select name="ledgerStart">${monthOpts(cfg.ledgerStart, "First month with data")}</select></label>
      <label>Carry shortfalls since<select name="carrySince"><option value="none"${cfg.carrySince === "none" ? " selected" : ""}>Don't carry over</option>${monthOpts(cfg.carrySince === "none" ? "" : cfg.carrySince, "Ledger start").replace('<option value="">', '<option value=""' + (cfg.carrySince ? "" : " selected") + ">")}</select></label>
      <label>Make up a shortfall over<select name="spread">${[1, 3, 6].map((n) => `<option value="${n}"${+cfg.spread === n ? " selected" : ""}>${n === 1 ? "1 month" : `${n} months`}</option>`).join("")}</select></label>
      <label>Average expenses from<select name="avgFrom">${monthOpts(cfg.avgFrom, "Last 4 complete months")}</select></label>
      <label>through<select name="avgTo">${monthOpts(cfg.avgTo, "Last 4 complete months")}</select></label>
      <label class="check"><input name="contractTax" type="checkbox"${cfg.contractTax !== false ? " checked" : ""}> Add tax on contract pay to the target<small class="muted">Self-employment tax plus your bracket from the Taxes tab, so the target is what to bill, not what you keep.</small></label>
      <label class="check"><input name="extraToJoint" type="checkbox"${cfg.extraToJoint ? " checked" : ""}> Count extra joint contributions as personal costs<small class="muted">Off: only what you owe joint (and catch-up on missed months) counts; anything above it is savings moved to joint.</small></label>
    </div>
    <label>One-off charges to leave out of the projection<small class="muted">One per line: month, then text from the charge. Example: 2026-10, Car dealer</small>
      <textarea name="oneOffs" rows="3" spellcheck="false">${esc(cfg.oneOffs.map((o) => `${o.month}, ${o.match}`).join("\n"))}</textarea></label>
    </fieldset>
    <fieldset><legend>Spending</legend><div class="set-grid">
      <label>Spending tab covers<select name="spendingScope">${[["household", "Personal + joint"], ["personal", "Personal only"], ["joint", "Joint only"], ["all", "Every linked account"]].map(([v, t]) => `<option value="${v}"${v === cfg.spendingScope ? " selected" : ""}>${t}</option>`).join("")}</select></label>
      <label>Plaid categories that aren't spending<small class="muted">Comma-separated codes (primary or detailed).</small><input name="notSpending" value="${esc(cfg.notSpending.join(", "))}"></label>
    </div></fieldset>
    <fieldset><legend>Unusual activity</legend><div class="set-grid">
      <label>Flag any charge of ($)<small class="muted">Unless you've paid about that much there twice before.</small><input name="alertLarge" type="number" min="0" step="50" value="${esc(cfg.alertLarge)}"></label>
      <label>Check charges from ($)<small class="muted">Against their category and merchant.</small><input name="alertMin" type="number" min="0" step="10" value="${esc(cfg.alertMin)}"></label>
      <label>Flag balance swings of ($)<small class="muted">Week to week, beyond what transactions and transfers explain.</small><input name="swingMin" type="number" min="0" step="100" value="${esc(cfg.swingMin)}"></label>
      <label>and at least (% of balance)<input name="swingPct" type="number" min="0" max="100" step="1" value="${esc(cfg.swingPct)}"></label>
    </div></fieldset>
    <div class="btn-row"><button class="btn btn-primary" type="submit">Save rules</button><button class="btn" type="button" id="resetRules">Reset to defaults</button></div>
    <p class="error" role="alert" id="rulesMsg"></p>
  </form>

  <form class="panel stack-form" id="rolesForm">
    <h2>Accounts</h2>
    <p class="muted fin-sub">Say whose each account is. Personal and joint accounts feed the ledgers; savings &amp; investments are tracked as balances only.</p>
    ${
      ctx.accounts.length
        ? `<div class="fin-scroll"><table class="set-roles"><tr><th>Account</th><th>Kind</th><th>Whose</th><th>Show as</th><th>Balance</th></tr>${ctx.accounts
            .map(
              (a) => `<tr><td>${esc(a.institution)} · ${esc(a.name)}${a.mask ? ` ••${esc(a.mask)}` : ""}</td><td class="muted">${esc(accountType(a))}</td>
          <td><select name="role:${esc(a.id)}">${["unassigned", ...Object.keys(ROLE_NAMES)].map((r) => `<option value="${r}"${roleOf(a, cfg) === r ? " selected" : ""}>${r === "unassigned" ? "Not set" : ROLE_NAMES[r]}</option>`).join("")}</select></td>
          <td><input name="label:${esc(a.id)}" value="${esc(cfg.roles[a.id]?.label || "")}" placeholder="${esc(a.name)}${a.mask ? ` ••${esc(a.mask)}` : ""}"></td>
          <td><select name="bal:${esc(a.id)}" aria-label="Balance to use">${Object.entries(BALANCE_KINDS)
            .filter(([k]) => k !== "holdings" || a.invValue != null)
            .map(([k, t]) => `<option value="${k}"${(cfg.roles[a.id]?.bal || "auto") === k ? " selected" : ""}>${t}${k === "available" && a.available != null ? ` (${money2(a.available)})` : k === "current" && a.current != null ? ` (${money2(a.current)})` : k === "holdings" ? ` (${money2(a.invValue)})` : ""}</option>`)
            .join("")}</select>
          <input name="val:${esc(a.id)}" type="number" step="0.01" aria-label="Your balance" placeholder="Your number" value="${esc(cfg.roles[a.id]?.value ?? "")}"${cfg.roles[a.id]?.bal === "own" ? "" : " hidden"}></td></tr>`,
            )
            .join("")}</table></div>
          <div class="btn-row"><button class="btn btn-primary" type="submit">Save accounts</button></div>`
        : `<p class="muted">Accounts appear here after you link a bank and the first sync finishes.</p>`
    }
    <p class="error" role="alert" id="rolesMsg"></p>
  </form>

  <form class="panel stack-form" id="manualForm">
    <h2>Manual accounts</h2>
    <p class="muted fin-sub">For accounts Plaid can't reach, like some student loans, a car or a house. For a loan, enter the balance on a date, and text from its payments (for example the servicer's name); payments after that date are found in your transactions and the balance, payments left and payoff date are worked out from them.</p>
    <div id="manualList" class="fin-grid"></div>
    <div class="btn-row"><button class="btn" type="button" id="addManual">Add account</button><button class="btn btn-primary" type="submit">Save manual accounts</button></div>
    <p class="error" role="alert" id="manualMsg"></p>
  </form>

  <form class="panel stack-form" id="catForm">
    <h2>Categories &amp; Amazon</h2>
    <p class="muted fin-sub">Rules run before Plaid's categories count. One per line: the category, a colon, then words from the charge, separated by commas.</p>
    <label>Category rules<small class="muted">Example: Subscriptions: prime video channels, netflix</small><textarea name="catRules" rows="4">${esc(rulesToText(cfg.catRules))}</textarea></label>
    <h3>Amazon</h3>
    <p class="muted fin-sub">Plaid only sees "Amazon" and a total. Upload your order history and each Amazon charge is matched to its shipment by amount and date, then split by the item rules below. Repeating items, like channel subscriptions or Subscribe &amp; Save, then show up under Subscriptions.</p>
    <label>Item rules<small class="muted">For Amazon items and email-receipt items. Example: Household: detergent, air filter</small><textarea name="amazonRules" rows="4">${esc(rulesToText(cfg.amazonRules))}</textarea></label>
    <label>Category for other Amazon items<small class="muted">Blank keeps Plaid's (usually General merchandise).</small><input name="amazonDefault" value="${esc(cfg.amazonDefault || "")}" placeholder="e.g. Personal"></label>
    <div class="btn-row"><button class="btn btn-primary" type="submit">Save rules</button></div>
    <p class="error" role="alert" id="catMsg"></p>
    <label>Order history files<small class="muted">On Amazon: Account → Request your data → Your Orders. When the email arrives, unzip it and pick <b>Retail.OrderHistory.1.csv</b> (and <b>Digital Items.csv</b> from Digital-Ordering for Prime Video channels and other digital orders). A list you made yourself also works if it has Order ID, Date, Description and Amount columns; a Category column there is used as is. Read in this browser; only order ids, dates, item names and amounts are saved, never addresses or card details.</small><input type="file" id="amazonFile" accept=".csv,text/csv" multiple></label>
    <p class="muted fin-sub" id="amazonStatus">${
      ctx.amazon?.orders
        ? `${ctx.amazon.orders.toLocaleString()} orders saved${ctx.amazon.range ? `, ${esc(ctx.amazon.range[0])} to ${esc(ctx.amazon.range[1])}` : ""}${ctx.amazon.importedAt ? ` (uploaded ${esc(ctx.amazon.importedAt.slice(0, 10))})` : ""}. Matched ${ctx.amazon.matched} of ${ctx.amazon.amazonCharges} Amazon charges.`
        : "No order history uploaded yet."
    }</p>
    <h3>Email receipts</h3>
    <p class="muted fin-sub">${
      ctx.amazon?.receiptsAt
        ? `Gmail receipts last scanned ${esc(String(ctx.amazon.receiptsAt).slice(0, 10))}. Matched ${ctx.amazon.receiptMatched || 0} charges to ${ctx.amazon.receipts || 0} receipts${ctx.amazon.receiptInferred ? ` (and named ${ctx.amazon.receiptInferred} more PayPal-style payments after a matching subscription receipt)` : ""}; their merchant, subject and items feed the rules above (item rules apply to receipt items too), a subscription receipt goes to your Subscriptions category if a rule uses one, and Amazon order emails fill in orders missing from your upload.`
        : "Link Gmail on the <a href=\"admin/gmail/#receipts\">Gmail page</a> and purchase emails are matched to charges every morning, showing which items each charge paid for."
    }</p>
    ${
      ctx.amazon?.unmatched?.length
        ? `<details><summary>Amazon charges with no matching order (${ctx.amazon.unmatched.length}${ctx.amazon.unmatched.length >= 50 ? "+" : ""})</summary><div class="fin-scroll"><table class="set-roles"><tr><th>Date</th><th>Amount</th><th>Charge</th></tr>${ctx.amazon.unmatched
            .slice(-50)
            .reverse()
            .map((u) => `<tr><td>${esc(u.d)}</td><td>${money2(u.amt)}</td><td>${esc(u.n)}</td></tr>`)
            .join("")}</table></div><p class="muted fin-sub">Usually charges newer than your file, gift card reloads, or orders split differently than shipped. Fix these on the Spending tab.</p></details>`
        : ""
    }
  </form>

  <div class="panel">
    <div class="viz-head"><h2>Joint deposits check</h2>
      <select id="checkSince" aria-label="Period"><option value="">Last 90 days</option><option value="ledger"${cfg.checkSince === "ledger" ? " selected" : ""}>Since the ledger start</option></select></div>
    <p class="muted fin-sub">Money into your joint bank accounts (and transfers out), and how the ledger counted each one. If a payment from ${esc(cfg.names.partner)} shows "Not counted", link their account and mark it Partner's under Accounts, or copy a word from its text into "Transfers with partner's account contain" above.</p>
    ${
      ctx.jointDeposits?.length
        ? `<div class="fin-scroll"><table class="set-roles"><tr><th>Date</th><th>Amount</th><th>Text from the bank</th><th>Plaid category</th><th>Counted as</th></tr>${ctx.jointDeposits
            .map(
              (r) =>
                `<tr><td>${esc(r.d)}</td><td>${r.amt < 0 ? "−" : "+"}$${Math.abs(r.amt).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td><td>${esc(r.text)}<br><span class="muted">${esc(r.account)}</span></td><td class="muted">${esc(r.cat)}</td><td class="${r.counted === "Not counted" ? "neg" : ""}">${esc(r.counted)}</td></tr>`,
            )
            .join("")}</table></div>`
        : `<p class="muted">Nothing yet. Mark at least one bank account as Joint under Accounts and save.</p>`
    }
  </div>

  <details class="panel">
    <summary>Back up or restore settings</summary>
    <p class="muted fin-sub">Your rules and account choices as JSON. Paste a copy back and press Restore.</p>
    <textarea id="cfgJson" rows="8" spellcheck="false">${esc(JSON.stringify(ctx.cfg || {}, null, 2))}</textarea>
    <div class="btn-row"><button class="btn" type="button" id="cfgRestore">Restore</button></div>
    <p class="error" role="alert" id="cfgMsg"></p>
  </details>`;

  const q = (s) => root.querySelector(s);
  const save = async (next, msgEl, ok) => {
    msgEl.className = "muted";
    msgEl.textContent = "Saving…";
    try {
      await ctx.save(next);
      // Saving redraws this tab; put the note on the redrawn form.
      const el = root.querySelector(`#${msgEl.id}`) || msgEl;
      el.className = "muted";
      el.textContent = ok;
    } catch (err) {
      msgEl.className = "error";
      msgEl.textContent = err?.message || String(err);
    }
  };

  q("#rulesForm").onsubmit = (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const num = (k, d) => (f.get(k) === "" || f.get(k) == null ? d : +f.get(k));
    const next = {
      ...ctx.cfg,
      rate: num("rate", DEFAULT_CONFIG.rate),
      owed: num("owed", 0),
      names: { you: f.get("names.you"), partner: f.get("names.partner"), partnerShort: f.get("names.partnerShort"), employer: f.get("names.employer") },
      employerMatch: f.get("employerMatch").trim(),
      payFrequency: f.get("payFrequency"),
      payAmount: num("payAmount", null),
      contractMatch: f.get("contractMatch").trim(),
      contractMultiple: f.get("contractMultiple") === "on",
      minOther: num("minOther", 0),
      cutoffDay: num("cutoffDay", 27),
      partnerAmounts: f.get("partnerAmounts").split(",").map((s) => +s.trim()).filter((n) => n > 0),
      partnerMatch: f.get("partnerMatch").trim(),
      jointMatch: f.get("jointMatch").trim(),
      planNextFromDay: num("planNextFromDay", 27),
      ledgerStart: f.get("ledgerStart"),
      carrySince: f.get("carrySince"),
      spread: num("spread", 1),
      contractTax: f.get("contractTax") === "on",
      extraToJoint: f.get("extraToJoint") === "on",
      avgFrom: f.get("avgFrom"),
      avgTo: f.get("avgTo"),
      oneOffs: f
        .get("oneOffs")
        .split("\n")
        .map((l) => l.split(","))
        .filter((p) => /^\d{4}-\d{2}$/.test(p[0]?.trim()) && p[1]?.trim())
        .map(([m, ...rest]) => ({ month: m.trim(), match: rest.join(",").trim() })),
      spendingScope: f.get("spendingScope"),
      alertLarge: num("alertLarge", DEFAULT_CONFIG.alertLarge),
      alertMin: num("alertMin", DEFAULT_CONFIG.alertMin),
      swingMin: num("swingMin", DEFAULT_CONFIG.swingMin),
      swingPct: num("swingPct", DEFAULT_CONFIG.swingPct),
      notSpending: f.get("notSpending").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean),
    };
    if ((next.avgFrom && !next.avgTo) || (!next.avgFrom && next.avgTo) || (next.avgFrom && next.avgFrom > next.avgTo)) {
      q("#rulesMsg").className = "error";
      q("#rulesMsg").textContent = "Pick both average months, the first no later than the second.";
      return;
    }
    save(next, q("#rulesMsg"), "Saved. The dashboard uses these rules now.");
  };
  q("#resetRules").onclick = () => {
    const { roles } = ctx.cfg || {};
    save({ roles: roles || {} }, q("#rulesMsg"), "Rules reset to defaults (account choices kept).");
  };
  q("#rolesForm")?.querySelectorAll('select[name^="bal:"]').forEach((s) => {
    s.onchange = () => {
      const v = q("#rolesForm").elements[`val:${s.name.slice(4)}`];
      v.hidden = s.value !== "own";
      if (!v.hidden) v.focus();
    };
  });
  q("#rolesForm").onsubmit = (e) => {
    e.preventDefault();
    const roles = {};
    for (const a of ctx.accounts) {
      const r = e.target.elements[`role:${a.id}`].value,
        l = e.target.elements[`label:${a.id}`].value.trim(),
        b = e.target.elements[`bal:${a.id}`].value,
        v = e.target.elements[`val:${a.id}`].value;
      if (r !== "unassigned" || l || b !== "auto")
        roles[a.id] = { role: r === "unassigned" ? undefined : r, label: l || undefined, bal: b === "auto" ? undefined : b, value: b === "own" && v !== "" ? +v : undefined };
    }
    save({ ...ctx.cfg, roles: JSON.parse(JSON.stringify(roles)) }, q("#rolesMsg"), "Saved.");
  };
  // ---- categories & Amazon ----
  q("#catForm").onsubmit = (e) => {
    e.preventDefault();
    const f = e.target.elements;
    save({ ...ctx.cfg, catRules: textToRules(f.catRules.value), amazonRules: textToRules(f.amazonRules.value), amazonDefault: f.amazonDefault.value.trim() }, q("#catMsg"), "Saved.");
  };
  q("#amazonFile").onchange = async (e) => {
    const files = [...e.target.files];
    if (!files.length) return;
    const st = q("#amazonStatus");
    try {
      st.textContent = "Reading…";
      const byId = new Map();
      for (const f of files) for (const o of parseAmazonOrders(await f.text())) byId.set(o.id, byId.has(o.id) ? { ...o, items: [...byId.get(o.id).items, ...o.items] } : o);
      // Keep what the bank data covers (plus a month), so the saved doc stays small.
      const from = ctx.months[0] ? `${ctx.months[0]}-01` : "";
      const orders = [...byId.values()].filter((o) => !from || o.date >= from).sort((a, b) => a.date.localeCompare(b.date));
      if (!orders.length) throw new Error("No orders in those files fall within your bank history.");
      st.textContent = `Saving ${orders.length} orders…`;
      await ctx.saveAmazon(orders);
    } catch (err) {
      st.textContent = err?.message || String(err);
      st.classList.add("error");
    }
  };

  // ---- manual accounts ----
  const today = new Date().toISOString().slice(0, 10);
  const manual = (cfg.manual || []).map((m) => ({ ...m }));
  const est = new Map((ctx.manualAccounts || []).map((m) => [m.id, m]));
  const LOAN_FIELDS = ["apr", "payment", "paymentsLeft", "dueDay", "match"];
  const drawManual = () => {
    q("#manualList").innerHTML = manual.length
      ? manual
          .map((m, i) => {
            const e = est.get(m.id);
            const debt = isDebtKind(m.kind);
            return `<fieldset class="manual-row" data-i="${i}"><legend>${esc(m.name || "New account")}</legend><div class="set-grid">
          <label>Name<input data-f="name" value="${esc(m.name || "")}" required></label>
          <label>Lender or institution<input data-f="institution" value="${esc(m.institution || "")}"></label>
          <label>Kind<select data-f="kind">${Object.entries(MANUAL_KINDS).map(([k, t]) => `<option value="${k}"${k === m.kind ? " selected" : ""}>${t}</option>`).join("")}</select></label>
          ${
            m.kind === "property"
              ? `<label>Address<small class="muted">Street, city, state and ZIP. Sent to RentCast to estimate the value.</small><input data-f="address" value="${esc(m.address || "")}" autocomplete="street-address"></label>
          <label class="check"><input data-f="autoValue" type="checkbox"${m.autoValue !== false ? " checked" : ""}> Estimate the value from the address</label>`
              : m.kind === "vehicle"
                ? `<label>Miles per year<small class="muted">Blank: ${AVG_MILES.toLocaleString()}, about average.</small><input data-f="milesPerYear" type="number" step="500" min="0" value="${esc(m.milesPerYear ?? "")}"></label>
          <label>Value lost per year (%)<small class="muted">Blank: 15%, typical for a car a few years old.</small><input data-f="deprRate" type="number" step="0.5" min="0" max="60" value="${esc(m.deprRate ?? "")}"></label>
          <label class="check"><input data-f="autoValue" type="checkbox"${m.autoValue !== false ? " checked" : ""}> Lower the value automatically over time</label>`
                : ""
          }
          <label>${debt ? "Balance owed" : m.kind === "property" ? "Value, if not estimated" : m.kind === "vehicle" ? "Value on the date below ($)<small class=\"muted\">From Kelley Blue Book or Edmunds (private-party value).</small>" : "Value"}${m.kind === "vehicle" ? "" : " ($)"}<input data-f="balance" type="number" step="0.01" min="0" value="${esc(m.balance ?? "")}"${m.kind === "property" ? "" : " required"}></label>
          <label>as of<input data-f="asOf" type="date" value="${esc(m.asOf || today)}" required></label>
          ${
            debt
              ? `<label>Interest rate (APR %)<input data-f="apr" type="number" step="0.001" min="0" value="${esc(m.apr ?? "")}"></label>
          <label>Monthly payment ($)<small class="muted">Blank: the last payment found.</small><input data-f="payment" type="number" step="0.01" min="0" value="${esc(m.payment ?? "")}"></label>
          <label>Payments left<small class="muted">Optional. Blank: worked out from the rate.</small><input data-f="paymentsLeft" type="number" step="1" min="0" value="${esc(m.paymentsLeft ?? "")}"></label>
          <label>Due day of month<input data-f="dueDay" type="number" min="1" max="31" value="${esc(m.dueDay ?? "")}"></label>
          <label>Payments contain<small class="muted">Comma-separated text from the charge, e.g. NELNET.</small><input data-f="match" value="${esc(m.match || "")}"></label>`
              : ""
          }
        </div>${
          m.kind === "vehicle" && m.autoValue !== false && e && +m.balance > 0
            ? `<p class="muted fin-sub">Estimated ${money0(e.estBalance)} today: ${esc(m.deprRate ?? 15)}% a year and ${(+(m.milesPerYear ?? AVG_MILES)).toLocaleString()} miles a year (each mile above or below ${AVG_MILES.toLocaleString()} a year moves it 10¢). Re-enter the value from Kelley Blue Book now and then to keep it close.</p>`
            : ""
        }${
          m.kind === "property" && m.address && m.autoValue !== false
            ? `<p class="muted fin-sub">${
                e?.valued
                  ? `Estimated ${money0(e.valued.value)}${e.valued.low && e.valued.high ? ` (likely ${money0(e.valued.low)} to ${money0(e.valued.high)})` : ""} on ${esc(e.valued.at.slice(0, 10))} by RentCast. Updated about once a month.`
                  : ctx.status?.homeValue === "no key"
                    ? "Add a free RentCast API key as the RENTCAST_API_KEY repository secret to estimate the value; until then the value above is used."
                    : ctx.status?.homeValue && ctx.status.homeValue !== "ok"
                      ? `The last lookup didn't work (${esc(ctx.status.homeValue)}); the value above is used.`
                      : "Save, then press Sync now above to estimate the value."
              }</p>`
            : ""
        }${
          e && debt
            ? `<p class="muted fin-sub">${e.payments.length} payment${e.payments.length === 1 ? "" : "s"} found since ${esc(e.asOf)}${e.payments.length ? ` (last ${esc(e.payments.at(-1).d)}, ${esc(e.payments.at(-1).text)})` : ""} · estimated balance today $${e.estBalance.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}${e.left != null ? ` · ${e.left} payments left` : ""}</p>`
            : ""
        }<div class="btn-row"><button class="btn btn-sm" type="button" data-drop="${i}">Remove</button></div></fieldset>`;
          })
          .join("")
      : `<p class="muted">None yet.</p>`;
    q("#manualList").querySelectorAll("[data-drop]").forEach((b) => {
      b.onclick = () => {
        collect();
        manual.splice(+b.dataset.drop, 1);
        drawManual();
      };
    });
    q("#manualList").querySelectorAll('[data-f="kind"]').forEach((s) => {
      s.onchange = () => {
        collect();
        drawManual();
      };
    });
  };
  const collect = () => {
    q("#manualList").querySelectorAll("fieldset[data-i]").forEach((fs) => {
      const m = manual[+fs.dataset.i];
      fs.querySelectorAll("[data-f]").forEach((el) => {
        const f = el.dataset.f;
        const numeric = ["balance", "apr", "payment", "paymentsLeft", "dueDay", "milesPerYear", "deprRate"].includes(f);
        m[f] = el.type === "checkbox" ? el.checked : numeric ? (el.value === "" ? undefined : +el.value) : el.value.trim() || undefined;
      });
      if (!isDebtKind(m.kind)) for (const f of LOAN_FIELDS) m[f] = undefined;
      if (m.kind !== "property") m.address = undefined;
      if (m.kind !== "property" && m.kind !== "vehicle") m.autoValue = undefined;
      if (m.kind !== "vehicle") m.milesPerYear = m.deprRate = undefined;
    });
  };
  drawManual();
  q("#addManual").onclick = () => {
    collect();
    manual.push({ id: `m${Date.now().toString(36)}`, name: "", kind: "loan", asOf: today });
    drawManual();
    q("#manualList").lastElementChild?.querySelector("input")?.focus();
  };
  q("#manualForm").onsubmit = (e) => {
    e.preventDefault();
    collect();
    save({ ...ctx.cfg, manual: JSON.parse(JSON.stringify(manual)) }, q("#manualMsg"), "Saved. See the Net worth tab.");
  };

  q("#checkSince").onchange = (e) => save({ ...ctx.cfg, checkSince: e.target.value }, q("#cfgMsg"), "");
  q("#cfgRestore").onclick = () => {
    let next;
    try {
      next = JSON.parse(q("#cfgJson").value);
      if (typeof next !== "object" || Array.isArray(next)) throw new Error("not an object");
    } catch (err) {
      q("#cfgMsg").textContent = `That isn't valid settings JSON: ${err.message}`;
      return;
    }
    save(next, q("#cfgMsg"), "Restored.");
  };
  const syncBtn = q("#syncNow");
  syncBtn.onclick = async () => {
    syncBtn.disabled = true;
    const msg = q("#syncMsg");
    msg.textContent = "Starting the sync…";
    try {
      await ctx.dispatch("sync", (t) => (msg.textContent = t));
    } catch (err) {
      msg.textContent = err?.message || String(err);
    }
    syncBtn.disabled = false;
  };
}
