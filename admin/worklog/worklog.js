// Work Log: contracting gigs, their timesheet templates, daily time, and one-click timesheets filled from the logged
// time. This public file holds no data. Everything lives in owner-only Firestore docs (admin/firestore.rules →
// private/{doc}):
//   private/worklog          { json: { gigs, templates, entries, sheets } }   (metadata and logged time)
//   private/worklog_t_<id>   { b64, name }   one uploaded template (.xlsx bytes, base64)
//   private/worklog_f_<id>   { b64, name }   one generated or imported timesheet, kept so it can be downloaded again
// Templates and past timesheets are uploaded from this page; they never go into the repository.

import * as owner from "../owner.js";
import {
  periodOptions,
  nextStart,
  fillTimesheet,
  readTimesheet,
  readTemplate,
  parseLines,
  fullMap,
  MAP_FIELDS,
  DEFAULT_MAP,
  todayIso,
  addDays,
  shortMD,
  niceDate,
  sessionHours,
  clock12,
  overlaps,
  workDay,
  calendarDay,
  lateNight,
} from "./timesheet.js";
import { statsHtml, bindCharts } from "./stats.js";

const $ = (id) => document.getElementById(id);
const VIEWS = ["log", "sheets", "stats", "gigs", "import"];
const MAX_FILE = 700000; // bytes; base64 of this stays well under Firestore's 1 MiB per doc
const state = { user: null, data: null, editing: null, entryFilter: "open", importRows: [], paste: null };

// ---------- helpers ----------

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const hrs = (n) => `${(Math.round(n * 100) / 100).toLocaleString("en-US", { maximumFractionDigits: 2 })} h`;
const range = (from, to) => `${niceDate(from)} – ${niceDate(to, from.slice(0, 4) !== todayIso().slice(0, 4) || from.slice(0, 4) !== to.slice(0, 4))}`;
const sum = (list) => list.reduce((s, e) => s + (+e.hours || 0), 0);

