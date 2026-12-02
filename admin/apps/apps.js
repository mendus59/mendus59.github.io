// App status & usage: one row per app on the projects page, with site status, visits (GoatCounter), GitHub traffic,
// commits, forks, stars, release downloads and Firebase user accounts.
// This public file holds no numbers. Everything comes from owner-only Firestore docs that the "Apps sync" workflow
// (.github/workflows/apps-sync.yml → scripts/apps/sync.mjs) writes every day:
//   private/apps_status     latest numbers per app          private/apps_hist_YYYY  one entry per day per app
//   private/apps_config     settings saved from this page (Firebase project per app)

import * as owner from "../owner.js";

const $ = (id) => document.getElementById(id);
const REPO = "mendus59/mendus59.github.io";
const WORKFLOW = "apps-sync.yml";
const SORT_KEY = "apps-sort";

const state = { user: null, status: null, hist: { days: {} }, config: {}, sort: loadSort() };

// ---------- helpers ----------

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const num = (n) => (n == null ? "–" : Number(n).toLocaleString("en-US"));
const day = (d) => new Date(d).toISOString().slice(0, 10);
const daysBack = (n) => Array.from({ length: n }, (_, i) => day(Date.now() - (n - 1 - i) * 864e5));
const sum = (a) => a.reduce((s, v) => s + (v || 0), 0);
const safeHref = (u) => (/^https:\/\//.test(u || "") ? esc(u) : "#");

function ago(iso) {
  if (!iso) return "–";
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  const d = Math.round(s / 86400);
  return d < 60 ? `${d} d ago` : new Date(iso).toLocaleDateString("en-US", { month: "short", year: "numeric" });
}
const when = (iso) => (iso ? new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "never");
const shortDay = (d) => new Date(`${d}T12:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric" });

function loadSort() {
  try {
    return JSON.parse(localStorage.getItem(SORT_KEY)) || { key: "visits30", dir: -1 };
  } catch {
    return { key: "visits30", dir: -1 };
  }
}
function saveSort() {
  try {
    localStorage.setItem(SORT_KEY, JSON.stringify(state.sort));
  } catch {}
}

async function readJsonDoc(id) {
  const d = await owner.readDoc("private", id);
  if (!d?.json) return null;
  try {
    return JSON.parse(d.json);
  } catch {
    return null;
  }
}

// ---------- derived numbers ----------

// Daily series of one history field for an app (or every app when slug is null), over the last n days.
function series(field, slug, n) {
  return daysBack(n).map((d) => {
    const row = state.hist.days[d] || {};
    const v = slug ? row[slug]?.[field] : sum(Object.entries(row).map(([k, r]) => (k === "_site" && field !== "gv" ? 0 : r[field])));
    return [d, v ?? 0];
  });
}

// Firebase users over time, rebuilt from each account's sign-up day (so it reaches back before the sync existed).
function usersSeries(apps, n) {
  const signups = {};
  let total = 0;
  for (const a of apps) {
    if (!a.firebase?.signups) continue;
    total += a.firebase.total || 0;
    for (const [d, c] of Object.entries(a.firebase.signups)) signups[d] = (signups[d] || 0) + c;
  }
  const dates = daysBack(n);
  let running = total - sum(Object.entries(signups).filter(([d]) => d > dates.at(-1)).map(([, c]) => c));
  const out = [];
  for (let i = dates.length - 1; i >= 0; i--) {
    out.unshift([dates[i], running]);
    running -= signups[dates[i]] || 0;
  }
  return out;
}

function appIssues(a) {
  const out = [];
  if (a.site && !a.site.ok) out.push({ level: "bad", text: a.site.status ? `Site answers HTTP ${a.site.status}` : `Site ${a.site.error || "unreachable"}` });
  for (const w of a.github?.workflows || [])
    if (w.conclusion === "failure" || w.conclusion === "timed_out") out.push({ level: "bad", text: `“${w.name}” failed ${ago(w.date)}`, url: w.url });
  if (a.github?.error) out.push({ level: "warn", text: `GitHub: ${a.github.error}` });
  if (a.firebase?.error === "no-access") out.push({ level: "warn", text: `No access to Firebase project ${a.firebase.projectId} yet`, settings: true });
  else if (a.firebase?.error) out.push({ level: "warn", text: `Firebase ${a.firebase.projectId}: ${a.firebase.error}`, settings: true });
  return out;
}

const statusOf = (a) => {
  const issues = appIssues(a);
  if (issues.some((i) => i.level === "bad")) return { cls: "bad", label: "Problem" };
  if (issues.length) return { cls: "warn", label: "Check" };
  return { cls: "ok", label: a.site ? "Up" : "OK" };
};

const COLS = [
  { key: "name", label: "App", get: (a) => a.name.toLowerCase(), text: true },
  { key: "status", label: "Status", get: (a) => ({ bad: 0, warn: 1, ok: 2 })[statusOf(a).cls] },
  { key: "visits30", label: "Visits 30d", get: (a) => a.visits?.visits30 },
  { key: "views14", label: "Repo views 14d", get: (a) => a.github?.traffic?.views14 },
  { key: "commits30", label: "Commits 30d", get: (a) => a.github?.commits30 },
  { key: "lastCommit", label: "Last commit", get: (a) => (a.github?.lastCommit?.date ? new Date(a.github.lastCommit.date).getTime() : null) },
  { key: "forks", label: "Forks", get: (a) => a.github?.forks },
  { key: "stars", label: "Stars", get: (a) => a.github?.stars },
  { key: "users", label: "Users", get: (a) => a.firebase?.total },
  { key: "downloads", label: "Downloads", get: (a) => a.github?.downloads },
];

// ---------- charts (plain SVG; single series, so the title names it and no legend is needed) ----------

function barChart(points, { label, height = 150 } = {}) {
  const W = 640,
    H = height,
    padL = 34,
    padB = 20,
    padT = 8;
  const max = Math.max(1, ...points.map((p) => p[1]));
  const nice = niceMax(max);
  const bw = (W - padL) / points.length;
  const y = (v) => padT + (H - padT - padB) * (1 - v / nice);
  const ticks = [0, nice / 2, nice].map((t) => `<line class="viz-grid" x1="${padL}" x2="${W}" y1="${y(t)}" y2="${y(t)}"/><text class="viz-tick" x="${padL - 6}" y="${y(t) + 4}" text-anchor="end">${fmtTick(t)}</text>`).join("");
  const step = Math.ceil(points.length / 6);
  const bars = points
    .map(([d, v], i) => {
      const x = padL + i * bw;
      const h = Math.max(0, y(0) - y(v));
      const w = Math.max(1, bw - 2);
      const tip = `<title>${shortDay(d)}: ${num(v)} ${esc(label)}</title>`;
      const r = Math.min(3, w / 2, h);
      const path = h > 0 ? `<path class="bar" d="M${x},${y(0)} V${y(v) + r} Q${x},${y(v)} ${x + r},${y(v)} H${x + w - r} Q${x + w},${y(v)} ${x + w},${y(v) + r} V${y(0)} Z"/>` : "";
      const lab = i % step === 0 ? `<text class="viz-tick" x="${x + bw / 2}" y="${H - 4}" text-anchor="middle">${shortDay(d)}</text>` : "";
      return `<g class="hit">${path}<rect class="hit-area" x="${x}" y="${padT}" width="${bw}" height="${H - padT - padB}">${tip}</rect>${tip}</g>${lab}`;
    })
    .join("");
  return `<svg class="viz" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(label)} per day">${ticks}<line class="viz-base" x1="${padL}" x2="${W}" y1="${y(0)}" y2="${y(0)}"/>${bars}</svg>`;
}

