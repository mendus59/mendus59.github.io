// Builds admin/finance/col-data.json and admin/finance/col-zip.json for the Cost of living tab (/admin/finance/#col).
// Everything here is public statistics, so the files are committed; nothing personal goes in or comes out.
//
//   BEA Regional Price Parities by metro and state (price level vs the U.S. = 100, with housing, goods, utilities and
//     other services split out): apps.bea.gov/regional/zip/MARPP.zip and SARPP.zip.
//   Census ACS 1-year tables (5-year for metros too small for 1-year): median household income, the household income
//     distribution, household size, rent, owner costs, home value, owner share, population.
//   BLS OEWS wages (May estimates) for computer occupations and all occupations, by metro, state and nationally, from
//     the OEWS data tool's service at data.bls.gov (the BLS API's daily quota is too small for ~450 areas).
//   BLS Consumer Expenditure Survey national averages by category for all households, by household size and by income
//     bracket, read from data.bls.gov/timeseries pages.
//   Census metro delineation (county -> CBSA, CSA) and the ZCTA-to-county file, for ZIP -> metro.
//
// Run: node scripts/finance/col-data.mjs   (needs `unzip`; takes a few minutes). The "Cost of living data" workflow
// runs it once a year and commits the result.

import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const OUT = join(dirname(fileURLToPath(import.meta.url)), "../../admin/finance");
const TMP = mkdtempSync(join(tmpdir(), "col-"));
const UA = { "User-Agent": "Mozilla/5.0 (compatible; cost-of-living-data/1.0)" };
const log = (...a) => console.log(...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const num = (s) => {
  const n = Number(String(s ?? "").replace(/[^0-9.\-]/g, ""));
  return Number.isFinite(n) && String(s ?? "").trim() !== "" ? n : null;
};
const r1 = (n) => (n == null ? null : Math.round(n * 10) / 10);

async function get(url, { tries = 4, type = "text", init = {} } = {}) {
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(url, { ...init, headers: { ...UA, ...(init.headers || {}) } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return type === "buf" ? Buffer.from(await r.arrayBuffer()) : type === "json" ? await r.json() : await r.text();
    } catch (e) {
      if (i >= tries) throw new Error(`${url}: ${e.message}`);
      await sleep(1500 * i);
    }
  }
}
async function download(url, name) {
  const p = join(TMP, name);
  writeFileSync(p, await get(url, { type: "buf" }));
  return p;
}
const unzipList = (zip) => execFileSync("unzip", ["-Z1", zip], { encoding: "utf8" }).split("\n").filter(Boolean);
const unzipRead = (zip, file) => execFileSync("unzip", ["-p", zip, file], { encoding: "utf8", maxBuffer: 1 << 28 });

// A quoted CSV line (BEA files).
function csvLine(line) {
  const out = [];
  let cur = "",
    q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"' && line[i + 1] === '"') (cur += '"'), i++;
      else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ",") out.push(cur), (cur = "");
    else cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

// ---------- BEA regional price parities ----------

const RPP_LINES = { 1: 0, 2: 1, 3: 2, 4: 3, 5: 4 }; // all items, goods, housing, utilities, other services
async function rpp(zipUrl, prefix) {
  const zip = await download(zipUrl, `${prefix}.zip`);
  const file = unzipList(zip).find((f) => f.startsWith(prefix + "_") && f.endsWith(".csv"));
  const lines = unzipRead(zip, file).split(/\r?\n/);
  const header = csvLine(lines[0]);
  const yearCols = header.map((h, i) => [h, i]).filter(([h]) => /^\d{4}$/.test(h));
  const out = {};
  let year = 0;
  for (const line of lines.slice(1)) {
    const c = csvLine(line);
    if (c.length < header.length) continue;
    const fips = c[0].replace(/\D/g, "");
    const li = RPP_LINES[c[header.indexOf("LineCode")]];
    if (!fips || li == null) continue;
    // Latest year with a number.
    let v = null;
    for (let k = yearCols.length - 1; k >= 0; k--) {
      v = num(c[yearCols[k][1]]);
      if (v != null) {
        year = Math.max(year, +yearCols[k][0]);
        break;
      }
    }
    (out[fips] ||= { name: c[1].replace(/\s*\((Metropolitan Statistical Area|Nonmetropolitan Portion)\)\s*\*?/, (m, k) => (k.startsWith("Non") ? " (nonmetro)" : "")).replace(/\s*\*$/, ""), v: [null, null, null, null, null] }).v[li] = r1(v);
  }
  return { year, out };
}

// ---------- Census ACS summary files ----------

const ACS_TABLES = ["b19013", "b19001", "b25010", "b25064", "b25088", "b25077", "b01003", "b25003"];
async function acsTable(year, span, table, keep) {
  const url = `https://www2.census.gov/programs-surveys/acs/summary_file/${year}/table-based-SF/data/${span}YRData/acsdt${span}y${year}-${table}.dat`;
  const text = await get(url);
  const lines = text.split("\n");
  const head = lines[0].split("|");
  const rows = new Map();
  for (const line of lines.slice(1)) {
    const id = line.slice(0, line.indexOf("|"));
    if (!keep(id)) continue;
    const c = line.split("|");
    const o = {};
    head.forEach((h, i) => i && h.includes("_E") && (o[h.split("_E")[1]] = num(c[i])));
    rows.set(id, o);
  }
  return rows;
}
async function acsYear(span) {
  // Newest release of this span that's out (the 5-year comes out a few months after the 1-year).
  const y = new Date().getFullYear();
  for (const year of [y - 1, y - 2, y - 3]) {
    try {
      const r = await fetch(`https://www2.census.gov/programs-surveys/acs/summary_file/${year}/table-based-SF/data/${span}YRData/acsdt${span}y${year}-b19013.dat`, { method: "HEAD", headers: UA });
      if (r.ok) return year;
    } catch {}
  }
  throw new Error("no ACS release found");
}
// One geography's numbers from the tables.
function acsGeo(t, id) {
  const g = (tb) => t[tb]?.get(id);
  const inc = g("b19013"),
    dist = g("b19001"),
    size = g("b25010"),
    rent = g("b25064"),
    own = g("b25088"),
    val = g("b25077"),
    pop = g("b01003"),
    ten = g("b25003");
  if (!inc?.["001"]) return null;
  const o = {
    mhi: inc["001"],
    size: size?.["001"] ?? null,
    rent: rent?.["001"] ?? null,
    ownMtg: own?.["002"] ?? null,
    ownFree: own?.["003"] ?? null,
    home: val?.["001"] ?? null,
    pop: pop?.["001"] ?? null,
    ownPct: ten?.["001"] ? r1((100 * ten["002"]) / ten["001"]) : null,
  };
  if (dist?.["001"]) o.dist = Array.from({ length: 16 }, (_, i) => dist[String(i + 2).padStart(3, "0")] ?? 0);
  return o;
}

// ---------- Census delineation + ZIP map ----------

function xlsxRows(path) {
  const ss = unzipRead(path, "xl/sharedStrings.xml");
  const strings = [...ss.matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => [...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((x) => x[1]).join("").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'"));
  const sheet = unzipRead(path, unzipList(path).find((f) => /^xl\/worksheets\/sheet1\.xml$/.test(f)));
  const rows = [];
  for (const m of sheet.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
    const row = [];
    for (const c of m[1].matchAll(/<c r="([A-Z]+)\d+"([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const col = c[1].split("").reduce((s, ch) => s * 26 + ch.charCodeAt(0) - 64, 0) - 1;
      const v = (c[3] || "").match(/<v>([\s\S]*?)<\/v>/)?.[1] ?? (c[3] || "").match(/<t[^>]*>([\s\S]*?)<\/t>/)?.[1];
      row[col] = /t="s"/.test(c[2]) ? strings[+v] : v;
    }
    rows.push(row);
  }
  return rows;
}

// ---------- BLS OEWS ----------

const OCCS = {
  151252: "Software developers",
  151212: "Information security analysts",
  151211: "Computer systems analysts",
  151244: "Network and computer systems administrators",
  151241: "Computer network architects",
  151299: "Computer occupations, all other",
  113021: "Computer and information systems managers",
  "000000": "All occupations",
};
const OES_TYPES = ["01", "04", "11", "12", "13", "14", "15"]; // employment, mean, 10th, 25th, median, 75th, 90th (annual)
const oesPost = (path, body) => get(`https://data.bls.gov/OESServices/combo/${path}`, { type: "json", init: { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } });

async function oes() {
  const states = await get("https://data.bls.gov/OESServices/combo/state", { type: "json" });
  const stateCodes = states.map((s) => s.stateCode).filter((c) => c !== "00");
  const areas = [{ areaCode: "0000000", name: "National", type: "N" }, ...states.filter((s) => s.stateCode !== "00").map((s) => ({ areaCode: s.areaCode, name: s.areaName, type: "S", st: s.stateCode }))];
  for (let i = 0; i < stateCodes.length; i += 10) {
    const list = await oesPost("area", { stateCodes: stateCodes.slice(i, i + 10) });
    for (const a of list) if (!areas.some((x) => x.areaCode === a.areaCode)) areas.push({ areaCode: a.areaCode, name: a.areaName, type: a.areatypeCode, st: a.stateCode });
  }
  const years = await oesPost("year", { areaCodes: ["0000000"], industryCodes: ["000000"], occupationCodes: ["151252"], datatypeCodes: ["13"] });
  const release = years.map((y) => y.releaseDate).sort().at(-1);
  log(`OEWS ${release}: ${areas.length} areas`);
  const out = {};
  const occs = Object.keys(OCCS);
  const per = Math.max(1, Math.floor(1400 / (occs.length * OES_TYPES.length)));
  for (let i = 0; i < areas.length; i += per) {
    const chunk = areas.slice(i, i + per);
    const rows = await oesPost("table", { areaCodes: chunk.map((a) => a.areaCode), industryCodes: ["000000"], occupationCodes: occs, occupationExclude: false, datatypeCodes: OES_TYPES, releaseDates: [release], tableSuffix: "", userId: "", pwd: "" });
    for (const r of rows) {
      const a = (out[r.areaCode] ||= {});
      const o = (a[r.occupationCode] ||= Array(OES_TYPES.length).fill(null));
      o[OES_TYPES.indexOf(r.datatypeCode)] = num(r.value);
    }
    await sleep(300);
  }
  return { release, areas, out };
}

// ---------- BLS Consumer Expenditure Survey ----------

// Category items (CE codes). Gasoline is worked out as transportation minus its other parts.
const CE_ITEMS = ["TOTALEXP", "INCBEFTX", "FOODHOME", "FOODAWAY", "ALCBEVG", "HOUSING", "SHELTER", "OWNDWELL", "RNTDWELL", "OTHLODGE", "UTILS", "HHOPER", "HKPGSUPP", "HHFURNSH", "APPAREL", "TRANS", "VEHPURCH", "VEHOTHXP", "PUBTRANS", "HEALTH", "HLTHINSR", "ENTRTAIN", "PETS", "PERSCARE", "READING", "EDUCATN", "TOBACCO", "MISC", "CASHCONT", "LIFEINSR", "PENSIONS"];
// Household groups: all, by size, by income before taxes.
const CE_DEMOS = {
  all: "0101",
  s1: "0502",
  s2: "0504",
  s3: "0505",
  s4: "0506",
  s5: "0507",
  i0: "0218", // under $15k
  i15: "0219",
  i30: "0207",
  i40: "0208",
  i50: "0209",
  i70: "0220",
  i100: "0221",
  i150: "0222",
  i200: "0223", // $200k and more
};
async function ceSeries(id) {
  const html = await get(`https://data.bls.gov/timeseries/${id}?from_year=${new Date().getFullYear() - 4}&to_year=${new Date().getFullYear()}&output_view=data&include_graphs=false`);
  const rows = [...html.matchAll(/<TH scope="row">(\d{4})<\/TH><TH scope="row">[^<]*<\/TH><TD>([^<]*)<\/TD>/g)].map((m) => [+m[1], num(m[2].replace(/\(.*\)/, ""))]).filter((x) => x[1] != null);
  return rows.at(-1) || null;
}
async function ce() {
  const out = {};
  let year = 0;
  for (const [k, code] of Object.entries(CE_DEMOS)) {
    out[k] = {};
    for (const item of CE_ITEMS) {
      const v = await ceSeries(`CXU${item}LB${code}M`);
      if (v) {
        year = Math.max(year, v[0]);
        out[k][item] = v[1];
      }
      await sleep(150);
    }
    const d = out[k];
    if (d.TRANS != null) d.GAS = d.TRANS - (d.VEHPURCH || 0) - (d.VEHOTHXP || 0) - (d.PUBTRANS || 0);
    log(`CE ${k}: ${Object.keys(d).length} items`);
  }
  return { year, out };
}

// ---------- build ----------

async function main() {
  log("BEA price parities…");
  const metroRpp = await rpp("https://apps.bea.gov/regional/zip/MARPP.zip", "MARPP");
  const stateRpp = await rpp("https://apps.bea.gov/regional/zip/SARPP.zip", "SARPP");

  log("Census delineation and ZIPs…");
  const del = xlsxRows(await download("https://www2.census.gov/programs-surveys/metro-micro/geographies/reference-files/2023/delineation-files/list1_2023.xlsx", "list1.xlsx"));
  const hdr = del.findIndex((r) => r?.[0] === "CBSA Code");
  const cbsaInfo = {};
  const countyCbsa = {};
  for (const r of del.slice(hdr + 1)) {
    if (!r?.[0] || !/^\d{5}$/.test(r[0]) || !r[9]) continue;
    countyCbsa[String(r[9]).padStart(2, "0") + String(r[10]).padStart(3, "0")] = r[0];
    cbsaInfo[r[0]] ||= { n: r[3], t: /Metro/.test(r[4]) ? "metro" : "micro", csa: r[6] || null, st: new Set() };
    cbsaInfo[r[0]].st.add(String(r[9]).padStart(2, "0"));
  }
  const rel = (await get("https://www2.census.gov/geo/docs/maps-data/data/rel2020/zcta520/tab20_zcta520_county20_natl.txt")).replace(/^\uFEFF/, "").split(/\r?\n/);
  const rh = rel[0].split("|");
  const [iz, ic, ia] = ["GEOID_ZCTA5_20", "GEOID_COUNTY_20", "AREALAND_PART"].map((k) => rh.indexOf(k));
  const best = {};
  for (const line of rel.slice(1)) {
    const c = line.split("|");
    if (!c[iz]) continue;
    if (!best[c[iz]] || +c[ia] > best[c[iz]].a) best[c[iz]] = { county: c[ic], a: +c[ia] };
  }
  const zipGroups = {};
  for (const [zip, { county }] of Object.entries(best)) {
    const key = countyCbsa[county] || `s${county.slice(0, 2)}`;
    (zipGroups[key] ||= []).push(zip);
  }

  log("Census ACS…");
  const year = await acsYear(1);
  const year5 = await acsYear(5);
  const keepWide = (id) => id === "0100000US" || id.startsWith("0400000US") || id.startsWith("310M");
  const t1 = {},
    t5 = {};
  for (const tb of ACS_TABLES) t1[tb] = await acsTable(year, 1, tb, keepWide);
  // 5-year for metros missing from the 1-year (under 65,000 people): skip the big income-distribution table.
  for (const tb of ACS_TABLES.filter((t) => t !== "b19001")) t5[tb] = await acsTable(year5, 5, tb, (id) => id.startsWith("310M"));

  log("BLS OEWS wages…");
  const wages = await oes();

  log("BLS Consumer Expenditure Survey…");
  const spend = await ce();

  // ---- assemble ----
  const stAbbr = {};
  for (const [code, info] of Object.entries(cbsaInfo)) {
    const m = info.n.match(/, ([A-Z]{2}(?:-[A-Z]{2})*)$/);
    if (m && info.st.size === 1) stAbbr[[...info.st][0]] = m[1];
  }
  const areas = {};
  const oesOf = (areaCode) => wages.out[areaCode] || null;
  for (const [code, info] of Object.entries(cbsaInfo)) {
    const geo = `310M700US${code}`;
    const acs = acsGeo(t1, geo) || acsGeo(t5, geo);
    const rp = metroRpp.out[code]?.v || null;
    const w = oesOf(`00${code}`);
    if (!acs && !rp && !w) continue;
    areas[code] = { n: info.n, t: info.t, csa: info.csa, st: [...info.st], rpp: rp, acs, acs5: !acsGeo(t1, geo) && !!acs, oes: w };
  }
  const states = {};
  for (const fips of Object.keys(stateRpp.out)) {
    if (fips === "00000" || !/^\d{2}000$/.test(fips)) continue;
    const st = fips.slice(0, 2);
    const nonmetro = metroRpp.out[`${st}999`]?.v || null;
    states[st] = {
      n: stateRpp.out[fips].name,
      ab: stAbbr[st] || null,
      rpp: stateRpp.out[fips].v,
      rppNonmetro: nonmetro,
      acs: acsGeo(t1, `0400000US${st}`),
      oes: oesOf(`${st}00000`),
    };
  }
  const data = {
    v: 1,
    built: new Date().toISOString().slice(0, 10),
    sources: {
      rpp: `BEA Regional Price Parities, ${metroRpp.year}`,
      acs: `Census American Community Survey ${year} 1-year (5-year ${year5 - 4}–${year5} for smaller metros)`,
      oes: `BLS Occupational Employment and Wage Statistics, ${wages.release.replace(/(\d{4})A01/, "May $1")}`,
      ce: `BLS Consumer Expenditure Survey, ${spend.year}`,
    },
    years: { rpp: metroRpp.year, acs: year, oes: +wages.release.slice(0, 4), ce: spend.year },
    oesTypes: ["emp", "mean", "p10", "p25", "p50", "p75", "p90"],
    occs: OCCS,
    us: { rpp: [100, 100, 100, 100, 100], rppNonmetro: metroRpp.out["00999"]?.v || null, acs: acsGeo(t1, "0100000US"), oes: oesOf("0000000") },
    ce: spend.out,
    states,
    areas,
  };
  const zips = Object.fromEntries(Object.entries(zipGroups).map(([k, list]) => [k, list.sort().join("")]));
  writeFileSync(join(OUT, "col-data.json"), JSON.stringify(data));
  writeFileSync(join(OUT, "col-zip.json"), JSON.stringify(zips));
  const withAll = Object.values(areas).filter((a) => a.rpp && a.acs && a.oes).length;
  log(`Wrote ${Object.keys(areas).length} areas (${withAll} with prices, census and wages), ${Object.keys(states).length} states, ${Object.keys(best).length} ZIPs.`);
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
