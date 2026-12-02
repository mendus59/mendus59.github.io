// App status & usage sync for /admin/apps/ (run by .github/workflows/apps-sync.yml). No dependencies: Node 22's fetch and crypto.
//
// For every app shown on the public projects page (data/projects.json, cards without "hidden"), it collects:
//   - GitHub: stars, forks (and who forked), commits (total, per day for 90 days, latest), releases and download counts,
//     the latest run of each Actions workflow, and repo traffic (views and clones, which GitHub keeps for 14 days only).
//   - The live site: HTTP status and response time, and which Firebase project its web config points at.
//   - Firebase Authentication: user accounts (total, sign-ups per day, active in the last 7/30 days). Counts only.
// It writes owner-only Firestore docs:
//   private/apps_status    the latest numbers for every app (one JSON string field, "json")
//   private/apps_hist_YYYY one entry per day per app (traffic, stars, forks, users, downloads), so totals keep
//                          accumulating after GitHub's 14-day traffic window has passed
// and reads private/apps_config (set in the Apps tab): { firebase: { <slug>: "<project id>" | "none" } }.
//
// This repo is public, so its logs are too: the log shows step names and HTTP codes only, never counts or user data.

import { createSign } from "node:crypto";
import { readFile } from "node:fs/promises";

const env = process.env;
const OWNER = "mendus59";
const log = (msg) => console.log(msg);

// DRY_RUN=<folder> (local testing): skip Firebase and write the docs as JSON files into that folder instead.
const DRY = env.DRY_RUN || "";

if (!env.FIREBASE_SERVICE_ACCOUNT && !DRY) {
  log("Apps sync isn't set up yet (FIREBASE_SERVICE_ACCOUNT is missing). Nothing to do.");
  process.exit(0);
}

// ---------- Google: Firestore and Identity Toolkit over REST, as the service account ----------

const sa = DRY ? { project_id: "dry-run", client_email: "dry-run" } : JSON.parse(env.FIREBASE_SERVICE_ACCOUNT);
const DB = `https://firestore.googleapis.com/v1/projects/${sa.project_id}/databases/(default)/documents`;
let googleAccess = null;

async function googleToken() {
  if (googleAccess) return googleAccess;
  const now = Math.floor(Date.now() / 1000);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const unsigned = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({
    iss: sa.client_email,
    scope: "https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/identitytoolkit https://www.googleapis.com/auth/cloud-platform",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  })}`;
  const sig = createSign("RSA-SHA256").update(unsigned).sign(sa.private_key, "base64url");
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${sig}` }),
  });
  if (!res.ok) throw new Error(`Google sign-in for the service account failed (HTTP ${res.status}).`);
  googleAccess = (await res.json()).access_token;
  return googleAccess;
}

