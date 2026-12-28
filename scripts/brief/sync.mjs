// Daily IAM news brief for the admin dashboard (run by .github/workflows/brief-sync.yml). No AI and no paid APIs:
// free public feeds plus keyword rules. No dependencies: Node 22's fetch and crypto.
//
// For the previous calendar day in Pacific Time plus the night after it, up to when it runs (or BRIEF_DATE=YYYY-MM-DD,
// which covers that day through 9 AM the next morning) it collects:
//   - Google News RSS searches: Disney layoffs, leadership, strategy/earnings, workforce policy; Okta news; identity
//     vulnerabilities and attacks; security incidents at Disney and its brands; IAM vendor news.
//   - CISA's Known Exploited Vulnerabilities catalog (additions that day).
//   - NVD: CVEs published that day that mention SSO / identity terms (CVSS 7+).
//   - Okta's security advisories feed.
// Each item gets a color, category and 1-10 impact from the RULES below, near-duplicates are merged, and the brief
// keeps the top 5 by impact (all items above 8 when there are 3 or more of them). It writes owner-only Firestore docs:
//   private/brief_latest  the newest brief (one JSON string field, "json")
//   private/brief_hist    { days: { "YYYY-MM-DD": brief } } for the last 60 briefs, for the widget's ‹ › buttons
// The brief: { date, syncedAt, items: [{ color, headline, impact, category, why, source, url }], more: [...],
//              bottomLine, sources: { <name>: "ok" | "failed" } }
//
// DRY_RUN=<folder> (local testing): skip Firebase and write the docs as JSON files into that folder instead.

import { createSign } from "node:crypto";
import { writeFile } from "node:fs/promises";

const env = process.env;
const log = (msg) => console.log(msg);
const DRY = env.DRY_RUN || "";

if (!env.FIREBASE_SERVICE_ACCOUNT && !DRY) {
  log("Brief sync isn't set up yet (FIREBASE_SERVICE_ACCOUNT is missing). Nothing to do.");
  process.exit(0);
}

// ---------- dates (Pacific) ----------

