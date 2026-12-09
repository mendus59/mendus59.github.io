// Dashboard: the admin's landing page, meant to be the browser's new-tab page. A search bar (engine configurable)
// and widgets you can place anywhere on a 12-column grid: drag a widget's title bar to move it, its corner to resize it.
// Layout and widget settings live in the owner-only Firestore doc private/dashboard:
//   { search: { engine, custom? }, widgets: [{ id, type, x, y, w, h, ...settings }] }
// x and w count grid columns (0-11, 1-12); y and h count rows of ROW px. Older layouts with size "s" | "w" are
// placed automatically the first time.
// Private tool links stay in private/tools ({ list: [{ name, url, group?, note? }] }) and show in the Tools widget.
// The search choice is also cached in this browser so the search bar works before sign-in finishes.

import * as owner from "./owner.js";

const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const httpsOnly = (u) => (/^https:\/\/[^\s/]+/i.test(u ?? "") ? u : null);
const hostOf = (u) => {
  try {
    return new URL(u).host;
  } catch {
    return "";
  }
};
const uid = () => Math.random().toString(36).slice(2, 10);

export const ENGINES = {
  google: { name: "Google", url: "https://www.google.com/search?q=%s" },
  duckduckgo: { name: "DuckDuckGo", url: "https://duckduckgo.com/?q=%s" },
  bing: { name: "Bing", url: "https://www.bing.com/search?q=%s" },
  brave: { name: "Brave", url: "https://search.brave.com/search?q=%s" },
  kagi: { name: "Kagi", url: "https://kagi.com/search?q=%s" },
  perplexity: { name: "Perplexity", url: "https://www.perplexity.ai/search?q=%s" },
  custom: { name: "Custom", url: "" },
};

const TYPES = {
  weather: { name: "Weather", size: "s", dims: [5, 10], make: () => ({ place: "", lat: null, lon: null, units: "fahrenheit" }) },
  bookmarks: { name: "Bookmarks", size: "w", dims: [8, 5], make: () => ({ title: "Bookmarks", links: [] }) },
  notes: { name: "Notes", size: "s", dims: [4, 7], make: () => ({ title: "Notes", text: "" }) },
  tools: { name: "Private tools", size: "w", dims: [8, 6], make: () => ({}) },
  brief: { name: "Daily brief", size: "w", dims: [6, 14], make: () => ({}) },
};

// ---------- grid layout ----------

export const COLS = 12;
export const ROW = 40; // px per row unit
const GAP = 16;
const MIN_W = 2,
  MIN_H = 3;
const overlaps = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const clampBox = (b) => {
  b.w = Math.max(MIN_W, Math.min(COLS, Math.round(+b.w) || 4));
  b.h = Math.max(MIN_H, Math.round(+b.h) || 6);
  b.x = Math.max(0, Math.min(COLS - b.w, Math.round(+b.x) || 0));
  b.y = Math.max(0, Math.round(+b.y) || 0);
  return b;
};
// First free spot, scanning rows top to bottom.
function firstFit(placed, w, h) {
  for (let y = 0; ; y++) for (let x = 0; x + w <= COLS; x++) if (!placed.some((p) => overlaps(p, { x, y, w, h }))) return { x, y };
}
// Widgets saved before free layout (size "s" | "w") get a place in their old order.
export function migrate(widgets) {
  const placed = [];
  for (const w of widgets) {
    if (Number.isFinite(w.x) && Number.isFinite(w.y) && Number.isFinite(w.w) && Number.isFinite(w.h)) {
      placed.push(clampBox(w));
      continue;
    }
    const [dw, dh] = TYPES[w.type]?.dims ?? [4, 6];
    const width = w.size === "w" ? Math.max(dw, 8) : w.size === "s" ? Math.min(dw, 5) : dw;
    Object.assign(w, firstFit(placed, width, dh), { w: width, h: dh });
    delete w.size;
    placed.push(w);
  }
  return widgets;
}
// Keep `fixed` where it is and push anything overlapping down. Gaps are allowed, so widgets stay where you put them;
// compact() floats everything up (the Tidy up button).
export function settle(widgets, fixed) {
  const order = [...widgets].sort((a, b) => (a === fixed ? -1 : b === fixed ? 1 : a.y - b.y || a.x - b.x));
  const placed = [];
  for (const w of order) {
    if (w !== fixed) {
      while (placed.some((p) => overlaps(p, w))) w.y = Math.max(...placed.filter((p) => overlaps(p, w)).map((p) => p.y + p.h));
    }
    placed.push(w);
  }
  return widgets;
}
export function compact(widgets) {
  for (const w of [...widgets].sort((a, b) => a.y - b.y || a.x - b.x))
    while (w.y > 0 && !widgets.some((o) => o !== w && overlaps(o, { ...w, y: w.y - 1 }))) w.y--;
  return widgets;
}

const DEFAULT = () => ({
  search: { engine: "google" },
  widgets: [
    { id: uid(), type: "weather", size: "s", ...TYPES.weather.make() },
    { id: uid(), type: "notes", size: "s", ...TYPES.notes.make() },
    { id: uid(), type: "bookmarks", size: "w", ...TYPES.bookmarks.make() },
    { id: uid(), type: "tools", size: "w" },
    { id: uid(), type: "brief", size: "w" },
  ],
  added: ["brief"],
});

const SEARCH_KEY = "dash.search";
const state = { dash: null, tools: [], editing: false, loaded: false, saveTimer: null, timers: [] };

// ---------- search (works before sign-in, from the cached choice) ----------

function cachedSearch() {
  try {
    return JSON.parse(localStorage.getItem(SEARCH_KEY)) || { engine: "google" };
  } catch {
    return { engine: "google" };
  }
}

function searchUrl(q, s = state.dash?.search ?? cachedSearch()) {
  const t = q.trim();
  // Something that looks like an address goes straight there.
  if (/^https?:\/\/\S+$/i.test(t)) return t;
  if (/^[\w-]+(\.[\w-]+)+(:\d+)?(\/\S*)?$/.test(t) && !/\s/.test(t)) return `https://${t}`;
  const tpl = s.engine === "custom" && /%s/.test(s.custom ?? "") && httpsOnly(s.custom) ? s.custom : (ENGINES[s.engine] ?? ENGINES.google).url;
  return tpl.replace("%s", encodeURIComponent(t));
}