function toB64(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
const fromB64 = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

function download(bytes, name) {
  const url = URL.createObjectURL(new Blob([bytes], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function flash(id, text, isError = false) {
  const el = $(id);
  if (!el) return;
  el.textContent = text;
  el.classList.toggle("error", isError);
  el.classList.toggle("wl-ok", !isError);
}

// ---------- data ----------

const blank = () => ({ v: 1, gigs: [], templates: [], entries: [], sheets: [], settings: { timeStep: 15 } });

async function load() {
  const d = await owner.readDoc("private", "worklog");
  let data = blank();
  if (d?.json) {
    try {
      data = { ...blank(), ...JSON.parse(d.json) };
    } catch {}
  }
  state.data = data;
}

async function save() {
  const d = state.data;
  d.entries.sort((a, b) => b.date.localeCompare(a.date) || (a.at || 0) - (b.at || 0));
  d.sheets.sort((a, b) => b.to.localeCompare(a.to));
  await owner.writeDoc("private", "worklog", { json: JSON.stringify(d) });
}

const putFile = (kind, id, bytes, name) => owner.writeDoc("private", `worklog_${kind}_${id}`, { b64: toB64(bytes), name });
async function getFile(kind, id) {
  const d = await owner.readDoc("private", `worklog_${kind}_${id}`);
  if (!d?.b64) throw new Error("That file is missing from Firestore.");
  return { bytes: fromB64(d.b64), name: d.name };
}
const dropFile = (kind, id) => owner.deleteDoc("private", `worklog_${kind}_${id}`).catch(() => {});

const gigs = () => state.data.gigs;
const gigById = (id) => gigs().find((g) => g.id === id);
const activeGigs = () => gigs().filter((g) => g.active !== false);
const templatesOf = (gigId) => state.data.templates.filter((t) => t.gig === gigId);
const templateFor = (gig) => state.data.templates.find((t) => t.id === gig.template) || templatesOf(gig.id)[0] || null;
const entriesOf = (gigId) => state.data.entries.filter((e) => e.gig === gigId);
const sheetsOf = (gigId) => state.data.sheets.filter((s) => s.gig === gigId);
const sheetFor = (e) => state.data.sheets.find((s) => s.gig === e.gig && e.date >= s.from && e.date <= s.to);
const taskList = (gig) => templateFor(gig)?.tasks || [];
const fileName = (gig, from, to) => `${(gig.fileName || "Timesheet {from} to {to}").replace("{from}", shortMD(from)).replace("{to}", shortMD(to))}.xlsx`;

// ---------- Log time view ----------

function nextPanel(gig) {
  const tpl = templateFor(gig);
  const from = nextStart(gig, state.data.sheets, state.data.entries);
  const mine = entriesOf(gig.id);
  const opts = periodOptions(gig.cadence, from).map((p) => {
    const list = mine.filter((e) => e.date >= p.from && e.date <= p.to);
    return { ...p, hours: sum(list), days: new Set(list.map((e) => e.date)).size };
  });
  const before = mine.filter((e) => e.date < from && !sheetFor(e));
  const warn = before.length
    ? `<p class="wl-warn">${before.length} logged ${before.length === 1 ? "day is" : "days are"} before ${niceDate(from)} and on no timesheet. Use a custom range to include ${before.length === 1 ? "it" : "them"}.</p>`
    : "";
  const noTpl = !tpl ? `<p class="wl-warn">Add a timesheet template for this gig under <a href="admin/worklog/#gigs">Gigs &amp; templates</a> first.</p>` : "";
  const cards = opts
    .map(
      (p) => `<div class="wl-period">
        <div><b>${esc(p.label)}</b><span>${range(p.from, p.to)}</span><small>${hrs(p.hours)} over ${p.days} ${p.days === 1 ? "day" : "days"}${p.to > todayIso() ? " · period not over yet" : ""}</small></div>
        <button class="btn ${p.kind === "short" ? "btn-primary" : ""}" type="button" data-gen="${gig.id}" data-from="${p.from}" data-to="${p.to}" ${tpl ? "" : "disabled"}>Generate</button>
      </div>`,
    )
    .join("");
  return `<section class="panel wl-next">
    <div class="wl-top"><h2>Next timesheet${activeGigs().length > 1 ? ` · ${esc(gig.name)}` : ""}</h2><span class="muted">${tpl ? `Template: ${esc(tpl.name)}` : ""}</span></div>
    ${noTpl}
    <div class="wl-periods">${cards}</div>
    <details class="wl-custom"><summary>Custom range</summary>
      <div class="wl-inline">
        <label>From <input type="date" id="cf-${gig.id}" value="${from}"></label>
        <label>To <input type="date" id="ct-${gig.id}" value="${opts[0].to}"></label>
        <button class="btn" type="button" data-gencustom="${gig.id}" ${tpl ? "" : "disabled"}>Generate</button>
      </div>
    </details>
    ${warn}
    <p class="wl-msg" id="gen-msg-${gig.id}" role="status"></p>
  </section>`;
}

function taskOptions(gig, selected) {
  const tasks = taskList(gig);
  const pick = selected ?? gig.defaultTask ?? tasks[0] ?? "";
  const seen = new Set();
  const opts = tasks
    .filter((t) => (seen.has(t) ? false : seen.add(t)))
    .map((t) => `<option ${t === pick ? "selected" : ""}>${esc(t)}</option>`);
  if (pick && !seen.has(pick)) opts.unshift(`<option selected>${esc(pick)}</option>`);
  if (!opts.length) opts.push(`<option value="">(no template yet)</option>`);
  return opts.join("");
}

// ---------- time pickers ----------
// An hour list and a minute list that only offers the minutes for the chosen interval (Settings on the Gigs &
// templates tab), so picking a time needs no scrolling through 60 minutes. A hidden input keeps "HH:MM" for the form.

const STEPS = [
  [60, "On the hour"],
  [30, "Every 30 minutes"],
  [15, "Every 15 minutes"],
  [10, "Every 10 minutes"],
  [5, "Every 5 minutes"],
  [1, "Every minute"],
];
const timeStep = () => {
  const n = +state.data.settings?.timeStep;
  return STEPS.some(([v]) => v === n) ? n : 15;
};

function timePicker(id, value) {
  const step = timeStep();
  const [h, m] = value ? value.split(":").map(Number) : [null, null];
  const label = (hr) => `${hr % 12 || 12} ${hr < 12 ? "AM" : "PM"}`;
  const hours = Array.from({ length: 24 }, (_, hr) => `<option value="${hr}" ${hr === h ? "selected" : ""}>${label(hr)}</option>`).join("");
  const mins = [];
  for (let x = 0; x < 60; x += step) mins.push(x);
  if (m != null && !mins.includes(m)) mins.push(m); // keep an off-interval time that's already saved
  mins.sort((a, b) => a - b);
  const minOpts = mins.map((x) => `<option value="${x}" ${x === (m ?? 0) ? "selected" : ""}>:${String(x).padStart(2, "0")}</option>`).join("");
  return `<span class="wl-time" id="${id}-box">
    <select id="${id}-h" aria-labelledby="${id}-l"><option value="">--</option>${hours}</select>
    <select id="${id}-m" aria-label="Minutes" ${mins.length === 1 ? "hidden" : ""}>${minOpts}</select>
    <input type="hidden" id="${id}" value="${value || ""}">
  </span>`;
}

function bindTimePicker(id) {
  const h = $(`${id}-h`);
  const m = $(`${id}-m`);
  if (!h) return;
  const sync = () => {
    $(id).value = h.value === "" ? "" : `${String(h.value).padStart(2, "0")}:${String(m.value || 0).padStart(2, "0")}`;
    $(id).dispatchEvent(new Event("input"));
  };
  h.addEventListener("change", sync);
  m.addEventListener("change", sync);
}

function logForm() {
  const e = state.editing ? state.data.entries.find((x) => x.id === state.editing) : null;
  const gig = gigById(e?.gig) || activeGigs()[0];
  const gigPick =
    activeGigs().length > 1 || (e && !activeGigs().includes(gig))
      ? `<label>Gig <select id="lf-gig">${gigs()
          .filter((g) => g.active !== false || g.id === gig.id)
          .map((g) => `<option value="${g.id}" ${g.id === gig.id ? "selected" : ""}>${esc(g.name)}</option>`)
          .join("")}</select></label>`
      : `<input type="hidden" id="lf-gig" value="${gig.id}">`;
  return `<section class="panel">
    <h2>${e ? "Edit time" : "Log time"}</h2>
    <form id="log-form" class="wl-form">
      ${gigPick}
      <label>Date <input type="date" id="lf-date" required value="${e ? calendarDay(e.date, e.start) : todayIso()}"><small class="muted" id="lf-dayhint"></small></label>
      <div class="wl-field"><span class="wl-label" id="lf-start-l">Start</span>${timePicker("lf-start", e?.start)}</div>
      <div class="wl-field"><span class="wl-label" id="lf-end-l">End</span>${timePicker("lf-end", e?.end)}</div>
      <label>Hours <input type="number" id="lf-hours" min="0.25" max="24" step="0.01" inputmode="decimal" value="${e?.hours ?? ""}" placeholder="3.5"><small class="muted" id="lf-hint">Fills in from start and end, or enter hours alone.</small></label>
      <label>Task <select id="lf-task">${taskOptions(gig, e?.task)}</select></label>
      <label class="wl-wide">Note <input type="text" id="lf-note" maxlength="300" value="${esc(e?.note || "")}" placeholder="What you worked on (optional, stays here)"></label>
      <div class="btn-row wl-wide">
        <button class="btn btn-primary" type="submit">${e ? "Save" : "Add"}</button>
        ${e ? `<button class="btn" type="button" id="lf-cancel">Cancel</button>` : ""}
        <span class="wl-msg" id="log-msg" role="status"></span>
      </div>
    </form>
    <details class="wl-paste" ${state.paste ? "open" : ""}>
      <summary>Paste from notes</summary>
      <p class="muted">One line per day with a date and either times or hours, like <code>1/7 10am-2pm, 9pm-11:30pm</code>, <code>2026-12-16 3.5h API fixes</code> or <code>12/16 - 2 hours</code>. Each time range becomes its own session. Lines without a date are skipped.</p>
      <textarea id="paste-text" rows="5">${esc(state.paste?.text || "")}</textarea>
      <div class="btn-row"><button class="btn" type="button" id="paste-read">Preview</button>${state.paste?.entries?.length ? `<button class="btn btn-primary" type="button" id="paste-add">Add ${state.paste.entries.length} ${state.paste.entries.length === 1 ? "entry" : "entries"}</button>` : ""}</div>
      ${state.paste ? pastePreview() : ""}
    </details>
  </section>`;
}

function pastePreview() {
  const p = state.paste;
  const rows = p.entries.map((e) => `<tr><td>${niceDate(e.date, true)}</td><td>${e.start ? `${clock12(e.start)} – ${clock12(e.end)}` : ""}</td><td class="num">${hrs(e.hours)}</td><td>${esc(e.note)}</td><td>${e.dup ? "already logged, skipped" : ""}</td></tr>`).join("");
  return `<div class="wl-scroll"><table class="wl-table"><tbody>${rows}</tbody></table></div>${p.skipped.length ? `<p class="muted">Skipped ${p.skipped.length} ${p.skipped.length === 1 ? "line" : "lines"}: ${esc(p.skipped.slice(0, 3).join(" · "))}${p.skipped.length > 3 ? " …" : ""}</p>` : ""}`;
}

function entriesPanel() {
  const filter = state.entryFilter;
  let list = state.data.entries.filter((e) => gigById(e.gig));
  if (filter === "open") list = list.filter((e) => !sheetFor(e));
  else if (filter !== "all") list = list.filter((e) => e.date.startsWith(filter));
  const months = [...new Set(state.data.entries.map((e) => e.date.slice(0, 7)))].sort().reverse();
  const opts = [
    ["open", "Not on a timesheet yet"],
    ["all", "All"],
    ...months.map((m) => [m, new Date(m + "-15T00:00:00Z").toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" })]),
  ];
  const multi = gigs().length > 1;
  // One block per day: the date (with the day's total when there are several sessions) spans its sessions' rows.
  const byDay = new Map();
  for (const e of list.slice(0, 400)) {
    const k = `${e.gig}|${e.date}`;
    if (!byDay.has(k)) byDay.set(k, []);
    byDay.get(k).push(e);
  }
  const startOf = (e) => (!e.start ? "99:99" : lateNight(e.start) ? `3${e.start}` : e.start); // after-midnight sessions last
  const rows = [...byDay.values()]
    .map((day) => {
      day.sort((a, b) => startOf(a).localeCompare(startOf(b)));
      const first = day[0];
      const s = sheetFor(first);
      const dateCell = `<td rowspan="${day.length}">${niceDate(first.date, true)}<small>${new Date(first.date + "T00:00:00Z").toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" })}${day.length > 1 ? ` · <b>${hrs(sum(day))}</b> total` : ""}</small></td>`;
      const sheetCell = `<td rowspan="${day.length}">${s ? `<span class="wl-pill">${shortMD(s.from)} to ${shortMD(s.to)}</span>` : `<span class="wl-pill wl-open">open</span>`}</td>`;
      return day
        .map(
          (e, i) => `<tr class="${i === day.length - 1 ? "wl-daylast" : "wl-daymid"}">
        ${i === 0 ? dateCell : ""}
        <td>${e.start ? `${clock12(e.start)} – ${clock12(e.end)}${lateNight(e.start) ? `<small>after midnight</small>` : e.end <= e.start ? `<small>ends next morning</small>` : ""}` : `<span class="muted">no times</span>`}</td>
        <td class="num">${hrs(e.hours)}</td>
        <td>${multi ? `${esc(gigById(e.gig)?.name)} · ` : ""}${esc(e.task)}${e.note ? `<small>${esc(e.note)}</small>` : ""}</td>
        ${i === 0 ? sheetCell : ""}
        <td><div class="wl-actions"><button class="btn btn-sm" type="button" data-edit="${e.id}">Edit</button><button class="btn btn-sm btn-danger" type="button" data-del="${e.id}">Delete</button></div></td>
      </tr>`,
        )
        .join("");
    })
    .join("");
  const days = new Set(list.map((e) => `${e.gig}|${e.date}`)).size;
  return `<section class="panel">
    <div class="wl-top"><h2>Logged time</h2>
      <label class="wl-filter">Show <select id="entry-filter">${opts.map(([v, t]) => `<option value="${v}" ${v === filter ? "selected" : ""}>${esc(t)}</option>`).join("")}</select></label></div>
    <p class="muted">${days} ${days === 1 ? "day" : "days"} · ${list.length} ${list.length === 1 ? "session" : "sessions"} · ${hrs(sum(list))}</p>
    ${list.length ? `<div class="wl-scroll"><table class="wl-table"><thead><tr><th>Date</th><th>Time</th><th class="num">Hours</th><th>Task</th><th>Timesheet</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : `<p class="muted">Nothing here yet.</p>`}
  </section>`;
}

function renderLog() {
  const el = $("log");
  if (!gigs().length) {
    el.innerHTML = `<section class="panel"><h2>Start with a gig</h2><p>Add the company you contract for and its timesheet template, then log time here.</p><div class="btn-row"><a class="btn btn-primary" href="admin/worklog/#gigs">Add a gig</a></div></section>`;
    return;
  }
  el.innerHTML = activeGigs().map(nextPanel).join("") + (activeGigs().length ? logForm() : "") + entriesPanel();
  bindLog();
}

function bindLog() {
  const el = $("log");
  el.querySelectorAll("[data-gen]").forEach((b) => b.addEventListener("click", () => generate(b.dataset.gen, b.dataset.from, b.dataset.to, b)));
  el.querySelectorAll("[data-gencustom]").forEach((b) =>
    b.addEventListener("click", () => {
      const id = b.dataset.gencustom;
      const from = $(`cf-${id}`).value;
      const to = $(`ct-${id}`).value;
      if (!from || !to || to < from) return flash(`gen-msg-${id}`, "Pick a start date on or before the end date.", true);
      generate(id, from, to, b);
    }),
  );
  $("lf-gig")?.addEventListener("change", () => {
    const g = gigById($("lf-gig").value);
    $("lf-task").innerHTML = taskOptions(g);
  });
  $("log-form")?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const gig = $("lf-gig").value;
    const start = $("lf-start").value;
    const date = $("lf-date").value && workDay($("lf-date").value, start);
    const end = $("lf-end").value;
    if (!!start !== !!end) return flash("log-msg", "Enter both a start and an end time, or neither.", true);
    const typed = $("lf-hours").value === "" ? null : Math.round(+$("lf-hours").value * 100) / 100;
    const timed = start ? sessionHours(start, end) : null;
    if (timed != null && typed != null && Math.abs(typed - timed) > 0.01) {
      for (const id of ["lf-hours", "lf-start-h", "lf-start-m", "lf-end-h", "lf-end-m"]) {
        $(id).classList.add("wl-invalid");
        $(id).setAttribute("aria-invalid", "true");
      }
      $("lf-hours").focus();
      return flash("log-msg", `${clock12(start)} – ${clock12(end)} is ${hrs(timed)}, not ${hrs(typed)}. Fix the times or the hours, or clear the hours to use the times.`, true);
    }
    const hours = timed ?? typed;
    if (!date || !(hours > 0) || hours > 24) return flash("log-msg", "Enter a date and between 0.25 and 24 hours.", true);
    const fields = { gig, date, start: start || "", end: end || "", hours, task: $("lf-task").value, note: $("lf-note").value.trim() };
    const clash = start && state.data.entries.find((x) => x.id !== state.editing && x.gig === gig && x.date === date && overlaps(x, fields));
    if (clash) return flash("log-msg", `That overlaps the ${clock12(clash.start)} – ${clock12(clash.end)} session on ${niceDate(date)}.`, true);
    if (state.editing) Object.assign(state.data.entries.find((x) => x.id === state.editing), fields);
    else state.data.entries.push({ id: uid(), at: Date.now(), ...fields });
    const was = state.editing;
    state.editing = null;
    try {
      await save();
    } catch (err) {
      return flash("log-msg", `Couldn't save: ${err.message || err}`, true);
    }
    renderLog();
    const day = sum(state.data.entries.filter((x) => x.gig === gig && x.date === date));
    flash("log-msg", `${was ? "Saved" : `Added ${hrs(hours)}`}. ${niceDate(date)} now totals ${hrs(day)}.`);
    if (!was) $("lf-hours")?.focus();
  });
  // Hours follow start/end until typed over; a typed figure that disagrees with the times blocks saving.
  const clearBad = () => {
    for (const id of ["lf-hours", "lf-start-h", "lf-start-m", "lf-end-h", "lf-end-m"]) {
      $(id)?.classList.remove("wl-invalid");
      $(id)?.removeAttribute("aria-invalid");
    }
  };
  const dayHint = () => {
    const d = $("lf-date").value;
    const st = $("lf-start").value;
    $("lf-dayhint").textContent = d && lateNight(st) ? `Before 3 AM, so it counts toward ${niceDate(workDay(d, st))}.` : "";
  };
  $("lf-date")?.addEventListener("input", dayHint);
  $("lf-start")?.addEventListener("input", dayHint);
  if ($("lf-dayhint")) dayHint();
  const fillHours = () => {
    clearBad();
    const h = sessionHours($("lf-start").value, $("lf-end").value);
    if (h != null && ($("lf-hours").value === "" || $("lf-hours").dataset.auto === "1")) {
      $("lf-hours").value = h;
      $("lf-hours").dataset.auto = "1";
    }
  };
  bindTimePicker("lf-start");
  bindTimePicker("lf-end");
  $("lf-start")?.addEventListener("input", fillHours);
  $("lf-end")?.addEventListener("input", fillHours);
  $("lf-hours")?.addEventListener("input", () => {
    $("lf-hours").dataset.auto = "0";
    clearBad();
  });
  if ($("lf-hours") && state.editing) $("lf-hours").dataset.auto = $("lf-start").value ? "1" : "0";
  $("lf-cancel")?.addEventListener("click", () => {
    state.editing = null;
    renderLog();
  });
  $("entry-filter")?.addEventListener("change", (ev) => {
    state.entryFilter = ev.target.value;
    renderLog();
  });
  el.querySelectorAll("[data-edit]").forEach((b) =>
    b.addEventListener("click", () => {
      state.editing = b.dataset.edit;
      renderLog();
      $("log-form").scrollIntoView({ behavior: "smooth", block: "center" });
    }),
  );
  el.querySelectorAll("[data-del]").forEach((b) =>
    b.addEventListener("click", async () => {
      const e = state.data.entries.find((x) => x.id === b.dataset.del);
      if (!e) return;
      if (b.dataset.armed !== "1") {
        b.dataset.armed = "1";
        b.textContent = "Really delete?";
        return;
      }
      state.data.entries = state.data.entries.filter((x) => x !== e);
      await save();
      renderLog();
    }),
  );
  $("paste-read")?.addEventListener("click", () => {
    const text = $("paste-text").value;
    const gig = $("lf-gig").value;
    const r = parseLines(text);
    const task = $("lf-task").value;
    for (const e of r.entries)
      e.dup = state.data.entries.some((x) => x.gig === gig && x.date === e.date && (e.start ? x.start === e.start && x.end === e.end : !x.start && +x.hours === +e.hours));
    state.paste = { text, ...r, gig, task };
    renderLog();
  });
  $("paste-add")?.addEventListener("click", async () => {
    const p = state.paste;
    const add = p.entries.filter((e) => !e.dup);
    for (const e of add) state.data.entries.push({ id: uid(), at: Date.now(), gig: p.gig, date: e.date, start: e.start || "", end: e.end || "", hours: e.hours, task: p.task, note: e.note });
    await save();
    state.paste = null;
    renderLog();
    flash("log-msg", `Added ${add.length} ${add.length === 1 ? "entry" : "entries"}.`);
  });
}

// ---------- generating ----------

// Fills the gig's template for from..to, saves the timesheet, downloads it, re-renders the current view and reports
// through say(text, isError).
async function generate(gigId, from, to, btn, say = (t, bad) => flash(`gen-msg-${gigId}`, t, bad)) {
  const gig = gigById(gigId);
  const tpl = templateFor(gig);
  if (!tpl) return say("This gig has no template yet.", true);
  const entries = entriesOf(gigId).filter((e) => e.date >= from && e.date <= to);
  if (!entries.length && !confirmOnce(btn, "No time logged in this period. Generate an empty timesheet?")) return;
  const overlap = sheetsOf(gigId).filter((s) => s.from <= to && s.to >= from);
  const replace = overlap.length === 1 && overlap[0].from === from && overlap[0].to === to ? overlap[0] : null;
  if (overlap.length && !replace)
    return say(`That overlaps the ${overlap.map((s) => `${shortMD(s.from)} to ${shortMD(s.to)}`).join(", ")} timesheet. Delete it under Timesheets first, or pick other dates.`, true);
  if (btn) btn.disabled = true;
  say("Filling the template…");
  try {
    const { bytes: tplBytes } = await getFile("t", tpl.id);
    const out = await fillTimesheet(tplBytes, tpl.map, { from, to, entries, employee: gig.employee, defaultTask: gig.defaultTask, signed: todayIso() });
    const name = fileName(gig, from, to);
    const id = replace?.id || uid();
    await putFile("f", id, out.bytes, name);
    const rec = { id, gig: gigId, from, to, hours: out.hours, days: out.days, file: name, template: tpl.id, source: "generated", at: Date.now(), signed: todayIso() };
    state.data.sheets = state.data.sheets.filter((s) => s.id !== id).concat(rec);
    await save();
    download(out.bytes, name);
    route();
    say(`Downloaded ${name}: ${hrs(out.hours)} over ${out.days} ${out.days === 1 ? "day" : "days"}.${out.warnings.length ? " " + out.warnings.join(" ") : ""}`);
  } catch (err) {
    if (btn) btn.disabled = false;
    say(err.message || String(err), true);
  }
}

// A second click on the same button confirms (no browser dialogs on this page).
function confirmOnce(btn, text) {
  if (!btn) return true;
  if (btn.dataset.armed === "1") return true;
  btn.dataset.armed = "1";
  btn.textContent = "Generate anyway";
  btn.title = text;
  const msgEl = btn.closest(".wl-next")?.querySelector(".wl-msg");
  if (msgEl) {
    msgEl.textContent = text + " Click again to confirm.";
    msgEl.classList.remove("error");
  }
  return false;
}

// ---------- Timesheets view ----------

function renderSheets() {
  const el = $("sheets");
  const blocks = gigs()
    .map((g) => {
      const list = sheetsOf(g.id);
      const rows = list
        .map(
          (s) => `<tr>
          <td>${range(s.from, s.to)}<small>${esc(s.file || "")}</small></td>
          <td class="num">${hrs(s.hours || 0)}</td>
          <td class="num">${s.days ?? ""}</td>
          <td>${s.source === "imported" ? "Imported" : "Generated"}${s.signed ? `<small>signed ${niceDate(s.signed, true)}</small>` : ""}</td>
          <td><div class="wl-actions">
            <button class="btn btn-sm" type="button" data-dl="${s.id}">Download</button>
            <button class="btn btn-sm" type="button" data-regen="${s.id}" title="Fill the template again from the logged time" ${templateFor(g) ? "" : "disabled"}>Regenerate</button>
            <button class="btn btn-sm btn-danger" type="button" data-rmsheet="${s.id}">Delete</button>
          </div></td></tr>`,
        )
        .join("");
      const total = sum(list.map((s) => ({ hours: s.hours || 0 })));
      return `<section class="panel"><div class="wl-top"><h2>${esc(g.name)}</h2><span class="muted">${list.length} ${list.length === 1 ? "timesheet" : "timesheets"} · ${hrs(total)}</span></div>
        ${list.length ? `<div class="wl-scroll"><table class="wl-table"><thead><tr><th>Period</th><th class="num">Hours</th><th class="num">Days</th><th>Source</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : `<p class="muted">No timesheets yet.</p>`}
        <p class="wl-msg" id="sheet-msg-${g.id}" role="status"></p></section>`;
    })
    .join("");
  el.innerHTML = blocks || `<section class="panel"><p class="muted">Add a gig first.</p></section>`;
  el.querySelectorAll("[data-dl]").forEach((b) =>
    b.addEventListener("click", async () => {
      const s = state.data.sheets.find((x) => x.id === b.dataset.dl);
      try {
        const f = await getFile("f", s.id);
        download(f.bytes, f.name || s.file);
      } catch (err) {
        flash(`sheet-msg-${s.gig}`, err.message || String(err), true);
      }
    }),
  );
  el.querySelectorAll("[data-regen]").forEach((b) =>
    b.addEventListener("click", async () => {
      const s = state.data.sheets.find((x) => x.id === b.dataset.regen);
      if (b.dataset.armed !== "1") {
        b.dataset.armed = "1";
        b.textContent = "Replace file?";
        return;
      }
      await generate(s.gig, s.from, s.to, null, (t, bad) => flash(`sheet-msg-${s.gig}`, t, bad));
    }),
  );
  el.querySelectorAll("[data-rmsheet]").forEach((b) =>
    b.addEventListener("click", async () => {
      const s = state.data.sheets.find((x) => x.id === b.dataset.rmsheet);
      if (b.dataset.armed !== "1") {
        b.dataset.armed = "1";
        b.textContent = "Delete record + file?";
        b.title = "Logged time stays; only the timesheet record and its saved file go.";
        return;
      }
      state.data.sheets = state.data.sheets.filter((x) => x !== s);
      await save();
      await dropFile("f", s.id);
      renderSheets();
      flash(`sheet-msg-${s.gig}`, `Deleted the ${shortMD(s.from)} to ${shortMD(s.to)} timesheet. Its logged time is still in the log.`);
    }),
  );
}

// ---------- Stats view ----------

function renderStats() {
  const el = $("stats");
  const gig = state.statsGig && gigById(state.statsGig) ? state.statsGig : "all";
  const entries = state.data.entries.filter((e) => gigById(e.gig) && (gig === "all" || e.gig === gig));
  const gigPicker =
    gigs().length > 1
      ? `<label>Gig <select id="stats-gig"><option value="all">All gigs</option>${gigs().map((g) => `<option value="${g.id}" ${g.id === gig ? "selected" : ""}>${esc(g.name)}</option>`).join("")}</select></label>`
      : "";
  el.innerHTML = statsHtml({ entries, year: state.statsYear || "", today: todayIso(), gigPicker });
  bindCharts(el);
  $("stats-year")?.addEventListener("change", (ev) => {
    state.statsYear = ev.target.value;
    renderStats();
  });
  $("stats-gig")?.addEventListener("change", (ev) => {
    state.statsGig = ev.target.value;
    renderStats();
  });
}

// ---------- Gigs & templates view ----------

function gigForm(g) {
  const tasks = g ? taskList(g) : [];
  return `<form class="wl-form" data-gigform="${g?.id || ""}">
    <label>Company / gig <input name="name" required maxlength="80" value="${esc(g?.name || "")}" placeholder="Company name"></label>
    <label>Your name on timesheets <input name="employee" maxlength="80" value="${esc(g?.employee || "")}"></label>
    <label>Timesheet periods <select name="cadence">
      <option value="semimonthly" ${g?.cadence !== "biweekly" ? "selected" : ""}>Half or full month (1st–15th, 16th–end)</option>
      <option value="biweekly" ${g?.cadence === "biweekly" ? "selected" : ""}>2 weeks or 4 weeks</option>
    </select></label>
    <label>First day of work <input type="date" name="start" value="${g?.start || ""}"><small class="muted">Used for the first timesheet when there's none yet.</small></label>
    <label>Default task <input name="defaultTask" list="tasks-${g?.id || "new"}" maxlength="80" value="${esc(g?.defaultTask || "")}" placeholder="Picked from the template"><datalist id="tasks-${g?.id || "new"}">${tasks.map((t) => `<option>${esc(t)}</option>`).join("")}</datalist></label>
    <label>File name <input name="fileName" maxlength="120" value="${esc(g?.fileName || "Timesheet {from} to {to}")}"><small class="muted">{from} and {to} become dates like 12-1 and 12-15.</small></label>
    ${g ? `<label class="check wl-wide"><input type="checkbox" name="active" ${g.active !== false ? "checked" : ""}> Active (shows on the Log time tab)</label>` : ""}
    <div class="btn-row wl-wide"><button class="btn btn-primary" type="submit">${g ? "Save gig" : "Add gig"}</button>${g ? `<button class="btn btn-danger" type="button" data-rmgig="${g.id}">Delete gig</button>` : ""}<span class="wl-msg" role="status"></span></div>
  </form>`;
}

function templateBlock(g) {
  const list = templatesOf(g.id);
  const def = templateFor(g);
  const rows = list
    .map((t) => {
      const map = fullMap(t.map);
      return `<li class="wl-tpl">
        <div class="wl-tpl-head"><div><b>${esc(t.name)}</b>${t.id === def?.id ? ` <span class="wl-pill">default</span>` : ""}<small>${t.tasks?.length || 0} task rows · ${Math.round((t.size || 0) / 1024)} KB · added ${niceDate(new Date(t.at || Date.now()).toISOString().slice(0, 10), true)}</small></div>
        <div class="wl-actions">${t.id !== def?.id ? `<button class="btn btn-sm" type="button" data-deftpl="${t.id}">Make default</button>` : ""}<button class="btn btn-sm" type="button" data-dltpl="${t.id}">Download</button><button class="btn btn-sm btn-danger" type="button" data-rmtpl="${t.id}">Delete</button></div></div>
        <details><summary>Task rows and cell map</summary>
          <p class="muted">Task rows found: ${esc((t.tasks || []).join(" · ") || "none")}</p>
          <form class="wl-map" data-mapform="${t.id}">
            ${MAP_FIELDS.map(([k, label]) => `<label>${esc(label)} <input name="${k}" value="${esc(map[k] ?? "")}" placeholder="${esc(DEFAULT_MAP[k])}"></label>`).join("")}
            <div class="btn-row wl-wide"><button class="btn btn-sm" type="submit">Save cell map</button><button class="btn btn-sm" type="button" data-resetmap="${t.id}">Reset to default</button><span class="wl-msg" role="status"></span></div>
          </form>
        </details>
      </li>`;
    })
    .join("");
  return `<div class="wl-tpls"><h3>Timesheet templates</h3>
    ${list.length ? `<ul class="wl-tpl-list">${rows}</ul>` : `<p class="muted">None yet. Upload the blank .xlsx you fill in each period.</p>`}
    <label class="wl-upload btn">Upload template (.xlsx)<input type="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" data-uptpl="${g.id}" hidden></label>
    <p class="wl-msg" id="tpl-msg-${g.id}" role="status"></p></div>`;
}

function renderGigs() {
  const el = $("gigs");
  el.innerHTML =
    gigs()
      .map((g) => `<section class="panel"><h2>${esc(g.name)}${g.active === false ? ` <span class="wl-pill">inactive</span>` : ""}</h2>${gigForm(g)}${templateBlock(g)}</section>`)
      .join("") +
    `<section class="panel"><h2>${gigs().length ? "Add another gig" : "Add a gig"}</h2>${gigForm(null)}</section>
    <section class="panel"><h2>Settings</h2>
      <div class="wl-form"><label>Start and end times <select id="set-step">${STEPS.map(([v, t]) => `<option value="${v}" ${v === timeStep() ? "selected" : ""}>${t}</option>`).join("")}</select>
      <small class="muted">Which minutes the time pickers offer on the Log time tab.</small></label></div>
      <p class="wl-msg" id="set-msg" role="status"></p></section>`;
  bindGigs();
  $("set-step").addEventListener("change", async (ev) => {
    state.data.settings = { ...(state.data.settings || {}), timeStep: +ev.target.value };
    try {
      await save();
      flash("set-msg", "Saved.");
    } catch (err) {
      flash("set-msg", `Couldn't save: ${err.message || err}`, true);
    }
  });
}

