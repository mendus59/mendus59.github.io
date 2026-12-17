// Work Log stats: totals, averages and trends from logged time, year by year and month by month, plus the page
// section that shows them. Pure figures first (no page), then rendering.

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const r1 = (n) => Math.round(n * 10) / 10;
const r2 = (n) => Math.round(n * 100) / 100;

const weekday = (iso) => (new Date(iso + "T00:00:00Z").getUTCDay() + 6) % 7; // Mon = 0
const isoWeekStart = (iso) => {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() - weekday(iso));
  return d.toISOString().slice(0, 10);
};

function bucket(list) {
  const days = new Set(list.map((e) => e.date));
  const hours = r2(list.reduce((s, e) => s + (+e.hours || 0), 0));
  return { hours, days: days.size, sessions: list.length, perDay: days.size ? r2(hours / days.size) : 0 };
}

// Everything the Stats tab shows, from entries [{ date, hours, start?, end? }] and today's "YYYY-MM-DD".
export function computeStats(entries, today) {
  const list = entries.filter((e) => +e.hours > 0 && /^\d{4}-\d{2}-\d{2}$/.test(e.date));
  const years = [...new Set(list.map((e) => e.date.slice(0, 4)))].sort();
  const thisYear = today.slice(0, 4);
  const md = today.slice(5);

  const byYear = years.map((y) => {
    const inYear = list.filter((e) => e.date.startsWith(y));
    const months = new Set(inYear.map((e) => e.date.slice(0, 7))).size;
    const b = bucket(inYear);
    // Same stretch of the year as today, for a fair comparison with the current (partial) year.
    const ytd = bucket(inYear.filter((e) => e.date.slice(5) <= md));
    return { year: y, ...b, months, perMonth: months ? r2(b.hours / months) : 0, ytd };
  });
  for (const [i, y] of byYear.entries()) {
    const prev = byYear[i - 1];
    if (!prev || prev.year !== String(+y.year - 1)) continue;
    y.change = y.year === thisYear ? (prev.ytd.hours ? (y.hours - prev.ytd.hours) / prev.ytd.hours : null) : prev.hours ? (y.hours - prev.hours) / prev.hours : null;
    y.changeIsYtd = y.year === thisYear;
  }

  const monthsOf = (y) =>
    MONTHS.map((name, i) => {
      const key = `${y}-${String(i + 1).padStart(2, "0")}`;
      const inMonth = list.filter((e) => e.date.startsWith(key));
      const lastYear = bucket(list.filter((e) => e.date.startsWith(`${+y - 1}-${key.slice(5)}`)));
      return { key, name, ...bucket(inMonth), lastYear: lastYear.hours, future: key > today.slice(0, 7) };
    });

  // Recent trend: the last 3 full months against the 3 before them, and the last 4 weeks against the 4 before.
  const monthKey = (offset) => {
    const d = new Date(Date.UTC(+today.slice(0, 4), +today.slice(5, 7) - 1 + offset, 1));
    return d.toISOString().slice(0, 7);
  };
  const sumMonths = (from, to) => bucket(list.filter((e) => e.date.slice(0, 7) >= monthKey(from) && e.date.slice(0, 7) <= monthKey(to))).hours;
  const last3 = sumMonths(-3, -1);
  const prev3 = sumMonths(-6, -4);
  const wk0 = isoWeekStart(today);
  const addDays = (iso, n) => {
    const d = new Date(iso + "T00:00:00Z");
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  };
  const weeks = Array.from({ length: 12 }, (_, i) => {
    const from = addDays(wk0, -7 * (12 - i));
    const to = addDays(from, 6);
    return { from, ...bucket(list.filter((e) => e.date >= from && e.date <= to)) };
  });
  const last4 = weeks.slice(8).reduce((s, w) => s + w.hours, 0);
  const prev4 = weeks.slice(4, 8).reduce((s, w) => s + w.hours, 0);

  return {
    years,
    byYear,
    monthsOf,
    weeks,
    trend: {
      last3: r2(last3),
      prev3: r2(prev3),
      months: last3 && prev3 ? (last3 - prev3) / prev3 : null,
      last3Label: `${MONTHS[+monthKey(-3).slice(5) - 1]}–${MONTHS[+monthKey(-1).slice(5) - 1]}`,
      last4: r2(last4),
      prev4: r2(prev4),
      weeks: last4 && prev4 ? (last4 - prev4) / prev4 : null,
    },
    all: bucket(list),
    first: list.map((e) => e.date).sort()[0] || null,
  };
}