function renderSearchLabel() {
  const s = state.dash?.search ?? cachedSearch();
  const name = s.engine === "custom" ? hostOf(s.custom) || "custom search" : (ENGINES[s.engine] ?? ENGINES.google).name;
  $("dash-q").placeholder = `Search ${name} or type an address`;
}

export function wireSearch() {
  renderSearchLabel();
  $("dash-search").addEventListener("submit", (e) => {
    e.preventDefault();
    const q = $("dash-q").value;
    if (q.trim()) location.href = searchUrl(q);
  });
  $("dash-engine").addEventListener("change", () => {
    const engine = $("dash-engine").value;
    $("dash-custom-row").hidden = engine !== "custom";
    if (engine !== "custom") setSearch({ engine });
  });
  $("dash-custom").addEventListener("change", () => {
    const custom = $("dash-custom").value.trim();
    if (!httpsOnly(custom) || !custom.includes("%s")) {
      $("dash-error").textContent = "A custom search address must start with https:// and contain %s where the words go.";
      return;
    }
    $("dash-error").textContent = "";
    setSearch({ engine: "custom", custom });
  });
  $("dash-customize").addEventListener("click", () => {
    state.editing = !state.editing;
    render();
  });
  $("dash-tidy").addEventListener("click", () => {
    compact(state.dash.widgets);
    save();
    render();
  });
  $("dash-add").addEventListener("change", () => {
    const type = $("dash-add").value;
    $("dash-add").value = "";
    if (!TYPES[type]) return;
    const [w, h] = TYPES[type].dims;
    const nw = { id: uid(), type, x: 0, y: 0, w, h, ...TYPES[type].make() };
    state.dash.widgets.unshift(nw);
    settle(state.dash.widgets, nw);
    save();
    render();
  });
  $("dash-engine").replaceChildren(...Object.entries(ENGINES).map(([k, v]) => new Option(v.name, k)));
  $("dash-add").replaceChildren(new Option("Add a widget…", ""), ...Object.entries(TYPES).map(([k, v]) => new Option(v.name, k)));
}

function setSearch(s) {
  state.dash.search = s;
  try {
    localStorage.setItem(SEARCH_KEY, JSON.stringify(s));
  } catch {}
  renderSearchLabel();
  save();
}

// ---------- load / save ----------

export async function loadDashboard() {
  if (state.loaded) return render();
  $("dash-status").textContent = "Loading…";
  try {
    const [dash, tools] = await Promise.all([owner.readDoc("private", "dashboard"), owner.readDoc("private", "tools")]);
    state.dash = dash?.widgets ? { search: dash.search ?? { engine: "google" }, widgets: dash.widgets, added: dash.added ?? [] } : DEFAULT();
    const before = JSON.stringify(state.dash.widgets);
    // The clock moved out of the widgets into the nav bar: drop old clock widgets, keeping their 24-hour choice.
    const clocks = state.dash.widgets.filter((w) => w.type === "clock");
    if (clocks.length) {
      if (clocks.some((w) => w.hour24)) {
        try {
          localStorage.setItem("nav.clock24", "1");
        } catch {}
      }
      state.dash.widgets = state.dash.widgets.filter((w) => w.type !== "clock");
    }
    settle(migrate(state.dash.widgets));
    // New widget types are placed on an existing layout once, top left; removing one later keeps it removed.
    for (const type of ["brief"]) {
      if (state.dash.added.includes(type)) continue;
      state.dash.added.push(type);
      if (state.dash.widgets.some((w) => w.type === type)) continue;
      const [w, h] = TYPES[type].dims;
      const nw = { id: uid(), type, x: 0, y: 0, w, h, ...TYPES[type].make() };
      state.dash.widgets.unshift(nw);
      settle(state.dash.widgets, nw);
    }
    if (JSON.stringify(state.dash.widgets) !== before && dash?.widgets) save(0);
    state.tools = Array.isArray(tools?.list) ? tools.list : [];
    state.loaded = true;
    try {
      localStorage.setItem(SEARCH_KEY, JSON.stringify(state.dash.search));
    } catch {}
    $("dash-status").textContent = "";
    render();
  } catch (err) {
    $("dash-status").textContent = err?.message || String(err);
  }
}

export function resetDashboard() {
  Object.assign(brief, { latest: undefined, hist: null, day: null, msg: "" });
  state.loaded = false;
  state.dash = null;
  state.tools = [];
  state.editing = false;
  clearTimers();
  $("dash-grid").replaceChildren();
}

// Saves are debounced so typing in Notes doesn't write on every key.
function save(delay = 600) {
  clearTimeout(state.saveTimer);
  $("dash-status").textContent = "Saving…";
  state.saveTimer = setTimeout(async () => {
    try {
      await owner.writeDoc("private", "dashboard", { search: state.dash.search, widgets: state.dash.widgets, added: state.dash.added ?? [] });
      $("dash-status").textContent = "";
    } catch (err) {
      $("dash-status").textContent = `Couldn't save: ${err?.message || err}`;
    }
  }, delay);
}

async function saveTools() {
  $("dash-status").textContent = "Saving…";
  try {
    await owner.writeDoc("private", "tools", { list: state.tools });
    $("dash-status").textContent = "";
  } catch (err) {
    $("dash-status").textContent = `Couldn't save: ${err?.message || err}`;
  }
}

// ---------- rendering ----------

function clearTimers() {
  state.timers.forEach(clearInterval);
  state.timers = [];
}

function render() {
  if (!state.dash) return;
  clearTimers();
  const s = state.dash.search;
  $("dash-engine").value = ENGINES[s.engine] ? s.engine : "google";
  $("dash-custom").value = s.custom ?? "";
  $("dash-custom-row").hidden = !(state.editing && s.engine === "custom");
  $("dash-settings").hidden = !state.editing;
  $("dash-customize").textContent = state.editing ? "Done" : "Customize";
  $("dash-customize").setAttribute("aria-pressed", String(state.editing));
  $("dashboard").classList.toggle("is-editing", state.editing);
  renderSearchLabel();
  const grid = $("dash-grid");
  // DOM order follows the layout, so the one-column phone view and keyboard order read top-left to bottom-right.
  const order = [...state.dash.widgets].sort((a, b) => a.y - b.y || a.x - b.x);
  grid.replaceChildren(...order.map((w) => widget(w, state.dash.widgets.indexOf(w))));
  placeAll();
  if (!state.dash.widgets.length)
    grid.innerHTML = `<p class="muted">No widgets. Press Customize and add one.</p>`;
}

