// Job and labor-market data for the Professional Development page (/admin/career/), run by
// .github/workflows/career-sync.yml every morning and by the page's "Update now" button. Free sources only, no keys,
// no dependencies (Node 22 fetch + crypto), no AI:
//
//   Job postings  - company job boards with public JSON APIs: Greenhouse, Lever, Ashby and Workday boards, plus
//                   Amazon's job search, and the remote-job boards Himalayas, Jobicy and Remotive (credited and
//                   linked on the page). Each posting is read by admin/career/extract.js: role family, level, years
//                   asked, required / nice-to-have skills, location and the pay range it states.
//   Pay tables    - from every posting that states pay: the middle of the range per company × role family × level and
//                   for the whole market, so postings without pay get an estimate from the same company first.
//   Labor market  - FRED (no key): national unemployment (UNRATE), professional & related occupations (LNU04032217),
//                   bachelor's degree and higher (LNS14027662). Indeed Hiring Lab's public job postings index
//                   (software development, IT systems & solutions, data & analytics, all jobs). CompTIA's monthly tech jobs report for the tech
//                   occupation unemployment rate.
//
// Writes owner-only Firestore docs (one JSON string field "json" each):
//   private/career_jobs     { at, parts }  and private/career_jobs_N { jobs: [...] } (split to stay under 1 MB a doc)
//   private/career_pay      { at, co: { company: { "fam|lvl": [n, p25, med, p75] } }, mk: { "fam|lvl": [...] } }
//   private/career_market   { at, unrate, prof, ba, indeed: {...}, tech: { rate, yearAgo, national, title, url, seen }, techHist, sources }
// Reads private/career_profile for extra boards and search words added on the page (its "boards" and "searches").
// The repo is public, so the log shows only counts per source.
//
// DRY_RUN=<folder>: skip Firebase and write the docs as JSON files into that folder.

import { createSign } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { readPosting, htmlToText } from "../../admin/career/extract.js";

const env = process.env;
const log = (m) => console.log(m);
const DRY = env.DRY_RUN || "";
const ONLY = (env.CAREER_ONLY || "").split(",").filter(Boolean); // local testing: limit to some sources

if (!env.FIREBASE_SERVICE_ACCOUNT && !DRY) {
  log("Career sync isn't set up yet (FIREBASE_SERVICE_ACCOUNT is missing). Nothing to do.");
  process.exit(0);
}

// ---------- Firestore over REST, as the service account ----------

const sa = DRY ? { project_id: "dry-run" } : JSON.parse(env.FIREBASE_SERVICE_ACCOUNT);
const DB = `https://firestore.googleapis.com/v1/projects/${sa.project_id}/databases/(default)/documents`;
let access = null;

async function googleToken() {
  if (access) return access;
  const now = Math.floor(Date.now() / 1000);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const unsigned = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iss: sa.client_email, scope: "https://www.googleapis.com/auth/datastore", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 })}`;
  const sig = createSign("RSA-SHA256").update(unsigned).sign(sa.private_key, "base64url");
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${sig}` }),
  });
  if (!res.ok) throw new Error(`Google sign-in for the service account failed (HTTP ${res.status}).`);
  access = (await res.json()).access_token;
  return access;
}