function bindGigs() {
  const el = $("gigs");
  el.querySelectorAll("[data-gigform]").forEach((f) =>
    f.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const fd = new FormData(f);
      const fields = {
        name: String(fd.get("name")).trim(),
        employee: String(fd.get("employee")).trim(),
        cadence: fd.get("cadence"),
        start: fd.get("start") || "",
        defaultTask: String(fd.get("defaultTask")).trim(),
        fileName: String(fd.get("fileName")).trim() || "Timesheet {from} to {to}",
      };
      const id = f.dataset.gigform;
      if (id) Object.assign(gigById(id), fields, { active: fd.get("active") === "on" });
      else state.data.gigs.push({ id: uid(), active: true, ...fields });
      await save();
      renderGigs();
    }),
  );
  el.querySelectorAll("[data-rmgig]").forEach((b) =>
    b.addEventListener("click", async () => {
      const g = gigById(b.dataset.rmgig);
      const n = entriesOf(g.id).length + sheetsOf(g.id).length;
      if (n) {
        b.closest("form").querySelector(".wl-msg").textContent = `It still has ${entriesOf(g.id).length} entries and ${sheetsOf(g.id).length} timesheets. Untick Active to hide it instead.`;
        return;
      }
      if (b.dataset.armed !== "1") {
        b.dataset.armed = "1";
        b.textContent = "Really delete?";
        return;
      }
      for (const t of templatesOf(g.id)) await dropFile("t", t.id);
      state.data.templates = state.data.templates.filter((t) => t.gig !== g.id);
      state.data.gigs = state.data.gigs.filter((x) => x !== g);
      await save();
      renderGigs();
    }),
  );
  el.querySelectorAll("[data-uptpl]").forEach((inp) =>
    inp.addEventListener("change", async () => {
      const g = gigById(inp.dataset.uptpl);
      const file = inp.files[0];
      if (!file) return;
      const msg = `tpl-msg-${g.id}`;
      if (file.size > MAX_FILE) return flash(msg, "That file is too big to keep in Firestore (over 700 KB).", true);
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const info = await readTemplate(bytes);
        const t = { id: uid(), gig: g.id, name: file.name, size: file.size, at: Date.now(), tasks: info.tasks, map: {} };
        await putFile("t", t.id, bytes, file.name);
        state.data.templates.push(t);
        if (!g.template) g.template = t.id;
        if (!g.defaultTask) g.defaultTask = info.tasks.find((x) => /project.*\w{3,}/i.test(x) && !/^project\s*-?\s*$/i.test(x)) || info.tasks[0] || "";
        await save();
        renderGigs();
        flash(msg, `Saved ${file.name} with ${info.tasks.length} task rows.`);
      } catch (err) {
        flash(msg, `Couldn't read that file: ${err.message || err}`, true);
      }
    }),
  );
  el.querySelectorAll("[data-deftpl]").forEach((b) =>
    b.addEventListener("click", async () => {
      const t = state.data.templates.find((x) => x.id === b.dataset.deftpl);
      gigById(t.gig).template = t.id;
      await save();
      renderGigs();
    }),
  );
  el.querySelectorAll("[data-dltpl]").forEach((b) =>
    b.addEventListener("click", async () => {
      const f = await getFile("t", b.dataset.dltpl);
      download(f.bytes, f.name);
    }),
  );
  el.querySelectorAll("[data-rmtpl]").forEach((b) =>
    b.addEventListener("click", async () => {
      if (b.dataset.armed !== "1") {
        b.dataset.armed = "1";
        b.textContent = "Really delete?";
        return;
      }
      const t = state.data.templates.find((x) => x.id === b.dataset.rmtpl);
      state.data.templates = state.data.templates.filter((x) => x !== t);
      const g = gigById(t.gig);
      if (g.template === t.id) g.template = templatesOf(g.id)[0]?.id || "";
      await save();
      await dropFile("t", t.id);
      renderGigs();
    }),
  );
  const mapOf = (form) => {
    const out = {};
    for (const [k] of MAP_FIELDS) {
      let v = String(new FormData(form).get(k) ?? "").trim().toUpperCase();
      if (v === "" || v === String(DEFAULT_MAP[k])) continue;
      out[k] = typeof DEFAULT_MAP[k] === "number" ? +v : v;
    }
    return out;
  };
  el.querySelectorAll("[data-mapform]").forEach((f) =>
    f.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const t = state.data.templates.find((x) => x.id === f.dataset.mapform);
      t.map = mapOf(f);
      try {
        const { bytes } = await getFile("t", t.id);
        t.tasks = (await readTemplate(bytes, t.map)).tasks;
      } catch (err) {
        f.querySelector(".wl-msg").textContent = err.message || String(err);
        return;
      }
      await save();
      renderGigs();
    }),
  );
  el.querySelectorAll("[data-resetmap]").forEach((b) =>
    b.addEventListener("click", async () => {
      const t = state.data.templates.find((x) => x.id === b.dataset.resetmap);
      t.map = {};
      const { bytes } = await getFile("t", t.id);
      t.tasks = (await readTemplate(bytes)).tasks;
      await save();
      renderGigs();
    }),
  );
}