function widget(w, i) {
  const el = document.createElement("section");
  el.className = `widget widget--${w.type}`;
  el.dataset.id = w.id;
  const head = document.createElement("div");
  head.className = "widget-head";
  head.innerHTML = `<h2>${esc(widgetTitle(w))}</h2>`;
  if (state.editing) {
    head.insertAdjacentHTML(
      "beforeend",
      `<div class="widget-tools">
        <button class="drag-handle" type="button" data-grip="move" title="Drag to move, or use the arrow keys" aria-label="Move ${esc(widgetTitle(w))}: drag, or press the arrow keys">⠿</button>
        <button class="btn btn-sm btn-danger" type="button" data-act="remove" aria-label="Remove ${esc(widgetTitle(w))}">✕</button>
      </div>`,
    );
    head.querySelector("[data-act]").addEventListener("click", () => widgetAction("remove", i));
    el.insertAdjacentHTML(
      "beforeend",
      `<button class="resize-handle" type="button" data-grip="size" title="Drag to resize, or use the arrow keys" aria-label="Resize ${esc(widgetTitle(w))}: drag, or press the arrow keys"></button>`,
    );
  }
  const body = document.createElement("div");
  body.className = "widget-body";
  el.prepend(head, body);
  if (state.editing) wireGrip(el, w);
  (RENDER[w.type] ?? ((_, b) => (b.textContent = "Unknown widget")))(w, body);
  return el;
}

const widgetTitle = (w) => (w.type === "bookmarks" || w.type === "notes" ? w.title || TYPES[w.type].name : TYPES[w.type]?.name ?? w.type);

function widgetAction(act, i) {
  const W = state.dash.widgets;
  if (act === "remove") {
    if (!confirm(`Remove the ${widgetTitle(W[i])} widget?`)) return;
    W.splice(i, 1);
    settle(W);
  }
  save();
  render();
}

// Position every widget element from its box. Set through the style object, which the page's CSP allows.
function placeAll() {
  for (const el of $("dash-grid").querySelectorAll(".widget")) {
    const w = state.dash.widgets.find((x) => x.id === el.dataset.id);
    if (!w) continue;
    el.style.gridColumn = `${w.x + 1} / span ${w.w}`;
    el.style.gridRow = `${w.y + 1} / span ${w.h}`;
  }
}

const isStacked = () => matchMedia("(max-width: 720px)").matches;

// Drag the grip to move, the corner to resize (pointer events, so mouse, pen and touch all work). The layout snaps
// to the grid as you go and other widgets make room. Arrow keys on a grip do the same one cell at a time.
function wireGrip(el, w) {
  for (const grip of el.querySelectorAll("[data-grip]")) {
    const mode = grip.dataset.grip;
    grip.addEventListener("pointerdown", (e) => {
      if (isStacked() || e.button !== 0) return;
      e.preventDefault();
      grip.setPointerCapture(e.pointerId);
      const grid = $("dash-grid").getBoundingClientRect();
      const colW = (grid.width - GAP * (COLS - 1)) / COLS + GAP;
      const rowH = ROW + GAP;
      const start = { x: w.x, y: w.y, w: w.w, h: w.h, px: e.clientX, py: e.clientY };
      el.classList.add("is-dragging");
      const move = (ev) => {
        const dx = Math.round((ev.clientX - start.px) / colW),
          dy = Math.round((ev.clientY - start.py) / rowH);
        const next = mode === "move" ? { ...start, x: start.x + dx, y: start.y + dy } : { ...start, w: start.w + dx, h: start.h + dy };
        if (mode === "size") next.w = Math.min(next.w, COLS - start.x);
        clampBox(next);
        if (next.x === w.x && next.y === w.y && next.w === w.w && next.h === w.h) return;
        Object.assign(w, { x: next.x, y: next.y, w: next.w, h: next.h });
        settle(state.dash.widgets, w);
        placeAll();
      };
      const up = () => {
        grip.removeEventListener("pointermove", move);
        grip.removeEventListener("pointerup", up);
        grip.removeEventListener("pointercancel", up);
        el.classList.remove("is-dragging");
        settle(state.dash.widgets);
        save();
        render();
      };
      grip.addEventListener("pointermove", move);
      grip.addEventListener("pointerup", up);
      grip.addEventListener("pointercancel", up);
    });
    grip.addEventListener("keydown", (e) => {
      const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
      if (!d || isStacked()) return;
      e.preventDefault();
      if (mode === "move") Object.assign(w, clampBox({ ...w, x: w.x + d[0], y: w.y + d[1] }));
      else Object.assign(w, clampBox({ ...w, w: Math.min(COLS - w.x, w.w + d[0]), h: w.h + d[1] }));
      settle(state.dash.widgets, w);
      save();
      render();
      $("dash-grid").querySelector(`.widget[data-id="${CSS.escape(w.id)}"] [data-grip="${mode}"]`)?.focus();
    });
  }
}

// ---------- widgets ----------