async function fsCall(method, path, body) {
  const res = await fetch(`${DB}/${path}`, {
    method,
    headers: { Authorization: `Bearer ${await googleToken()}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 404 && method === "GET") return null;
  if (!res.ok) throw new Error(`Firestore ${method} ${path} failed (HTTP ${res.status}).`);
  return res.status === 204 ? null : res.json();
}

async function readJson(id) {
  if (DRY) return null;
  const s = (await fsCall("GET", `private/${id}`))?.fields?.json?.stringValue;
  try {
    return s ? JSON.parse(s) : null;
  } catch {
    return null;
  }
}

async function writeJson(id, data) {
  const json = JSON.stringify(data);
  if (DRY) return writeFile(`${DRY}/${id}.json`, json);
  await fsCall("PATCH", `private/${id}`, { fields: { json: { stringValue: json }, updatedAt: { timestampValue: new Date().toISOString() } } });
}

// ---------- HTTP ----------

const UA = "Mozilla/5.0 (compatible; patmendus-career-sync/1.0; +https://patmendus.com)";

async function get(url, { json = true, method = "GET", body, tries = 2, timeout = 30000 } = {}) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, {
        method,
        headers: { "User-Agent": UA, Accept: json ? "application/json" : "*/*", ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeout),
      });
      if (res.status === 404 || res.status === 422) throw Object.assign(new Error(`HTTP ${res.status}`), { final: true });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return json ? await res.json() : await res.text();
    } catch (e) {
      last = e;
      if (e.final) break;
      await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
    }
  }
  throw last;
}

// Run fn over items with at most n at a time.
async function pool(items, n, fn) {
  const out = [];
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) {
        const k = i++;
        try {
          out[k] = await fn(items[k], k);
        } catch {
          out[k] = null;
        }
      }
    }),
  );
  return out;
}

// ---------- boards ----------

// [ats, slug, display name] or for Workday [ "workday", tenant, name, dc, site ]. More can be added on the page.
const BOARDS = [
  // identity & security
  ["greenhouse", "okta", "Okta"],
  ["greenhouse", "pingidentity", "Ping Identity"],
  ["lever", "saviynt", "Saviynt"],
  ["workday", "sailpoint", "SailPoint", "wd1", "SailPoint"],
  ["greenhouse", "beyondtrust", "BeyondTrust"],
  ["ashby", "delinea", "Delinea"],
  ["lever", "jumpcloud", "JumpCloud"],
  ["greenhouse", "transmitsecurity", "Transmit Security"],
  ["greenhouse", "descope", "Descope"],
  ["ashby", "workos", "WorkOS"],
  ["ashby", "persona", "Persona"],
  ["ashby", "opal", "Opal Security"],
  ["ashby", "lumos", "Lumos"],
  ["ashby", "1password", "1Password"],
  ["greenhouse", "bitwarden", "Bitwarden"],
  ["greenhouse", "yubico", "Yubico"],
  ["greenhouse", "dashlane", "Dashlane"],
  ["greenhouse", "lastpass", "LastPass"],
  ["workday", "crowdstrike", "CrowdStrike", "wd5", "crowdstrikecareers"],
  ["greenhouse", "zscaler", "Zscaler"],
  ["greenhouse", "netskope", "Netskope"],
  ["greenhouse", "cloudflare", "Cloudflare"],
  ["greenhouse", "wizinc", "Wiz"],
  ["greenhouse", "tanium", "Tanium"],
  ["greenhouse", "rubrik", "Rubrik"],
  ["greenhouse", "axonius", "Axonius"],
  ["greenhouse", "island", "Island"],
  ["greenhouse", "chainguard", "Chainguard"],
  ["greenhouse", "huntress", "Huntress"],
  ["greenhouse", "coalition", "Coalition"],
  ["greenhouse", "recordedfuture", "Recorded Future"],
  ["greenhouse", "torq", "Torq"],
  ["greenhouse", "tines", "Tines"],
  ["greenhouse", "orcasecurity", "Orca Security"],
  ["lever", "sysdig", "Sysdig"],
  ["ashby", "snyk", "Snyk"],
  ["ashby", "semgrep", "Semgrep"],
  ["ashby", "vanta", "Vanta"],
  ["ashby", "hackerone", "HackerOne"],
  ["greenhouse", "bugcrowd", "Bugcrowd"],
  // Seattle area and big employers
  ["amazon", "amazon", "Amazon"],
  ["workday", "zillow", "Zillow", "wd5", "Zillow_Group_External"],
  ["workday", "tmobile", "T-Mobile", "wd1", "External"],
  ["workday", "adobe", "Adobe", "wd5", "external_experienced"],
  ["workday", "salesforce", "Salesforce", "wd12", "External_Career_Site"],
  ["workday", "nvidia", "NVIDIA", "wd5", "NVIDIAExternalCareerSite"],
  ["workday", "workday", "Workday", "wd5", "Workday"],
  ["workday", "cisco", "Cisco", "wd5", "Cisco_Careers"],
  ["greenhouse", "smartsheet", "Smartsheet"],
  ["greenhouse", "offerup", "OfferUp"],
  ["lever", "outreach", "Outreach"],
  ["greenhouse", "databricks", "Databricks"],
  ["greenhouse", "stripe", "Stripe"],
  ["greenhouse", "datadog", "Datadog"],
  ["greenhouse", "elastic", "Elastic"],
  ["greenhouse", "gitlab", "GitLab"],
  ["greenhouse", "mongodb", "MongoDB"],
  ["greenhouse", "twilio", "Twilio"],
  ["greenhouse", "coinbase", "Coinbase"],
  ["greenhouse", "robinhood", "Robinhood"],
  ["greenhouse", "airbnb", "Airbnb"],
  ["greenhouse", "pinterest", "Pinterest"],
  ["greenhouse", "reddit", "Reddit"],
  ["greenhouse", "lyft", "Lyft"],
  ["greenhouse", "dropbox", "Dropbox"],
  ["greenhouse", "figma", "Figma"],
  ["greenhouse", "affirm", "Affirm"],
  ["greenhouse", "brex", "Brex"],
  ["greenhouse", "chime", "Chime"],
  ["greenhouse", "gusto", "Gusto"],
  ["greenhouse", "samsara", "Samsara"],
  ["greenhouse", "roblox", "Roblox"],
  ["greenhouse", "toast", "Toast"],
  ["greenhouse", "grafanalabs", "Grafana Labs"],
  ["greenhouse", "pagerduty", "PagerDuty"],
  ["greenhouse", "newrelic", "New Relic"],
  ["greenhouse", "launchdarkly", "LaunchDarkly"],
  ["greenhouse", "vercel", "Vercel"],
  ["greenhouse", "fastly", "Fastly"],
  ["greenhouse", "cribl", "Cribl"],
  ["greenhouse", "appian", "Appian"],
  ["greenhouse", "asana", "Asana"],
  ["greenhouse", "carta", "Carta"],
  ["greenhouse", "sofi", "SoFi"],
  ["greenhouse", "mercury", "Mercury"],
  ["greenhouse", "anthropic", "Anthropic"],
  ["greenhouse", "scaleai", "Scale AI"],
  ["ashby", "openai", "OpenAI"],
  ["ashby", "plaid", "Plaid"],
  ["ashby", "ramp", "Ramp"],
  ["ashby", "notion", "Notion"],
  ["ashby", "supabase", "Supabase"],
  ["ashby", "temporal", "Temporal"],
  ["ashby", "linear", "Linear"],
  ["lever", "palantir", "Palantir"],
];

// Search words for Workday, Amazon and the remote boards (company boards are read whole).
const SEARCHES = ["identity engineer", "identity access management", "IAM engineer", "security engineer", "integration engineer", "senior software engineer python", "software engineer backend"];

const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();
const isoDay = (d) => {
  const t = d ? new Date(typeof d === "number" && d < 1e12 ? d * 1000 : d) : null;
  return t && !isNaN(t) ? t.toISOString().slice(0, 10) : null;
};

// Each fetcher returns raw postings: { title, co, url, location, html|text, at, pay? }.
const FETCH = {
  async greenhouse([, slug, name]) {
    const j = await get(`https://boards-api.greenhouse.io/v1/boards/${slug}/jobs?content=true`, { timeout: 90000 });
    return (j.jobs || []).map((x) => ({ title: x.title, co: name, url: x.absolute_url, location: x.location?.name, html: x.content, at: isoDay(x.updated_at || x.first_published) }));
  },
  async lever([, slug, name]) {
    const j = await get(`https://api.lever.co/v0/postings/${slug}?mode=json`, { timeout: 90000 });
    return (j || []).map((x) => {
      const lists = (x.lists || []).map((l) => `${l.text}\n${htmlToText(l.content)}`).join("\n");
      const sr = x.salaryRange;
      const pay = sr && sr.min && sr.max && (sr.currency || "USD") === "USD" ? { lo: sr.interval === "per-hour-wage" ? sr.min * 2080 : sr.min, hi: sr.interval === "per-hour-wage" ? sr.max * 2080 : sr.max } : null;
      return { title: x.text, co: name, url: x.hostedUrl, location: [x.categories?.location, ...(x.categories?.allLocations || []), x.workplaceType].filter(Boolean).join(" · "), text: `${x.descriptionPlain || ""}\n${lists}\n${x.additionalPlain || ""}`, at: isoDay(x.createdAt), pay };
    });
  },
  async ashby([, slug, name]) {
    const j = await get(`https://api.ashbyhq.com/posting-api/job-board/${slug}?includeCompensation=true`, { timeout: 90000 });
    return (j.jobs || [])
      .filter((x) => x.isListed !== false)
      .map((x) => {
        let pay = null;
        for (const c of x.compensation?.summaryComponents || [])
          if (c.compensationType === "Salary" && (c.currencyCode || "USD") === "USD" && c.minValue && c.maxValue) pay = { lo: c.interval === "1 HOUR" ? c.minValue * 2080 : c.minValue, hi: c.interval === "1 HOUR" ? c.maxValue * 2080 : c.maxValue };
        const loc = [x.location, ...(x.secondaryLocations || []).map((l) => l.location), x.isRemote ? "Remote" : "", x.workplaceType].filter(Boolean).join(" · ");
        return { title: x.title, co: name, url: x.jobUrl, location: loc, text: `${x.descriptionPlain || htmlToText(x.descriptionHtml)}\n${x.compensation?.compensationTierSummary || ""}`, at: isoDay(x.publishedAt), pay };
      });
  },
  async workday([, tenant, name, dc, site]) {
    const base = `https://${tenant}.${dc}.myworkdayjobs.com/wday/cxs/${tenant}/${site}`;
    const seen = new Map();
    for (const q of SEARCHES)
      for (let off = 0; off < 40; off += 20) {
        const j = await get(`${base}/jobs`, { method: "POST", body: { appliedFacets: {}, limit: 20, offset: off, searchText: q } }).catch(() => null);
        for (const p of j?.jobPostings || []) if (p.externalPath && !seen.has(p.externalPath)) seen.set(p.externalPath, p);
        if (!j || (j.jobPostings || []).length < 20) break;
      }
    const list = [...seen.values()].filter((p) => readPosting({ title: p.title, text: "" }).fam);
    const out = await pool(list, 4, async (p) => {
      const d = (await get(`${base}${p.externalPath}`))?.jobPostingInfo;
      if (!d) return null;
      return { title: d.title, co: name, url: d.externalUrl || `https://${tenant}.${dc}.myworkdayjobs.com/${site}${p.externalPath}`, location: [d.location, ...(d.additionalLocations || [])].filter(Boolean).join(" · ") + (d.remoteType ? ` · ${d.remoteType}` : ""), html: d.jobDescription, at: isoDay(d.startDate) };
    });
    return out.filter(Boolean);
  },
  async amazon([, , name]) {
    const seen = new Map();
    for (const q of SEARCHES) {
      const j = await get(`https://www.amazon.jobs/en/search.json?base_query=${encodeURIComponent(q)}&result_limit=100&normalized_country_code%5B%5D=USA&sort=recent`).catch(() => null);
      for (const x of j?.jobs || []) if (!seen.has(x.id)) seen.set(x.id, x);
    }
    return [...seen.values()].map((x) => ({
      title: x.title,
      co: name,
      url: `https://www.amazon.jobs${x.job_path}`,
      location: `${x.normalized_location || x.location || ""}`,
      text: `${htmlToText(x.description)}\nBasic qualifications\n${htmlToText(x.basic_qualifications)}\nPreferred qualifications\n${htmlToText(x.preferred_qualifications)}`,
      at: isoDay(x.posted_date),
    }));
  },
};

const BOARD_SITES = {
  async himalayas() {
    const seen = new Map();
    for (const q of SEARCHES)
      for (let page = 1; page <= 3; page++) {
        const j = await get(`https://himalayas.app/jobs/api/search?q=${encodeURIComponent(q)}&country=US&page=${page}`).catch(() => null);
        for (const x of j?.jobs || []) if (!seen.has(x.applicationLink || x.guid)) seen.set(x.applicationLink || x.guid, x);
        if (!j || (j.jobs || []).length < 20) break;
        await new Promise((r) => setTimeout(r, 600));
      }
    return [...seen.values()].map((x) => ({
      title: x.title,
      co: x.companyName,
      url: x.applicationLink || `https://himalayas.app/companies/${x.companySlug}/jobs`,
      location: `Remote · ${(x.locationRestrictions || []).join(", ") || "Anywhere"}`,
      html: x.description,
      at: isoDay(x.pubDate),
      pay: x.minSalary && x.maxSalary && (x.currency || "USD") === "USD" && x.salaryPeriod !== "hourly" ? { lo: x.minSalary, hi: x.maxSalary } : null,
      via: "Himalayas",
    }));
  },
  async jobicy() {
    const j = await get("https://jobicy.com/api/v2/remote-jobs?count=100&geo=usa&industry=dev");
    const k = await get("https://jobicy.com/api/v2/remote-jobs?count=50&geo=usa&industry=security").catch(() => null);
    return [...(j.jobs || []), ...(k?.jobs || [])].map((x) => ({
      title: htmlToText(x.jobTitle),
      co: x.companyName,
      url: x.url,
      location: `Remote · ${x.jobGeo || ""}`,
      html: x.jobDescription,
      at: isoDay(x.pubDate),
      pay: x.annualSalaryMin && x.annualSalaryMax && (x.salaryCurrency || "USD") === "USD" ? { lo: +x.annualSalaryMin, hi: +x.annualSalaryMax } : null,
      via: "Jobicy",
    }));
  },
  async remotive() {
    const out = [];
    for (const q of ["identity", "security engineer", "python", "integration"]) {
      const j = await get(`https://remotive.com/api/remote-jobs?search=${encodeURIComponent(q)}&limit=100`).catch(() => null);
      for (const x of j?.jobs || [])
        out.push({ title: x.title, co: x.company_name, url: x.url, location: `Remote · ${x.candidate_required_location || ""}`, html: `${x.description}\n${x.salary || ""}`, at: isoDay(x.publication_date), via: "Remotive" });
    }
    return out;
  },
};

// ---------- labor market ----------

async function fred(id, years = 4) {
  const start = `${new Date().getUTCFullYear() - years}-01-01`;
  const csv = await get(`https://fred.stlouisfed.org/graph/fredgraph.csv?id=${id}&cosd=${start}`, { json: false, tries: 3 });
  const rows = csv
    .trim()
    .split("\n")
    .slice(1)
    .map((l) => l.split(","))
    .filter((r) => r[1] && r[1] !== ".")
    .map((r) => [r[0].slice(0, 7), +r[1]]);
  if (!rows.length) throw new Error("empty");
  return rows;
}

// Indeed Hiring Lab job postings index (Feb 1 2020 = 100), one point a week for 4 years.
async function indeed() {
  const base = "https://raw.githubusercontent.com/hiring-lab/job_postings_tracker/master/US";
  const [sector, total] = await Promise.all([get(`${base}/job_postings_by_sector_US.csv`, { json: false, timeout: 60000 }), get(`${base}/aggregate_job_postings_US.csv`, { json: false, timeout: 60000 })]);
  const since = `${new Date().getUTCFullYear() - 4}-01-01`;
  const weekly = (rows) => {
    const out = [];
    rows.sort((a, b) => a[0].localeCompare(b[0]));
    rows.forEach((r, i) => {
      if (i === rows.length - 1 || new Date(`${r[0]}T00:00:00Z`).getUTCDay() === 5) out.push([r[0], Math.round(r[1] * 10) / 10]);
    });
    return out;
  };
  const series = {};
  for (const line of sector.trim().split("\n").slice(1)) {
    const [date, , v, kind, name] = line.split(",");
    if (date < since || kind !== "total postings") continue;
    const key = { "Software Development": "software", "IT Systems & Solutions": "itsys", "Data & Analytics": "data" }[name];
    if (!key) continue;
    (series[key] ||= []).push([date, +v]);
  }
  const head = total.trim().split("\n")[0].split(",");
  const iv = head.indexOf("indeed_job_postings_index_SA") >= 0 ? head.indexOf("indeed_job_postings_index_SA") : head.indexOf("indeed_job_postings_index");
  const iVar = head.indexOf("variable");
  for (const line of total.trim().split("\n").slice(1)) {
    const c = line.split(",");
    if (c[0] < since || (iVar >= 0 && c[iVar] !== "total postings")) continue;
    (series.all ||= []).push([c[0], +c[iv]]);
  }
  const out = {};
  for (const [k, v] of Object.entries(series)) out[k] = weekly(v);
  if (!out.software?.length) throw new Error("no software series");
  return out;
}

// CompTIA's monthly "Tech Jobs Report" press release: the tech occupation unemployment rate.
async function comptia() {
  const list = await get("https://www.comptia.org/en-us/about-us/news/press-releases/", { json: false, timeout: 60000 });
  const slugs = [...new Set([...list.matchAll(/press-releases\/([A-Za-z0-9-]+)/g)].map((m) => m[1]))].filter((s) => /comptia/i.test(s) && /(tech|technology|it)-(?:employment|hiring|occupations|workforce|jobs|unemployment)|employment-data|job-postings/i.test(s));
  for (const slug of slugs.slice(0, 4)) {
    const html = await get(`https://www.comptia.org/en-us/about-us/news/press-releases/${slug}/`, { json: false }).catch(() => null);
    if (!html) continue;
    const t = htmlToText(html.replace(/\\u003c/g, "<").replace(/\\u003e/g, ">")).replace(/\s+/g, " ");
    const m = t.match(/(?:tech(?:nology)?|IT)(?: occupation)?(?: workers'?)? unemployment rate(?: for (?:IT|tech(?:nology)?) (?:workers|occupations|professionals))?[^.%]{0,60}?(\d{1,2}(?:\.\d)?)%/i) || t.match(/unemployment rate for (?:IT|tech(?:nology)?) (?:workers|occupations|professionals)[^.%]{0,60}?(\d{1,2}(?:\.\d)?)%/i);
    if (!m) continue;
    const yearAgo = t.match(/unemployment rate[^.]{0,80}?from (\d{1,2}(?:\.\d)?)% a year (?:earlier|ago)/i);
    const nat = t.match(/national (?:unemployment )?rate (?:of |at |was )?(\d{1,2}(?:\.\d)?)%/i);
    const title = slug.replace(/-/g, " ");
    return { rate: +m[1], yearAgo: yearAgo ? +yearAgo[1] : null, national: nat ? +nat[1] : null, title, url: `https://www.comptia.org/en-us/about-us/news/press-releases/${slug}/` };
  }
  throw new Error("no rate found");
}

// ---------- main ----------

const quart = (a) => {
  const s = [...a].sort((x, y) => x - y);
  const q = (p) => {
    const i = (s.length - 1) * p,
      lo = Math.floor(i);
    return Math.round(s[lo] + (s[Math.ceil(i)] - s[lo]) * (i - lo));
  };
  return [s.length, q(0.25), q(0.5), q(0.75)];
};

async function main() {
  const profile = (await readJson("career_profile").catch(() => null)) || {};
  const extra = (profile.boards || []).filter((b) => Array.isArray(b) && FETCH[b[0]] && b[1]);
  const removed = new Set(profile.boardsOff || []);
  if (Array.isArray(profile.searches)) for (const s of profile.searches) if (s && !SEARCHES.includes(s)) SEARCHES.push(String(s).slice(0, 60));
  const boards = [...BOARDS, ...extra].filter((b) => !removed.has(`${b[0]}:${b[1]}`));
  const sources = {};

  // ----- postings -----
  const raw = [];
  const want = (name) => !ONLY.length || ONLY.includes(name);
  await pool(
    boards.filter((b) => want(b[0])),
    6,
    async (b) => {
      try {
        const got = await FETCH[b[0]](b);
        raw.push(...got);
        sources[`${b[0]}:${b[1]}`] = got.length;
      } catch (e) {
        sources[`${b[0]}:${b[1]}`] = `failed (${e.message})`;
      }
    },
  );
  for (const [name, fn] of Object.entries(BOARD_SITES)) {
    if (!want(name)) continue;
    try {
      const got = await fn();
      raw.push(...got);
      sources[name] = got.length;
    } catch (e) {
      sources[name] = `failed (${e.message})`;
    }
  }
  log(`Postings read: ${raw.length} from ${Object.keys(sources).length} sources (${Object.values(sources).filter((v) => typeof v === "string").length} failed).`);

  const jobs = [];
  const seen = new Set();
  for (const r of raw) {
    if (!r?.title || !r.url) continue;
    const p = readPosting({ title: r.title, html: r.html, text: r.text, location: r.location });
    if (!p.fam || !p.place.us) continue;
    const key = `${clean(r.co).toLowerCase()}|${clean(r.title).toLowerCase()}|${clean(r.location).toLowerCase().slice(0, 40)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const pay = r.pay && r.pay.lo >= 30000 && r.pay.hi >= r.pay.lo ? { lo: Math.round(r.pay.lo), hi: Math.round(r.pay.hi) } : p.pay;
    jobs.push({
      id: `j${jobs.length.toString(36)}`,
      t: clean(r.title).slice(0, 140),
      co: clean(r.co).slice(0, 60),
      u: r.url,
      loc: clean(r.location).slice(0, 120),
      at: r.at || null,
      via: r.via || null,
      fam: p.fam,
      lvl: p.lvl,
      yrs: p.yrs,
      req: p.req,
      alt: p.alt.length ? p.alt : undefined,
      pref: p.pref,
      ment: p.ment,
      pay,
      wa: p.place.wa ? 1 : 0,
      rem: p.place.remote,
      mg: p.mgmt ? 1 : 0,
      cl: p.clearance ? 1 : 0,
    });
  }
  log(`Engineering postings in the US kept: ${jobs.length} (${jobs.filter((j) => j.pay).length} state pay).`);

  // ----- pay tables -----
  const co = {},
    mk = {};
  for (const j of jobs) {
    if (!j.pay) continue;
    const mid = (j.pay.lo + j.pay.hi) / 2;
    for (const k of [`${j.fam}|${j.lvl}`, `*|${j.lvl}`]) {
      ((co[j.co] ||= {})[k] ||= []).push(mid);
      (mk[k] ||= []).push(mid);
    }
  }
  for (const c of Object.values(co)) for (const k of Object.keys(c)) c[k] = quart(c[k]);
  for (const k of Object.keys(mk)) mk[k] = quart(mk[k]);

  // ----- labor market -----
  const old = (await readJson("career_market").catch(() => null)) || {};
  const market = { at: new Date().toISOString(), sources: {} };
  for (const [key, id] of [
    ["unrate", "UNRATE"],
    ["prof", "LNU04032217"],
    ["ba", "LNS14027662"],
  ]) {
    try {
      market[key] = await fred(id);
      market.sources[id] = "ok";
    } catch (e) {
      market[key] = old[key] || null;
      market.sources[id] = `failed (${e.message})`;
    }
  }
  try {
    market.indeed = await indeed();
    market.sources.indeed = "ok";
  } catch (e) {
    market.indeed = old.indeed || null;
    market.sources.indeed = `failed (${e.message})`;
  }
  market.techHist = old.techHist || [];
  try {
    const t = await comptia();
    t.seen = new Date().toISOString().slice(0, 10);
    const prev = old.tech;
    market.tech = prev && prev.url === t.url ? { ...t, seen: prev.seen } : t;
    if (!market.techHist.some((h) => h.url === t.url)) market.techHist.push({ seen: t.seen, rate: t.rate, national: t.national, url: t.url });
    market.techHist = market.techHist.slice(-36);
    market.sources.comptia = "ok";
  } catch (e) {
    market.tech = old.tech || null;
    market.sources.comptia = `failed (${e.message})`;
  }
  log(`Labor market: ${Object.entries(market.sources).map(([k, v]) => `${k} ${v === "ok" ? "ok" : "failed"}`).join(", ")}.`);

  // ----- write -----
  const at = new Date().toISOString();
  const parts = [];
  let cur = [],
    size = 0;
  for (const j of jobs) {
    const s = JSON.stringify(j).length + 1;
    if (size + s > 700000) {
      parts.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(j);
    size += s;
  }
  parts.push(cur);
  for (let i = 0; i < parts.length; i++) await writeJson(`career_jobs_${i}`, { jobs: parts[i] });
  await writeJson("career_pay", { at, co, mk });
  await writeJson("career_market", market);
  await writeJson("career_jobs", { at, parts: parts.length, count: jobs.length, sources });
  log(`Saved ${jobs.length} postings in ${parts.length} part(s), pay tables for ${Object.keys(co).length} companies, and the labor market.`);
}

main().catch((e) => {
  console.error(`Career sync failed: ${e.message}`);
  process.exit(1);
});
