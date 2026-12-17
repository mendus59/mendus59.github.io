// Work Log logic with no page or Firebase in it: pay periods, the template's cell map, filling a timesheet from
// logged time, and reading a filled timesheet back for the backfill import.

import { Workbook, colNum, colName, splitRef } from "./xlsx.js";

// ---------- dates ----------

const pad = (n) => String(n).padStart(2, "0");
export const iso = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const utc = (s) => new Date(s + "T00:00:00Z");
export const addDays = (s, n) => {
  const d = utc(s);
  d.setUTCDate(d.getUTCDate() + n);
  return iso(d);
};
const endOfMonth = (s) => {
  const d = utc(s);
  return iso(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)));
};
export const todayIso = () => {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
// "12-1" style (the file names Patrick already uses), and "Dec 1" for the page.
export const shortMD = (s) => `${+s.slice(5, 7)}-${+s.slice(8, 10)}`;
export const niceDate = (s, year = false) =>
  utc(s).toLocaleDateString("en-US", { month: "short", day: "numeric", ...(year ? { year: "numeric" } : {}), timeZone: "UTC" });

// ---------- pay periods ----------
// cadence "semimonthly": periods end on the 15th or the last day of the month. A short timesheet runs to the next of
// those ends, a long one to the one after (1st–15th or 1st–end of month, the way the past timesheets go).
// cadence "biweekly": a short timesheet is 2 weeks, a long one 4 weeks.

function nextSemiEnd(from) {
  const day = +from.slice(8, 10);
  return day <= 15 ? from.slice(0, 8) + "15" : endOfMonth(from);
}

export function periodOptions(cadence, from) {
  if (cadence === "biweekly") {
    return [
      { kind: "short", label: "2 weeks", from, to: addDays(from, 13) },
      { kind: "long", label: "4 weeks", from, to: addDays(from, 27) },
    ];
  }
  const a = nextSemiEnd(from);
  const b = nextSemiEnd(addDays(a, 1));
  const whole = from.endsWith("-01") && b === endOfMonth(from);
  return [
    { kind: "short", label: "Half month", from, to: a },
    { kind: "long", label: whole ? "Full month" : "Two half-months", from, to: b },
  ];
}

// The first day of the period that holds `date`, used when a gig has no timesheets yet.
export function periodStartFor(cadence, date, anchor) {
  if (cadence === "biweekly" && anchor) {
    const diff = Math.floor((utc(date) - utc(anchor)) / 86400000);
    return addDays(anchor, Math.floor(diff / 14) * 14);
  }
  return +date.slice(8, 10) <= 15 ? date.slice(0, 8) + "01" : date.slice(0, 8) + "16";
}

// Where the next timesheet starts for a gig: the day after its latest timesheet, or the start of the period holding
// the earliest unbilled entry.
export function nextStart(gig, sheets, entries) {
  const mine = sheets.filter((t) => t.gig === gig.id).sort((a, b) => a.to.localeCompare(b.to));
  if (mine.length) return addDays(mine[mine.length - 1].to, 1);
  const first = entries.filter((e) => e.gig === gig.id).map((e) => e.date).sort()[0];
  return periodStartFor(gig.cadence, first || gig.start || todayIso(), gig.start);
}

// ---------- template cell map ----------

// Matches the default timesheet template: header values in E5/E6/G6/E7, one column per worked day from I to Y with its
// date in row 7, task rows 12–23 labelled in column D, totals in row 24 and column Z, sign date in T30.
export const DEFAULT_MAP = {
  employee: "E5",
  signature: "E7",
  from: "E6",
  to: "G6",
  toLabel: "F6",
  total: "Z5",
  signed: "T30",
  dateRow: 7,
  numberRow: 10,
  firstDayCol: "I",
  lastDayCol: "Y",
  labelCol: "D",
  firstTaskRow: 12,
  lastTaskRow: 23,
  totalsRow: 24,
  totalCol: "Z",
  merges: "E7:G7, T30:U30",
};

export const MAP_FIELDS = [
  ["employee", "Employee name cell"],
  ["signature", "Signature cell"],
  ["from", "From date cell"],
  ["to", "To date cell"],
  ["toLabel", "\"To Date:\" label cell (filled if empty)"],
  ["total", "Total hours cell"],
  ["signed", "Date signed cell"],
  ["dateRow", "Row with each day's date"],
  ["numberRow", "Row with day numbers 1, 2, 3…"],
  ["firstDayCol", "First day column"],
  ["lastDayCol", "Last day column"],
  ["labelCol", "Task label column"],
  ["firstTaskRow", "First task row"],
  ["lastTaskRow", "Last task row"],
  ["totalsRow", "Daily totals row"],
  ["totalCol", "Task total column"],
  ["merges", "Cells to merge so the name and date fit"],
];

export const fullMap = (map) => ({ ...DEFAULT_MAP, ...(map || {}) });

const norm = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

function dayCols(m) {
  const out = [];
  for (let n = colNum(m.firstDayCol); n <= colNum(m.lastDayCol); n++) out.push(colName(n));
  return out;
}

// Task rows in the template: [{ row, label }] for each labelled row in the task block.
export function taskRows(wb, map) {
  const m = fullMap(map);
  const rows = [];
  for (let r = +m.firstTaskRow; r <= +m.lastTaskRow; r++) {
    const label = wb.get(`${m.labelCol}${r}`);
    if (label != null && String(label).trim()) rows.push({ row: r, label: String(label).trim() });
  }
  return rows;
}

export async function readTemplate(bytes, map) {
  const wb = await Workbook.open(bytes);
  return { tasks: taskRows(wb, map).map((t) => t.label), sheetName: wb.sheetName, slots: dayCols(fullMap(map)).length };
}

// ---------- filling a timesheet ----------

// Groups entries into one column per worked day: [{ date, byTask: Map(label → hours) }].
export function dayColumns(entries) {
  const days = new Map();
  for (const e of [...entries].sort((a, b) => a.date.localeCompare(b.date))) {
    if (!(+e.hours > 0)) continue;
    if (!days.has(e.date)) days.set(e.date, new Map());
    const t = days.get(e.date);
    t.set(e.task || "", (t.get(e.task || "") || 0) + +e.hours);
  }
  return [...days].map(([date, byTask]) => ({ date, byTask }));
}

const round2 = (n) => Math.round(n * 100) / 100;

// Fills the template and returns { bytes, hours, days, warnings }.
// opts: { from, to, entries, employee, defaultTask, signed }
export async function fillTimesheet(templateBytes, map, opts) {
  const m = fullMap(map);
  const wb = await Workbook.open(templateBytes);
  const cols = dayCols(m);
  const tasks = taskRows(wb, m);
  const warnings = [];
  const inRange = opts.entries.filter((e) => e.date >= opts.from && e.date <= opts.to);
  const days = dayColumns(inRange);
  if (days.length > cols.length)
    throw new Error(`This period has ${days.length} worked days but the template only has ${cols.length} day columns. Pick a shorter period, or widen the day columns in the template's cell map.`);

  const rowFor = (label) => {
    const want = norm(label);
    return tasks.find((t) => norm(t.label) === want) || null;
  };
  const fallback = rowFor(opts.defaultTask) || tasks[0];
  if (!fallback) throw new Error("No task rows found in the template. Check the task label column and rows in its cell map.");

  // Clear what a previously filled template could hold, so stale numbers never leak into a new timesheet.
  for (const col of cols) {
    wb.clear(`${col}${m.dateRow}`);
    for (const t of tasks) wb.clear(`${col}${t.row}`);
  }

  // Every date cell gets the first date cell's format (columns past the template's usual 15 may lack it).
  const dateStyle = wb.cell(`${cols[0]}${m.dateRow}`)?.getAttribute("s");
  let total = 0;
  const missed = new Set();
  days.forEach((d, i) => {
    const col = cols[i];
    wb.setDate(`${col}${m.dateRow}`, d.date);
    if (dateStyle) wb.cell(`${col}${m.dateRow}`).setAttribute("s", dateStyle);
    const perRow = new Map();
    for (const [task, h] of d.byTask) {
      let row = rowFor(task);
      if (!row) {
        if (task) missed.add(task);
        row = fallback;
      }
      perRow.set(row.row, (perRow.get(row.row) || 0) + h);
    }
    for (const [r, h] of perRow) {
      wb.setNumber(`${col}${r}`, round2(h));
      if (m.hoursFormat !== false) wb.setNumberFormat(`${col}${r}`, 2); // "0.00", so 1.5 h never shows as 2
      total += h;
    }
  });
  if (missed.size) warnings.push(`No row in the template for ${[...missed].map((t) => `"${t}"`).join(", ")}; those hours went on "${fallback.label}".`);

  // Day numbers 1..N over the columns used, when the template numbers its columns.
  if (m.numberRow) {
    const used = Math.max(days.length, cols.filter((c) => typeof wb.get(`${c}${m.numberRow}`) === "number").length);
    for (let i = 0; i < used; i++) wb.setNumber(`${cols[i]}${m.numberRow}`, i + 1);
  }

  // Sound totals: each day column sums the task block, each task row sums its day columns, and the grand total sums
  // the task totals. Every cell in those ranges is rewritten, so no shared formula is left half-replaced.
  if (m.totalsRow) {
    for (const [i, col] of cols.entries()) {
      // Columns past the worked days keep whatever the template has there (often nothing).
      const had = wb.formula(`${col}${m.totalsRow}`) != null;
      if (i >= days.length && !had) continue;
      // A totals cell the template left blank takes the first totals cell's look.
      const look = wb.cell(`${cols[0]}${m.totalsRow}`)?.getAttribute("s");
      if (!had && look) wb.cell(`${col}${m.totalsRow}`, true).setAttribute("s", look);
      wb.setFormula(`${col}${m.totalsRow}`, `SUM(${col}${m.firstTaskRow}:${col}${m.lastTaskRow})`);
      if (m.hoursFormat !== false) wb.setNumberFormat(`${col}${m.totalsRow}`, 2);
    }
    if (m.totalCol) wb.setFormula(`${m.totalCol}${m.totalsRow}`, `SUM(${m.totalCol}${m.firstTaskRow}:${m.totalCol}${m.lastTaskRow})`);
  }
  if (m.totalCol)
    for (let r = +m.firstTaskRow; r <= +m.lastTaskRow; r++)
      wb.setFormula(`${m.totalCol}${r}`, `SUM(${cols[0]}${r}:${cols[cols.length - 1]}${r})`);

  total = round2(total);
  if (opts.employee && m.employee) wb.setString(m.employee, opts.employee);
  if (opts.employee && m.signature) wb.setString(m.signature, opts.employee);
  if (m.from) wb.setDate(m.from, opts.from);
  if (m.to) wb.setDate(m.to, opts.to);
  if (m.toLabel && wb.get(m.toLabel) == null) wb.setString(m.toLabel, "To Date:");
  // The "Total Hours Worked" box follows the grand total, so it stays right if the sheet is edited in Excel.
  if (m.total) {
    if (m.totalCol && m.totalsRow) wb.setFormula(m.total, `${m.totalCol}${m.totalsRow}`);
    else wb.setNumber(m.total, total);
  }
  for (const r of String(m.merges || "").split(/[\s,;]+/).filter(Boolean)) {
    try {
      wb.merge(r);
    } catch {}
  }
  if (m.signed && opts.signed) {
    wb.setDate(m.signed, opts.signed);
    wb.setNumberFormat(m.signed, 14); // a date, whatever the cell's format was
  }

  return { bytes: await wb.save(), hours: total, days: days.length, warnings };
}

// ---------- reading a filled timesheet (backfill) ----------

const NAME_RANGE = /(\d{1,2})-(\d{1,2})\D+(\d{1,2})-(\d{1,2})/;

// The period a past timesheet covers. The header dates win when every worked day falls inside them; otherwise the
// file name ("Timesheet 4-16 to 4-30"), then the half-month or month holding all the days.
function pickPeriod(header, dates, fileName) {
  const lo = dates[0];
  const hi = dates[dates.length - 1];
  const fits = (p) => p && p.from && p.to && p.from <= p.to && (!lo || (lo >= p.from && hi <= p.to));
  if (fits(header)) return { ...header, how: "header" };
  const year = (lo || header.from || todayIso()).slice(0, 4);
  const nm = NAME_RANGE.exec(fileName || "");
  if (nm) {
    const p = { from: `${year}-${pad(nm[1])}-${pad(nm[2])}`, to: `${year}-${pad(nm[3])}-${pad(nm[4])}` };
    if (fits(p)) return { ...p, how: "file name" };
  }
  if (lo) {
    const half = periodStartFor("semimonthly", lo);
    const halfEnd = nextSemiEnd(half);
    if (hi <= halfEnd) return { from: half, to: halfEnd, how: "worked days" };
    const mFrom = lo.slice(0, 8) + "01";
    if (hi <= endOfMonth(lo)) return { from: mFrom, to: endOfMonth(lo), how: "worked days" };
    return { from: lo, to: hi, how: "worked days" };
  }
  return { ...header, how: "header" };
}

// Returns { from, to, how, signed, employee, total, stated, entries: [{ date, task, hours }], notes: [] }.
export async function readTimesheet(bytes, map, fileName) {
  const m = fullMap(map);
  const wb = await Workbook.open(bytes);
  const cols = dayCols(m);
  const tasks = taskRows(wb, m);
  const entries = [];
  const notes = [];
  for (const col of cols) {
    const date = wb.getDate(`${col}${m.dateRow}`);
    let any = false;
    for (const t of tasks) {
      const h = wb.get(`${col}${t.row}`);
      if (typeof h === "number" && h > 0) {
        any = true;
        if (date) entries.push({ date, task: t.label, hours: round2(h) });
      }
    }
    if (any && !date) notes.push(`Column ${col} has hours but no date; skipped.`);
  }
  const dates = [...new Set(entries.map((e) => e.date))].sort();
  const header = { from: m.from ? wb.getDate(m.from) : null, to: m.to ? wb.getDate(m.to) : null };
  const period = pickPeriod(header, dates, fileName);
  if (period.how !== "header" && header.from)
    notes.push(`Header says ${header.from} to ${header.to}, but the worked days don't fit; used ${period.from} to ${period.to} (from the ${period.how}).`);
  const total = round2(entries.reduce((s, e) => s + e.hours, 0));
  const stated = m.total ? wb.get(m.total) : null;
  if (typeof stated === "number" && Math.abs(stated - total) > 0.01) notes.push(`The sheet's total says ${stated} h, the days add up to ${total} h.`);
  const employee = m.employee ? wb.get(m.employee) : null;
  return {
    from: period.from,
    to: period.to,
    how: period.how,
    signed: m.signed ? wb.getDate(m.signed) : null,
    employee: typeof employee === "string" ? employee : null,
    total,
    stated: typeof stated === "number" ? stated : null,
    entries,
    notes,
  };
}

// ---------- work sessions (start and end times) ----------

// "10am", "9:30 pm", "21:00", "9" → minutes after midnight plus whether am/pm was given; null if not a time.
function readClock(text) {
  const m = /^(\d{1,2})(?::(\d{2}))?\s*(a|p)?\.?m?\.?$/i.exec(String(text).trim());
  if (!m) return null;
  let h = +m[1];
  const min = +(m[2] || 0);
  if (h > 23 || min > 59) return null;
  const mer = m[3]?.toLowerCase() || "";
  if (mer && (h < 1 || h > 12)) return null;
  if (mer === "p" && h < 12) h += 12;
  if (mer === "a" && h === 12) h = 0;
  return { mins: h * 60 + min, mer, h24: !mer && (h > 12 || h === 0 || /^0/.test(m[1])) };
}
const hhmm = (mins) => `${pad(Math.floor(mins / 60) % 24)}:${pad(mins % 60)}`;

// A range like "10am-2pm", "9pm to 11:30pm", "10-2" or "13:00–17:30" → { start: "HH:MM", end: "HH:MM" }.
// Without am/pm, times are read as the working day ("10-2" is 10 AM to 2 PM, "3:30-5" is 3:30 to 5 PM); with them,
// an end before the start runs past midnight.
export function readRange(a, b) {
  const s = readClock(a);
  const e = readClock(b);
  if (!s || !e) return null;
  let start = s.mins;
  let end = e.mins;
  if (!s.mer && e.mer && !s.h24) {
    // "10-2pm": the start takes the end's half of the day unless that puts it after the end.
    const alt = (start % 720) + (e.mer === "p" ? 720 : 0);
    start = alt <= end ? alt : alt - 720 >= 0 ? alt - 720 : alt;
  }
  // A bare 1–6 o'clock start is afternoon ("3:30-5" is 3:30 to 5 PM), not the middle of the night.
  if (!s.mer && !e.mer && !s.h24 && start >= 60 && start < 420) start += 720;
  if (!s.mer && !e.mer && !e.h24 && end <= start && end + 720 > start) end += 720;
  return { start: hhmm(start), end: hhmm(end % 1440) };
}

// Hours between two "HH:MM" times; an end at or before the start means the session ran past midnight.
export function sessionHours(start, end) {
  if (!/^\d{2}:\d{2}$/.test(start || "") || !/^\d{2}:\d{2}$/.test(end || "")) return null;
  const toMin = (t) => +t.slice(0, 2) * 60 + +t.slice(3, 5);
  let d = toMin(end) - toMin(start);
  if (d <= 0) d += 1440;
  return Math.round((d / 60) * 100) / 100;
}

// Work that starts after midnight but before 3 AM belongs to the night before: a session typed as Dec 4, 1–2 AM is
// logged on Dec 3. workDay(calendarDate, start) gives the day it counts toward; calendarDay() goes back.
export const DAY_START = "03:00";
export const lateNight = (start) => !!start && start < DAY_START;
export const workDay = (date, start) => (lateNight(start) ? addDays(date, -1) : date);
export const calendarDay = (date, start) => (lateNight(start) ? addDays(date, 1) : date);

// "14:30" → "2:30 PM"
export function clock12(t) {
  if (!t) return "";
  const h = +t.slice(0, 2);
  return `${h % 12 || 12}:${t.slice(3, 5)} ${h < 12 ? "AM" : "PM"}`;
}

// Do two sessions on the same work day overlap? A work day runs 3 AM to 3 AM.
export function overlaps(a, b) {
  if (!a.start || !a.end || !b.start || !b.end) return false;
  const span = (x) => {
    let s = +x.start.slice(0, 2) * 60 + +x.start.slice(3, 5);
    if (lateNight(x.start)) s += 1440; // after midnight: the end of the work day, not its start
    return [s, s + sessionHours(x.start, x.end) * 60];
  };
  const [s1, e1] = span(a);
  const [s2, e2] = span(b);
  return s1 < e2 && s2 < e1;
}

// ---------- pasted notes (e.g. from Obsidian) ----------

const TIME = String.raw`\d{1,2}(?::\d{2})?\s*(?:[ap]\.?m\.?|[ap]\b)?`;
const RANGE = new RegExp(String.raw`(${TIME})\s*(?:-|–|—|to|until)\s*(${TIME})`, "gi");

// One line per day: a date, then either hours ("3.5h") or one or more time ranges ("10am-2pm, 9pm-11:30pm"). Each
// range becomes its own session; "2026-12-16 3.5h API fixes" and "12/16 - 2 hours" still work.
export function parseLines(text, year = todayIso().slice(0, 4)) {
  const out = [];
  const skipped = [];
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.replace(/^[\s>*\-+\d.]*?(?=\d{4}-|\d{1,2}\/)/, "").trim();
    if (!raw.trim()) continue;
    let date = null;
    let rest = line;
    let m = /(\d{4})-(\d{1,2})-(\d{1,2})/.exec(line);
    if (m) date = `${m[1]}-${pad(m[2])}-${pad(m[3])}`;
    else if ((m = /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/.exec(line))) {
      const y = m[3] ? (m[3].length === 2 ? "20" + m[3] : m[3]) : year;
      date = `${y}-${pad(m[1])}-${pad(m[2])}`;
    }
    if (m) rest = line.slice(0, m.index) + " " + line.slice(m.index + m[0].length);
    if (!date || isNaN(utc(date))) {
      skipped.push(raw.trim());
      continue;
    }
    const tidy = (t) => t.replace(/^[\s\-–—:|,;&]+|[\s\-–—:|,;&]+$/g, "").replace(/\s+(and|&)\s*$/i, "").replace(/\s+/g, " ");
    const ranges = [];
    const note = tidy(
      rest.replace(RANGE, (all, a, b) => {
        const r = readRange(a, b);
        if (!r) return all;
        ranges.push(r);
        return " ";
      }).replace(/(^|\s)(and|&)(?=\s|$)/gi, " "),
    );
    if (ranges.length) {
      for (const r of ranges) out.push({ date: workDay(date, r.start), start: r.start, end: r.end, hours: sessionHours(r.start, r.end), note });
      continue;
    }
    const h = /(\d+(?:\.\d+)?)\s*(?:h\b|hrs?\b|hours?\b)/i.exec(rest) || /(?:^|\s)(\d+(?:\.\d+)?)(?=\s|$)/.exec(rest);
    if (!h || !(+h[1] > 0) || +h[1] > 24) {
      skipped.push(raw.trim());
      continue;
    }
    out.push({ date, hours: +h[1], note: tidy(rest.slice(0, h.index) + " " + rest.slice(h.index + h[0].length)) });
  }
  return { entries: out, skipped };
}

export { splitRef };