const RENDER = {
  weather(w, body) {
    if (state.editing || w.lat == null) {
      body.innerHTML = `
        <form class="stack-form widget-form">
          <label>Place <input name="place" value="${esc(w.place)}" placeholder="City or ZIP code" required></label>
          <label>Units <select name="units">
            <option value="fahrenheit" ${w.units !== "celsius" ? "selected" : ""}>°F</option>
            <option value="celsius" ${w.units === "celsius" ? "selected" : ""}>°C</option></select></label>
          <div class="btn-row"><button class="btn btn-sm btn-primary" type="submit">Set place</button></div>
          <p class="error" role="alert"></p>
        </form>`;
      const f = body.querySelector("form");
      f.addEventListener("submit", async (e) => {
        e.preventDefault();
        const err = f.querySelector(".error");
        err.textContent = "Looking it up…";
        try {
          const hit = await geocode(f.place.value.trim());
          if (!hit) return (err.textContent = "Couldn't find that place. Try a city name.");
          Object.assign(w, { place: hit.label, lat: hit.lat, lon: hit.lon, units: f.units.value });
          save();
          render();
        } catch {
          err.textContent = "Couldn't reach the weather service.";
        }
      });
      f.units.addEventListener("change", () => {
        w.units = f.units.value;
        save();
      });
      if (!state.editing || w.lat == null) return;
      body.insertAdjacentHTML("beforeend", `<p class="muted note">Showing ${esc(w.place)}.</p>`);
      return;
    }
    body.innerHTML = `<p class="muted">Loading weather for ${esc(w.place)}…</p>`;
    forecast(w)
      .then((d) => {
        const unit = w.units === "celsius" ? "C" : "F";
        const alerts = weekAlerts(d, w);
        const days = d.daily.time.slice(0, 7).map(
          (t, k) => `<li class="wx-t${alerts.days[k]?.tier ?? 0}" title="${esc(alerts.days[k]?.title ?? "")}"><span>${esc(new Date(t + "T12:00").toLocaleDateString([], { weekday: "short" }))}</span>
            <span aria-hidden="true">${wxIcon(d.daily.weather_code[k])}</span>
            <span>${Math.round(d.daily.temperature_2m_max[k])}° <span class="muted">${Math.round(d.daily.temperature_2m_min[k])}°</span></span></li>`,
        );
        // Next 24 hours from the current hour. Open-Meteo gives local times (timezone=auto) as "YYYY-MM-DDTHH:MM".
        const H = d.hourly ?? { time: [] };
        const nowHour = String(d.current.time ?? "").slice(0, 13);
        const start = Math.max(0, H.time.findIndex((t) => t.slice(0, 13) >= nowHour));
        const hours = H.time.slice(start, start + 24).map((t, k) => {
          const i = start + k;
          const hr = Number(t.slice(11, 13));
          const label = k === 0 ? "Now" : `${hr % 12 || 12} ${hr < 12 ? "AM" : "PM"}`;
          const rain = H.precipitation_probability?.[i];
          return `<li${hr === 0 && k ? ' class="wx-midnight"' : ""}><span class="muted">${label}</span>
            <span aria-hidden="true">${wxIcon(H.weather_code[i])}</span>
            <span>${Math.round(H.temperature_2m[i])}°</span>
            <span class="wx-rain">${rain >= 20 ? `${rain}%` : ""}</span></li>`;
        });
        body.innerHTML = `
          <div class="wx-now">
            <span class="wx-icon" aria-hidden="true">${wxIcon(d.current.weather_code)}</span>
            <span class="wx-temp">${Math.round(d.current.temperature_2m)}°${unit}</span>
            <span class="muted">${esc(wxText(d.current.weather_code))}<br>${esc(w.place)}</span>
          </div>
          ${hours.length ? `<ul class="wx-hours" aria-label="Hour by hour, next 24 hours">${hours.join("")}</ul>` : ""}
          <ul class="wx-days" aria-label="Next 7 days, colored by weather alert level">${days.join("")}</ul>
          ${alerts.html}`;
      })
      .catch(() => (body.innerHTML = `<p class="muted">Weather isn't available right now.</p>`));
  },

  bookmarks(w, body) {
    w.links ??= [];
    if (state.editing) {
      body.innerHTML = `
        <label class="stack-form"><span>Title</span><input name="title" value="${esc(w.title)}"></label>
        <ul class="bm-edit"></ul>
        <form class="bm-add">
          <input name="label" placeholder="Label" aria-label="Bookmark label">
          <input name="url" placeholder="https://…" aria-label="Bookmark address">
          <button class="btn btn-sm" type="submit">Add</button>
        </form>
        <p class="error" role="alert"></p>`;
      body.querySelector('[name="title"]').addEventListener("change", (e) => {
        w.title = e.target.value.trim();
        save();
        render();
      });
      body.querySelector(".bm-edit").replaceChildren(
        ...w.links.map((l, k) => {
          const li = document.createElement("li");
          li.innerHTML = `<span>${esc(l.label)} <span class="muted">${esc(hostOf(l.url))}</span></span>
            <button class="btn btn-sm" type="button" data-act="up" aria-label="Move ${esc(l.label)} up" ${k === 0 ? "disabled" : ""}>↑</button>
            <button class="btn btn-sm btn-danger" type="button" data-act="remove" aria-label="Remove ${esc(l.label)}">✕</button>`;
          li.querySelector('[data-act="up"]').addEventListener("click", () => {
            [w.links[k - 1], w.links[k]] = [w.links[k], w.links[k - 1]];
            save();
            render();
          });
          li.querySelector('[data-act="remove"]').addEventListener("click", () => {
            w.links.splice(k, 1);
            save();
            render();
          });
          return li;
        }),
      );
      const f = body.querySelector(".bm-add");
      f.addEventListener("submit", (e) => {
        e.preventDefault();
        let url = f.url.value.trim();
        if (url && !/^https?:\/\//i.test(url)) url = `https://${url}`;
        if (!/^https?:\/\/[^\s/]+/i.test(url)) return (body.querySelector(".error").textContent = "Enter an address like https://example.com.");
        w.links.push({ label: f.label.value.trim() || hostOf(url), url });
        save();
        render();
      });
      return;
    }
    if (!w.links.length) {
      body.innerHTML = `<p class="muted">No bookmarks yet. Press Customize to add some.</p>`;
      return;
    }
    body.innerHTML = `<ul class="bm-list">${w.links
      .map(
        (l) => `<li><a href="${esc(/^https?:\/\//i.test(l.url) ? l.url : "#")}">
          <img src="https://icons.duckduckgo.com/ip3/${esc(hostOf(l.url))}.ico" alt="" width="20" height="20" loading="lazy">
          <span>${esc(l.label)}</span></a></li>`,
      )
      .join("")}</ul>`;
    body.querySelectorAll("img").forEach((img) => img.addEventListener("error", () => (img.style.visibility = "hidden")));
  },

  notes(w, body) {
    body.innerHTML = state.editing
      ? `<label class="stack-form"><span>Title</span><input name="title" value="${esc(w.title)}"></label>`
      : "";
    body.insertAdjacentHTML("beforeend", `<textarea class="notes-text" aria-label="${esc(w.title || "Notes")}" spellcheck="true" placeholder="Jot something down…"></textarea>`);
    const ta = body.querySelector("textarea");
    ta.value = w.text ?? "";
    ta.addEventListener("input", () => {
      w.text = ta.value;
      save(1200);
    });
    body.querySelector('[name="title"]')?.addEventListener("change", (e) => {
      w.title = e.target.value.trim();
      save();
      render();
    });
  },

  brief(w, body) {
    renderBrief(body);
  },

  tools(w, body) {
    const T = state.tools;
    const groups = new Map();
    T.forEach((t, k) => {
      const g = (t.group ?? "").trim() || "Other";
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push([t, k]);
    });
    body.innerHTML = T.length ? "" : `<p class="muted">No private tools yet.${state.editing ? "" : " Press Customize to add one."}</p>`;
    for (const [g, items] of groups) {
      const sec = document.createElement("div");
      sec.className = "tools-group";
      sec.innerHTML = groups.size > 1 || g !== "Other" ? `<h3>${esc(g)}</h3>` : "";
      const ul = document.createElement("ul");
      ul.className = "tools-list";
      for (const [t, k] of items) {
        const li = document.createElement("li");
        li.innerHTML = `<a href="${esc(httpsOnly(t.url) ?? "#")}"><strong>${esc(t.name)}</strong>
          <span class="muted">${esc(t.note || hostOf(t.url))}</span></a>`;
        if (state.editing) {
          li.insertAdjacentHTML(
            "beforeend",
            `<span class="btn-row">
              <button class="btn btn-sm" type="button" data-act="edit">Edit</button>
              <button class="btn btn-sm" type="button" data-act="up" aria-label="Move ${esc(t.name)} up" ${k === 0 ? "disabled" : ""}>↑</button>
              <button class="btn btn-sm btn-danger" type="button" data-act="remove" aria-label="Remove ${esc(t.name)}">✕</button></span>`,
          );
          li.querySelector('[data-act="edit"]').addEventListener("click", () => toolForm(body, k));
          li.querySelector('[data-act="up"]').addEventListener("click", () => {
            [T[k - 1], T[k]] = [T[k], T[k - 1]];
            saveTools();
            render();
          });
          li.querySelector('[data-act="remove"]').addEventListener("click", () => {
            if (!confirm(`Remove "${t.name}" from your private tools?`)) return;
            T.splice(k, 1);
            saveTools();
            render();
          });
        }
        ul.append(li);
      }
      sec.append(ul);
      body.append(sec);
    }
    if (state.editing) {
      const b = document.createElement("button");
      b.className = "btn btn-sm";
      b.type = "button";
      b.textContent = "Add tool";
      b.addEventListener("click", () => toolForm(body, -1));
      body.append(b);
    }
  },
};

function toolForm(body, k) {
  body.querySelector(".tool-form")?.remove();
  const t = k === -1 ? { group: "Personal finance" } : state.tools[k];
  const groups = [...new Set(state.tools.map((x) => x.group).filter(Boolean))];
  const f = document.createElement("form");
  f.className = "stack-form widget-form tool-form";
  f.noValidate = true;
  f.innerHTML = `
    <label>Name <input name="name" required placeholder="Contract Income Target" value="${esc(t.name ?? "")}"></label>
    <label>Address <input name="url" type="url" required placeholder="https://…" value="${esc(t.url ?? "")}"></label>
    <label>Group <input name="group" list="dash-tool-groups" value="${esc(t.group ?? "")}"></label>
    <datalist id="dash-tool-groups">${groups.map((g) => `<option value="${esc(g)}">`).join("")}</datalist>
    <label>Note <input name="note" value="${esc(t.note ?? "")}"></label>
    <p class="error" role="alert"></p>
    <div class="btn-row"><button class="btn btn-sm btn-primary" type="submit">Save</button>
      <button class="btn btn-sm" type="button" data-act="cancel">Cancel</button></div>`;
  f.querySelector('[data-act="cancel"]').addEventListener("click", () => f.remove());
  f.addEventListener("submit", (e) => {
    e.preventDefault();
    const next = { name: f.name.value.trim(), url: f.url.value.trim() };
    if (f.group.value.trim()) next.group = f.group.value.trim();
    if (f.note.value.trim()) next.note = f.note.value.trim();
    if (!next.name) return (f.querySelector(".error").textContent = "Give the tool a name.");
    if (!httpsOnly(next.url)) return (f.querySelector(".error").textContent = "Use a full https:// address.");
    if (k === -1) state.tools.push(next);
    else state.tools[k] = next;
    saveTools();
    render();
  });
  body.append(f);
  f.name.focus();
}

// ---------- daily brief (written by .github/workflows/brief-sync.yml → scripts/brief/sync.mjs) ----------

const REPO = "mendus59/mendus59.github.io";
const BRIEF_WORKFLOW = "brief-sync.yml";
const brief = { latest: undefined, hist: null, day: null, running: false, msg: "" };

async function readBriefDoc(id) {
  const d = await owner.readDoc("private", id);
  try {
    return d?.json ? JSON.parse(d.json) : null;
  } catch {
    return null;
  }
}

const briefDate = (ymd) =>
  new Date(`${ymd}T12:00:00`).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric", year: "numeric" });

async function renderBrief(body) {
  if (brief.latest === undefined) {
    body.innerHTML = `<p class="muted">Loading the brief…</p>`;
    try {
      brief.latest = await readBriefDoc("brief_latest");
    } catch (err) {
      body.innerHTML = `<p class="error">${esc(err?.message || err)}</p>`;
      return;
    }
    if (briefIsStale()) return runBrief(body, "Today's brief hadn't been built yet, so it's being built now. This takes about a minute…");
  }
  const days = brief.hist ? Object.keys(brief.hist.days).sort() : [];
  const day = brief.day ?? brief.latest?.date ?? null;
  const b = day && day === brief.latest?.date ? brief.latest : brief.hist?.days?.[day] ?? brief.latest;
  const items = (list) =>
    list
      .map(
        (i) => `<li class="brief-item brief-item--${esc(i.color)}">
          <p><span aria-hidden="true">${esc(i.emoji || "")}</span> <a href="${esc(httpsOnly(i.url) ?? "#")}" target="_blank" rel="noopener"><strong>${esc(i.headline)}</strong></a>
            <span class="brief-meta">${esc(i.impact)}/10 · ${esc(i.category)}</span></p>
          <p class="brief-why">${esc(i.why)}</p>
          <p class="muted brief-src">${esc(i.source)}</p></li>`,
      )
      .join("");
  const failed = Object.entries(b?.sources ?? {}).filter(([, v]) => v === "failed").map(([k]) => k);
  const canBack = b && (brief.hist ? days.indexOf(b.date) > 0 || (days.length && !days.includes(b.date)) : true);
  const canFwd = b && brief.latest && b.date < brief.latest.date;
  body.innerHTML = `
    <div class="brief-bar">
      <button class="btn btn-sm" type="button" data-act="prev" aria-label="Earlier brief" ${canBack ? "" : "disabled"}>‹</button>
      <strong class="brief-day">${b ? `Daily Brief — ${esc(briefDate(b.date))}` : "No brief yet"}</strong>
      <button class="btn btn-sm" type="button" data-act="next" aria-label="Later brief" ${canFwd ? "" : "disabled"}>›</button>
      <button class="btn btn-sm" type="button" data-act="run" ${brief.running ? "disabled" : ""}>${brief.running ? "Running…" : "Run now"}</button>
    </div>
    ${brief.msg ? `<p class="muted brief-msg" role="status">${esc(brief.msg)}</p>` : ""}
    ${
      !b
        ? `<p class="muted">The brief is built every morning by the Daily brief workflow. Press Run now to build yesterday's.</p>`
        : `${b.items.length ? `<ol class="brief-list">${items(b.items)}</ol>` : `<p>Nothing relevant was reported that day.</p>`}
           <p class="brief-bottom"><strong>Bottom line:</strong> ${esc(b.bottomLine)}</p>
           ${b.more?.length ? `<details class="brief-more"><summary>${b.more.length} more, lower impact</summary><ol class="brief-list">${items(b.more)}</ol></details>` : ""}
           <p class="muted brief-src">Built ${esc(new Date(b.syncedAt).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }))}${failed.length ? ` · couldn't reach ${esc(failed.join(", "))}` : ""}</p>`
    }`;
  body.querySelector('[data-act="prev"]').addEventListener("click", () => moveBrief(body, b, -1));
  body.querySelector('[data-act="next"]').addEventListener("click", () => moveBrief(body, b, 1));
  body.querySelector('[data-act="run"]').addEventListener("click", () => runBrief(body));
}

async function moveBrief(body, b, dir) {
  try {
    brief.hist ??= (await readBriefDoc("brief_hist")) ?? { days: {} };
  } catch (err) {
    brief.msg = err?.message || String(err);
    return renderBrief(body);
  }
  const days = Object.keys(brief.hist.days).sort();
  const at = days.indexOf(b.date);
  const next = at === -1 ? (dir < 0 ? days.filter((d) => d < b.date).pop() : days.find((d) => d > b.date)) : days[at + dir];
  if (next) brief.day = next;
  brief.msg = next ? "" : "No other briefs saved.";
  renderBrief(body);
}

// GitHub runs scheduled workflows hours late or skips them on busy days, so when the dashboard opens after 8 AM Pacific
// and the newest brief isn't yesterday's, it starts the workflow itself (at most once every 20 minutes per browser).
const pacificYmd = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
function briefIsStale() {
  const now = new Date();
  const hour = +new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", hour: "numeric", hourCycle: "h23" }).format(now);
  if (hour < 8 || brief.running) return false;
  const yesterday = pacificYmd(new Date(now.getTime() - 24 * 3600e3));
  if (brief.latest?.date && brief.latest.date >= yesterday) return false;
  const key = "brief-autorun";
  if (now.getTime() - (+localStorage.getItem(key) || 0) < 20 * 60e3) return false;
  localStorage.setItem(key, String(now.getTime()));
  return true;
}

async function runBrief(body, startMsg) {
  brief.running = true;
  brief.msg = startMsg || "Starting the Daily brief workflow…";
  renderBrief(body);
  try {
    const token = (await owner.readDoc("private", "github"))?.token;
    if (!token) throw new Error("No GitHub token saved yet. Connect GitHub on the Projects tab first.");
    const before = brief.latest?.syncedAt;
    const res = await fetch(`https://api.github.com/repos/${REPO}/actions/workflows/${BRIEF_WORKFLOW}/dispatches`, {
      method: "POST",
      headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28", "Content-Type": "application/json" },
      body: JSON.stringify({ ref: "main" }),
    });
    if (res.status === 403 || res.status === 404) throw new Error("Your GitHub token can't start workflows. Give it Actions: Read and write for this repository.");
    if (!res.ok) throw new Error(`GitHub said ${res.status}.`);
    brief.msg = startMsg || "Running. This takes about a minute…";
    renderBrief(body);
    for (let k = 0; k < 24; k++) {
      await new Promise((r) => setTimeout(r, 10000));
      const latest = await readBriefDoc("brief_latest");
      if (latest && latest.syncedAt !== before) {
        Object.assign(brief, { latest, hist: null, day: null, msg: "" });
        return;
      }
    }
    brief.msg = "Still running. Check the Daily brief run under the repo's Actions tab.";
  } catch (err) {
    brief.msg = err?.message || String(err);
  } finally {
    brief.running = false;
    const live = document.querySelector(".widget--brief .widget-body");
    if (live) renderBrief(live);
  }
}