// Hours by weekday and by time of day (sessions with start times only) for one year, or all time.
export function patterns(entries, year) {
  const list = entries.filter((e) => +e.hours > 0 && (!year || e.date.startsWith(year)));
  const days = WEEKDAYS.map((name) => ({ name, hours: 0, days: new Set() }));
  for (const e of list) {
    const d = days[weekday(e.date)];
    d.hours += +e.hours;
    d.days.add(e.date);
  }
  // Each session's hours are split by the clock across the bands; night runs 9 PM to 3 AM (work after midnight
  // belongs to the evening before, the same rule the log uses).
  const bands = [
    ["Morning", "3 AM–noon", 180, 720],
    ["Afternoon", "noon–5 PM", 720, 1020],
    ["Evening", "5–9 PM", 1020, 1260],
    ["Night", "9 PM–3 AM", 1260, 1620],
  ].map(([name, note, from, to]) => ({ name, note, from, to, hours: 0 }));
  let timed = 0;
  const STEP = 5;
  for (const e of list) {
    if (!e.start) continue;
    timed += +e.hours;
    let t = +e.start.slice(0, 2) * 60 + +e.start.slice(3, 5);
    if (t < 180) t += 1440;
    const mins = Math.round(+e.hours * 60);
    for (let m = 0; m < mins; m += STEP) {
      const clock = ((t + m - 180) % 1440) + 180; // 180..1619
      bands.find((b) => clock >= b.from && clock < b.to).hours += Math.min(STEP, mins - m) / 60;
    }
  }
  return {
    weekdays: days.map((d) => ({ name: d.name, hours: r2(d.hours), days: d.days.size })),
    bands: bands.map((b) => ({ ...b, hours: r2(b.hours) })),
    timed: r2(timed),
    total: r2(list.reduce((s, e) => s + +e.hours, 0)),
  };
}

// ---------- rendering ----------

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const h = (n) => `${(+n || 0).toLocaleString("en-US", { maximumFractionDigits: 1 })} h`;
const pct = (x) => (x == null || !isFinite(x) ? "–" : `${x >= 0 ? "+" : "−"}${Math.abs(Math.round(x * 100))}%`);
const pctCls = (x) => (x == null || !isFinite(x) ? "" : x >= 0 ? "wl-up" : "wl-down");