function lineChart(points, { label, height = 150 } = {}) {
  const W = 640,
    H = height,
    padL = 40,
    padB = 20,
    padT = 10;
  const vals = points.map((p) => p[1]);
  const lo = Math.min(...vals),
    hi = Math.max(1, ...vals);
  const span = niceMax(Math.max(1, hi - lo));
  const min = lo === hi ? 0 : Math.max(0, Math.floor((lo - span * 0.1) / (span / 4)) * (span / 4));
  const top = niceMax(hi);
  const x = (i) => padL + ((W - padL - 4) * i) / Math.max(1, points.length - 1);
  const y = (v) => padT + (H - padT - padB) * (1 - (v - min) / (top - min || 1));
  const d = points.map(([, v], i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
  const ticks = [min, (min + top) / 2, top].map((t) => `<line class="viz-grid" x1="${padL}" x2="${W}" y1="${y(t)}" y2="${y(t)}"/><text class="viz-tick" x="${padL - 6}" y="${y(t) + 4}" text-anchor="end">${fmtTick(t)}</text>`).join("");
  const step = Math.ceil(points.length / 6);
  const labels = points.map(([dd], i) => (i % step === 0 ? `<text class="viz-tick" x="${x(i)}" y="${H - 4}" text-anchor="middle">${shortDay(dd)}</text>` : "")).join("");
  const bw = (W - padL) / points.length;
  const hits = points
    .map(([dd, v], i) => `<g class="hit"><rect class="hit-area" x="${x(i) - bw / 2}" y="${padT}" width="${bw}" height="${H - padT - padB}"><title>${shortDay(dd)}: ${num(v)} ${esc(label)}</title></rect><circle class="dot" cx="${x(i)}" cy="${y(v)}" r="4"/></g>`)
    .join("");
  const last = points.at(-1);
  return `<svg class="viz" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(label)} over time">${ticks}${labels}<path class="line" d="${d}"/>${hits}<text class="viz-end" x="${W - 4}" y="${Math.max(12, y(last[1]) - 8)}" text-anchor="end">${num(last[1])}</text></svg>`;
}

function niceMax(v) {
  if (v <= 4) return 4;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
  return v;
}
const fmtTick = (t) => (t >= 1000 ? `${(t / 1000).toFixed(t >= 10000 ? 0 : 1)}k` : Number.isInteger(t) || t > 10 ? Math.round(t) : t.toFixed(1));

const chartPanel = (title, svg, note = "") => `<div class="panel"><h2 class="ap-h">${title}</h2><div class="viz-box">${svg}</div>${note ? `<p class="ap-note">${note}</p>` : ""}</div>`;

const tile = (value, label, sub = "") => `<div class="ap-tile"><b>${value}</b><span>${label}</span>${sub ? `<small>${sub}</small>` : ""}</div>`;

// ---------- overview ----------

function setupNotes(st) {
  const notes = [];
  if (!st.trafficToken) notes.push(`Repo traffic needs the <code>APPS_GITHUB_TOKEN</code> secret. <a href="admin/apps/#settings">Setup steps</a>`);
  if (st.visitsStale) notes.push(`GoatCounter didn't answer the last sync, so visits are from ${new Date(st.visitsStale).toLocaleString()}. The next sync retries.`);
  if (!st.visitsSetUp) notes.push(st.visitsError === "key-denied" ? `GoatCounter refused the API key. <a href="admin/apps/#settings">Check it</a>` : `App visits need GoatCounter. <a href="admin/apps/#settings">Setup steps</a>`);
  const noFb = st.apps.filter((a) => a.firebase?.error === "no-access");
  if (noFb.length) notes.push(`Firebase user counts need access to ${noFb.length} project${noFb.length > 1 ? "s" : ""}. <a href="admin/apps/#settings">Grant access</a>`);
  return notes;
}

function renderOverview() {
  const root = $("overview");
  const st = state.status;
  if (!st) {
    root.innerHTML = `<div class="panel"><h2>No data yet</h2><p>The first sync hasn't run. Press <b>Refresh now</b> to start it (about two minutes), or wait for tonight's run.</p>${syncBar()}</div>`;
    wireSync();
    return;
  }
  const apps = st.apps;
  const issues = apps.flatMap((a) => appIssues(a).filter((i) => !(i.settings && i.text.startsWith("No access"))).map((i) => ({ ...i, app: a })));
  const t = (f) => sum(apps.map(f));
  const fbApps = apps.filter((a) => a.firebase?.total != null);
  const visits30 = st.visitsSetUp ? t((a) => a.visits?.visits30) + (st.siteVisits?.visits30 || 0) : null;

  const tiles = [
    tile(visits30 == null ? "–" : num(visits30), "Visits, 30 days", st.visitsSetUp ? `${num(st.siteVisits?.visits30 || 0)} on the site itself` : "GoatCounter not set up"),
    tile(st.trafficToken ? num(t((a) => a.github?.traffic?.views14)) : "–", "Repo views, 14 days", st.trafficToken ? `${num(t((a) => a.github?.traffic?.uniques14))} unique` : "needs token"),
    tile(st.trafficToken ? num(t((a) => a.github?.traffic?.clones14)) : "–", "Clones, 14 days"),
    tile(num(t((a) => a.github?.commits30)), "Commits, 30 days", `${num(t((a) => a.github?.commitsTotal))} all time`),
    tile(num(t((a) => a.github?.forks)), "Forks", `${num(t((a) => a.github?.stars))} stars`),
    tile(fbApps.length ? num(t((a) => a.firebase?.total)) : "–", "Firebase users", fbApps.length ? `+${num(t((a) => a.firebase?.new30))} in 30 days, ${fbApps.length} apps` : "no access yet"),
    tile(num(t((a) => a.github?.downloads)), "Downloads", "release files, all time"),
  ];

  const notes = setupNotes(st);
  const visitPts = series("gv", null, 60);
  const viewPts = series("v", null, 60);
  const userPts = usersSeries(apps, 90);

  root.innerHTML = `
    <div class="panel">
      ${syncBar()}
      ${notes.length ? `<ul class="ap-setup">${notes.map((n) => `<li>${n}</li>`).join("")}</ul>` : ""}
      ${issues.length ? `<h2 class="ap-h ap-mt">Needs attention</h2><ul class="ap-issues">${issues.map((i) => `<li class="${i.level}"><span class="ap-dot ${i.level}" aria-hidden="true"></span><a href="admin/apps/#app/${esc(i.app.slug)}">${esc(i.app.name)}</a>: ${i.url ? `<a href="${safeHref(i.url)}" target="_blank" rel="noopener">${esc(i.text)}</a>` : esc(i.text)}</li>`).join("")}</ul>` : `<p class="ap-ok"><span class="ap-dot ok" aria-hidden="true"></span>Every site is up and no workflow is failing.</p>`}
    </div>
    <div class="ap-tiles">${tiles.join("")}</div>
    <div class="ap-two">
      ${st.visitsSetUp ? chartPanel("App visits per day", barChart(visitPts, { label: "visits" }), "All apps and the site, from GoatCounter.") : chartPanel("Repo views per day", barChart(viewPts, { label: "repo views" }), st.trafficToken ? "GitHub repo pages, all apps. History grows by one day with each daily sync." : "Waiting for the traffic token.")}
      ${fbApps.length ? chartPanel("Firebase users, running total", lineChart(userPts, { label: "users" }), `All ${fbApps.length} apps with Firebase sign-in, rebuilt from each account's sign-up date.`) : chartPanel("Commits per day", barChart(commitsAll(apps, 60), { label: "commits" }), "All apps.")}
    </div>
    <div class="panel">
      <h2 class="ap-h">All apps</h2>
      <div class="ap-scroll"><table class="ap-table" id="appTable"></table></div>
      <p class="ap-note">Click a column to sort, or an app for its details. Repo views count people browsing the code on GitHub; visits count people opening the app.</p>
    </div>`;
  drawTable();
  wireSync();
}

function commitsAll(apps, n) {
  return daysBack(n).map((d) => [d, sum(apps.map((a) => a.github?.commitsPerDay?.[d] || 0))]);
}

function drawTable() {
  const apps = [...state.status.apps];
  const col = COLS.find((c) => c.key === state.sort.key) || COLS[2];
  apps.sort((a, b) => {
    const va = col.get(a),
      vb = col.get(b);
    if (va == null && vb == null) return a.name.localeCompare(b.name);
    if (va == null) return 1;
    if (vb == null) return -1;
    return (va < vb ? -1 : va > vb ? 1 : 0) * state.sort.dir;
  });
  const th = COLS.map((c) => `<th scope="col" aria-sort="${c.key === col.key ? (state.sort.dir > 0 ? "ascending" : "descending") : "none"}"><button type="button" data-sort="${c.key}">${c.label}${c.key === col.key ? (state.sort.dir > 0 ? " ▲" : " ▼") : ""}</button></th>`).join("");
  const rows = apps
    .map((a) => {
      const s = statusOf(a);
      const g = a.github || {};
      const fb = a.firebase;
      const users = fb?.total != null ? `${num(fb.total)}${fb.new30 ? ` <small class="pos">+${num(fb.new30)}</small>` : ""}` : fb?.projectId ? `<small class="muted">no access</small>` : "–";
      return `<tr data-slug="${esc(a.slug)}" tabindex="0">
        <td><a href="admin/apps/#app/${esc(a.slug)}">${esc(a.name)}</a></td>
        <td><span class="ap-dot ${s.cls}" aria-hidden="true"></span>${s.label}</td>
        <td>${num(a.visits?.visits30)}</td>
        <td>${g.traffic ? `${num(g.traffic.views14)} <small class="muted">${num(g.traffic.uniques14)} uniq</small>` : "–"}</td>
        <td>${num(g.commits30)}</td>
        <td>${g.lastCommit ? ago(g.lastCommit.date) : "–"}</td>
        <td>${num(g.forks)}</td>
        <td>${num(g.stars)}</td>
        <td>${users}</td>
        <td>${g.downloads != null ? num(g.downloads) : "–"}</td>
      </tr>`;
    })
    .join("");
  const t = $("appTable");
  t.innerHTML = `<thead><tr>${th}</tr></thead><tbody>${rows}</tbody>`;
  t.querySelectorAll("[data-sort]").forEach((b) =>
    b.addEventListener("click", () => {
      const k = b.dataset.sort;
      state.sort = { key: k, dir: state.sort.key === k ? -state.sort.dir : COLS.find((c) => c.key === k).text ? 1 : -1 };
      saveSort();
      drawTable();
    }),
  );
  t.querySelectorAll("tbody tr").forEach((tr) => {
    const go = (e) => {
      if (e.target.closest("a")) return;
      location.hash = `#app/${tr.dataset.slug}`;
    };
    tr.addEventListener("click", go);
    tr.addEventListener("keydown", (e) => e.key === "Enter" && go(e));
  });
}