const TZ = "America/Los_Angeles";
const pacificDay = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
const shiftDay = (ymd, n) => new Date(Date.parse(`${ymd}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const DAY = /^\d{4}-\d{2}-\d{2}$/.test(env.BRIEF_DATE || "") ? env.BRIEF_DATE : shiftDay(pacificDay(new Date()), -1);
// Offset of Pacific time from UTC on a day, like "-08:00".
const offsetOn = (ymd) => {
  const p = new Intl.DateTimeFormat("en-US", { timeZone: TZ, timeZoneName: "longOffset" }).formatToParts(new Date(`${ymd}T12:00:00Z`));
  return (p.find((x) => x.type === "timeZoneName")?.value || "GMT-08:00").replace("GMT", "") || "-08:00";
};
const pacificHour = (d) => +new Intl.DateTimeFormat("en-US", { timeZone: TZ, hour: "numeric", hourCycle: "h23" }).format(d);
// The news window: midnight Pacific at the start of DAY until now (a past date: until 9 AM the morning after).
const NOW = Date.now();
const FROM = Date.parse(`${DAY}T00:00:00${offsetOn(DAY)}`);
const TO = Math.min(NOW, Date.parse(`${shiftDay(DAY, 1)}T09:00:00${offsetOn(shiftDay(DAY, 1))}`));
const inWindow = (t) => Number.isFinite(t) && t >= FROM && t <= TO;

// ---------- Google: Firestore over REST, as the service account ----------

const sa = DRY ? { project_id: "dry-run" } : JSON.parse(env.FIREBASE_SERVICE_ACCOUNT);
const DB = `https://firestore.googleapis.com/v1/projects/${sa.project_id}/databases/(default)/documents`;
let googleAccess = null;

async function googleToken() {
  if (googleAccess) return googleAccess;
  const now = Math.floor(Date.now() / 1000);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const unsigned = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({
    iss: sa.client_email,
    scope: "https://www.googleapis.com/auth/datastore",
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

async function fsCall(method, path, body) {
  const res = await fetch(`${DB}/${path}`, {
    method,
    headers: { Authorization: `Bearer ${await googleToken()}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 404 && method === "GET") return null;
  if (!res.ok) throw new Error(`Firestore ${method} ${path} failed (HTTP ${res.status}).`);
  return res.json();
}

async function readJson(path) {
  if (DRY) return null;
  const s = (await fsCall("GET", path))?.fields?.json?.stringValue;
  try {
    return s ? JSON.parse(s) : null;
  } catch {
    return null;
  }
}

const writeJson = async (path, data) =>
  DRY
    ? writeFile(`${DRY}/${path.replace("/", "_")}.json`, JSON.stringify(data, null, 1))
    : fsCall("PATCH", path, { fields: { json: { stringValue: JSON.stringify(data) }, updatedAt: { timestampValue: new Date().toISOString() } } });

// ---------- fetching ----------

const UA = "Mozilla/5.0 (compatible; patmendus-brief/1.0)";
async function get(url, { json = false, tries = 3 } = {}) {
  for (let i = 1; ; i++) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": UA, Accept: json ? "application/json" : "*/*" }, signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return json ? res.json() : res.text();
    } catch (err) {
      if (i >= tries) throw err;
      await new Promise((r) => setTimeout(r, 2000 * i));
    }
  }
}

const decode = (s) =>
  String(s ?? "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&amp;/g, "&");
const stripTags = (s) => decode(s).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const tag = (xml, name) => xml.match(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`))?.[1] ?? "";

function rssItems(xml) {
  return [...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/g)].map(([, it]) => ({
    title: stripTags(tag(it, "title")),
    link: decode(tag(it, "link")).trim(),
    pubDate: tag(it, "pubDate").trim(),
    description: stripTags(tag(it, "description")),
    source: stripTags(tag(it, "source")),
    sourceUrl: decode(it.match(/<source\b[^>]*\burl="([^"]*)"/)?.[1] ?? "").trim(),
  }));
}

const onDay = (dateStr) => inWindow(Date.parse(dateStr));

// ---------- rules ----------
// A search is a Google News query plus a test the headline must pass (so "Disney" results are really about Disney).
// Each rule: [pattern on the headline, color, category, impact, why it matters]. The first rule that matches wins.

const DISNEY = /\b(disney|espn|hulu|abc\b|marvel|pixar|lucasfilm|national geographic|imagineering|d'amaro|iger)/i;
const DISNEY_SECURITY = /\b(disney|espn|hulu|marvel|pixar|lucasfilm|abc news|abc\b)/i;
const IDENTITY = /\b(saml|oidc|openid|oauth|scim|sso|single sign-on|mfa|multi-factor|2fa|passkey|identity|idp|okta|auth0|entra|active directory|credential|session|login|authenticat|help desk|helpdesk|social engineering|phishing)/i;
const TECH = /\b(tech|technology|enterprise technology|it\b|engineer|software|digital|data|cyber|security)/i;
// Entertainment and shopping stories that mention Disney but say nothing about the company or its jobs.
const NOISE = /tickets?|on ice|trailer|box office|review|recap|episode|season \d|\bcast\b|advent|\blego\b|toy|parade|christmas|holiday|halloween|\bride\b|merch|% off|\bdeals?\b on|black friday|cyber monday|\bbook\b|memoir|reportedly dated|emails reveal|movie|film review|watch|streaming (now|this)|where to stream|how to/i;
// "ABC" also means the Australian Broadcasting Corporation, which has nothing to do with Disney.
// Drop anything it publishes, and ABC stories from Australian outlets or about Australia unless another Disney name is in the headline.
const ABC_AUSTRALIA_SOURCE = /abc\.net\.au|australian broadcasting/i;
const AUSTRALIA = /\b(australian?s?|aussie|sydney|melbourne|brisbane|canberra|perth|adelaide|albanese|victorian?|queensland|nsw|tasmanian?|senate estimates|abc ombudsman|triple j|iview|abc (radio|tv|chair|board|managing director|md))\b/i;
const DISNEY_NOT_ABC = /\b(disney|espn|hulu|marvel|pixar|lucasfilm|national geographic|imagineering|d'amaro|iger)/i;
function isAbcAustralia(it, headline) {
  if (ABC_AUSTRALIA_SOURCE.test(`${it.sourceUrl} ${it.source}`)) return true;
  if (!/\babc\b/i.test(headline) || DISNEY_NOT_ABC.test(headline)) return false;
  let host = "";
  try { host = new URL(it.sourceUrl).hostname; } catch {}
  return /\.au$/i.test(host) || AUSTRALIA.test(headline) || AUSTRALIA.test(it.source);
}
// Only stories *about* ABC count, not stories *from* ABC: strip ABC bylines, show names and local stations,
// then the headline still has to name ABC (or another Disney brand) to qualify.
const ABC_PROGRAMMING = /^(video|watch|live)\b|abc news live|\bhighlights for\b|world news tonight|\babc news (podcast|update|daily)\b|\bstart here\b/i;
const ABC_ATTRIBUTION = [
  /\s*[|\-–—]\s*abc( news)?(\s*\d+)?\s*$/i, // "... | ABC News"
  /\b(according to|told|tells?|to|via|on|in an?|for) abc( news)?('s)?( (interview|exclusive|poll|analysis|report))?\b/gi,
  /\babc news('s?)? (reports?|reported|has learned|learned|exclusive|poll|analysis|investigation|has obtained|obtained|confirmed|contributor|correspondent|anchor|chief \w+ correspondent|live|exclusive:?)\b/gi,
  /\(abc( news)?\)/gi,
  /\babc\s?\d+\b|\b\d+\s?abc\b|\b(k|w)abc\b|\babc (affiliate|station)\b/gi, // ABC7, 6abc, WABC, local affiliates
  /\babc('s)? (this week|good morning america|gma|the view|nightline|20\/20|world news)\b/gi,
];
// Unrelated companies that happen to be called ABC.
const ABC_OTHER_COMPANY = /\babc (companies|company|industries|technologies|international|supply|group|bank|fine wine|carpet|plumbing|seafood|learning)\b/gi;
function isAboutAbc(headline) {
  if (ABC_PROGRAMMING.test(headline)) return false;
  headline = headline.replace(ABC_OTHER_COMPANY, " ");
  let h = headline;
  for (const re of ABC_ATTRIBUTION) h = h.replace(re, " ");
  return /\babc\b/i.test(h);
}
const SEGMENT = /\b(abc news|abc\b|espn|parks?|experiences|cruise|studios?|pixar|marvel|lucasfilm|hulu|disney\+|television|tv|film|animation|national geographic|fx\b)/i;

const SEARCHES = [
  {
    name: "Disney job cuts",
    q: 'Disney (layoffs OR "job cuts" OR restructuring OR "laid off" OR reorganization)',
    must: DISNEY,
    also: /lay ?off|job cut|cuts|restructur|laid off|eliminat|reorg|downsiz|buyout/i,
    rules: [
      [TECH, "red", "Job Security", 9, "Cuts that touch Disney technology teams could reach Enterprise Technology and IAM."],
      [SEGMENT, "yellow", "Job Security", 5, "Cuts in one Disney segment; watch whether they spread to shared technology groups."],
      [/./, "red", "Job Security", 7, "Company-wide cuts at Disney could reach Enterprise Technology."],
    ],
  },
  {
    name: "Disney leadership",
    q: 'Disney (CEO OR CTO OR CIO OR CISO OR "chief technology officer" OR "chief information officer" OR "chief information security officer" OR executive OR appoints OR "steps down" OR names)',
    must: DISNEY,
    also: /\b(appoint|names|named|taps|steps? down|depart|exit|resign|retir|hire|hires|joins|promot|successor|succession|replace|to lead|will lead|to become|ousted|leaves|leaving|shake.?up|reshuffle)/i,
    rules: [
      [/\b(cto|cio|ciso|chief (technology|information|security|digital)|enterprise technology)/i, "yellow", "Leadership/Org Change", 8, "New technology or security leadership usually reshapes Enterprise Technology priorities."],
      [/\b(ceo|chief executive|succession|successor|chair)/i, "yellow", "Leadership/Org Change", 6, "A change at the top can bring new cost and reorganization plans."],
      [/./, "blue", "Leadership/Org Change", 3, "Executive move elsewhere in Disney; unlikely to touch IAM directly."],
    ],
  },
  {
    name: "Disney strategy",
    q: 'Disney (acquisition OR acquire OR divest OR sale OR merger OR partnership OR earnings OR guidance OR "cost cutting" OR "cost savings")',
    must: DISNEY,
    also: /acqui|divest|merg|partner|deal|earnings|guidance|revenue|profit|cost.?(cut|saving)|savings|spin.?off|stake|outlook|quarter/i,
    rules: [
      [/\bapp\b|streaming app|features?\b|disney\+ and hulu|hulu merger/i, "blue", "Corporate Strategy/M&A", 3, "Disney product news; unlikely to change your role."],
      [/cost.?(cut|saving|reduc)|savings|efficienc|trim/i, "yellow", "Corporate Strategy/M&A", 6, "Cost-cutting targets often land on corporate technology budgets and headcount."],
      [/\b(miss|misses|lower|lowers|cut|cuts|slump|declin|falls|drop|weak|loss)/i, "yellow", "Corporate Strategy/M&A", 5, "Weak results raise the odds of new cost pressure across Disney."],
      [/acqui|merg|divest|spin.?off|stake/i, "yellow", "Corporate Strategy/M&A", 5, "Deals bring new apps and users into (or out of) Disney's Okta tenant."],
      [/\b(beat|beats|raise|raises|record|surge|jump|grow|growth|strong|up)\b/i, "green", "Corporate Strategy/M&A", 4, "Strong results ease pressure for cuts."],
      [/./, "blue", "Corporate Strategy/M&A", 3, "Disney business news with no clear effect on IAM work."],
    ],
  },
  {
    name: "Disney workforce",
    q: 'Disney ("return to office" OR RTO OR outsourcing OR offshoring OR "remote work" OR "hybrid work" OR "workforce" OR "IT jobs")',
    must: DISNEY,
    also: /office|rto|outsourc|offshor|remote|hybrid|workforce|employees|staff|union|policy/i,
    rules: [
      [/outsourc|offshor|contractor|vendor/i, "red", "Job Security", 8, "Outsourcing moves can put in-house engineering roles at risk."],
      [/office|rto|remote|hybrid/i, "yellow", "Workforce Policy", 6, "Office and remote-work rules affect your day-to-day."],
      [/./, "yellow", "Workforce Policy", 4, "Disney workforce policy news worth a glance."],
    ],
  },
  {
    name: "Okta news",
    q: "Okta (breach OR vulnerability OR outage OR advisory OR hack OR incident OR pricing OR launches OR announces OR acquires OR Auth0)",
    must: /\b(okta|auth0)\b/i,
    rules: [
      [/breach|hack|compromis|incident|attack|stolen|leak|vishing|phish|extortion|threat actor|shinyhunters|scattered spider/i, "red", "Security Event", 9, "An Okta security event can touch Disney's tenant and every app you've integrated."],
      [/vulnerab|cve|flaw|patch|exploit|bypass/i, "red", "Vulnerability/Patch Required", 8, "Check whether Disney's Okta setup or your integrations need a patch or config change."],
      [/stock|shares|earnings|revenue|analyst|price target|forecast|quarter|fiscal|guidance|outlook|nasdaq|invest|short interest|float|rating|downgrade|upgrade/i, "blue", "Industry Trend", 2, "Okta business news; no direct effect on integrations."],
      [/outage|(service|login|sign-in|is) down\b|disruption|degrad/i, "red", "Okta Platform", 8, "An Okta outage blocks sign-in to the apps you support."],
      [/\bpricing\b|price (increase|hike|change)|licens|retire|deprecat|end of life|sunset/i, "yellow", "Okta Platform", 6, "Pricing or product retirements can change what Disney buys and how integrations are built."],
      [/launch|announc|introduc|\bnew\b|release|\bai\b|agent|feature|preview|general availability/i, "green", "Okta Platform", 4, "New Okta capability you may be able to use in integrations."],
      [/./, "yellow", "Okta Platform", 4, "Okta news worth a glance."],
    ],
  },
  {
    name: "Identity vulnerabilities",
    q: '(SAML OR OAuth OR OIDC OR OpenID OR SCIM OR SSO OR MFA OR "identity provider") (vulnerability OR CVE OR exploited OR "zero-day" OR bypass)',
    must: /\b(saml|oauth|oidc|openid|scim|sso|single sign-on|mfa|multi-factor|identity provider|idp|authenticat|okta|entra|keycloak|auth0)/i,
    also: /vulnerab|cve|exploit|zero.day|bypass|flaw|patch/i,
    rules: [
      [/bug bounty|program|report|survey|study/i, "blue", "Industry Trend", 2, "Identity security news with nothing to patch."],
      [/okta|auth0/i, "red", "Vulnerability/Patch Required", 9, "Directly touches the Okta platform your integrations run on."],
      [/actively exploited|exploited in the wild|zero.day|under attack|kev/i, "red", "Vulnerability/Patch Required", 8, "Attackers are already using it; check apps that rely on this sign-in path."],
      [/saml|oidc|openid|oauth|scim|sso/i, "yellow", "Vulnerability/Patch Required", 6, "A flaw in a protocol your integrations use; check affected libraries and apps."],
      [/./, "yellow", "Vulnerability/Patch Required", 5, "Identity-related flaw; check whether any integrated app uses the affected product."],
    ],
  },
  {
    name: "Identity attacks",
    q: '("credential stuffing" OR "session hijacking" OR "session token" OR "MFA fatigue" OR "MFA bombing" OR "help desk" OR "social engineering" OR "identity-based attack" OR "stolen credentials") breach',
    must: IDENTITY,
    also: /breach|attack|hack|compromis|stole|leak|incident|ransom/i,
    rules: [
      [/okta|auth0/i, "red", "Security Event", 8, "An attack routed through Okta; review the same controls in Disney's tenant."],
      [/help ?desk|social engineering|mfa fatigue|mfa bombing|session/i, "yellow", "Security Event", 6, "The same tactic could target Disney's help desk or SSO sessions."],
      [/./, "yellow", "Security Event", 5, "An identity-based breach at a large company; a reminder to check MFA and session policies."],
    ],
  },
  {
    name: "Disney security",
    q: '(Disney OR ESPN OR Hulu OR "Disney+" OR Marvel OR Lucasfilm OR Pixar OR "ABC News") (breach OR hack OR hacked OR leak OR leaked OR cyberattack OR ransomware OR "data exposed")',
    must: DISNEY_SECURITY,
    also: /\b(breach|breached|hacked|hackers?|hacking|data leak|leaked (data|emails|records|files)|cyber\w*|ransomware|exposed|stolen data|phishing|security incident)\b/i,
    rules: [
      [/\bdisney\b/i, "red", "Security Event", 9, "A security incident at Disney can mean credential resets, new controls and urgent IAM work."],
      [/./, "red", "Security Event", 8, "A security incident at a Disney brand can pull the IAM team into response work."],
    ],
  },
  {
    name: "IAM industry",
    q: '("Microsoft Entra" OR CyberArk OR "Ping Identity" OR SailPoint) (acquisition OR acquires OR launches OR outage OR vulnerability OR breach OR pricing OR announces)',
    must: /\b(entra|cyberark|ping identity|pingfederate|sailpoint)\b/i,
    rules: [
      [/breach|hack|vulnerab|cve|exploit|outage/i, "yellow", "Security Event", 6, "A problem at another identity vendor; check for apps that federate through it."],
      [/acqui|merg|buy|deal/i, "yellow", "Industry Trend", 5, "Consolidation among identity vendors can shift enterprise IAM strategy."],
      [/./, "blue", "Industry Trend", 3, "IAM market news that could shape where enterprise identity is heading."],
    ],
  },
];

const COLORS = { red: "🔴", yellow: "🟡", green: "🟢", blue: "🔵" };

// Google News titles end with " - Source"; drop it.
const cleanTitle = (t, src) => (src && t.endsWith(` - ${src}`) ? t.slice(0, -src.length - 3) : t.replace(/\s+-\s+[^-]{2,60}$/, "")).trim();

async function newsSearch(s) {
  // Google's after:/before: work in whole days, so ask for a wider window and filter by Pacific date here.
  const q = `${s.q} after:${shiftDay(DAY, -1)} before:${shiftDay(DAY, 2)}`;
  const xml = await get(`https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-US&gl=US&ceid=US:en`);
  const out = [];
  for (const it of rssItems(xml)) {
    if (!onDay(it.pubDate)) continue;
    const headline = cleanTitle(it.title, it.source);
    if (!s.must.test(headline) || (s.also && !s.also.test(headline))) continue;
    if ((s.must === DISNEY || s.must === DISNEY_SECURITY) && NOISE.test(headline)) continue;
    if (isAbcAustralia(it, headline)) continue;
    if (/\babc\b/i.test(headline) && !DISNEY_NOT_ABC.test(headline) && !isAboutAbc(headline)) continue;
    const [, color, category, impact, why] = s.rules.find(([re]) => re.test(headline));
    out.push({ color, headline, impact, category, why, source: it.source || "Google News", url: it.link, from: s.name });
  }
  return out;
}

// ---------- CISA KEV ----------

const IDENTITY_VULN = /\b(okta|auth0|saml|sso|single sign-on|oauth|openid|oidc|scim|mfa|multi-factor|two-factor|authentication bypass|improper authentication|missing authentication|identity|entra|azure ad|active directory|adfs|ldap|kerberos|cyberark|ping ?identity|pingfederate|sailpoint|keycloak|forgerock|duo|access gateway|vpn|netscaler|session)/i;

async function kev() {
  const data = await get("https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json", { json: true });
  const today = pacificDay(new Date(TO));
  const added = (data.vulnerabilities || []).filter((v) => v.dateAdded === DAY || v.dateAdded === today);
  const out = [];
  const other = [];
  for (const v of added) {
    const text = `${v.vendorProject} ${v.product} ${v.vulnerabilityName} ${v.shortDescription}`;
    if (!IDENTITY_VULN.test(text)) {
      other.push(v.cveID);
      continue;
    }
    const okta = /okta|auth0/i.test(text);
    out.push({
      color: "red",
      headline: `CISA KEV: ${v.vulnerabilityName} (${v.cveID})`,
      impact: okta ? 10 : 9,
      category: "Vulnerability/Patch Required",
      why: `Actively exploited and touches sign-in or identity: ${trim(v.shortDescription, 180)} Fix due ${v.dueDate}.`,
      source: "CISA Known Exploited Vulnerabilities",
      url: `https://nvd.nist.gov/vuln/detail/${v.cveID}`,
      from: "CISA KEV",
    });
  }
  if (other.length)
    out.push({
      color: "blue",
      headline: `CISA added ${other.length} other exploited ${other.length === 1 ? "vulnerability" : "vulnerabilities"} to KEV`,
      impact: 2,
      category: "Vulnerability/Patch Required",
      why: `${other.slice(0, 4).join(", ")}${other.length > 4 ? "…" : ""}; none involve identity or SSO, so mostly a heads-up for other teams.`,
      source: "CISA Known Exploited Vulnerabilities",
      url: "https://www.cisa.gov/known-exploited-vulnerabilities-catalog",
      from: "CISA KEV",
    });
  return out;
}

// ---------- NVD ----------

const NVD_IDENTITY = /\b(saml|openid|oidc|oauth2?|scim|single sign-on|sso|identity provider|okta|auth0|keycloak|entra|adfs|ping ?identity|pingfederate|cyberark|sailpoint|forgerock)\b/i;
const trim = (s, n) => (s.length > n ? `${s.slice(0, n - 1).replace(/\s+\S*$/, "")}…` : s);

async function nvd() {
  const iso = (t) => new Date(t).toISOString().replace("Z", "+00:00");
  const start = encodeURIComponent(iso(FROM));
  const end = encodeURIComponent(iso(TO));
  const out = [];
  for (let startIndex = 0, total = 1; startIndex < total && startIndex < 6000; startIndex += 2000) {
    const data = await get(`https://services.nvd.nist.gov/rest/json/cves/2.0?pubStartDate=${start}&pubEndDate=${end}&resultsPerPage=2000&startIndex=${startIndex}`, { json: true, tries: 4 });
    total = data.totalResults || 0;
    for (const { cve } of data.vulnerabilities || []) {
      const desc = cve.descriptions?.find((d) => d.lang === "en")?.value || "";
      if (!NVD_IDENTITY.test(desc)) continue;
      const m = cve.metrics || {};
      const metric = m.cvssMetricV40?.[0] || m.cvssMetricV31?.[0] || m.cvssMetricV30?.[0];
      const score = metric?.cvssData?.baseScore ?? 0;
      const okta = /\b(okta|auth0)\b/i.test(desc);
      if (score < 7 && !okta) continue;
      const proto = desc.match(NVD_IDENTITY)?.[0];
      out.push({
        color: okta ? "red" : "yellow",
        headline: `${cve.id} (CVSS ${score || "n/a"}): ${trim(desc, 110)}`,
        impact: Math.min(10, 4 + (score >= 9 ? 2 : score >= 8 ? 1 : 0) + (okta ? 4 : 0)),
        category: "Vulnerability/Patch Required",
        why: `A new ${proto} flaw; check whether any app you've integrated uses the affected product.`,
        source: "NVD",
        url: `https://nvd.nist.gov/vuln/detail/${cve.id}`,
        from: "NVD",
      });
    }
    if (startIndex + 2000 < total) await new Promise((r) => setTimeout(r, 7000)); // NVD allows 5 requests / 30 s without a key
  }
  // Keep the few most severe so CVEs don't crowd out the news.
  return out.sort((a, b) => b.impact - a.impact).slice(0, 3);
}

// ---------- Okta security advisories ----------

async function oktaAdvisories() {
  const xml = await get("https://trust.okta.com/security-advisories.xml");
  // Advisories are dated at midnight GMT, so compare the GMT date.
  return rssItems(xml)
    .filter((it) => {
      const t = Date.parse(it.pubDate);
      const d = new Date(t).toISOString().slice(0, 10);
      return Number.isFinite(t) && (d === DAY || d === pacificDay(new Date(TO)));
    })
    .map((it) => ({
      color: "red",
      headline: `Okta advisory: ${it.title.replace(/\s+-\s+\w{3} \d{1,2}, \d{4}$/, "")}`,
      impact: 9,
      category: "Vulnerability/Patch Required",
      why: trim(it.description, 220) || "Okta published a security advisory; check whether Disney's setup is affected.",
      source: "Okta Trust",
      url: it.link,
      from: "Okta advisories",
    }));
}

// ---------- merge, pick, write ----------

const words = (s) => new Set(s.toLowerCase().replace(/[^a-z0-9+ ]/g, " ").split(/\s+/).filter((w) => w.length > 2));
function similar(a, b) {
  const A = words(a),
    B = words(b);
  let n = 0;
  for (const w of A) if (B.has(w)) n++;
  return n / Math.max(1, Math.min(A.size, B.size)) >= 0.5;
}

function pick(all) {
  const sorted = [...all].sort((a, b) => b.impact - a.impact || (a.color === "red" ? -1 : 0));
  const kept = [];
  for (const it of sorted) if (!kept.some((k) => similar(k.headline, it.headline))) kept.push(it);
  const high = kept.filter((i) => i.impact > 8);
  const n = high.length >= 3 ? Math.max(5, high.length) : 5;
  // At most 2 lower-impact items from any one search, so one busy topic doesn't fill the brief.
  const items = [];
  const per = {};
  for (const it of kept) {
    if (items.length >= n) break;
    if (it.impact <= 8 && (per[it.from] ?? 0) >= 2) continue;
    per[it.from] = (per[it.from] ?? 0) + 1;
    items.push(it);
  }
  return { items, more: kept.filter((i) => !items.includes(i)).slice(0, 15) };
}

function bottomLine(items) {
  const red = items.filter((i) => i.color === "red");
  if (!items.length) return "Nothing relevant to your role or Okta work was reported.";
  if (red.some((i) => i.impact >= 8)) return `Pay attention: ${red.length} red ${red.length === 1 ? "item" : "items"}, led by "${red[0].headline}".`;
  if (items.some((i) => i.color === "red" || i.color === "yellow"))
    return "Worth a look, but nothing that needs action on your Okta integrations today.";
  return "Quiet day: nothing that threatens your role or needs Okta action.";
}

async function main() {
  // Scheduled runs: several are queued between 7 and 9 AM Pacific (GitHub's clock is UTC, ignores daylight saving and
  // often starts late). The first one at or after 8 AM builds the brief; the rest stop here.
  if (env.SCHEDULED === "true") {
    if (pacificHour(new Date(NOW)) < 8) return log("Before 8 AM Pacific; the next scheduled run builds the brief.");
    const latest = await readJson("private/brief_latest");
    if (latest?.date === DAY && latest.to && pacificHour(new Date(latest.to)) >= 8 && pacificDay(new Date(latest.to)) === pacificDay(new Date(NOW)))
      return log("This morning's brief is already built.");
  }
  log(`Brief for ${DAY} (Pacific) plus overnight, until ${new Date(TO).toISOString()}.`);
  const sources = {};
  const all = [];
  const run = async (name, fn) => {
    try {
      const got = await fn();
      all.push(...got);
      sources[name] = "ok";
      log(`${name}: ${got.length}`);
    } catch (err) {
      sources[name] = "failed";
      log(`${name}: failed (${err?.message || err})`);
    }
  };
  for (const s of SEARCHES) {
    await run(s.name, () => newsSearch(s));
    await new Promise((r) => setTimeout(r, 800));
  }
  await run("CISA KEV", kev);
  await run("NVD", nvd);
  await run("Okta advisories", oktaAdvisories);

  const { items, more } = pick(all);
  const brief = { date: DAY, from: new Date(FROM).toISOString(), to: new Date(TO).toISOString(), syncedAt: new Date().toISOString(), items, more, bottomLine: bottomLine(items), sources };
  for (const i of [...items, ...more]) i.emoji = COLORS[i.color];

  const hist = (await readJson("private/brief_hist")) || { days: {} };
  hist.days[DAY] = brief;
  for (const d of Object.keys(hist.days).sort().slice(0, -60)) delete hist.days[d];
  const latest = await readJson("private/brief_latest");
  // A re-run for an older day doesn't replace a newer brief on the dashboard.
  if (!latest?.date || latest.date <= DAY) await writeJson("private/brief_latest", brief);
  else await writeJson("private/brief_latest", { ...latest, syncedAt: brief.syncedAt });
  await writeJson("private/brief_hist", hist);
  log(`Saved: ${items.length} items, ${more.length} more.`);
  if (Object.values(sources).every((v) => v === "failed")) process.exit(1);
}

main().catch((err) => {
  log(`Brief sync failed: ${err?.message || err}`);
  process.exit(1);
});
