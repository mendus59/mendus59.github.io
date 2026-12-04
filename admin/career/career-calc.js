// Math for the Professional Development page: how well each posting fits the profile, what it would likely pay,
// how risky a move is in today's job market, and which skills would open better-paid jobs. Pure functions (testable
// in Node). No numbers live here: the profile is private/career_profile, current pay comes from the Compensation tab
// (private/fin_comp), postings and the job market from the daily career sync.

import { LEVELS, FAMILIES, skillLabel } from "./extract.js";

const sum = (a) => a.reduce((s, v) => s + v, 0);
const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
export const median = (a) => {
  const s = [...a].sort((x, y) => x - y);
  if (!s.length) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

// Skill levels: 1 = some, 2 = solid, 3 = expert. Seeded from the public résumé; edited on the Profile tab.
export const DEFAULT_PROFILE = {
  skills: { python: 3, django: 3, drf: 3, js: 2, rest: 3, sql: 2, agile: 2, iam: 3, saml: 3, oidc: 3, scim: 3, sso: 3, sgnl: 2, okta: 3, ping: 2, mfa: 2, ldap: 1, authz: 2, splunk: 2, servicenow: 2, integ: 3, lead: 2, shell: 1, linux: 1, cicd: 1, iga: 1, workday: 1 },
  years: 8,
  level: 2, // index into LEVELS: Senior
  manage: false, // open to people-manager roles
  families: ["identity", "security", "integration", "software"],
  remote: true,
  wa: true,
  relocate: false,
  clearance: false,
  considerable: 15, // % more total pay that counts as a considerable raise
  otherPct: 12, // assumed bonus + stock at a new employer, % of base, when the posting only states base pay
  stability: 5, // % a move must pay just to be worth the hassle and the probation risk in a normal market
  horizon: 2, // years over which forfeited unvested stock is counted against a new job's pay
  current: {}, // manual fallback when the Compensation tab is empty: { base, bonusPct, ltiPct, unvested }
  hidden: [], // jobs marked "not interested": "company|title"
  boards: [], // extra job boards: [ats, slug, name] (Workday: [ "workday", tenant, name, dc, site ])
  boardsOff: [], // "ats:slug" of built-in boards to skip
  searches: [], // extra search words for Workday, Amazon and remote boards
  skipSkills: [], // skills never to suggest
};

export const withDefaults = (p) => ({ ...DEFAULT_PROFILE, ...(p || {}), skills: { ...(p?.skills || DEFAULT_PROFILE.skills) } });

// ---------- current pay ----------

// { base, bonus, lti, total, unvested, title, source } from the Compensation tab's analysis (comp-calc analyze +
// project + vest schedules), or the manual numbers on the Profile tab.
export function currentPay({ rows, proj, schedules }, prof) {
  const last = rows?.at(-1);
  const m = prof.current || {};
  if (last) {
    const base = last.after;
    const bonusPct = proj?.bonusPct ?? (last.bonus && last.before ? last.bonus / last.before : 0);
    const ltiPct = proj?.ltiPct ?? (last.lti && last.before ? last.ltiAll / last.before : 0);
    const unvested = sum((schedules || []).map((s) => s.unvested?.value ?? s.unvested?.award ?? 0));
    return { base, bonus: base * bonusPct, lti: base * ltiPct, total: base * (1 + bonusPct + ltiPct), unvested, title: last.r.title || "", source: "comp" };
  }
  if (+m.base) {
    const base = +m.base,
      b = (+m.bonusPct || 0) / 100,
      l = (+m.ltiPct || 0) / 100;
    return { base, bonus: base * b, lti: base * l, total: base * (1 + b + l), unvested: +m.unvested || 0, title: "", source: "manual" };
  }
  return null;
}

// ---------- job market ----------

const last = (s) => (s?.length ? s.at(-1) : null);
const ago = (s, months) => (s?.length > months ? s[s.length - 1 - months] : null);
const lerp = (x, lo, hi) => clamp((x - lo) / (hi - lo));

// How hard the market is on job seekers in this field, 0 (hot) to 1 (cold), with the parts that make it up.
export function marketTemp(m) {
  if (!m) return null;
  const parts = [];
  const tech = m.tech?.rate ?? null;
  const prof = last(m.prof)?.[1] ?? null;
  const nat = last(m.unrate)?.[1] ?? null;
  // Field unemployment: CompTIA's tech occupation rate, else professional & related occupations (runs lower).
  if (tech !== null) parts.push({ key: "field", w: 0.35, v: lerp(tech, 2, 5.5), text: `Tech occupation unemployment ${tech.toFixed(1)}%` });
  else if (prof !== null) parts.push({ key: "field", w: 0.35, v: lerp(prof, 1.6, 4.5), text: `Professional occupations unemployment ${prof.toFixed(1)}%` });
  if (nat !== null) parts.push({ key: "national", w: 0.15, v: lerp(nat, 3.6, 6.5), text: `National unemployment ${nat.toFixed(1)}%` });
  // Direction: national unemployment against 12 months ago.
  const nat12 = ago(m.unrate, 12)?.[1];
  if (nat !== null && nat12 != null) parts.push({ key: "trend", w: 0.1, v: lerp(nat - nat12, -0.4, 0.8), text: `National rate ${nat - nat12 >= 0 ? "up" : "down"} ${Math.abs(nat - nat12).toFixed(1)} pts in a year` });
  // Demand: Indeed's software development postings (Feb 2020 = 100) and their 3-month direction.
  const sw = m.indeed?.software;
  const swNow = last(sw)?.[1];
  if (swNow != null) {
    parts.push({ key: "postings", w: 0.3, v: lerp(130 - swNow, 0, 75), text: `Software job postings at ${Math.round(swNow)}% of early 2020` });
    const sw13 = sw.length > 13 ? sw[sw.length - 14][1] : null;
    if (sw13) parts.push({ key: "postTrend", w: 0.1, v: lerp(-(swNow / sw13 - 1), -0.1, 0.15), text: `Postings ${swNow >= sw13 ? "up" : "down"} ${Math.abs((swNow / sw13 - 1) * 100).toFixed(0)}% in 3 months` });
  }
  if (!parts.length) return null;
  const w = sum(parts.map((p) => p.w));
  const v = sum(parts.map((p) => p.v * p.w)) / w;
  const label = v < 0.3 ? "Strong for job seekers" : v < 0.5 ? "Balanced" : v < 0.7 ? "Soft" : "Weak for job seekers";
  return { v, label, parts, tech, prof, nat };
}

// The raise a move has to clear before it's worth giving up a stable job: the profile's base hurdle plus up to 15
// points more as the market gets colder (a lost new job is harder to replace).
export const hurdle = (temp, prof) => (+prof.stability || 0) / 100 + 0.15 * (temp?.v ?? 0.4);

// ---------- one job ----------

const GENERIC = new Set(["agile", "lead", "rest", "sql", "linux", "shell", "cicd", "design", "js"]);

const normal = (z) => {
  // Standard normal CDF (Abramowitz-Stegun).
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989423 * Math.exp((-z * z) / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return z > 0 ? 1 - p : p;
};

// Base pay estimate with its uncertainty: the posted range, else the same company's postings, else the market.
export function payEstimate(job, tables) {
  if (job.pay) {
    const mid = (job.pay.lo + job.pay.hi) / 2;
    return { mid, sd: Math.max((job.pay.hi - job.pay.lo) / 4, mid * 0.04), src: "posted", note: "Range stated in the posting" };
  }
  const co = tables?.co?.[job.co];
  const pick = (q, extra, src, note) => (q && q[0] >= 1 ? { mid: q[2], sd: Math.max((q[3] - q[1]) / 1.35, q[2] * 0.06) + q[2] * extra, src, note } : null);
  return (
    (co?.[`${job.fam}|${job.lvl}`]?.[0] >= 2 && pick(co[`${job.fam}|${job.lvl}`], 0.05, "company", `${job.co}'s posted pay for ${co[`${job.fam}|${job.lvl}`][0]} similar roles`)) ||
    (co?.[`*|${job.lvl}`]?.[0] >= 3 && pick(co[`*|${job.lvl}`], 0.08, "company", `${job.co}'s posted pay for ${co[`*|${job.lvl}`][0]} ${LEVELS[job.lvl]} engineering roles`)) ||
    (tables?.mk?.[`${job.fam}|${job.lvl}`]?.[0] >= 5 && pick(tables.mk[`${job.fam}|${job.lvl}`], 0.1, "market", `Market pay for ${LEVELS[job.lvl]} ${FAMILIES[job.fam]} roles`)) ||
    (tables?.mk?.[`*|${job.lvl}`] && pick(tables.mk[`*|${job.lvl}`], 0.14, "market", `Market pay for ${LEVELS[job.lvl]} engineering roles`)) ||
    null
  );
}

// Fit: required skills covered, nice-to-haves, years and level. tier: "qualified" | "almost" | "reach".
export function fit(job, prof) {
  const have = new Set(Object.entries(prof.skills || {}).filter(([, v]) => v > 0).map(([k]) => k));
  // A posting that names few skills says little: then everything it mentions counts as the requirement.
  const all = [...new Set([...(job.req || []), ...(job.pref || []), ...(job.ment || [])])];
  const req = (job.req || []).length >= 3 ? job.req : all;
  const covered = (s) => have.has(s) || (job.alt || []).some((g) => g.includes(s) && g.some((x) => have.has(x)));
  const missing = req.filter((s) => !covered(s));
  // Matches that say something about the role (not just Agile, Linux, SQL or REST, which most postings mention).
  const overlap = all.filter((s) => have.has(s) && !GENERIC.has(s)).length;
  const prefMissing = (job.pref || []).filter((s) => !covered(s) && !req.includes(s));
  const reqCov = req.length ? (req.length - missing.length) / req.length : 0.6;
  const prefCov = job.pref?.length ? (job.pref.length - prefMissing.length) / job.pref.length : 0.5;
  const yrsGap = job.yrs ? Math.max(0, job.yrs - prof.years) : 0;
  let lvlGap = job.lvl - prof.level;
  if (job.lvl >= 5 && !prof.manage) lvlGap = 9; // people-manager roles only when the profile says so
  if (job.lvl < 5 && prof.level >= 5) lvlGap = Math.min(lvlGap, 0);
  if (job.mg && !prof.manage) lvlGap = Math.max(lvlGap, 2);
  const allow = Math.max(1, Math.floor(req.length * 0.25));
  const gaps = [];
  if (missing.length) gaps.push(`${missing.length} required skill${missing.length > 1 ? "s" : ""}`);
  if (yrsGap > 0) gaps.push(`${yrsGap} more year${yrsGap > 1 ? "s" : ""} of experience`);
  if (lvlGap > 0 && lvlGap < 9) gaps.push(`${LEVELS[job.lvl]} level`);
  let tier;
  if (job.cl && !prof.clearance) tier = "reach";
  else if (overlap < 2) tier = "reach"; // nothing in it lines up with the profile's skills
  else if (missing.length <= allow && yrsGap <= 1 && (lvlGap <= 0 || (lvlGap === 1 && missing.length === 0 && yrsGap === 0))) tier = "qualified";
  else if (lvlGap <= 1 && yrsGap <= 3 && missing.length <= Math.max(3, Math.ceil(req.length * 0.5))) tier = "almost";
  else tier = "reach";
  const score = 0.7 * reqCov + 0.2 * prefCov + 0.1 * (yrsGap === 0 ? 1 : 0) - (lvlGap > 0 ? 0.1 * Math.min(lvlGap, 3) : 0);
  // Few skills found means the posting says little about what it wants: the fit is a guess.
  const sure = all.length >= 4;
  return { tier, score, missing, prefMissing, reqCov, yrsGap, lvlGap, gaps, overlap, sure };
}

// Can the profile take this job where it is?
export function placeOk(job, prof) {
  if (prof.relocate) return true;
  if (job.rem === 2) return prof.remote !== false;
  return !!job.wa && prof.wa !== false;
}

// Pay comparison for one job. Totals are yearly: base + assumed bonus/stock, against current base + bonus + LTI,
// with forfeited unvested stock spread over the horizon. chance = probability the job pays more than staying;
// clears = probability it pays more than the hurdle; safe = the 25th-percentile outcome minus the hurdle.
export function money(job, est, cur, prof, h) {
  if (!est || !cur?.total) return null;
  const other = Math.max(0, +prof.otherPct || 0) / 100;
  const total = est.mid * (1 + other);
  const sd = Math.sqrt((est.sd * (1 + other)) ** 2 + (est.mid * 0.06) ** 2);
  const forfeit = (cur.unvested || 0) / Math.max(1, +prof.horizon || 2);
  const net = total - forfeit;
  const gain = net / cur.total - 1;
  const gainSd = sd / cur.total;
  const p25 = gain - 0.674 * gainSd;
  const chance = normal(gain / gainSd);
  const clears = normal((gain - h) / gainSd);
  const safe = p25 - h;
  const considerable = (+prof.considerable || 15) / 100;
  let verdict;
  if (gain <= 0) verdict = { key: "cut", text: "Pays less", cls: "neg" };
  else if (safe < 0) verdict = { key: "risky", text: "Not worth the risk", cls: "amb" };
  else if (gain >= considerable) verdict = { key: "strong", text: "Strong upside", cls: "pos" };
  else verdict = { key: "some", text: "Some upside", cls: "pos" };
  return { total, sd, gain, gainSd, p25, chance, clears, safe, forfeit, verdict };
}

// ---------- everything ----------

export function analyzeAll({ jobs, tables, market, cur, prof }) {
  const temp = marketTemp(market);
  const h = hurdle(temp, prof);
  const hidden = new Set(prof.hidden || []);
  const fams = new Set(prof.families?.length ? prof.families : Object.keys(FAMILIES));
  const rows = [];
  for (const j of jobs) {
    if (!fams.has(j.fam)) continue;
    if (!placeOk(j, prof)) continue;
    const key = `${j.co}|${j.t}`;
    const f = fit(j, prof);
    let est = payEstimate(j, tables);
    // Leveling risk: a step-up job may well be offered one level lower, so blend in what that level pays there.
    if (est && f.lvlGap === 1) {
      const lower = payEstimate({ ...j, pay: null, lvl: prof.level }, tables);
      if (lower && lower.mid < est.mid) est = { ...est, mid: (est.mid + lower.mid) / 2, sd: Math.sqrt((est.sd ** 2 + lower.sd ** 2) / 2) + (est.mid - lower.mid) / 2, note: `${est.note}, blended half and half with ${LEVELS[prof.level]} pay in case it's offered a level lower`, leveled: true };
    }
    const m = money(j, est, cur, prof, h);
    rows.push({ j, key, hidden: hidden.has(key), fit: f, est, m });
  }
  const live = rows.filter((r) => !r.hidden);
  const qualified = live.filter((r) => r.fit.tier === "qualified");
  const almost = live.filter((r) => r.fit.tier === "almost");
  const byPay = (a, b) => (b.m?.safe ?? -9) - (a.m?.safe ?? -9) || (b.m?.gain ?? -9) - (a.m?.gain ?? -9);
  // Top lists only take postings that say enough about their requirements to trust the fit.
  const top = qualified.filter((r) => r.m?.verdict.key === "strong" && r.fit.sure).sort(byPay);
  const some = qualified.filter((r) => r.m?.verdict.key === "some" && r.fit.sure).sort(byPay);
  const risky = qualified.filter((r) => r.m?.verdict.key === "risky").sort((a, b) => b.m.gain - a.m.gain);

  // Where current pay sits among the jobs the profile qualifies for (expected totals).
  const totals = qualified.filter((r) => r.m).map((r) => r.m.total);
  const below = cur?.total ? totals.filter((t) => t < cur.total).length : 0;
  const pct = totals.length ? below / totals.length : null;

  // Skills that would open better-paid jobs: missing required skills of "almost" jobs that pay more than now,
  // weighted by how much more and shared among the job's missing skills; plus missing nice-to-haves of better-paid
  // qualified jobs (a third of the weight).
  const skip = new Set(prof.skipSkills || []);
  const skills = new Map();
  const add = (s, r, w, kind) => {
    if (skip.has(s)) return;
    const e = skills.get(s) || { id: s, w: 0, jobs: [], unlock: 0, totals: [] };
    e.w += w;
    if (!e.jobs.includes(r)) {
      e.jobs.push(r);
      e.totals.push(r.m.total);
    }
    if (kind === "unlock") e.unlock++;
    skills.set(s, e);
  };
  for (const r of almost) {
    if (!r.m || r.m.gain <= 0) continue;
    const miss = r.fit.missing;
    if (!miss.length) continue;
    // Would this job become qualified with each missing skill alone? (only skills are short, not years/level)
    const onlySkills = r.fit.yrsGap <= 1 && r.fit.lvlGap <= 0;
    for (const s of miss) add(s, r, Math.max(0.02, r.m.gain) / miss.length, onlySkills && miss.length - 1 <= Math.max(1, Math.floor((r.j.req || []).length * 0.25)) ? "unlock" : "");
  }
  for (const r of qualified) {
    if (!r.m || r.m.gain <= 0) continue;
    for (const s of r.fit.prefMissing) add(s, r, (Math.max(0.02, r.m.gain) / Math.max(1, r.fit.prefMissing.length)) / 3, "");
  }
  const skillList = [...skills.values()]
    .map((e) => ({ ...e, med: median(e.totals), jobs: e.jobs.sort(byPay) }))
    .sort((a, b) => b.w - a.w);

  return { rows, live, qualified, almost, top, some, risky, temp, hurdle: h, pct, totals, skills: skillList, medianQualified: median(totals) };
}

// One paragraph that sums it all up, from the numbers (no AI).
export function assessment(a, cur, prof, fmt) {
  const out = [];
  const t = a.temp;
  if (t) {
    const field = t.tech !== null ? `tech unemployment is ${t.tech.toFixed(1)}%` : t.prof !== null ? `unemployment in professional occupations is ${t.prof.toFixed(1)}%` : "";
    out.push(`The job market for your field looks ${t.label.toLowerCase()}${field ? `: ${field}` : ""}${t.nat !== null ? ` against ${t.nat.toFixed(1)}% nationally` : ""}. A move should pay at least ${Math.round(a.hurdle * 100)}% more than you make now to be worth giving up a stable job.`);
  }
  if (!cur) {
    out.push("Add your current pay on the Compensation tab (or on Profile here) to compare jobs with it.");
    return out.join(" ");
  }
  if (a.pct !== null) {
    const p = Math.round(a.pct * 100);
    out.push(`You're paid more than ${p}% of the ${a.qualified.length} open jobs you qualify for${a.medianQualified ? ` (their typical total is ${fmt(a.medianQualified)} against your ${fmt(cur.total)})` : ""}.`);
  }
  if (a.top.length) out.push(`${a.top.length} of them would likely pay considerably more even after the risk, led by ${a.top[0].j.t} at ${a.top[0].j.co} (about ${Math.round(a.top[0].m.gain * 100)}% more).`);
  else if (a.some.length) out.push(`None clears a considerable raise after the risk, but ${a.some.length} would likely pay somewhat more.`);
  else out.push(a.risky.length ? `${a.risky.length} pay more on paper, but not by enough to justify the risk in this market.` : "None of them is likely to pay more than your current job.");
  if (cur.unvested > 0) out.push(`Leaving would forfeit about ${fmt(cur.unvested)} of unvested stock, counted against each job over ${prof.horizon || 2} years.`);
  const s = a.skills.slice(0, 3).map((x) => skillLabel(x.id));
  if (s.length) out.push(`The skills that would open the most better-paid jobs: ${s.join(", ")}.`);
  return out.join(" ");
}