// ---------- weather (Open-Meteo: free, no key) ----------

async function geocode(q) {
  const zip = /^\d{5}$/.test(q);
  const res = await fetch(
    `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(q)}&count=1&language=en&format=json${zip ? "&countryCode=US" : ""}`,
  );
  const r = (await res.json()).results?.[0];
  if (!r) return null;
  return { label: [r.name, r.admin1].filter(Boolean).join(", "), lat: r.latitude, lon: r.longitude };
}

const wxCache = new Map();
async function forecast(w) {
  const key = `${w.lat},${w.lon},${w.units}`;
  const hit = wxCache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60e3) return hit.data;
  // Temperatures come in the widget's unit; rain (mm), snow (cm) and gusts (km/h) stay metric for the alert rules.
  const res = await fetch(
    `https://api.open-meteo.com/v1/forecast?latitude=${w.lat}&longitude=${w.lon}&current=temperature_2m,weather_code` +
      `&hourly=temperature_2m,weather_code,precipitation_probability` +
      `&daily=weather_code,temperature_2m_max,temperature_2m_min,apparent_temperature_max,apparent_temperature_min,precipitation_sum,snowfall_sum,wind_gusts_10m_max` +
      `&temperature_unit=${w.units === "celsius" ? "celsius" : "fahrenheit"}&timezone=auto&forecast_days=7`,
  );
  if (!res.ok) throw new Error("weather");
  const data = await res.json();
  // Extras for the 7-day alert summary. Each is optional: if one fails, the summary uses what it has.
  const [nws, clim] = await Promise.all([nwsAlerts(w).catch(() => null), climatology(w).catch(() => null)]);
  data.nws = nws;
  data.clim = clim;
  wxCache.set(key, { at: Date.now(), data });
  return data;
}

