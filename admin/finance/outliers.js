// Unusual activity: charges that are large or out of character, and account balances that moved more than their
// transactions and transfers explain. Thresholds come from Settings (config alertLarge, alertMin, swingMin, swingPct).

const r2 = (n) => Math.round(n * 100) / 100;
const sum = (a) => a.reduce((s, v) => s + v, 0);
const days = (a, b) => Math.round((new Date(`${b}T00:00:00`) - new Date(`${a}T00:00:00`)) / 864e5);
const shift = (d, n) => new Date(new Date(`${d}T12:00:00`).getTime() + n * 864e5).toISOString().slice(0, 10);
const money0 = (n) => "$" + Math.round(Math.abs(n)).toLocaleString("en-US");
const pretty = (code) => (code ? code.charAt(0) + code.slice(1).toLowerCase().replace(/_/g, " ").replace(/ and /g, " & ") : "Uncategorized");
export const merchantKey = (t) =>
  (t.via === "amazon" && t.items?.length === 1 ? `amazon:${t.items[0]}` : t.m || t.n || "")
    .toLowerCase()
    .replace(/[0-9#*]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];

export const ALERT_DEFAULTS = { alertLarge: 500, alertMin: 100, swingMin: 500, swingPct: 10, alertDays: 45 };

// spend: the charges counted as spending (positive = money out), oldest first or any order.
export function unusualCharges(spend, cfg, today) {
  const o = { ...ALERT_DEFAULTS, ...cfg };
  const since = shift(today, -(+o.alertDays || 45));
  const charges = spend.filter((t) => t.amt > 0).sort((a, b) => a.d.localeCompare(b.d));
  const first = charges[0]?.d;
  const out = [];
  for (const t of charges) {
    if (t.d < since) continue;
    const yearAgo = shift(t.d, -395);
    const before = charges.filter((x) => x.d < t.d && x.d >= yearAgo && x.id !== t.id);
    const key = merchantKey(t);
    const sameMerchant = before.filter((x) => merchantKey(x) === key);
    // Charged about this much here at least twice before (rent, insurance, a regular bill): expected.
    if (sameMerchant.filter((x) => Math.abs(x.amt - t.amt) <= t.amt * 0.25).length >= 2) continue;
    const why = [];
    if (t.amt >= +o.alertLarge) why.push(`Over ${money0(o.alertLarge)}`);
    if (t.amt >= +o.alertMin) {
      const cat = before.filter((x) => x.c1 === t.c1).map((x) => x.amt).sort((a, b) => a - b);
      if (cat.length >= 5) {
        const med = pct(cat, 0.5);
        if (t.amt > med * 3 && t.amt > pct(cat, 0.95)) why.push(`about ${Math.round(t.amt / med)}× a typical ${pretty(t.c1).toLowerCase()} charge (${money0(med)})`);
      }
      const prevMax = Math.max(0, ...sameMerchant.map((x) => x.amt));
      if (sameMerchant.length >= 2 && t.amt > prevMax * 2) why.push(`more than twice the most you've paid here before (${money0(prevMax)})`);
      if (!sameMerchant.length && first && days(first, t.d) >= 60 && t.amt >= Math.max(+o.alertMin * 2, 200)) why.push("first charge from this merchant in a year");
    }
    if (why.length) out.push({ key: `tx:${t.id}`, id: t.id, d: t.d, amt: r2(t.amt), n: t.m || t.n, a: t.a, why });
  }
  return out.sort((a, b) => b.d.localeCompare(a.d));
}

// Balance swings over the last four weeks, a week at a time, against each account's own transactions and any transfer of
// about that size elsewhere. kind(a): "cash" | "credit" | "loan" | "invest".
export function balanceSwings({ accounts, balances, txs, kind, label, cfg, today }) {
  const o = { ...ALERT_DEFAULTS, ...cfg };
  const recorded = Object.keys(balances || {}).sort();
  if (recorded.length < 2) return [];
  const latest = recorded.at(-1);
  const out = [];
  for (const a of accounts) {
    const k = kind(a);
    if (!k) continue;
    const at = (day) => recorded.filter((d) => d <= day && balances[d][a.id] != null).at(-1);
    const own = txs.filter((t) => t.a === a.id);
    for (let w = 0; w < 4; w++) {
      const d1 = at(shift(latest, -7 * w));
      const d0 = d1 && at(shift(d1, -7));
      if (!d0 || d0 === d1 || days(d0, d1) > 10 || shift(d1, 0) < shift(today, -35)) continue;
      const v0 = +balances[d0][a.id],
        v1 = +balances[d1][a.id];
      const change = r2(v1 - v0);
      const floor = Math.max(+o.swingMin, (Math.abs(v0) * +o.swingPct) / 100);
      if (Math.abs(change) < floor) continue;
      // What the account's own transactions explain. A sync's balance and the day's transactions don't line up exactly,
      // so the edges of the week and pending charges are tried both ways and the closest fit is used.
      let unexplained = change;
      if (k !== "invest" || own.length) {
        for (const lo of [d0, shift(d0, -1), shift(d0, 1)])
          for (const pend of [false, true]) {
            const flow = sum(own.filter((t) => t.d > lo && t.d <= d1 && (pend || !t.p)).map((t) => t.amt));
            // Plaid: a positive amount is money out of a bank account, or more owed on a card or loan.
            const expected = k === "cash" || k === "invest" ? -flow : flow;
            if (Math.abs(change - expected) < Math.abs(unexplained)) unexplained = r2(change - expected);
          }
      }
      if (Math.abs(unexplained) < floor) continue;
      // A transfer of about that size in another account the same week (a contribution, a payment) explains it.
      const transfer = txs.find(
        (t) =>
          t.a !== a.id &&
          ((t.c1 || "").startsWith("TRANSFER") || (t.c1 || "") === "LOAN_PAYMENTS" || /transfer|xfer|tfr|payment|deposit|contribution/i.test(`${t.n} ${t.m || ""}`)) &&
          t.d >= shift(d0, -3) && t.d <= shift(d1, 3) && Math.abs(Math.abs(t.amt) - Math.abs(unexplained)) <= Math.abs(unexplained) * 0.15,
      );
      if (transfer) continue;
      out.push({
        key: `swing:${a.id}:${d1}`,
        account: label(a),
        d0,
        d1,
        from: r2(v0),
        to: r2(v1),
        change,
        unexplained,
        why:
          k === "invest"
            ? `${unexplained > 0 ? "Up" : "Down"} ${money0(unexplained)} (${Math.round((Math.abs(change) / (Math.abs(v0) || 1)) * 100)}%) with no matching transfer, so likely market moves or activity that isn't synced.`
            : `${change > 0 ? (k === "cash" ? "Up" : "Amount owed up") : k === "cash" ? "Down" : "Amount owed down"} ${money0(change)}; its synced transactions account for ${money0(change - unexplained)}.`,
      });
    }
  }
  return out.sort((a, b) => b.d1.localeCompare(a.d1));
}
