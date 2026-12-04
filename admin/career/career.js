// Professional Development: open jobs that fit the résumé profile, what they'd likely pay against the current W-2 job
// (from the Compensation tab), how risky a move is in today's job market, and which skills would open better-paid
// jobs. This public file holds no numbers. It reads owner-only Firestore docs:
//   private/career_profile   skills, years, preferences (saved from the Profile tab)
//   private/career_jobs(_N)  postings, private/career_pay pay tables, private/career_market labor market
//                            (written every morning by .github/workflows/career-sync.yml → scripts/career/sync.mjs)
//   private/fin_comp, private/fin_market   current pay and stock prices from /admin/finance (read only)

import * as owner from "../owner.js";
import { SKILLS, LEARN, LEVELS, FAMILIES, skillLabel } from "./extract.js";
import { withDefaults, currentPay, analyzeAll, assessment } from "./career-calc.js";
import { analyze, project, grantsOf, vestSchedule } from "../finance/comp-calc.js";

const $ = (id) => document.getElementById(id);
const REPO = "mendus59/mendus59.github.io";
const WORKFLOW = "career-sync.yml";
const VIEWS = ["overview", "jobs", "skills", "market", "profile"];
const state = { user: null, profile: null, meta: null, jobs: [], tables: null, market: null, comp: null, finMarket: null, a: null, cur: null, filt: { tier: "qualified", fam: "", verdict: "", q: "", hidden: false, sort: "safe", dir: -1, n: 60 }, open: null };