// ---------- 7-day alert summary ----------
// Tiers: 0 green (fine), 1 yellow (poor but most outdoor plans still work), 2 orange (bad but normal for
// this place and time of year), 3 red (notably bad: unusual for here, or dangerous anywhere).
// "Unusual for here" compares the forecast with the last 10 years of the same place within ±10 days of the
// same date (Open-Meteo historical archive). Official NWS alerts (US only) can raise a day's tier.

const TIER_NAMES = ["Good", "Minor", "Typical bad weather", "Notable or dangerous"];

async function nwsAlerts(w) {
  // US only. Other places just get no NWS alerts (the API answers 404).
  const res = await fetch(`https://api.weather.gov/alerts/active?point=${(+w.lat).toFixed(4)},${(+w.lon).toFixed(4)}`, {
    headers: { Accept: "application/geo+json" },
  });
  if (!res.ok) return null;
  return ((await res.json()).features ?? []).map((f) => f.properties).filter((p) => p?.event && p.status !== "Test");
}

const CLIM_KEY = "wxClim:v1:";
async function climatology(w) {
  const key = `${CLIM_KEY}${(+w.lat).toFixed(2)},${(+w.lon).toFixed(2)}`;
  try {
    const c = JSON.parse(localStorage.getItem(key));
    if (c && Date.now() - c.at < 30 * 864e5) return c;
  } catch {}
  // The archive trails real time by a few days, so end a week back. Ten years, metric units.
  const end = new Date(Date.now() - 7 * 864e5);
  const start = new Date(end);
  start.setUTCFullYear(end.getUTCFullYear() - 10);
  const ymd = (x) => x.toISOString().slice(0, 10);
  const res = await fetch(
    `https://archive-api.open-meteo.com/v1/archive?latitude=${w.lat}&longitude=${w.lon}&start_date=${ymd(start)}&end_date=${ymd(end)}` +
      `&daily=temperature_2m_max,temperature_2m_min,precipitation_sum,snowfall_sum,wind_gusts_10m_max&timezone=auto`,
  );
  if (!res.ok) throw new Error("climate");
  const D = (await res.json()).daily;
  // Bucket every past day by day of year, then take percentiles over a ±10-day window around each day.
  const by = Array.from({ length: 366 }, () => []);
  D.time.forEach((t, i) => by[doy(t)].push(i));
  const pct = (vals, q) => {
    const v = vals.filter((x) => x != null).sort((a, b) => a - b);
    return v.length ? v[Math.min(v.length - 1, Math.floor(q * v.length))] : null;
  };
  const out = { at: Date.now(), hi: [], lo: [], rain: [], snow: [], gust: [] };
  for (let d = 0; d < 366; d++) {
    const idx = [];
    for (let o = -10; o <= 10; o++) idx.push(...by[(d + o + 366) % 366]);
    const col = (name) => idx.map((i) => D[name][i]);
    const r1 = (x) => (x == null ? null : Math.round(x * 10) / 10);
    out.hi.push(r1(pct(col("temperature_2m_max"), 0.97)));
    out.lo.push(r1(pct(col("temperature_2m_min"), 0.03)));
    out.rain.push(r1(pct(col("precipitation_sum"), 0.97)));
    out.snow.push(r1(pct(col("snowfall_sum"), 0.97)));
    out.gust.push(r1(pct(col("wind_gusts_10m_max"), 0.97)));
  }
  try {
    localStorage.setItem(key, JSON.stringify(out));
  } catch {}
  return out;
}