// ---------- Import (backfill) view ----------

function renderImport() {
  const el = $("import");
  if (!gigs().length) {
    el.innerHTML = `<section class="panel"><p class="muted">Add a gig first, then import its past timesheets here.</p></section>`;
    return;
  }
  const gigId = state.importGig && gigById(state.importGig) ? state.importGig : gigs()[0].id;
  state.importGig = gigId;
  const rows = state.importRows
    .map((r, i) => {
      if (r.error) return `<tr class="wl-bad"><td>${esc(r.name)}</td><td colspan="4">${esc(r.error)}</td></tr>`;
      const status = r.dupSheet ? "Already imported, skipped" : r.overlap ? `Overlaps ${esc(r.overlap)}, skipped` : r.newEntries < r.data.entries.length ? `${r.data.entries.length - r.newEntries} days already logged` : "Ready";
      return `<tr class="${r.dupSheet || r.overlap ? "wl-skip" : ""}">
        <td>${esc(r.name)}</td>
        <td>${range(r.data.from, r.data.to)}${r.data.how !== "header" ? `<small>dates from the ${esc(r.data.how)}</small>` : ""}</td>
        <td class="num">${hrs(r.data.total)}<small>${new Set(r.data.entries.map((e) => e.date)).size} days</small></td>
        <td>${status}${r.data.notes.map((n) => `<small>${esc(n)}</small>`).join("")}</td>
        <td><button class="btn btn-sm" type="button" data-rmrow="${i}">Remove</button></td></tr>`;
    })
    .join("");
  const ready = state.importRows.filter((r) => r.data && !r.dupSheet && !r.overlap);
  el.innerHTML = `<section class="panel">
    <h2>Import past timesheets</h2>
    <p>Pick filled-in timesheets (.xlsx). Each one becomes a timesheet record, its days become logged time, and the file is kept so you can download it again. Nothing goes into the website's repository.</p>
    <div class="wl-inline">
      ${gigs().length > 1 ? `<label>Gig <select id="imp-gig">${gigs().map((g) => `<option value="${g.id}" ${g.id === gigId ? "selected" : ""}>${esc(g.name)}</option>`).join("")}</select></label>` : ""}
      <label class="wl-upload btn">Choose files<input type="file" id="imp-files" multiple accept=".xlsx" hidden></label>
      ${state.importRows.length ? `<button class="btn" type="button" id="imp-clear">Clear</button>` : ""}
    </div>
    <p class="muted">Cells are read with the gig's default template cell map${templateFor(gigById(gigId)) ? "" : " (the standard layout, since this gig has no template yet)"}.</p>
    ${state.importRows.length ? `<div class="wl-scroll"><table class="wl-table"><thead><tr><th>File</th><th>Period</th><th class="num">Hours</th><th>Status</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : ""}
    ${ready.length ? `<div class="btn-row"><button class="btn btn-primary" type="button" id="imp-go">Import ${ready.length} ${ready.length === 1 ? "timesheet" : "timesheets"}</button></div>` : ""}
    <p class="wl-msg" id="imp-msg" role="status"></p>
  </section>`;
  $("imp-gig")?.addEventListener("change", (ev) => {
    state.importGig = ev.target.value;
    state.importRows = [];
    renderImport();
  });
  $("imp-clear")?.addEventListener("click", () => {
    state.importRows = [];
    renderImport();
  });
  $("imp-files").addEventListener("change", async (ev) => {
    const tpl = templateFor(gigById(gigId));
    for (const file of ev.target.files) {
      if (state.importRows.some((r) => r.name === file.name)) continue;
      try {
        if (file.size > MAX_FILE) throw new Error("Too big to keep (over 700 KB).");
        const bytes = new Uint8Array(await file.arrayBuffer());
        const data = await readTimesheet(bytes, tpl?.map, file.name);
        state.importRows.push({ name: file.name, bytes, data });
      } catch (err) {
        state.importRows.push({ name: file.name, error: `Couldn't read it: ${err.message || err}` });
      }
    }
    markImport(gigId);
    renderImport();
  });
  el.querySelectorAll("[data-rmrow]").forEach((b) =>
    b.addEventListener("click", () => {
      state.importRows.splice(+b.dataset.rmrow, 1);
      markImport(gigId);
      renderImport();
    }),
  );
  $("imp-go")?.addEventListener("click", async (ev) => {
    ev.target.disabled = true;
    const gig = gigById(gigId);
    let sheets = 0;
    let added = 0;
    try {
      for (const r of state.importRows.filter((x) => x.data && !x.dupSheet && !x.overlap)) {
        const id = uid();
        const name = r.name.replace(/\.xlsx$/i, "") + ".xlsx";
        await putFile("f", id, r.bytes, name);
        state.data.sheets.push({ id, gig: gigId, from: r.data.from, to: r.data.to, hours: r.data.total, days: new Set(r.data.entries.map((e) => e.date)).size, file: name, source: "imported", at: Date.now(), signed: r.data.signed || "" });
        for (const e of r.data.entries) {
          if (state.data.entries.some((x) => x.gig === gigId && x.date === e.date && x.task === e.task)) continue;
          state.data.entries.push({ id: uid(), at: Date.now(), gig: gigId, date: e.date, hours: e.hours, task: e.task, note: "", src: "import" });
          added++;
        }
        if (!gig.employee && r.data.employee) gig.employee = r.data.employee;
        sheets++;
      }
      await save();
    } catch (err) {
      ev.target.disabled = false;
      return flash("imp-msg", `Stopped: ${err.message || err}`, true);
    }
    state.importRows = [];
    renderImport();
    flash("imp-msg", `Imported ${sheets} ${sheets === 1 ? "timesheet" : "timesheets"} and ${added} days of logged time.`);
  });
}

function markImport(gigId) {
  const taken = sheetsOf(gigId);
  const batch = [];
  for (const r of state.importRows) {
    if (!r.data) continue;
    const { from, to } = r.data;
    r.dupSheet = taken.some((s) => s.from === from && s.to === to) || batch.some((s) => s.from === from && s.to === to);
    const hit = !r.dupSheet && [...taken, ...batch].find((s) => s.from <= to && s.to >= from);
    r.overlap = hit ? `${shortMD(hit.from)} to ${shortMD(hit.to)}` : "";
    r.newEntries = r.data.entries.filter((e) => !state.data.entries.some((x) => x.gig === gigId && x.date === e.date && x.task === e.task)).length;
    if (!r.dupSheet && !r.overlap) batch.push({ from, to });
  }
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
  let v = location.hash.slice(1);
  if (!VIEWS.includes(v)) v = gigs().length ? "log" : "gigs";
  ({ log: renderLog, sheets: renderSheets, stats: renderStats, gigs: renderGigs, import: renderImport })[v]();
  show(v);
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
    await load();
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
    state.editing = null;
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

boot();