// ---------- helpers ----------

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const safeHref = (u) => (/^https:\/\//.test(u || "") ? esc(u) : "#");
const k$ = (n) => (n == null || !isFinite(n) ? "–" : Math.abs(n) >= 1e6 ? `$${(n / 1e6).toFixed(2)}M` : `$${Math.round(n / 1000)}k`);
const pct = (x, d = 0) => (x == null || !isFinite(x) ? "–" : `${x >= 0 ? "+" : "−"}${Math.abs(x * 100).toFixed(d)}%`);
const pct0 = (x) => (x == null ? "–" : `${Math.round(x * 100)}%`);
const today = () => new Date().toISOString().slice(0, 10);
const when = (iso) => (iso ? new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "never");

async function readJsonDoc(id) {
  const d = await owner.readDoc("private", id);
  if (!d?.json) return null;
  try {
    return JSON.parse(d.json);
  } catch {
    return null;
  }
}

async function saveProfile(next) {
  state.profile = withDefaults(next);
  await owner.writeDoc("private", "career_profile", { json: JSON.stringify(state.profile) });
  recompute();
}

// ---------- data ----------

async function loadData() {
  const [profile, meta, tables, market, comp, finMarket] = await Promise.all([
    readJsonDoc("career_profile"),
    readJsonDoc("career_jobs"),
    readJsonDoc("career_pay").catch(() => null),
    readJsonDoc("career_market").catch(() => null),
    readJsonDoc("fin_comp").catch(() => null),
    readJsonDoc("fin_market").catch(() => null),
  ]);
  state.profile = withDefaults(profile);
  state.meta = meta;
  state.tables = tables;
  state.market = market;
  state.comp = comp;
  state.finMarket = finMarket;
  const parts = meta?.parts ? await Promise.all(Array.from({ length: meta.parts }, (_, i) => readJsonDoc(`career_jobs_${i}`).catch(() => null))) : [];
  state.jobs = parts.flatMap((p) => p?.jobs || []);
  recompute();
}

function compNow() {
  const comp = state.comp;
  if (!comp?.reviews?.length) return {};
  const S = { ...comp.settings };
  const cpi = state.finMarket?.cpi || null;
  const rows = analyze(comp.reviews, cpi);
  const lastR = rows.at(-1);
  const stocks = [...new Set([...(comp.stocks || []), ...comp.reviews.map((r) => r.sym).filter(Boolean)])];
  const defaults = { sym: S.sym || stocks[0] || "", vestYears: S.vestYears || lastR?.r.vestYears || 3, vestPer: S.vestPer || lastR?.r.vestPer || 1 };
  const opt = (v) => (v !== undefined && v !== "" ? +v / 100 : undefined);
  const proj = project(rows, { years: 1, raise: opt(S.raise), bonusPct: opt(S.bonusPct), ltiPct: opt(S.ltiPct), inflation: 0.03 });
  const schedules = rows.flatMap((x) => grantsOf(x, defaults)).map((g) => vestSchedule(g, state.finMarket?.stocks?.[g.sym], today(), 0));
  return { rows, proj, schedules };
}

function recompute() {
  const prof = state.profile;
  state.cur = currentPay(compNow(), prof);
  state.a = analyzeAll({ jobs: state.jobs, tables: state.tables, market: state.market, cur: state.cur, prof });
}

// ---------- shared bits ----------

function syncBar() {
  const at = state.meta?.at;
  return `<div class="cr-top"><div><span class="cr-asof">Jobs and market data from ${esc(when(at))}${state.meta?.count ? ` · ${state.meta.count.toLocaleString("en-US")} US engineering postings` : ""}</span></div>
    <div class="btn-row"><button id="runSync" class="btn btn-sm" type="button">Update now</button></div></div>
    <p id="syncMsg" class="cr-note" role="status"></p>`;
}

function wireSync(root) {
  const btn = root.querySelector("#runSync");
  if (!btn) return;
  btn.addEventListener("click", async () => {
    const msg = root.querySelector("#syncMsg");
    btn.disabled = true;
    msg.className = "cr-note";
    msg.textContent = "Starting the job sync…";
    try {
      await startWorkflow();
      const before = state.meta?.at || "";
      msg.textContent = "Reading job boards (takes about 3 minutes)…";
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 15000));
        const m = await readJsonDoc("career_jobs").catch(() => null);
        if (m?.at && m.at !== before) {
          msg.textContent = "Updated.";
          await loadData();
          route();
          return;
        }
      }
      msg.textContent = "Still running. Check the Career sync run under the repo's Actions tab.";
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

const verdictPill = (m) => (m ? `<span class="cr-pill ${m.verdict.cls}">${esc(m.verdict.text)}</span>` : `<span class="cr-pill">No pay data</span>`);
const tierText = { qualified: "Qualified", almost: "Almost", reach: "Reach" };
const srcText = { posted: "posted range", company: "company estimate", market: "market estimate" };

function jobCell(r) {
  const j = r.j;
  const segs = j.loc.split(/[·;|]/).map((x) => x.trim()).filter(Boolean);
  const where = j.rem === 2 ? "Remote" : (j.wa && segs.find((x) => /\b(?:WA|Washington|Seattle|Bellevue|Redmond|Kirkland|Tacoma|Everett|Bothell)\b/.test(x) && !/D\.?C\.?/.test(x))) || segs[0] || "";
  const stretch = (r.fit.lvlGap === 1 ? ` <span class="cr-pill">Step up</span>` : "") + (r.fit.sure ? "" : ` <span class="cr-pill" title="The posting names few skills, so the fit is a guess">Few details</span>`);
  return `<td class="cr-job"><a href="${safeHref(j.u)}" target="_blank" rel="noopener">${esc(j.t)}</a>${stretch}<small>${esc(j.co)} · ${esc(where)}${j.via ? ` · via ${esc(j.via)}` : ""}</small></td>`;
}

function payCell(r) {
  if (!r.m) return `<td class="cr-num">–</td>`;
  return `<td class="cr-num">${k$(r.m.total)}<small>± ${k$(r.m.sd)} · ${esc(srcText[r.est.src])}</small></td>`;
}

function jobRow(r, cols = "full") {
  const m = r.m;
  const gain = m ? `<td class="cr-num ${m.gain >= 0 ? "pos" : "neg"}">${pct(m.gain)}<small>${pct0(m.chance)} chance it pays more</small></td>` : `<td>–</td>`;
  const clears = m ? `<td class="cr-num">${pct0(m.clears)}</td>` : `<td>–</td>`;
  const fitCell = `<td class="cr-num">${tierText[r.fit.tier]}<small>${r.fit.gaps.length ? esc(r.fit.gaps.join(", ")) : "meets the asks"}</small></td>`;
  return `<tr class="cr-row${r.hidden ? " is-hidden" : ""}" tabindex="0" data-key="${esc(r.key)}">${jobCell(r)}${cols === "full" ? fitCell : ""}${payCell(r)}${gain}${clears}<td>${verdictPill(m)}</td></tr>`;
}

function chips(ids, have, alt = []) {
  if (!ids?.length) return `<span class="muted">none found</span>`;
  const ok = (s) => have.has(s) || alt.some((g) => g.includes(s) && g.some((x) => have.has(x)));
  return `<ul class="cr-chips">${ids.map((s) => `<li class="${ok(s) ? "have" : "miss"}">${esc(skillLabel(s))}</li>`).join("")}</ul>`;
}

function detailRow(r, span) {
  const j = r.j;
  const have = new Set(Object.entries(state.profile.skills).filter(([, v]) => v > 0).map(([k]) => k));
  const m = r.m;
  const cur = state.cur;
  const money = m
    ? `<p><b>Pay:</b> ${r.est.src === "posted" ? `posted base ${k$(j.pay.lo)}–${k$(j.pay.hi)}` : `${esc(r.est.note)}: base about ${k$(r.est.mid)}`}, plus an assumed ${state.profile.otherPct}% bonus and stock = <b>${k$(m.total)}</b> a year (likely ${k$(m.total - m.sd)}–${k$(m.total + m.sd)}).
       Against your ${k$(cur.total)}${m.forfeit ? ` and ${k$(m.forfeit)} a year of forfeited unvested stock` : ""}: ${pct(m.gain)} expected, ${pct(m.p25)} in a weaker outcome (25th percentile).
       ${pct0(m.clears)} chance it beats the ${Math.round(state.a.hurdle * 100)}% the market says a move should pay.</p>`
    : `<p>No pay stated and no comparable postings to estimate from${cur ? "" : ", and no current pay to compare with"}.</p>`;
  return `<tr class="cr-detail"><td colspan="${span}">
    ${money}
    <p><b>Required:</b> ${chips((j.req || []).length >= 3 ? j.req : [...new Set([...(j.req || []), ...(j.pref || []), ...(j.ment || [])])], have, j.alt)}</p>
    ${j.pref?.length && (j.req || []).length >= 3 ? `<p><b>Nice to have:</b> ${chips(j.pref, have, j.alt)}</p>` : ""}
    <p class="muted">${j.yrs ? `Asks for ${j.yrs}+ years. ` : ""}${esc(LEVELS[j.lvl])} · ${esc(FAMILIES[j.fam])}${j.at ? ` · posted ${esc(j.at)}` : ""} · ${esc(j.loc)}</p>
    <div class="btn-row"><a class="btn btn-sm" href="${safeHref(j.u)}" target="_blank" rel="noopener">Open posting</a><button class="btn btn-sm" type="button" data-hide="${esc(r.key)}">${r.hidden ? "Show again" : "Not interested"}</button></div>
  </td></tr>`;
}

function wireRows(root, list, span, redraw) {
  root.querySelectorAll(".cr-row").forEach((tr) => {
    const toggle = (e) => {
      if (e.target.closest("a,button")) return;
      state.open = state.open === tr.dataset.key ? null : tr.dataset.key;
      redraw();
    };
    tr.addEventListener("click", toggle);
    tr.addEventListener("keydown", (e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), toggle(e)));
  });
  root.querySelectorAll("[data-hide]").forEach((b) =>
    b.addEventListener("click", async () => {
      const key = b.dataset.hide;
      const hidden = new Set(state.profile.hidden || []);
      if (hidden.has(key)) hidden.delete(key);
      else hidden.add(key);
      b.disabled = true;
      await saveProfile({ ...state.profile, hidden: [...hidden] });
      redraw();
    }),
  );
}

function tableOf(list, cols = "full") {
  const span = cols === "full" ? 6 : 5;
  const head = `<tr><th>Job</th>${cols === "full" ? "<th>Fit</th>" : ""}<th>Est. total pay</th><th>vs. now</th><th>Clears risk bar</th><th>Verdict</th></tr>`;
  const body = list.map((r) => jobRow(r, cols) + (state.open === r.key ? detailRow(r, span) : "")).join("");
  return `<div class="cr-scroll"><table class="cr-table">${head}${body}</table></div>`;
}

// ---------- overview ----------

function renderOverview() {
  const root = $("overview");
  const a = state.a,
    cur = state.cur,
    prof = state.profile;
  if (!state.meta) {
    root.innerHTML = `<div class="panel">${syncBar()}<h2>No job data yet</h2><p>The daily job sync hasn't run yet. Press <b>Update now</b> (or wait for tomorrow morning's run) to read the job boards and the labor market.</p></div>`;
    wireSync(root);
    return;
  }
  const t = a.temp;
  const tiles = [
    [cur ? k$(cur.total) : "–", "Your total pay", cur ? `${cur.source === "comp" ? "from the Compensation tab" : "entered on Profile"}: base + bonus + LTI` : "add it on Compensation"],
    [k$(a.medianQualified), "Typical job you qualify for", `${a.qualified.length} jobs, estimated total`],
    [a.pct === null ? "–" : `${Math.round(a.pct * 100)}%`, "Of those you out-earn", "share paying less than you"],
    [String(a.top.length), "Considerable raises", `≥ ${prof.considerable}% and still worth the risk`],
    [t ? t.label : "–", "Job market", t ? `move needs ≥ ${Math.round(a.hurdle * 100)}% more pay` : ""],
    [String(a.almost.length), "Almost qualified", "a skill or two short"],
  ];
  const top = (a.top.length ? a.top : a.some).slice(0, 10);
  const topTitle = a.top.length ? `Top jobs for a considerable raise` : a.some.length ? "Jobs with some upside" : "Best-paying jobs you qualify for";
  const fallback = a.qualified.filter((r) => r.m).sort((x, y) => y.m.gain - x.m.gain).slice(0, 5);
  const skills = a.skills.slice(0, 6);
  root.innerHTML = `
    <div class="panel">${syncBar()}
      <h2 class="cr-h">Where you stand</h2>
      <p class="cr-lead">${esc(assessment(a, cur, prof, k$))}</p>
      <div class="cr-tiles">${tiles.map(([b, s, sm]) => `<div class="cr-tile"><b>${esc(b)}</b><span>${esc(s)}</span><small>${esc(sm)}</small></div>`).join("")}</div>
    </div>
    <div class="panel">
      <h2 class="cr-h">${topTitle}</h2>
      ${top.length || fallback.length ? tableOf(top.length ? top : fallback, "short") : `<p>No jobs you qualify for with pay data yet.</p>`}
      <p class="cr-note">Totals are base pay plus an assumed ${prof.otherPct}% bonus and stock (Profile tab), against your base + bonus + LTI${cur?.unvested ? `, less ${k$(cur.unvested / (prof.horizon || 2))} a year of unvested stock you'd forfeit` : ""}. "Clears risk bar" is the chance the job pays at least ${Math.round(a.hurdle * 100)}% more, the raise this job market says a move needs. Click a row for the details.</p>
      ${a.risky.length ? `<p class="cr-note">${a.risky.length} more pay more on paper but not enough to justify the risk: see the Jobs tab.</p>` : ""}
    </div>
    <div class="panel">
      <h2 class="cr-h">Top skills to add</h2>
      ${skills.length ? `<ul class="cr-skills">${skills.map(skillCard).join("")}</ul>` : `<p>No better-paid near-miss jobs right now.</p>`}
      <p class="cr-note">Ranked by how many better-paid jobs list the skill as a requirement you don't have yet and how much more they pay. Only jobs that pay more than you make now count.</p>
    </div>`;
  wireSync(root);
  wireRows(root, top, 5, renderOverview);
}

function skillCard(s) {
  const learn = LEARN[s.id];
  const ex = s.jobs.slice(0, 5);
  return `<li class="cr-skill"><h3><span>${esc(skillLabel(s.id))}</span><span class="cr-pill">${s.jobs.length} better-paid job${s.jobs.length === 1 ? "" : "s"}${s.unlock ? ` · ${s.unlock} need only this` : ""}</span></h3>
    <p>Typical total pay of those jobs: <b>${k$(s.med)}</b>${state.cur ? ` (${pct(s.med / state.cur.total - 1)} vs. now)` : ""}.${learn ? ` <span class="muted">Learn: ${esc(learn)}.</span>` : ""}</p>
    <details><summary>Jobs it opens</summary><ul>${ex.map((r) => `<li><a href="${safeHref(r.j.u)}" target="_blank" rel="noopener">${esc(r.j.t)}</a> · ${esc(r.j.co)} · ${k$(r.m.total)} (${pct(r.m.gain)})${r.fit.missing.length > 1 ? ` <span class="muted">also needs ${esc(r.fit.missing.filter((x) => x !== s.id).map(skillLabel).join(", "))}</span>` : ""}</li>`).join("")}</ul></details></li>`;
}

// ---------- jobs ----------

const SORTS = {
  safe: (r) => r.m?.safe ?? -9,
  gain: (r) => r.m?.gain ?? -9,
  total: (r) => r.m?.total ?? 0,
  fit: (r) => r.fit.score,
  date: (r) => r.j.at || "",
};

function renderJobs() {
  const root = $("jobs");
  const f = state.filt;
  const q = f.q.trim().toLowerCase();
  let list = state.a.rows.filter((r) => (f.hidden || !r.hidden) && (!f.tier || r.fit.tier === f.tier) && (!f.fam || r.j.fam === f.fam) && (!f.verdict || r.m?.verdict.key === f.verdict) && (!q || `${r.j.t} ${r.j.co} ${r.j.loc}`.toLowerCase().includes(q)));
  const key = SORTS[f.sort] || SORTS.safe;
  list.sort((x, y) => (key(x) > key(y) ? 1 : key(x) < key(y) ? -1 : 0) * f.dir);
  const shown = list.slice(0, f.n);
  const opt = (v, label, cur) => `<option value="${v}"${v === cur ? " selected" : ""}>${esc(label)}</option>`;
  root.innerHTML = `<div class="panel">
    <div class="cr-filters">
      <label>Fit<select id="fTier">${opt("", "All", f.tier)}${opt("qualified", `Qualified (${state.a.qualified.length})`, f.tier)}${opt("almost", `Almost (${state.a.almost.length})`, f.tier)}${opt("reach", "Reach", f.tier)}</select></label>
      <label>Role<select id="fFam">${opt("", "All", f.fam)}${Object.entries(FAMILIES).map(([k, v]) => opt(k, v, f.fam)).join("")}</select></label>
      <label>Verdict<select id="fVerdict">${opt("", "All", f.verdict)}${opt("strong", "Strong upside", f.verdict)}${opt("some", "Some upside", f.verdict)}${opt("risky", "Not worth the risk", f.verdict)}${opt("cut", "Pays less", f.verdict)}</select></label>
      <label>Sort<select id="fSort">${opt("safe", "Risk-adjusted upside", f.sort)}${opt("gain", "Expected raise", f.sort)}${opt("total", "Total pay", f.sort)}${opt("fit", "Best fit", f.sort)}${opt("date", "Newest", f.sort)}</select></label>
      <label>Search<input id="fQ" type="search" value="${esc(f.q)}" placeholder="title, company, place"></label>
      <label class="check"><input id="fHidden" type="checkbox"${f.hidden ? " checked" : ""}> Show "not interested"</label>
    </div>
    <p class="cr-note">${list.length.toLocaleString("en-US")} jobs where you'd work (${state.profile.relocate ? "anywhere in the US" : "remote or in Washington"}).</p>
    ${tableOf(shown)}
    ${list.length > shown.length ? `<div class="btn-row cr-mt"><button id="more" class="btn btn-sm" type="button">Show ${Math.min(60, list.length - shown.length)} more</button></div>` : ""}
    <p class="cr-note">Job data from company job boards (Greenhouse, Lever, Ashby, Workday, Amazon Jobs) and remote job boards <a href="https://himalayas.app/jobs" target="_blank" rel="noopener">Himalayas</a>, <a href="https://jobicy.com" target="_blank" rel="noopener">Jobicy</a> and <a href="https://remotive.com" target="_blank" rel="noopener">Remotive</a>. Skills and pay are read from each posting by keyword rules, so check the posting before applying.</p>
  </div>`;
  const set = (k, v) => {
    state.filt[k] = v;
    state.filt.n = 60;
    renderJobs();
  };
  root.querySelector("#fTier").addEventListener("change", (e) => set("tier", e.target.value));
  root.querySelector("#fFam").addEventListener("change", (e) => set("fam", e.target.value));
  root.querySelector("#fVerdict").addEventListener("change", (e) => set("verdict", e.target.value));
  root.querySelector("#fSort").addEventListener("change", (e) => {
    state.filt.dir = -1;
    set("sort", e.target.value);
  });
  root.querySelector("#fHidden").addEventListener("change", (e) => set("hidden", e.target.checked));
  const qi = root.querySelector("#fQ");
  let tmr;
  qi.addEventListener("input", () => {
    clearTimeout(tmr);
    tmr = setTimeout(() => {
      state.filt.q = qi.value;
      renderJobs();
      const n = $("fQ");
      n.focus();
      n.setSelectionRange(n.value.length, n.value.length);
    }, 250);
  });
  root.querySelector("#more")?.addEventListener("click", () => {
    state.filt.n += 60;
    renderJobs();
  });
  wireRows(root, shown, 6, renderJobs);
}

// ---------- skills ----------

function renderSkills() {
  const root = $("skills");
  const a = state.a;
  const list = a.skills.slice(0, 25);
  const skip = state.profile.skipSkills || [];
  root.innerHTML = `<div class="panel">
    <h2 class="cr-h">Skills that would open better-paid jobs</h2>
    <p class="cr-note cr-mt0">From the ${a.almost.length} jobs you almost qualify for and the nice-to-haves of jobs you do, counting only jobs that pay more than you make now.</p>
    ${list.length ? `<ul class="cr-skills cr-mt">${list.map((s) => skillCard(s).replace("</h3>", ` <button class="btn btn-sm" type="button" data-skip="${esc(s.id)}">Don't suggest</button></h3>`)).join("")}</ul>` : "<p>Nothing to suggest right now.</p>"}
    ${skip.length ? `<p class="cr-note">Not suggested: ${skip.map((s) => `${esc(skillLabel(s))} <button class="btn btn-sm" type="button" data-unskip="${esc(s)}">Undo</button>`).join(" ")}</p>` : ""}
  </div>`;
  root.querySelectorAll("[data-skip]").forEach((b) => b.addEventListener("click", async () => {
    b.disabled = true;
    await saveProfile({ ...state.profile, skipSkills: [...new Set([...skip, b.dataset.skip])] });
    renderSkills();
  }));
  root.querySelectorAll("[data-unskip]").forEach((b) => b.addEventListener("click", async () => {
    b.disabled = true;
    await saveProfile({ ...state.profile, skipSkills: skip.filter((s) => s !== b.dataset.unskip) });
    renderSkills();
  }));
}

// ---------- market ----------

// A line chart on one axis: series = [{ name, cls, pts: [[label, value]] }] sharing x labels (by index of the longest).
function lineChart(series, { unit = "", w = 720, h = 220 } = {}) {
  const xs = [...new Set(series.flatMap((s) => s.pts.map((p) => p[0])))].sort();
  if (xs.length < 2) return "<p class='muted'>Not enough data yet.</p>";
  const vals = series.flatMap((s) => s.pts.map((p) => p[1]));
  let lo = Math.min(...vals),
    hi = Math.max(...vals);
  const pad = (hi - lo) * 0.1 || 1;
  lo = Math.max(0, lo - pad);
  hi = hi + pad;
  const L = 36,
    R = 110,
    T = 10,
    B = 22;
  const X = (i) => L + (i / (xs.length - 1)) * (w - L - R);
  const Y = (v) => T + (1 - (v - lo) / (hi - lo)) * (h - T - B);
  const raw = (hi - lo) / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((f) => f * mag).find((x) => x >= raw);
  lo = Math.floor(lo / step) * step;
  hi = Math.ceil(hi / step) * step;
  let g = "";
  for (let v = lo; v <= hi + step / 2; v += step) {
    g += `<line class="viz-grid" x1="${L}" x2="${w - R}" y1="${Y(v)}" y2="${Y(v)}"/><text class="viz-tick" x="${L - 6}" y="${Y(v) + 4}" text-anchor="end">${+v.toFixed(step < 1 ? 1 : 0)}${unit}</text>`;
  }
  const years = xs.map((x, i) => [x.slice(0, 4), i]).filter(([y], i, a) => i === 0 || y !== a[i - 1][0]);
  for (const [y, i] of years.slice(1)) g += `<text class="viz-tick" x="${X(i)}" y="${h - 6}" text-anchor="middle">${y}</text>`;
  const idx = new Map(xs.map((x, i) => [x, i]));
  const ends = [];
  for (const s of series) {
    if (!s.pts.length) continue;
    g += `<path class="ln ${s.cls}" d="${s.pts.map((p, i) => `${i ? "L" : "M"}${X(idx.get(p[0])).toFixed(1)},${Y(p[1]).toFixed(1)}`).join("")}"/>`;
    const lp = s.pts.at(-1);
    ends.push({ y: Y(lp[1]), text: `${s.name} ${lp[1].toFixed(1)}${unit}` });
  }
  ends.sort((a, b) => a.y - b.y);
  for (let i = 1; i < ends.length; i++) if (ends[i].y - ends[i - 1].y < 13) ends[i].y = ends[i - 1].y + 13;
  for (const e of ends) g += `<text class="viz-end" x="${w - R + 6}" y="${e.y + 4}">${esc(e.text)}</text>`;
  // hover columns
  const colW = (w - L - R) / (xs.length - 1);
  xs.forEach((x, i) => {
    const vals2 = series.map((s) => [s.name, s.pts.find((p) => p[0] === x)?.[1]]).filter((v) => v[1] != null);
    const tip = `${x}|${vals2.map(([n, v]) => `${n}: ${v.toFixed(1)}${unit}`).join("|")}`;
    g += `<rect class="hit" x="${X(i) - colW / 2}" y="${T}" width="${colW}" height="${h - T - B}" data-tip="${esc(tip)}" tabindex="-1"/><line class="cross" x1="${X(i)}" x2="${X(i)}" y1="${T}" y2="${h - B}"/>`;
  });
  return `<svg class="viz" viewBox="0 0 ${w} ${h}" role="img">${g}</svg><ul class="cr-key">${series.map((s) => `<li><i class="${s.cls}"></i>${esc(s.name)}</li>`).join("")}</ul>`;
}

function wireTips(root) {
  const tip = $("tip");
  root.querySelectorAll("[data-tip]").forEach((el) => {
    el.addEventListener("mousemove", (e) => {
      const [head, ...rest] = el.dataset.tip.split("|");
      tip.innerHTML = `<b>${esc(head)}</b>${rest.map(esc).join("<br>")}`;
      tip.hidden = false;
      const x = Math.min(e.clientX + 14, innerWidth - tip.offsetWidth - 8);
      tip.style.left = `${x}px`;
      tip.style.top = `${e.clientY + 14}px`;
    });
    el.addEventListener("mouseleave", () => (tip.hidden = true));
  });
}

function renderMarket() {
  const root = $("market");
  const m = state.market;
  const t = state.a.temp;
  if (!m) {
    root.innerHTML = `<div class="panel"><p>No job market data yet. It arrives with the first job sync.</p></div>`;
    return;
  }
  const cut = (s, n = 48) => (s || []).slice(-n);
  const rate = [
    { name: "National", cls: "s1", pts: cut(m.unrate) },
    { name: "Professional occupations", cls: "s2", pts: cut(m.prof) },
    { name: "Bachelor's degree+", cls: "s3", pts: cut(m.ba) },
  ];
  if ((m.techHist || []).length >= 2) rate.push({ name: "Tech occupations", cls: "s4", pts: m.techHist.map((h) => [h.seen.slice(0, 7), h.rate]) });
  const ind = m.indeed || {};
  const post = [
    { name: "Software dev", cls: "s1", pts: (ind.software || []).map(([d, v]) => [d, v]) },
    { name: "All jobs", cls: "s2", pts: (ind.all || []).map(([d, v]) => [d, v]) },
    { name: "IT systems", cls: "s3", pts: (ind.itsys || []).map(([d, v]) => [d, v]) },
    { name: "Data & analytics", cls: "s4", pts: (ind.data || []).map(([d, v]) => [d, v]) },
  ].filter((s) => s.pts.length);
  const src = Object.entries(m.sources || {}).map(([k, v]) => `${k}: ${v === "ok" ? "ok" : "failed"}`).join(" · ");
  root.innerHTML = `
    <div class="panel">
      <h2 class="cr-h">How hard is it to find a job right now?</h2>
      ${t ? `<p class="cr-lead"><b>${esc(t.label)}.</b> A move should pay at least <b>${Math.round(state.a.hurdle * 100)}%</b> more than you make now: your ${state.profile.stability}% base bar plus up to 15 points as the market cools.</p>
      <div class="cr-meter" aria-hidden="true"><i data-pos="${(t.v * 100).toFixed(1)}"></i></div><div class="cr-meter-scale"><span>Strong for job seekers</span><span>Balanced</span><span>Weak</span></div>
      <ul class="cr-parts">${t.parts.map((p) => `<li>${esc(p.text)} <span class="muted">(${p.v < 0.34 ? "good for you" : p.v < 0.67 ? "neutral" : "bad for you"}, weight ${Math.round(p.w * 100)}%)</span></li>`).join("")}</ul>` : "<p>Not enough data yet.</p>"}
      ${m.tech ? `<p class="cr-note">Tech occupation unemployment ${m.tech.rate}%${m.tech.yearAgo ? ` (${m.tech.yearAgo}% a year earlier)` : ""} from CompTIA's monthly analysis of BLS data: <a href="${safeHref(m.tech.url)}" target="_blank" rel="noopener">${esc(m.tech.title)}</a>.</p>` : ""}
    </div>
    <div class="panel"><h2 class="cr-h">Unemployment rate</h2>${lineChart(rate, { unit: "%" })}
      <p class="cr-note">BLS via FRED: national (UNRATE), professional and related occupations (LNU04032217, not seasonally adjusted) and bachelor's degree and higher (LNS14027662). Tech occupations from CompTIA, one point per monthly report since this page started tracking it.</p></div>
    <div class="panel"><h2 class="cr-h">Job postings (Feb 2020 = 100)</h2>${post.length ? lineChart(post) : "<p class='muted'>No data yet.</p>"}
      <p class="cr-note">Indeed Hiring Lab job postings index, US, weekly. Software development postings are the clearest read on demand for your role.</p></div>
    <p class="cr-note">Last update ${esc(when(m.at))}. Sources: ${esc(src)}.</p>`;
  root.querySelectorAll("[data-pos]").forEach((el) => (el.style.left = `${el.dataset.pos}%`));
  wireTips(root);
}

// ---------- profile ----------

const CATS = { id: "Identity & access", sec: "Security", lang: "Languages", web: "Web & APIs", arch: "Architecture", data: "Data", cloud: "Cloud & ops", ent: "Enterprise platforms", ai: "AI / ML", work: "Ways of working" };

function renderProfile() {
  const root = $("profile");
  const p = state.profile;
  const cur = state.cur;
  const lvlSel = (id, v) => `<select data-k="${id}">${["–", "Some", "Solid", "Expert"].map((l, i) => `<option value="${i}"${i === (v || 0) ? " selected" : ""}>${l}</option>`).join("")}</select>`;
  const byCat = {};
  for (const [id, [label, cat]] of Object.entries(SKILLS)) (byCat[cat] ||= []).push([id, label]);
  const num = (k, label, hint, step = 1) => `<label>${label}<input type="number" step="${step}" data-n="${k}" value="${esc(p[k])}"><small>${hint}</small></label>`;
  const chk = (k, label) => `<label class="check"><input type="checkbox" data-c="${k}"${p[k] ? " checked" : ""}> ${label}</label>`;
  const curText = cur?.source === "comp" ? `From the <a href="admin/finance/#comp">Compensation tab</a>: base ${k$(cur.base)}, bonus ${k$(cur.bonus)}, LTI ${k$(cur.lti)} a year, ${k$(cur.unvested)} unvested stock.` : "The Compensation tab has no reviews yet, so the numbers below are used.";
  root.innerHTML = `<div class="panel"><form id="profForm" class="cr-form">
    <h2 class="cr-h">You</h2>
    <div class="cr-form-row">
      ${num("years", "Years of professional experience", "compared with each posting's \"N+ years\"")}
      <label>Current level<select data-n="level">${LEVELS.slice(0, 5).map((l, i) => `<option value="${i}"${i === +p.level ? " selected" : ""}>${l}</option>`).join("")}</select><small>one level up shows as a step up</small></label>
    </div>
    <div class="cr-inline">${chk("manage", "Open to people-manager roles")} ${chk("clearance", "Hold a security clearance")}</div>
    <h2 class="cr-h">Roles and places</h2>
    <div class="cr-inline">${Object.entries(FAMILIES).map(([k, v]) => `<label class="check"><input type="checkbox" data-fam="${k}"${p.families.includes(k) ? " checked" : ""}> ${esc(v)}</label>`).join("")}</div>
    <div class="cr-inline">${chk("remote", "Remote (US)")} ${chk("wa", "On-site or hybrid in Washington")} ${chk("relocate", "Would relocate anywhere in the US")}</div>
    <h2 class="cr-h">Skills</h2>
    <p class="cr-note cr-mt0">Seeded from your résumé. Anything above "–" counts as having the skill.</p>
    ${Object.entries(byCat).map(([cat, list]) => `<p class="cr-cat">${esc(CATS[cat] || cat)}</p><div class="cr-skillset">${list.map(([id, label]) => `<label>${esc(label)} ${lvlSel(id, p.skills[id])}</label>`).join("")}</div>`).join("")}
    <h2 class="cr-h">How to weigh a move</h2>
    <div class="cr-form-row">
      ${num("considerable", "Considerable raise (%)", "what counts as a top job")}
      ${num("stability", "Base risk bar (%)", "raise a move needs in a normal market; the market adds up to 15 more")}
      ${num("otherPct", "Assumed bonus + stock at a new job (% of base)", "postings usually state base pay only")}
      ${num("horizon", "Years to spread forfeited stock over", "unvested stock you'd leave behind")}
    </div>
    <h2 class="cr-h">Current pay</h2>
    <p class="cr-note cr-mt0">${curText}</p>
    ${cur?.source === "comp" ? "" : `<div class="cr-form-row">
      <label>Base salary<input type="number" data-cur="base" value="${esc(p.current.base ?? "")}"></label>
      <label>Bonus (% of base)<input type="number" data-cur="bonusPct" value="${esc(p.current.bonusPct ?? "")}"></label>
      <label>LTI / stock a year (% of base)<input type="number" data-cur="ltiPct" value="${esc(p.current.ltiPct ?? "")}"></label>
      <label>Unvested stock<input type="number" data-cur="unvested" value="${esc(p.current.unvested ?? "")}"></label></div>`}
    <h2 class="cr-h">Where jobs come from</h2>
    <p class="cr-note cr-mt0">About 95 company job boards (identity and security companies, Seattle-area and big employers) plus three remote job boards, read every morning. Add a company whose careers page is on Greenhouse, Lever or Ashby (the slug is the name in its job board address, like <code>boards.greenhouse.io/<b>okta</b></code>).</p>
    ${(p.boards || []).length ? `<ul class="cr-boards">${p.boards.map((b, i) => `<li>${esc(b[2] || b[1])} <span class="muted">(${esc(b[0])}: ${esc(b[1])})</span> <button class="btn btn-sm" type="button" data-rmboard="${i}">Remove</button></li>`).join("")}</ul>` : ""}
    <div class="cr-inline"><select id="bAts"><option value="greenhouse">Greenhouse</option><option value="lever">Lever</option><option value="ashby">Ashby</option></select><input id="bSlug" placeholder="slug"><input id="bName" placeholder="Company name"><button id="bAdd" class="btn btn-sm" type="button">Add board</button></div>
    <label>Extra search words <small>for Workday, Amazon and the remote boards, comma-separated</small><input id="searches" value="${esc((p.searches || []).join(", "))}"></label>
    <div class="btn-row"><button class="btn btn-primary" type="submit">Save profile</button></div>
    <p id="profMsg" class="cr-note" role="status"></p>
    <p class="cr-note">New boards and search words take effect at the next job sync (Update now on the Overview).</p>
  </form></div>`;
  const form = root.querySelector("#profForm");
  const collect = () => {
    const n = { ...state.profile, skills: { ...state.profile.skills }, current: { ...state.profile.current } };
    form.querySelectorAll("[data-k]").forEach((s) => {
      const v = +s.value;
      if (v > 0) n.skills[s.dataset.k] = v;
      else delete n.skills[s.dataset.k];
    });
    form.querySelectorAll("[data-n]").forEach((i) => i.value !== "" && Number.isFinite(+i.value) && (n[i.dataset.n] = +i.value));
    form.querySelectorAll("[data-c]").forEach((i) => (n[i.dataset.c] = i.checked));
    n.families = [...form.querySelectorAll("[data-fam]")].filter((i) => i.checked).map((i) => i.dataset.fam);
    form.querySelectorAll("[data-cur]").forEach((i) => {
      if (i.value === "") delete n.current[i.dataset.cur];
      else n.current[i.dataset.cur] = +i.value;
    });
    n.searches = form.querySelector("#searches").value.split(",").map((s) => s.trim()).filter(Boolean).slice(0, 12);
    return n;
  };
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const msg = form.querySelector("#profMsg");
    try {
      await saveProfile(collect());
      msg.textContent = "Saved. The other tabs now use this profile.";
    } catch (err) {
      msg.textContent = err?.message || String(err);
    }
  });
  form.querySelector("#bAdd").addEventListener("click", async () => {
    const ats = form.querySelector("#bAts").value;
    const slug = form.querySelector("#bSlug").value.trim().toLowerCase();
    const name = form.querySelector("#bName").value.trim() || slug;
    if (!/^[a-z0-9-]{2,60}$/.test(slug)) return (form.querySelector("#profMsg").textContent = "The slug is the short name in the board's address, letters and dashes only.");
    await saveProfile({ ...collect(), boards: [...(state.profile.boards || []), [ats, slug, name.slice(0, 60)]] });
    renderProfile();
  });
  form.querySelectorAll("[data-rmboard]").forEach((b) =>
    b.addEventListener("click", async () => {
      const boards = [...state.profile.boards];
      boards.splice(+b.dataset.rmboard, 1);
      await saveProfile({ ...collect(), boards });
      renderProfile();
    }),
  );
}

// ---------- views & sign-in ----------

function show(view) {
  for (const id of ["gate", ...VIEWS]) $(id).hidden = id !== view;
  $("tabs").hidden = view === "gate";
  for (const a of $("tabs").querySelectorAll("a")) {
    if (a.dataset.view === view) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
}

function route() {
  if (!state.user) return;
  const v = location.hash.slice(1);
  const view = VIEWS.includes(v) ? v : "overview";
  ({ overview: renderOverview, jobs: renderJobs, skills: renderSkills, market: renderMarket, profile: renderProfile })[view]();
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
  window.addEventListener("hashchange", () => {
    route();
    window.scrollTo(0, 0);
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

if (!globalThis.__CAREER_TEST__) boot();
export { state, recompute, route, renderOverview };