// ---------- one app ----------

function renderDetail(slug) {
  const root = $("detail");
  const a = state.status?.apps.find((x) => x.slug === slug);
  if (!a) {
    root.innerHTML = `<div class="panel"><p>No app called “${esc(slug)}”. <a href="admin/apps/#overview">Back to all apps</a></p></div>`;
    return;
  }
  const g = a.github || {};
  const fb = a.firebase;
  const s = statusOf(a);
  const issues = appIssues(a);
  const live = a.site?.url;

  const tiles = [
    tile(a.visits ? num(a.visits.visits30) : "–", "Visits, 30 days", a.visits ? `${num(a.visits.visits7)} in 7 days` : "GoatCounter not set up"),
    tile(g.traffic ? num(g.traffic.views14) : "–", "Repo views, 14 days", g.traffic ? `${num(g.traffic.uniques14)} unique` : g.trafficError === "no-token" ? "needs token" : esc(g.trafficError || "")),
    tile(g.traffic ? num(g.traffic.clones14) : "–", "Clones, 14 days", g.traffic ? `${num(g.traffic.cloners14)} unique` : ""),
    tile(num(g.commits30), "Commits, 30 days", `${num(g.commitsTotal)} all time`),
    tile(num(g.forks), "Forks", `${num(g.stars)} stars · ${num(g.watchers)} watching`),
    fb ? tile(fb.total != null ? num(fb.total) : "–", "Firebase users", fb.total != null ? `+${num(fb.new30)} new, ${num(fb.active30)} active in 30 days` : fb.error === "no-access" ? "no access yet" : esc(fb.error)) : "",
    g.downloads != null ? tile(num(g.downloads), "Downloads", g.latestRelease ? `${esc(g.latestRelease.tag)}: ${num(g.latestRelease.downloads)}` : "") : "",
  ].filter(Boolean);

  const charts = [];
  if (a.visits) charts.push(chartPanel("Visits per day", barChart(series("gv", a.slug, 60), { label: "visits" })));
  if (g.traffic || hasHist("v", a.slug)) charts.push(chartPanel("Repo views per day", barChart(series("v", a.slug, 60), { label: "repo views" }), "GitHub keeps 14 days; the daily sync keeps the rest."));
  charts.push(chartPanel("Commits per day", barChart(daysBack(90).map((d) => [d, g.commitsPerDay?.[d] || 0]), { label: "commits" })));
  if (fb?.signups) charts.push(chartPanel("Firebase users, running total", lineChart(usersSeries([a], 180), { label: "users" }), `Project <code>${esc(fb.projectId)}</code>. ${num(fb.active7)} active in the last 7 days${fb.anonymous ? `, ${num(fb.anonymous)} anonymous accounts` : ""}.`));

  const list = (title, items) => (items?.length ? `<div class="panel"><h2 class="ap-h">${title}</h2><ul class="ap-list">${items.join("")}</ul></div>` : "");

  root.innerHTML = `
    <div class="panel">
      <p class="ap-crumb"><a href="admin/apps/#overview">All apps</a></p>
      <h2 class="ap-title">${esc(a.name)} <span class="ap-pill ${s.cls}"><span class="ap-dot ${s.cls}" aria-hidden="true"></span>${s.label}</span></h2>
      <p class="ap-links">
        ${live ? `<a href="${safeHref(live)}" target="_blank" rel="noopener">${esc(live.replace(/^https:\/\//, ""))}</a> · HTTP ${a.site.status || "–"}${a.site.ms ? `, ${num(a.site.ms)} ms` : ""}` : ""}
        ${g.url ? ` · <a href="${safeHref(g.url)}" target="_blank" rel="noopener">GitHub</a>` : ""}
        ${g.lastCommit ? ` · last commit ${ago(g.lastCommit.date)}: <a href="${safeHref(g.lastCommit.url)}" target="_blank" rel="noopener">${esc(g.lastCommit.message)}</a>` : ""}
      </p>
      ${issues.length ? `<ul class="ap-issues">${issues.map((i) => `<li class="${i.level}"><span class="ap-dot ${i.level}" aria-hidden="true"></span>${i.url ? `<a href="${safeHref(i.url)}" target="_blank" rel="noopener">${esc(i.text)}</a>` : esc(i.text)}${i.settings ? ` · <a href="admin/apps/#settings">Settings</a>` : ""}</li>`).join("")}</ul>` : ""}
    </div>
    <div class="ap-tiles">${tiles.join("")}</div>
    <div class="ap-two">${charts.join("")}</div>
    <div class="ap-two">
      ${list("Workflows", (g.workflows || []).map((w) => `<li><span class="ap-dot ${w.conclusion === "success" ? "ok" : w.conclusion === "failure" || w.conclusion === "timed_out" ? "bad" : "warn"}" aria-hidden="true"></span><a href="${safeHref(w.url)}" target="_blank" rel="noopener">${esc(w.name)}</a> <span class="muted">${esc(w.conclusion || w.status)}, ${ago(w.date)}</span></li>`))}
      ${list("Where repo visitors came from (14 days)", (g.traffic?.referrers || []).map((r) => `<li>${esc(r.name)} <span class="muted">${num(r.count)} views, ${num(r.uniques)} unique</span></li>`))}
      ${list("Most viewed repo pages (14 days)", (g.traffic?.paths || []).map((p) => `<li><a href="https://github.com${esc(p.path)}" target="_blank" rel="noopener">${esc(p.path.replace(/^\/mendus59\/[^/]+/, "") || "/")}</a> <span class="muted">${num(p.count)} views</span></li>`))}
      ${list(`Forks (${num(g.forks)})`, (g.forkList || []).map((f) => `<li><a href="${safeHref(f.url)}" target="_blank" rel="noopener">${esc(f.owner)}</a> <span class="muted">forked ${ago(f.createdAt)}${f.pushedAt && f.pushedAt > f.createdAt ? `, pushed ${ago(f.pushedAt)}` : ""}</span></li>`))}
    </div>`;
}

const hasHist = (field, slug) => Object.values(state.hist.days).some((r) => r[slug]?.[field] != null);

// ---------- settings ----------

function renderSettings() {
  const root = $("settings");
  const st = state.status;
  const fbCfg = state.config.firebase || {};
  const sa = st?.serviceAccount || "the service account in the FIREBASE_SERVICE_ACCOUNT secret";
  const apps = st?.apps || [];
  const rows = apps
    .map((a) => {
      const detected = a.firebase?.source === "detected" ? a.firebase.projectId : "";
      const stateTxt = a.firebase?.total != null ? `<span class="pos">counting (${num(a.firebase.total)})</span>` : a.firebase?.error === "no-access" ? `<span class="amb">needs access</span>` : a.firebase?.error ? `<span class="amb">${esc(a.firebase.error)}</span>` : `<span class="muted">none</span>`;
      return `<tr><td>${esc(a.name)}</td><td><input data-fb="${esc(a.slug)}" value="${esc(fbCfg[a.slug] || "")}" placeholder="${esc(detected || "none found")}" spellcheck="false" aria-label="Firebase project for ${esc(a.name)}"></td><td>${stateTxt}</td></tr>`;
    })
    .join("");
  const needAccess = [...new Set(apps.filter((a) => a.firebase?.error === "no-access").map((a) => a.firebase.projectId))];

  root.innerHTML = `
    <div class="panel">
      <h2>Firebase user counts</h2>
      <p>The sync reads each app's Firebase Authentication with one service account, <code>${esc(sa)}</code>. It only counts accounts; no emails or names are saved.
        For each project below, give that account read-only access once:</p>
      <ol class="steps">
        <li>Open the project's <a href="https://console.cloud.google.com/iam-admin/iam" target="_blank" rel="noopener">Google Cloud IAM page</a> (pick the project at the top).</li>
        <li><b>Grant access</b> → New principals: <code>${esc(sa)}</code> → Role: <b>Firebase Authentication Viewer</b> → Save.</li>
      </ol>
      ${needAccess.length ? `<p>Still needed for: ${needAccess.map((p) => `<a href="https://console.cloud.google.com/iam-admin/iam?project=${encodeURIComponent(p)}" target="_blank" rel="noopener"><code>${esc(p)}</code></a>`).join(", ")}</p>` : ""}
      <p class="ap-note">The Firebase project is found in each app's live page. Type a project id to use a different one, or <code>none</code> to skip an app.</p>
      <div class="ap-scroll"><table class="ap-table ap-cfg"><thead><tr><th>App</th><th>Firebase project</th><th>Users</th></tr></thead><tbody>${rows || `<tr><td colspan="3">Run a sync first.</td></tr>`}</tbody></table></div>
      <div class="btn-row ap-mt"><button id="saveCfg" class="btn btn-primary" type="button">Save</button></div>
      <p id="cfgMsg" role="status"></p>
    </div>
    <div class="panel">
      <h2>App visits (GoatCounter)</h2>
      <p>Each app has a small cookie-free GoatCounter script. ${st?.visitsStale ? `<span class="amb">Connected, but GoatCounter didn't answer the last sync.</span>` : st?.visitsSetUp ? `<span class="pos">Connected.</span>` : st?.visitsError === "key-denied" ? `<span class="amb">GoatCounter refused the API key.</span>` : "Not connected yet."}</p>
      <ol class="steps">
        <li>The GoatCounter site is <a href="https://patmendus.goatcounter.com/" target="_blank" rel="noopener">patmendus.goatcounter.com</a>; one site covers every app (each app is counted under its own path).</li>
        <li>There: user menu → <b>API</b> → New token with <b>Read statistics</b>, and copy it.</li>
        <li>In this repo's <a href="https://github.com/${REPO}/settings/secrets/actions" target="_blank" rel="noopener">Actions secrets</a>, add <code>GOATCOUNTER_API_KEY</code>.</li>
      </ol>
    </div>
    <div class="panel">
      <h2>Repo traffic (GitHub)</h2>
      <p>${st?.trafficToken ? `<span class="pos">Connected.</span>` : "Not connected yet."} GitHub shows traffic only to tokens that can administer a repo, so this needs its own token:</p>
      <ol class="steps">
        <li><a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener">New fine-grained token</a>, no expiration or a long one, Repository access: <b>All repositories</b>.</li>
        <li>Permissions: <b>Administration → Read-only</b> (that's what traffic needs). Nothing else.</li>
        <li>Add it to the repo's <a href="https://github.com/${REPO}/settings/secrets/actions" target="_blank" rel="noopener">Actions secrets</a> as <code>APPS_GITHUB_TOKEN</code>.</li>
      </ol>
      <p class="ap-note">GitHub keeps traffic for 14 days. The sync runs every day and saves each day, so the history keeps growing from the first run.</p>
    </div>`;
  $("saveCfg")?.addEventListener("click", async () => {
    const firebase = {};
    root.querySelectorAll("[data-fb]").forEach((i) => {
      const v = i.value.trim().toLowerCase();
      if (v) firebase[i.dataset.fb] = v;
    });
    const msg = $("cfgMsg");
    msg.className = "";
    if (Object.values(firebase).some((v) => !/^[a-z0-9-]{4,40}$/.test(v))) {
      msg.className = "error";
      msg.textContent = "Project ids are lowercase letters, numbers and dashes.";
      return;
    }
    try {
      state.config = { ...state.config, firebase };
      await owner.writeDoc("private", "apps_config", { json: JSON.stringify(state.config) });
      msg.textContent = "Saved. The next sync uses it; press Refresh now on the Overview to run one.";
    } catch (err) {
      msg.className = "error";
      msg.textContent = err?.message || String(err);
    }
  });
}

// ---------- sync ----------

function syncBar() {
  const st = state.status;
  return `<div class="ap-top">
    <div><span class="muted">Last sync</span><b class="ap-asof">${st ? `${when(st.syncedAt)} (${ago(st.syncedAt)})` : "never"}</b></div>
    <div class="btn-row"><button id="syncNow" class="btn btn-sm" type="button">Refresh now</button></div>
  </div><p id="syncMsg" class="muted" role="status"></p>`;
}

function wireSync() {
  $("syncNow")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    const msg = $("syncMsg");
    msg.className = "muted";
    try {
      const before = state.status?.syncedAt || "";
      await startWorkflow();
      msg.textContent = "Sync started. It takes about two minutes…";
      for (let i = 0; i < 100; i++) {
        await new Promise((r) => setTimeout(r, 4000));
        const st = await readJsonDoc("apps_status");
        if (st && st.syncedAt !== before) {
          await loadData();
          route();
          return;
        }
      }
      msg.textContent = "Still running. Check the Apps sync run under the repo's Actions tab.";
    } catch (err) {
      msg.className = "error";
      msg.textContent = err?.message || String(err);
    } finally {
      btn.disabled = false;
    }
  });
}

async function startWorkflow() {
  const token = (await owner.readDoc("private", "github"))?.token;
  if (!token) throw new Error("No GitHub token saved yet. Connect GitHub on the admin page's Projects tab first.");
  const res = await fetch(`https://api.github.com/repos/${REPO}/actions/workflows/${WORKFLOW}/dispatches`, {
    method: "POST",
    headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28", "Content-Type": "application/json" },
    body: JSON.stringify({ ref: "main" }),
  });
  if (res.status === 403 || res.status === 404) throw new Error("Your GitHub token can't start workflows. Give it Actions: Read and write for this repository.");
  if (!res.ok) throw new Error(`GitHub said ${res.status}.`);
}

// ---------- views & sign-in ----------

async function loadData() {
  const year = new Date().getFullYear();
  const [status, cur, prev, config] = await Promise.all([
    readJsonDoc("apps_status"),
    readJsonDoc(`apps_hist_${year}`),
    readJsonDoc(`apps_hist_${year - 1}`),
    readJsonDoc("apps_config"),
  ]);
  state.status = status;
  state.hist = { days: { ...(prev?.days || {}), ...(cur?.days || {}) } };
  state.config = config || {};
}

function show(view) {
  for (const id of ["gate", "overview", "detail", "settings"]) $(id).hidden = id !== view;
  $("tabs").hidden = view === "gate";
  for (const a of $("tabs").querySelectorAll("a")) {
    if (a.dataset.view === view || (view === "detail" && a.dataset.view === "overview")) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
}

function route() {
  if (!state.user) return;
  const h = location.hash;
  if (h.startsWith("#app/")) {
    renderDetail(decodeURIComponent(h.slice(5)));
    show("detail");
  } else if (h === "#settings") {
    renderSettings();
    show("settings");
  } else {
    renderOverview();
    show("overview");
  }
  window.scrollTo(0, 0);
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

async function boot() {
  $("google-signin").addEventListener("click", () => owner.signInWithGoogle().catch((err) => ($("gate-error").textContent = err?.message || String(err))));
  $("gate-signout").addEventListener("click", () => owner.signOutGoogle());
  $("signout").addEventListener("click", () => owner.signOutGoogle());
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