// A one-series bar chart as inline SVG: bars from a zero baseline, a dashed average line, value labels only on
// the tallest bar, and a tooltip per bar (the hit area is the whole column, not just the bar).
function bars(items, { avg = null, height = 180, unit = "h" } = {}) {
  if (!items.some((d) => d.value > 0)) return `<p class="wl-note">No time logged in this stretch.</p>`;
  const max = Math.max(1, ...items.map((d) => d.value), avg || 0);
  const nice = (() => {
    const raw = max / 4;
    const p = 10 ** Math.floor(Math.log10(raw));
    const step = [1, 2, 2.5, 5, 10].map((m) => m * p).find((s) => s >= raw);
    return step;
  })();
  const top = Math.ceil(max / nice) * nice;
  const W = 640;
  const padL = 36;
  const padB = 22;
  const padT = 14;
  const plotH = height - padB - padT;
  const colW = (W - padL) / items.length;
  const barW = Math.max(6, Math.min(36, colW * 0.62));
  const y = (v) => padT + plotH - (v / top) * plotH;
  const grid = [];
  for (let v = 0; v <= top + 1e-9; v += nice)
    grid.push(`<line x1="${padL}" x2="${W}" y1="${y(v)}" y2="${y(v)}" class="wl-grid"/><text x="${padL - 6}" y="${y(v) + 4}" class="wl-axis" text-anchor="end">${+v.toFixed(2)}</text>`);
  const peak = items.reduce((b, d, i) => (d.value > (items[b]?.value ?? -1) ? i : b), -1);
  const cols = items
    .map((d, i) => {
      const x = padL + i * colW + (colW - barW) / 2;
      const bh = Math.max(0, (d.value / top) * plotH);
      const r = Math.min(4, bh / 2, barW / 2);
      const yy = y(d.value);
      // Rounded top corners only, square at the baseline.
      const path = bh > 0 ? `M${x},${padT + plotH} V${yy + r} Q${x},${yy} ${x + r},${yy} H${x + barW - r} Q${x + barW},${yy} ${x + barW},${yy + r} V${padT + plotH} Z` : "";
      return `<g class="wl-col" tabindex="0" data-tip="${esc(d.tip)}">
        <rect x="${padL + i * colW}" y="${padT}" width="${colW}" height="${plotH + padB}" class="wl-hit"/>
        ${path ? `<path d="${path}" class="wl-bar${d.dim ? " wl-bar-dim" : ""}"/>` : ""}
        ${i === peak && d.value > 0 ? `<text x="${x + barW / 2}" y="${yy - 4}" class="wl-val" text-anchor="middle">${r1(d.value)}</text>` : ""}
        <text x="${x + barW / 2}" y="${height - 6}" class="wl-axis" text-anchor="middle">${esc(d.label)}</text>
      </g>`;
    })
    .join("");
  const avgLine =
    avg > 0
      ? `<line x1="${padL}" x2="${W}" y1="${y(avg)}" y2="${y(avg)}" class="wl-avg"/><text x="${W - 2}" y="${y(avg) - 4}" class="wl-avg-label" text-anchor="end">avg ${r1(avg)} ${unit}</text>`
      : "";
  return `<div class="wl-chart"><svg viewBox="0 0 ${W} ${height}" role="img" aria-label="Bar chart">${grid.join("")}${cols}${avgLine}</svg><div class="wl-tip" hidden></div></div>`;
}

function tile(label, value, sub = "", cls = "") {
  return `<div class="wl-tile"><span>${esc(label)}</span><b class="${cls}">${value}</b>${sub ? `<small>${sub}</small>` : ""}</div>`;
}