async function fs(method, path, body) {
  const res = await fetch(`${DB}/${path}`, {
    method,
    headers: { Authorization: `Bearer ${await googleToken()}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 404 && method === "GET") return null;
  if (!res.ok) throw new Error(`Firestore ${method} ${path.split("/")[0]}/… failed (HTTP ${res.status}).`);
  return res.status === 204 ? null : res.json();
}

async function readJson(path) {
  if (DRY) return null;
  const doc = await fs("GET", path);
  const s = doc?.fields?.json?.stringValue;
  try {
    return s ? JSON.parse(s) : null;
  } catch {
    return null;
  }
}
const writeJson = async (path, data) =>
  DRY ? (await import("node:fs/promises")).writeFile(`${DRY}/${path.replace("/", "_")}.json`, JSON.stringify(data, null, 1)) : fs("PATCH", path, { fields: { json: { stringValue: JSON.stringify(data) }, updatedAt: { timestampValue: new Date().toISOString() } } });

// ---------- GitHub ----------

// APPS_GITHUB_TOKEN (fine-grained, Administration: Read-only on the app repos) unlocks traffic; without it the
// workflow's own token still reads everything public.
const GH_TOKEN = env.APPS_GITHUB_TOKEN || env.GITHUB_TOKEN;
const hasTrafficToken = !!env.APPS_GITHUB_TOKEN;

async function gh(path, { raw = false } = {}) {
  const res = await fetch(`https://api.github.com/${path}`, {
    headers: {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "patmendus-apps-sync",
      ...(GH_TOKEN ? { Authorization: `Bearer ${GH_TOKEN}` } : {}),
    },
  });
  if (raw) return res;
  if (!res.ok) {
    const e = new Error(`GitHub ${path.split("?")[0].split("/").slice(3).join("/") || "repo"} HTTP ${res.status}`);
    e.status = res.status;
    throw e;
  }
  return res.json();
}

async function ghPages(path, max = 10) {
  const out = [];
  for (let page = 1; page <= max; page++) {
    const sep = path.includes("?") ? "&" : "?";
    const batch = await gh(`${path}${sep}per_page=100&page=${page}`);
    out.push(...batch);
    if (batch.length < 100) break;
  }
  return out;
}

const day = (d) => new Date(d).toISOString().slice(0, 10);
const daysAgo = (n) => new Date(Date.now() - n * 864e5);

async function totalCommits(repo, branch) {
  const res = await gh(`repos/${OWNER}/${repo}/commits?sha=${encodeURIComponent(branch)}&per_page=1`, { raw: true });
  if (res.status === 409) return 0; // empty repository
  if (!res.ok) throw Object.assign(new Error(`GitHub commits HTTP ${res.status}`), { status: res.status });
  const last = (res.headers.get("link") || "").match(/[?&]page=(\d+)>; rel="last"/);
  if (last) return +last[1];
  return (await res.json()).length;
}

async function githubFor(repo) {
  const r = await gh(`repos/${OWNER}/${repo}`);
  const out = {
    repo,
    url: r.html_url,
    stars: r.stargazers_count,
    forks: r.forks_count,
    watchers: r.subscribers_count,
    openIssues: r.open_issues_count,
    pushedAt: r.pushed_at,
    createdAt: r.created_at,
    branch: r.default_branch,
    archived: r.archived,
  };

  out.commitsTotal = await totalCommits(repo, r.default_branch);
  const recent = await ghPages(`repos/${OWNER}/${repo}/commits?sha=${encodeURIComponent(r.default_branch)}&since=${daysAgo(90).toISOString()}`, 5);
  const perDay = {};
  for (const c of recent) {
    const d = day(c.commit.committer?.date || c.commit.author?.date);
    perDay[d] = (perDay[d] || 0) + 1;
  }
  out.commitsPerDay = perDay;
  out.commits30 = recent.filter((c) => new Date(c.commit.committer?.date) >= daysAgo(30)).length;
  out.commits90 = recent.length;
  const last = recent[0] || (await gh(`repos/${OWNER}/${repo}/commits?sha=${encodeURIComponent(r.default_branch)}&per_page=1`).catch(() => []))[0];
  if (last) out.lastCommit = { sha: last.sha.slice(0, 7), date: last.commit.committer?.date, message: last.commit.message.split("\n")[0].slice(0, 140), url: last.html_url };

  if (r.forks_count) {
    const forks = await ghPages(`repos/${OWNER}/${repo}/forks?sort=newest`, 2);
    out.forkList = forks.slice(0, 30).map((f) => ({ owner: f.owner.login, url: f.html_url, createdAt: f.created_at, pushedAt: f.pushed_at, stars: f.stargazers_count }));
  }

  const releases = await gh(`repos/${OWNER}/${repo}/releases?per_page=30`).catch(() => []);
  if (releases.length) {
    out.downloads = releases.reduce((s, rel) => s + rel.assets.reduce((a, x) => a + x.download_count, 0), 0);
    const latest = releases.find((x) => !x.draft) || releases[0];
    out.latestRelease = { tag: latest.tag_name, date: latest.published_at, url: latest.html_url, downloads: latest.assets.reduce((a, x) => a + x.download_count, 0) };
  }

  // Latest run of each workflow on the default branch, so a broken deploy shows up.
  const runs = await gh(`repos/${OWNER}/${repo}/actions/runs?branch=${encodeURIComponent(r.default_branch)}&per_page=40&exclude_pull_requests=true`).catch(() => null);
  if (runs) {
    const seen = new Map();
    for (const run of runs.workflow_runs) {
      if (seen.has(run.workflow_id)) continue;
      seen.set(run.workflow_id, { name: run.name, status: run.status, conclusion: run.conclusion, date: run.updated_at, url: run.html_url, event: run.event });
    }
    out.workflows = [...seen.values()];
  }

  if (hasTrafficToken) {
    try {
      const [views, clones, refs, paths] = await Promise.all([
        gh(`repos/${OWNER}/${repo}/traffic/views`),
        gh(`repos/${OWNER}/${repo}/traffic/clones`),
        gh(`repos/${OWNER}/${repo}/traffic/popular/referrers`),
        gh(`repos/${OWNER}/${repo}/traffic/popular/paths`),
      ]);
      out.traffic = {
        views: Object.fromEntries(views.views.map((v) => [day(v.timestamp), [v.count, v.uniques]])),
        clones: Object.fromEntries(clones.clones.map((v) => [day(v.timestamp), [v.count, v.uniques]])),
        views14: views.count,
        uniques14: views.uniques,
        clones14: clones.count,
        cloners14: clones.uniques,
        referrers: refs.slice(0, 10).map((x) => ({ name: x.referrer, count: x.count, uniques: x.uniques })),
        paths: paths.slice(0, 10).map((x) => ({ path: x.path, count: x.count, uniques: x.uniques })),
      };
    } catch (e) {
      out.trafficError = e.status === 403 ? "token-denied" : `HTTP ${e.status || "error"}`;
    }
  } else out.trafficError = "no-token";
  return out;
}

// ---------- live site ----------

const FIREBASE_RE = /([a-z0-9-]{4,40})\.firebaseapp\.com|projectId["']?\s*:\s*["']([a-z0-9-]{4,40})["']/;

async function siteFor(url) {
  const out = { url };
  const t0 = Date.now();
  try {
    const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(20000), headers: { "User-Agent": "patmendus-apps-sync" } });
    out.status = res.status;
    out.ms = Date.now() - t0;
    out.ok = res.ok;
    const html = await res.text();
    // Find the Firebase project in the page or its scripts (same site only, a few levels of imports).
    const base = new URL(res.url);
    const seen = new Set();
    const queue = [[html, base]];
    let found = null;
    while (queue.length && seen.size < 40 && !found) {
      const [text, from] = queue.shift();
      const m = text.match(FIREBASE_RE);
      if (m) {
        found = m[1] || m[2];
        break;
      }
      for (const s of text.matchAll(/(?:src=|href=|import\(|from\s*|import\s*)["'`]([^"'`]+\.m?js)["'`]/g)) {
        let u;
        try {
          u = new URL(s[1], from);
        } catch {
          continue;
        }
        if (u.host !== base.host || seen.has(u.href)) continue;
        seen.add(u.href);
        const js = await fetch(u, { signal: AbortSignal.timeout(15000) }).then((r) => (r.ok ? r.text() : "")).catch(() => "");
        queue.push([js, u]);
      }
    }
    if (found) out.firebaseProject = found;
  } catch (e) {
    out.ok = false;
    out.status = 0;
    out.error = e.name === "TimeoutError" ? "timeout" : "unreachable";
  }
  return out;
}

// ---------- Firebase Authentication user counts ----------

async function firebaseUsers(projectId) {
  const token = await googleToken();
  const signups = {};
  let total = 0,
    new7 = 0,
    new30 = 0,
    active7 = 0,
    active30 = 0,
    anonymous = 0,
    pageToken = "";
  const d7 = daysAgo(7).getTime(),
    d30 = daysAgo(30).getTime();
  for (let i = 0; i < 50; i++) {
    const q = new URLSearchParams({ maxResults: "1000" });
    if (pageToken) q.set("nextPageToken", pageToken);
    const res = await fetch(`https://identitytoolkit.googleapis.com/v1/projects/${projectId}/accounts:batchGet?${q}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      const e = new Error(`HTTP ${res.status} ${String(body?.error?.message || "").slice(0, 160)}`);
      e.code = res.status === 403 || /INSUFFICIENT_PERMISSION|PERMISSION_DENIED/.test(body?.error?.message || "") ? "no-access" : res.status === 404 ? "not-found" : body?.error?.message?.split(" ")[0] || `HTTP ${res.status}`;
      throw e;
    }
    const data = await res.json();
    for (const u of data.users || []) {
      total++;
      const created = +u.createdAt || 0;
      const seen = Math.max(+u.lastLoginAt || 0, Date.parse(u.lastRefreshAt || 0) || 0);
      if (!u.providerUserInfo?.length && !u.email) anonymous++;
      if (created) {
        const d = day(created);
        signups[d] = (signups[d] || 0) + 1;
        if (created >= d7) new7++;
        if (created >= d30) new30++;
      }
      if (seen >= d7) active7++;
      if (seen >= d30) active30++;
    }
    pageToken = data.nextPageToken;
    if (!pageToken) break;
  }
  return { projectId, total, new7, new30, active7, active30, anonymous, signups };
}

// ---------- GoatCounter visits (the counter script on each app) ----------

// Each app's pages are counted under its path on patmendus.com ("/Journeys/…"); apps on their own domain send
// "host/path" instead. Returns { "<path>": { "<day>": visits } } for the last `days` days, or null when not set up.
async function goatcounterVisits(days) {
  const key = env.GOATCOUNTER_API_KEY;
  if (!key) return null;
  const site = env.GOATCOUNTER_SITE || "patmendus";
  const start = day(daysAgo(days - 1));
  const end = day(Date.now());
  const out = {};
  const exclude = [];
  for (let i = 0; i < 20; i++) {
    const q = new URLSearchParams({ start, end, limit: "100", daily: "true" });
    if (exclude.length) q.set("exclude_paths", exclude.join(","));
    const res = await fetch(`https://${site}.goatcounter.com/api/v0/stats/hits?${q}`, {
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    });
    if (res.status === 429) {
      await new Promise((r) => setTimeout(r, 3000));
      continue;
    }
    if (!res.ok) {
      const why = await res.text().then((t) => t.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 160)).catch(() => "");
      throw Object.assign(new Error(`GoatCounter HTTP ${res.status} ${why}`), { status: res.status });
    }
    const data = await res.json();
    for (const h of data.hits || []) {
      if (h.event) continue;
      exclude.push(h.path_id);
      const row = (out[h.path] ||= {});
      for (const s of h.stats || []) row[s.day] = (row[s.day] || 0) + (s.daily ?? 0);
    }
    if (!data.more) break;
  }
  return out;
}

// The GoatCounter path for a live URL. GoatCounter drops the trailing slash, so patmendus.com/Journeys/ is counted
// as "/Journeys" (and its pages as "/Journeys/…"); apps on their own domain send their host as the path
// ("/hownormalisthis.com"). Compared lowercased.
const visitPrefix = (url) => {
  try {
    const u = new URL(url);
    let p = u.pathname.endsWith("/") ? u.pathname : u.pathname.replace(/[^/]*$/, "");
    if (u.host !== "patmendus.com") p = "/" + u.host + p;
    return (p.replace(/\/+$/, "") || "/").toLowerCase();
  } catch {
    return null;
  }
};

// ---------- main ----------

const pickRepo = (card) => {
  for (const l of card.links || []) {
    const m = String(l.url || "").match(/^https:\/\/github\.com\/mendus59\/([^/?#]+)/i);
    if (m) return m[1];
  }
  return null;
};
const pickLive = (card) => {
  for (const l of card.links || []) {
    const u = String(l.url || "");
    if (/^https?:\/\//.test(u) && !u.includes("github.com")) return u;
  }
  const local = (card.links || []).find((l) => !/^https?:/.test(l.url || ""));
  return local ? new URL(local.url, "https://patmendus.com/").href : null;
};

async function main() {
  const data = JSON.parse(await readFile(new URL("../../data/projects.json", import.meta.url), "utf8"));
  const cards = (data.projects || data).filter((c) => !c.hidden && (!env.ONLY || env.ONLY.split(",").includes(c.slug)));
  const config = (await readJson("private/apps_config")) || {};
  const fbOverride = config.firebase || {};
  const prev = (await readJson("private/apps_status")) || {};
  const prevBySlug = Object.fromEntries((prev.apps || []).map((a) => [a.slug, a]));

  const status = {
    syncedAt: new Date().toISOString(),
    trafficToken: hasTrafficToken,
    serviceAccount: sa.client_email,
    apps: [],
    errors: [],
  };

  // GoatCounter now and then answers with an error; try a few times before giving up for the day.
  let visits = null;
  let visitsFailed = false;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      visits = await goatcounterVisits(35);
      status.visitsSetUp = !!visits;
      delete status.visitsError;
      break;
    } catch (e) {
      status.visitsError = e.status === 401 || e.status === 403 ? "key-denied" : e.message;
      log(`GoatCounter (try ${attempt}): ${e.message}`);
      if (status.visitsError === "key-denied") break;
      await new Promise((r) => setTimeout(r, 5000 * attempt));
    }
  }
  // A temporary GoatCounter error isn't "not set up": keep the last good numbers and say they're from that sync.
  if (!visits && status.visitsError && status.visitsError !== "key-denied" && env.GOATCOUNTER_API_KEY) {
    status.visitsSetUp = true;
    status.visitsStale = prev.visitsStale || prev.syncedAt || null;
    visitsFailed = true;
  }
  const claimed = new Set();
  const visitsFor = (prefix) => {
    if (!visits || !prefix) return null;
    const daily = {};
    for (const [path, days] of Object.entries(visits)) {
      const p = path.toLowerCase();
      if (prefix === "/" || (p !== prefix && !p.startsWith(prefix + "/"))) continue;
      claimed.add(path);
      for (const [d, n] of Object.entries(days)) daily[d] = (daily[d] || 0) + n;
    }
    const sumSince = (n) => Object.entries(daily).filter(([d]) => d >= day(daysAgo(n - 1))).reduce((s, [, v]) => s + v, 0);
    return { daily, visits7: sumSince(7), visits30: sumSince(30) };
  };

  for (const card of cards) {
    const app = { slug: card.slug, name: card.name, icon: card.icon || null, category: card.category || null };
    const repo = pickRepo(card);
    const live = pickLive(card);
    log(`- ${card.slug}`);
    if (repo) {
      try {
        app.github = await githubFor(repo);
      } catch (e) {
        app.github = { repo, error: e.message };
        status.errors.push(`${card.slug}: ${e.message}`);
        log(`  GitHub failed: ${e.message}`);
      }
    }
    if (live) {
      app.site = await siteFor(live);
      app.visits = visitsFailed ? prevBySlug[card.slug]?.visits || null : visitsFor(visitPrefix(live));
    }

    const override = fbOverride[card.slug];
    const projectId = override === "none" ? null : override || app.site?.firebaseProject || prevBySlug[card.slug]?.firebase?.projectId || null;
    if (projectId && DRY) app.firebase = { projectId, error: "dry-run" };
    else if (projectId) {
      try {
        app.firebase = await firebaseUsers(projectId);
        app.firebase.source = override ? "set" : "detected";
      } catch (e) {
        app.firebase = { projectId, error: e.code || e.message, source: override ? "set" : "detected" };
        log(`  Firebase users: ${e.message}`);
      }
    }
    status.apps.push(app);
  }

  // History: one row per day per app. Traffic days come from GitHub's 14-day window (later syncs overwrite with
  // final numbers); totals are recorded once per sync day.
  const today = day(Date.now());
  const year = today.slice(0, 4);
  const hist = (await readJson(`private/apps_hist_${year}`)) || { days: {} };
  const lastYear = String(+year - 1);
  const histPrev = today.slice(5, 7) === "01" ? (await readJson(`private/apps_hist_${lastYear}`)) || { days: {} } : null;
  const put = (d, slug, fields) => {
    const h = d.startsWith(year) ? hist : d.startsWith(lastYear) && histPrev ? histPrev : null;
    if (!h) return;
    const row = (h.days[d] ||= {});
    row[slug] = { ...(row[slug] || {}), ...fields };
  };
  // Everything no app claimed is the site itself (home, About, install pages without their own card…).
  if (visits) {
    const daily = {};
    for (const [path, days] of Object.entries(visits)) {
      if (claimed.has(path)) continue;
      for (const [d, n] of Object.entries(days)) daily[d] = (daily[d] || 0) + n;
    }
    const sumSince = (n) => Object.entries(daily).filter(([d]) => d >= day(daysAgo(n - 1))).reduce((s, [, v]) => s + v, 0);
    status.siteVisits = { daily, visits7: sumSince(7), visits30: sumSince(30) };
    for (const [d, n] of Object.entries(daily)) put(d, "_site", { gv: n });
  } else if (visitsFailed && prev.siteVisits) status.siteVisits = prev.siteVisits;

  for (const a of status.apps) {
    const t = a.github?.traffic;
    if (t) {
      for (const [d, [c, u]] of Object.entries(t.views)) put(d, a.slug, { v: c, vu: u });
      for (const [d, [c, u]] of Object.entries(t.clones)) put(d, a.slug, { c, cu: u });
    }
    for (const [d, n] of Object.entries(a.visits?.daily || {})) put(d, a.slug, { gv: n });
    const g = a.github || {};
    const snap = {};
    if (g.stars != null) Object.assign(snap, { s: g.stars, f: g.forks, k: g.commitsTotal });
    if (g.downloads != null) snap.dl = g.downloads;
    if (a.firebase?.total != null) snap.u = a.firebase.total;
    if (a.site) snap.up = a.site.ok ? 1 : 0;
    put(today, a.slug, snap);
  }
  await writeJson(`private/apps_hist_${year}`, hist);
  if (histPrev) await writeJson(`private/apps_hist_${lastYear}`, histPrev);

  status.finishedAt = new Date().toISOString();
  await writeJson("private/apps_status", status);
  log(`Done: ${status.apps.length} apps, ${status.errors.length} GitHub errors.`);
}

main().catch(async (e) => {
  log(`Apps sync failed: ${e.message}`);
  process.exit(1);
});
