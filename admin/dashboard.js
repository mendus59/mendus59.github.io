// Dashboard: the admin's landing page, meant to be the browser's new-tab page. A search bar (engine configurable)
// and widgets that can be added, removed, resized and dragged into any order.
// Layout and widget settings live in the owner-only Firestore doc private/dashboard:
//   { search: { engine, custom? }, widgets: [{ id, type, size: "s" | "w", ...settings }] }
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
  clock: { name: "Clock", size: "s", make: () => ({ hour24: false }) },
  weather: { name: "Weather", size: "s", make: () => ({ place: "", lat: null, lon: null, units: "fahrenheit" }) },
  bookmarks: { name: "Bookmarks", size: "w", make: () => ({ title: "Bookmarks", links: [] }) },
  notes: { name: "Notes", size: "s", make: () => ({ title: "Notes", text: "" }) },
  tools: { name: "Private tools", size: "w", make: () => ({}) },
};

const DEFAULT = () => ({
  search: { engine: "google" },
  widgets: [
    { id: uid(), type: "clock", size: "s", ...TYPES.clock.make() },
    { id: uid(), type: "weather", size: "s", ...TYPES.weather.make() },
    { id: uid(), type: "notes", size: "s", ...TYPES.notes.make() },
    { id: uid(), type: "bookmarks", size: "w", ...TYPES.bookmarks.make() },
    { id: uid(), type: "tools", size: "w" },
  ],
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
  $("dash-add").addEventListener("change", () => {
    const type = $("dash-add").value;
    $("dash-add").value = "";
    if (!TYPES[type]) return;
    state.dash.widgets.unshift({ id: uid(), type, size: TYPES[type].size, ...TYPES[type].make() });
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
    state.dash = dash?.widgets ? { search: dash.search ?? { engine: "google" }, widgets: dash.widgets } : DEFAULT();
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
      await owner.writeDoc("private", "dashboard", { search: state.dash.search, widgets: state.dash.widgets });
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
  grid.replaceChildren(...state.dash.widgets.map((w, i) => widget(w, i)));
  if (!state.dash.widgets.length)
    grid.innerHTML = `<p class="muted">No widgets. Press Customize and add one.</p>`;
}

function widget(w, i) {
  const el = document.createElement("section");
  el.className = `widget widget--${w.type}${w.size === "w" ? " is-wide" : ""}`;
  el.dataset.id = w.id;
  const head = document.createElement("div");
  head.className = "widget-head";
  head.innerHTML = `<h2>${esc(widgetTitle(w))}</h2>`;
  if (state.editing) {
    const n = state.dash.widgets.length;
    head.insertAdjacentHTML(
      "beforeend",
      `<div class="widget-tools">
        <span class="drag-handle" title="Drag to move" aria-hidden="true">⠿</span>
        <button class="btn btn-sm" type="button" data-act="left" aria-label="Move ${esc(widgetTitle(w))} earlier" ${i === 0 ? "disabled" : ""}>←</button>
        <button class="btn btn-sm" type="button" data-act="right" aria-label="Move ${esc(widgetTitle(w))} later" ${i === n - 1 ? "disabled" : ""}>→</button>
        <button class="btn btn-sm" type="button" data-act="size">${w.size === "w" ? "Narrow" : "Wide"}</button>
        <button class="btn btn-sm btn-danger" type="button" data-act="remove" aria-label="Remove ${esc(widgetTitle(w))}">✕</button>
      </div>`,
    );
    head.querySelectorAll("button").forEach((b) => b.addEventListener("click", () => widgetAction(b.dataset.act, i)));
    el.draggable = true;
    wireDrag(el);
  }
  const body = document.createElement("div");
  body.className = "widget-body";
  el.append(head, body);
  (RENDER[w.type] ?? ((_, b) => (b.textContent = "Unknown widget")))(w, body);
  return el;
}

const widgetTitle = (w) => (w.type === "bookmarks" || w.type === "notes" ? w.title || TYPES[w.type].name : TYPES[w.type]?.name ?? w.type);

function widgetAction(act, i) {
  const W = state.dash.widgets;
  if (act === "left" && i > 0) [W[i - 1], W[i]] = [W[i], W[i - 1]];
  if (act === "right" && i < W.length - 1) [W[i + 1], W[i]] = [W[i], W[i + 1]];
  if (act === "size") W[i].size = W[i].size === "w" ? "s" : "w";
  if (act === "remove") {
    if (!confirm(`Remove the ${widgetTitle(W[i])} widget?`)) return;
    W.splice(i, 1);
  }
  save();
  render();
}

// Drag a widget onto another to put it in that spot.
let dragId = null;
function wireDrag(el) {
  el.addEventListener("dragstart", (e) => {
    if (e.target.closest("input, textarea, select, button")) return e.preventDefault();
    dragId = el.dataset.id;
    el.classList.add("is-dragging");
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", dragId);
  });
  el.addEventListener("dragend", () => {
    dragId = null;
    el.classList.remove("is-dragging");
    document.querySelectorAll(".widget.drop-target").forEach((x) => x.classList.remove("drop-target"));
  });
  el.addEventListener("dragover", (e) => {
    if (!dragId || dragId === el.dataset.id) return;
    e.preventDefault();
    el.classList.add("drop-target");
  });
  el.addEventListener("dragleave", () => el.classList.remove("drop-target"));
  el.addEventListener("drop", (e) => {
    e.preventDefault();
    const W = state.dash.widgets;
    const from = W.findIndex((w) => w.id === dragId);
    const to = W.findIndex((w) => w.id === el.dataset.id);
    if (from < 0 || to < 0 || from === to) return;
    const [moved] = W.splice(from, 1);
    W.splice(to, 0, moved);
    save();
    render();
  });
}

// ---------- widgets ----------

const RENDER = {
  clock(w, body) {
    const draw = () => {
      const now = new Date();
      body.innerHTML = `
        <p class="clock-time">${esc(now.toLocaleTimeString([], { hour: "numeric", minute: "2-digit", hour12: !w.hour24 }))}</p>
        <p class="muted">${esc(now.toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" }))}</p>`;
      if (state.editing) {
        body.insertAdjacentHTML("beforeend", `<label class="check"><input type="checkbox" ${w.hour24 ? "checked" : ""}> 24-hour time</label>`);
        body.querySelector("input").addEventListener("change", (e) => {
          w.hour24 = e.target.checked;
          save();
          draw();
        });
      }
    };
    draw();
    if (!state.editing) state.timers.push(setInterval(draw, 15000));
  },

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
        const days = d.daily.time.slice(0, 5).map(
          (t, k) => `<li><span>${esc(new Date(t + "T12:00").toLocaleDateString([], { weekday: "short" }))}</span>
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
          <ul class="wx-days">${days.join("")}</ul>`;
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
  const res = await fetch(
    `https://api.open-meteo.com/v1/forecast?latitude=${w.lat}&longitude=${w.lon}&current=temperature_2m,weather_code` +
      `&hourly=temperature_2m,weather_code,precipitation_probability&daily=weather_code,temperature_2m_max,temperature_2m_min&temperature_unit=${w.units === "celsius" ? "celsius" : "fahrenheit"}&timezone=auto&forecast_days=5`,
  );
  if (!res.ok) throw new Error("weather");
  const data = await res.json();
  wxCache.set(key, { at: Date.now(), data });
  return data;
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