// html for the Stats tab. opts: { entries, year ("all" or "YYYY"), today, gigName, gigPicker (html) }
export function statsHtml({ entries, year, today, gigPicker = "" }) {
  const s = computeStats(entries, today);
  if (!s.years.length)
    return `<section class="panel"><h2>Stats</h2><p class="muted">Log some time (or import past timesheets) and your yearly and monthly figures show up here.</p></section>`;
  const yr = year === "all" || !s.years.includes(year) ? (year === "all" ? "all" : s.years[s.years.length - 1]) : year;
  const picker = `<div class="wl-inline wl-stats-pick">${gigPicker}<label>Year <select id="stats-year">${[...s.years]
    .reverse()
    .map((y) => `<option value="${y}" ${y === yr ? "selected" : ""}>${y}</option>`)
    .join("")}<option value="all" ${yr === "all" ? "selected" : ""}>All years</option></select></label></div>`;

  // Headline tiles
  let tiles;
  let monthly = "";
  let monthTable = "";
  if (yr === "all") {
    const best = [...s.byYear].sort((a, b) => b.hours - a.hours)[0];
    tiles = [
      tile("Total hours", h(s.all.hours), `since ${new Date(s.first + "T00:00:00Z").toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" })}`),
      tile("Days worked", s.all.days.toLocaleString("en-US"), `${s.all.sessions} sessions`),
      tile("Per day worked", h(s.all.perDay)),
      tile("Biggest year", best.year, h(best.hours)),
    ];
    monthly = `<section class="panel"><h2 class="wl-h">Hours by year</h2>${bars(
      s.byYear.map((y) => ({ label: y.year, value: y.hours, tip: `${y.year}: ${h(y.hours)} over ${y.days} days${y.year === today.slice(0, 4) ? " (so far)" : ""}` })),
    )}</section>`;
  } else {
    const Y = s.byYear.find((y) => y.year === yr);
    const months = s.monthsOf(yr);
    const worked = months.filter((m) => m.hours > 0);
    const best = [...worked].sort((a, b) => b.hours - a.hours)[0];
    const current = yr === today.slice(0, 4);
    tiles = [
      tile(`Hours in ${yr}`, h(Y.hours), Y.change != null ? `<span class="${pctCls(Y.change)}">${pct(Y.change)}</span> vs ${+yr - 1}${Y.changeIsYtd ? " to date" : ""}` : current ? "so far" : ""),
      tile("Days worked", Y.days.toLocaleString("en-US"), `${Y.sessions} sessions · ${h(Y.perDay)} a day`),
      tile("Per month worked", h(Y.perMonth), `${Y.months} ${Y.months === 1 ? "month" : "months"} with time`),
      tile("Busiest month", best ? best.name : "–", best ? h(best.hours) : ""),
    ];
    const avg = worked.length ? worked.reduce((t, m) => t + m.hours, 0) / worked.length : 0;
    monthly = `<section class="panel"><h2 class="wl-h">Hours by month, ${yr}</h2>${bars(
      months.map((m) => ({
        label: m.name.slice(0, 3),
        value: m.hours,
        dim: m.future,
        tip: `${m.name} ${yr}: ${h(m.hours)} over ${m.days} ${m.days === 1 ? "day" : "days"}${m.lastYear ? ` · ${h(m.lastYear)} in ${+yr - 1}` : ""}`,
      })),
      { avg },
    )}<p class="wl-note">Dashed line: average of the months with time logged.</p></section>`;
    // Last year's columns only when there's last-year time to compare with.
    const cmp = months.some((m) => m.lastYear > 0);
    const rows = months
      .filter((m) => !m.future || m.hours)
      .map((m) => {
        const ch = m.lastYear ? (m.hours - m.lastYear) / m.lastYear : null;
        return `<tr><td>${m.name}</td><td class="num">${h(m.hours)}</td><td class="num">${m.days}</td><td class="num">${m.sessions}</td><td class="num">${m.days ? h(m.perDay) : "–"}</td>${cmp ? `<td class="num">${m.lastYear ? h(m.lastYear) : "–"}</td><td class="num ${pctCls(ch)}">${pct(ch)}</td>` : ""}</tr>`;
      })
      .join("");
    monthTable = `<section class="panel"><h2 class="wl-h">Month by month, ${yr}</h2><div class="wl-scroll"><table class="wl-table"><thead><tr><th>Month</th><th class="num">Hours</th><th class="num">Days</th><th class="num">Sessions</th><th class="num">Per day</th>${cmp ? `<th class="num">${+yr - 1}</th><th class="num">Change</th>` : ""}</tr></thead><tbody>${rows}</tbody><tfoot><tr><th>Total</th><th class="num">${h(Y.hours)}</th><th class="num">${Y.days}</th><th class="num">${Y.sessions}</th><th class="num">${h(Y.perDay)}</th>${cmp ? `<th class="num"></th><th class="num"></th>` : ""}</tr></tfoot></table></div></section>`;
  }

  // Trends (always relative to today)
  const t = s.trend;
  const trend = `<section class="panel"><h2 class="wl-h">Recent trend</h2>
    <div class="wl-tiles">
      ${tile(`Last 3 months (${t.last3Label})`, h(t.last3), t.months != null ? `<span class="${pctCls(t.months)}">${pct(t.months)}</span> vs the 3 before (${h(t.prev3)})` : "no earlier months to compare")}
      ${tile("Last 4 weeks", h(t.last4), t.weeks != null ? `<span class="${pctCls(t.weeks)}">${pct(t.weeks)}</span> vs the 4 before (${h(t.prev4)})` : "no earlier weeks to compare")}
      ${tile("Weekly average", h(t.last4 / 4), "over the last 4 weeks")}
    </div>
    <h3 class="wl-h wl-sub">Last 12 weeks</h3>
    ${bars(
      s.weeks.map((w) => {
        const d = new Date(w.from + "T00:00:00Z");
        return { label: `${d.getUTCMonth() + 1}/${d.getUTCDate()}`, value: w.hours, tip: `Week of ${d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}: ${h(w.hours)} over ${w.days} ${w.days === 1 ? "day" : "days"}` };
      }),
      { avg: s.weeks.reduce((a, w) => a + w.hours, 0) / 12, height: 150 },
    )}</section>`;

  // Patterns
  const p = patterns(entries, yr === "all" ? null : yr);
  const bandRows = p.timed
    ? `<h3 class="wl-h wl-sub">Time of day</h3>${bars(
        p.bands.map((b) => ({ label: b.name, value: b.hours, tip: `${b.name} (${b.note}): ${h(b.hours)}, ${Math.round((b.hours / p.timed) * 100)}% of timed sessions` })),
        { height: 150 },
      )}<p class="wl-note">Only sessions with a start time count here (${h(p.timed)} of ${h(p.total)}).</p>`
    : `<p class="wl-note">Add start and end times to sessions to see what time of day you work.</p>`;
  const pattern = `<section class="panel"><h2 class="wl-h">When you work${yr === "all" ? "" : `, ${yr}`}</h2>
    <h3 class="wl-h wl-sub">Day of the week</h3>
    ${bars(p.weekdays.map((d) => ({ label: d.name, value: d.hours, tip: `${d.name}: ${h(d.hours)} over ${d.days} ${d.days === 1 ? "day" : "days"}` })), { height: 150 })}
    ${bandRows}</section>`;

  // Year by year
  const yearRows = [...s.byYear]
    .reverse()
    .map(
      (y) =>
        `<tr><td>${y.year}${y.year === today.slice(0, 4) ? " <small>so far</small>" : ""}</td><td class="num">${h(y.hours)}</td><td class="num">${y.days}</td><td class="num">${y.months}</td><td class="num">${h(y.perMonth)}</td><td class="num">${h(y.perDay)}</td><td class="num ${pctCls(y.change)}">${pct(y.change)}${y.changeIsYtd ? "<small>to date</small>" : ""}</td></tr>`,
    )
    .join("");
  const yearTable = `<section class="panel"><h2 class="wl-h">Year by year</h2><div class="wl-scroll"><table class="wl-table"><thead><tr><th>Year</th><th class="num">Hours</th><th class="num">Days</th><th class="num">Months</th><th class="num">Per month</th><th class="num">Per day</th><th class="num">Change</th></tr></thead><tbody>${yearRows}</tbody></table></div></section>`;

  return `<section class="panel">${picker}<div class="wl-tiles">${tiles.join("")}</div></section>${monthly}${trend}${monthTable}${pattern}${yearTable}`;
}

// Tooltips for every chart inside `root` (hover and keyboard focus).
export function bindCharts(root) {
  for (const chart of root.querySelectorAll(".wl-chart")) {
    const tip = chart.querySelector(".wl-tip");
    const show = (g, ev) => {
      tip.textContent = g.dataset.tip;
      tip.hidden = false;
      const box = chart.getBoundingClientRect();
      const r = g.querySelector(".wl-hit").getBoundingClientRect();
      const x = ev?.clientX ?? r.left + r.width / 2;
      tip.style.left = `${Math.min(Math.max(x - box.left, 60), box.width - 60)}px`;
      tip.style.top = `${Math.max(0, (g.querySelector(".wl-bar")?.getBoundingClientRect().top ?? r.top + r.height / 2) - box.top - 8)}px`;
    };
    for (const g of chart.querySelectorAll(".wl-col")) {
      g.addEventListener("mousemove", (ev) => show(g, ev));
      g.addEventListener("focus", () => show(g));
      g.addEventListener("mouseleave", () => (tip.hidden = true));
      g.addEventListener("blur", () => (tip.hidden = true));
    }
  }
}