function doy(t) {
  const [y, m, d] = t.split("-").map(Number);
  return Math.min(365, Math.round((Date.UTC(y, m - 1, d) - Date.UTC(y, 0, 1)) / 864e5));
}

function weekAlerts(d, w) {
  const D = d.daily;
  const f = w.units !== "celsius";
  const toC = (x) => (x == null ? null : f ? ((x - 32) * 5) / 9 : x);
  const temp = (c) => `${Math.round(f ? (c * 9) / 5 + 32 : c)}°`;
  const rain = (mm) => (f ? `${(mm / 25.4).toFixed(mm < 25 ? 2 : 1)} in` : `${Math.round(mm)} mm`);
  const snow = (cm) => (f ? `${(cm / 2.54).toFixed(1)} in` : `${Math.round(cm)} cm`);
  const wind = (kmh) => (f ? `${Math.round(kmh / 1.609)} mph` : `${Math.round(kmh)} km/h`);
  const C = d.clim;
  const offset = (d.utc_offset_seconds ?? 0) * 1000;

  const days = D.time.slice(0, 7).map((t, k) => {
    const n = doy(t);
    const code = D.weather_code[k];
    const hi = toC(D.temperature_2m_max[k]);
    const lo = toC(D.temperature_2m_min[k]);
    const feelsHi = toC(D.apparent_temperature_max?.[k]) ?? hi;
    const feelsLo = toC(D.apparent_temperature_min?.[k]) ?? lo;
    const pr = D.precipitation_sum?.[k] ?? 0;
    const sn = D.snowfall_sum?.[k] ?? 0;
    const gu = D.wind_gusts_10m_max?.[k] ?? 0;
    const items = []; // [tier, text]
    const add = (tier, text) => items.push([tier, text]);
    // Over the local 97th percentile (or under the 3rd, for cold) for this time of year.
    const over = (arr, v) => C?.[arr]?.[n] != null && v > C[arr][n];
    const under = (arr, v) => C?.[arr]?.[n] != null && v < C[arr][n];
    const odd = " (unusual for here)";

    // Snow / ice
    if (code === 66 || code === 67) add(3, "Freezing rain (icy, dangerous travel)");
    if (sn >= 20) add(3, `Heavy snow ${snow(sn)}`);
    else if (sn >= 2.5) add(over("snow", sn) ? 3 : 2, `Snow ${snow(sn)}${over("snow", sn) ? odd : ""}`);
    else if (sn > 0.2 || [71, 77, 85].includes(code)) add(C && C.snow[n] === 0 ? 2 : 1, `Light snow${C && C.snow[n] === 0 ? odd : ""}`);
    // Rain
    if (pr >= 50) add(3, `Very heavy rain ${rain(pr)}`);
    else if (pr >= 12 || [65, 82].includes(code)) add(over("rain", pr) ? 3 : 2, `Heavy rain ${rain(pr)}${over("rain", pr) ? odd : ""}`);
    else if (pr >= 1 || (code >= 51 && code <= 63) || code === 80 || code === 81) {
      if (sn < 0.2) add(1, `${code >= 51 && code <= 57 ? "Drizzle" : "Light rain"}${pr >= 1 ? ` ${rain(pr)}` : ""}`);
    }
    // Storms
    if (code === 96 || code === 99) add(3, "Thunderstorms with hail");
    else if (code === 95) add(2, "Thunderstorms");
    // Wind
    if (gu >= 90) add(3, `Damaging gusts ${wind(gu)}`);
    else if (gu >= 60) add(over("gust", gu) ? 3 : 2, `Strong gusts ${wind(gu)}${over("gust", gu) ? odd : ""}`);
    else if (gu >= 40) add(1, `Breezy, gusts ${wind(gu)}`);
    // Heat
    if (feelsHi >= 41) add(3, `Extreme heat, feels like ${temp(feelsHi)}`);
    else if (hi >= 35 || feelsHi >= 38) add(over("hi", hi) ? 3 : 2, `Hot, ${temp(hi)}${over("hi", hi) ? odd : ""}`);
    else if (hi >= 32 && over("hi", hi)) add(2, `Unusually hot, ${temp(hi)}`);
    else if (hi >= 30) add(1, `Warm, ${temp(hi)}`);
    // Cold
    if (feelsLo <= -26) add(3, `Dangerous cold, feels like ${temp(feelsLo)}`);
    else if (lo <= -12) add(under("lo", lo) ? 3 : 2, `Very cold, low ${temp(lo)}${under("lo", lo) ? odd : ""}`);
    else if (lo <= 0 && under("lo", lo)) add(2, `Unusual freeze, low ${temp(lo)}`);
    else if (lo <= -5) add(1, `Cold, low ${temp(lo)}`);
    // Fog
    if (code === 45 || code === 48) add(1, "Fog");

    // Official alerts in effect at any time that day (location's local day).
    const dayStart = Date.parse(t + "T00:00:00Z") - offset;
    const dayEnd = dayStart + 864e5;
    for (const a of d.nws ?? []) {
      const from = Date.parse(a.onset ?? a.effective);
      const to = Date.parse(a.ends ?? a.expires);
      if (!(from < dayEnd && (isNaN(to) || to > dayStart))) continue;
      const sure = ["Observed", "Likely"].includes(a.certainty);
      const tier = ["Extreme", "Severe"].includes(a.severity) ? (sure ? 3 : 2) : a.severity === "Moderate" ? 2 : 1;
      add(tier, `NWS: ${a.event}`);
    }

    const tier = items.reduce((m, [x]) => Math.max(m, x), 0);
    const label = new Date(t + "T12:00").toLocaleDateString([], { weekday: "short" });
    items.sort((a, b) => b[0] - a[0] || b[1].startsWith("NWS") - a[1].startsWith("NWS"));
    const texts = [...new Set(items.map(([, x]) => x))];
    return { tier, label, texts, title: `${TIER_NAMES[tier]}${texts.length ? `: ${texts.join(", ")}` : ""}` };
  });

  const bad = days.filter((x) => x.tier > 0);
  const worst = days.reduce((m, x) => Math.max(m, x.tier), 0);
  const head = [
    "No poor weather in the next 7 days.",
    "Nothing serious this week, just minor weather.",
    "Some bad weather this week, typical for here.",
    "Heads up: notable or dangerous weather this week.",
  ][worst];
  const lines = bad
    .map((x) => `<li class="wx-t${x.tier}"><b>${esc(x.label)}</b> ${esc(x.texts.slice(0, 4).join(", "))}</li>`)
    .join("");
  const html = `
    <div class="wx-alerts wx-t${worst}" role="status">
      <p class="wx-alert-head">${esc(head)}</p>
      ${lines ? `<ul>${lines}</ul>` : ""}
      ${C ? "" : `<p class="muted wx-alert-note">Local normals didn't load, so "unusual for here" isn't checked.</p>`}
    </div>`;
  return { days, html };
}

function wxText(c) {
  if (c === 0) return "Clear";
  if (c <= 2) return "Partly cloudy";
  if (c === 3) return "Overcast";
  if (c <= 48) return "Fog";
  if (c <= 57) return "Drizzle";
  if (c <= 67) return "Rain";
  if (c <= 77) return "Snow";
  if (c <= 82) return "Showers";
  if (c <= 86) return "Snow showers";
  return "Thunderstorms";
}

function wxIcon(c) {
  if (c === 0) return "☀️";
  if (c <= 2) return "⛅";
  if (c === 3) return "☁️";
  if (c <= 48) return "🌫️";
  if (c <= 67 || (c >= 80 && c <= 82)) return "🌧️";
  if (c <= 77 || c <= 86) return "❄️";
  return "⛈️";
}
