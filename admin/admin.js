// Admin: private tool links, the three featured apps, and the full project list.
// No server and no secrets in this public repo. The owner signs in with Google (Firebase Auth); Firestore rules
// (admin/firestore.rules) let only that account read the private tools and the saved GitHub token, or change the
// featured picks. Project edits are commits to data/projects.json made with the owner's fine-grained GitHub token,
// which is kept in that owner-only Firestore document and in memory, never in this browser's storage.

import { projectCard, escape, safeUrl } from "../assets/card.js";
import * as owner from "./owner.js";

const OWNER = "mendus59";
const REPO = "mendus59.github.io";
const BRANCH = "main";
const DATA_PATH = "data/projects.json";
const ICON_DIR = "assets/icons";
const FEATURED_COUNT = 3;

const $ = (id) => document.getElementById(id);

const state = {
  token: null,
  baseCommit: null, // commit sha the data was loaded from
  saved: [], // projects as on GitHub
  projects: [], // working copy
  icons: new Map(), // repo path -> { base64, objectUrl } for uploads not yet published
  editing: null, // index being edited, or -1 for a new project
  draftLinks: [],
  view: "tools",
  user: null, // Firebase user
  owner: false, // true once Firestore let this account read its private data
  loaded: false, // projects loaded from GitHub with the token
  tools: null, // { list } from private/tools
  feat: null, // { projects: visible public projects, saved: [slugs], picks: [slugs] }
  toolEditing: null, // index, or -1 for a new tool
};

// ---------- GitHub token (kept in the owner's private Firestore doc) ----------

async function loadSavedToken() {
  const doc = await owner.readDoc("private", "github");
  state.token = doc?.token || null;
}

const storeToken = (token) => owner.writeDoc("private", "github", { token });
const clearToken = () => owner.deleteDoc("private", "github");

// ---------- GitHub API ----------

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function gh(path, { method = "GET", body } = {}) {
  const res = await fetch(`https://api.github.com/repos/${OWNER}/${REPO}${path}`, {
    method,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${state.token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    cache: "no-store",
  });
  if (!res.ok) {
    let msg = res.statusText;
    try {
      msg = (await res.json()).message || msg;
    } catch {}
    throw new ApiError(res.status, msg);
  }
  return res.status === 204 ? null : res.json();
}

const b64ToText = (b64) =>
  new TextDecoder().decode(Uint8Array.from(atob(b64.replace(/\s/g, "")), (c) => c.charCodeAt(0)));

async function loadFromGitHub() {
  const ref = await gh(`/git/ref/heads/${BRANCH}`);
  const sha = ref.object.sha;
  const file = await gh(`/contents/${DATA_PATH}?ref=${sha}`);
  const data = JSON.parse(b64ToText(file.content));
  if (!Array.isArray(data)) throw new Error(`${DATA_PATH} is not a list`);
  state.baseCommit = sha;
  state.saved = data;
  state.projects = structuredClone(data);
  clearIcons();
  await loadCategories(sha);
}

// The section list comes from data/categories.json; the editor's Category menu offers these.
async function loadCategories(sha) {
  let cats = [];
  try {
    const file = await gh(`/contents/data/categories.json?ref=${sha}`);
    cats = JSON.parse(b64ToText(file.content));
  } catch {
    // No categories file: every card shows under "Other projects".
  }
  const sel = form().category;
  sel.replaceChildren(
    new Option("Other projects (no category)", ""),
    ...cats.map((c) => new Option(c.name, c.id)),
  );
}

// One commit with projects.json plus any uploaded icons, fast-forwarded onto main.
async function publish(message) {
  const base = await gh(`/git/commits/${state.baseCommit}`);
  const used = new Set(state.projects.map((p) => p.icon));
  const tree = [{ path: DATA_PATH, mode: "100644", type: "blob", content: formatJson(state.projects) + "\n" }];
  for (const [path, icon] of state.icons) {
    if (!used.has(path)) continue;
    const blob = await gh(`/git/blobs`, { method: "POST", body: { content: icon.base64, encoding: "base64" } });
    tree.push({ path, mode: "100644", type: "blob", sha: blob.sha });
  }
  const newTree = await gh(`/git/trees`, { method: "POST", body: { base_tree: base.tree.sha, tree } });
  const commit = await gh(`/git/commits`, {
    method: "POST",
    body: { message, tree: newTree.sha, parents: [state.baseCommit] },
  });
  // force:false means this fails if main moved since we loaded, instead of overwriting someone else's change.
  await gh(`/git/refs/heads/${BRANCH}`, { method: "PATCH", body: { sha: commit.sha, force: false } });
  state.baseCommit = commit.sha;
  state.saved = structuredClone(state.projects);
  clearIcons();
}

// Same layout as the hand-written file: short lists and link objects stay on one line.
function formatJson(value, indent = "") {
  const inner = indent + "  ";
  const flat = JSON.stringify(value);
  if (value === null || typeof value !== "object") return flat;
  const simple = Array.isArray(value)
    ? value.every((v) => v === null || typeof v !== "object")
    : Object.values(value).every((v) => v === null || typeof v !== "object");
  if (simple && flat.length + inner.length <= 110) {
    if (Array.isArray(value)) return `[${value.map((v) => JSON.stringify(v)).join(", ")}]`;
    const kv = Object.entries(value).filter(([, v]) => v !== undefined);
    return kv.length ? `{ ${kv.map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(", ")} }` : "{}";
  }
  if (Array.isArray(value)) {
    if (!value.length) return "[]";
    return `[\n${value.map((v) => inner + formatJson(v, inner)).join(",\n")}\n${indent}]`;
  }
  const entries = Object.entries(value).filter(([, v]) => v !== undefined);
  return `{\n${entries.map(([k, v]) => `${inner}${JSON.stringify(k)}: ${formatJson(v, inner)}`).join(",\n")}\n${indent}}`;
}

function clearIcons() {
  for (const icon of state.icons.values()) URL.revokeObjectURL(icon.objectUrl);
  state.icons.clear();
}

// ---------- views ----------

const VIEWS = ["gate", "signin", "tools", "featured", "list", "editor"];
const HASH_VIEW = { "#tools": "tools", "#featured": "featured", "#projects": "list" };

function show(view) {
  for (const id of VIEWS) $(id).hidden = id !== view;
  $("tabs").hidden = view === "gate";
  const tab = view === "editor" || view === "signin" ? "list" : view;
  for (const a of $("tabs").querySelectorAll("a")) {
    if (a.dataset.view === tab) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  $("publish-bar").hidden = !(dirty() && view === "list");
  if (!["gate", "signin", "editor"].includes(view)) state.view = view;
  window.scrollTo(0, 0);
}

function route() {
  if (!state.owner) return show("gate");
  const view = HASH_VIEW[location.hash] ?? "tools";
  if (view === "list") {
    if (!state.token) return show("signin");
    if (!state.loaded) {
      show("list");
      return openProjects();
    }
    renderList();
  }
  if (view === "featured") loadFeatured();
  if (view === "tools" && !state.tools) loadTools();
  show(view);
}

async function openProjects() {
  setStatus("Loading projects…");
  $("rows").replaceChildren();
  try {
    await checkToken();
    await loadFromGitHub();
    state.loaded = true;
    renderList();
  } catch (err) {
    if (err instanceof ApiError && [401, 403, 404].includes(err.status)) {
      state.token = null;
      show("signin");
      $("signin-error").textContent = describeError(err) + " Connect a new token.";
    } else setStatus(describeError(err));
  }
}

async function checkToken() {
  const site = await gh("");
  if (!site.permissions?.push) throw new ApiError(403, "no push");
}

const dirty = () =>
  formatJson(state.projects) !== formatJson(state.saved) ||
  [...state.icons.keys()].some((k) => state.projects.some((p) => p.icon === k));

const iconSrc = (p) => state.icons.get(p.icon)?.objectUrl ?? (p.icon ? safeUrl(p.icon) : "");

function setStatus(text) {
  $("status").textContent = text;
}

function renderList() {
  const rows = $("rows");
  rows.replaceChildren(
    ...state.projects.map((p, i) => {
      const li = document.createElement("li");
      li.className = `row-item${p.hidden ? " is-hidden" : ""}`;
      const src = iconSrc(p);
      li.innerHTML = `
        ${src ? `<img class="card-icon" src="${escape(src)}" alt="" width="40" height="40">` : `<span class="icon-blank"></span>`}
        <div class="row-text">
          <strong>${escape(p.name || "(untitled)")}</strong>
          <span class="badge ${p.hidden ? "" : "badge-on"}">${p.hidden ? "Hidden" : "Visible"}</span>
          <p class="muted">${escape(p.tagline || "")}</p>
        </div>
        <div class="row-actions">
          <button class="btn btn-sm" data-act="toggle">${p.hidden ? "Show" : "Hide"}</button>
          <button class="btn btn-sm" data-act="edit">Edit</button>
          <button class="btn btn-sm" data-act="up" aria-label="Move ${escape(p.name)} up" ${i === 0 ? "disabled" : ""}>↑</button>
          <button class="btn btn-sm" data-act="down" aria-label="Move ${escape(p.name)} down" ${i === state.projects.length - 1 ? "disabled" : ""}>↓</button>
          <button class="btn btn-sm btn-danger" data-act="remove">Remove</button>
        </div>`;
      li.querySelectorAll("button").forEach((b) => b.addEventListener("click", () => rowAction(b.dataset.act, i)));
      return li;
    }),
  );
  const visible = state.projects.filter((p) => !p.hidden).length;
  const isDirty = dirty();
  setStatus(
    `${state.projects.length} projects, ${visible} visible.` + (isDirty ? " You have unpublished changes." : ""),
  );
  renderPublishBar();
}

function renderPublishBar() {
  $("publish-bar").hidden = !(dirty() && state.view === "list" && $("editor").hidden);
  $("publish-error").textContent = "";
}

// ---------- featured (Firestore public/featured, read by the public page) ----------

async function loadFeatured() {
  $("featured-status").textContent = "Loading…";
  try {
    const [projects, doc] = await Promise.all([
      fetch("data/projects.json", { cache: "no-store" }).then((r) => r.json()),
      owner.readDoc("public", "featured"),
    ]);
    const visible = projects.filter((p) => !p.hidden);
    // Before the first save, start from the featured flags in projects.json.
    const saved = Array.isArray(doc?.slugs) ? doc.slugs : visible.filter((p) => p.featured).map((p) => p.slug);
    state.feat = { projects: visible, saved: [...saved], picks: [...saved] };
    renderFeatured();
  } catch (err) {
    $("featured-status").textContent = describeError(err);
  }
}

function featuredRow(p, actions) {
  const li = document.createElement("li");
  li.className = "row-item";
  const src = p.icon ? safeUrl(p.icon) : "";
  li.innerHTML = `
    ${src ? `<img class="card-icon" src="${escape(src)}" alt="" width="40" height="40">` : `<span class="icon-blank"></span>`}
    <div class="row-text">
      <strong>${escape(p.name || p.slug)}</strong>
      <p class="muted">${escape(p.tagline || (p.missing ? "Hidden or removed, so it isn't shown. Remove it and pick another." : ""))}</p>
    </div>
    <div class="row-actions"></div>`;
  const box = li.querySelector(".row-actions");
  for (const [label, fn, opts = {}] of actions) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `btn btn-sm${opts.primary ? " btn-primary" : ""}`;
    b.textContent = label;
    if (opts.aria) b.setAttribute("aria-label", opts.aria);
    b.disabled = !!opts.disabled;
    b.addEventListener("click", fn);
    box.append(b);
  }
  return li;
}

function renderFeatured() {
  const F = state.feat;
  const bySlug = new Map(F.projects.map((p) => [p.slug, p]));
  const picks = F.picks;
  const full = picks.length >= FEATURED_COUNT;
  const swap = (i, j) => {
    [picks[i], picks[j]] = [picks[j], picks[i]];
    renderFeatured();
  };
  $("featured-picks").replaceChildren(
    ...picks.map((slug, k) => {
      const p = bySlug.get(slug) ?? { slug, name: slug, missing: true };
      return featuredRow(p, [
        ["↑", () => swap(k, k - 1), { disabled: k === 0, aria: `Move ${p.name} up` }],
        ["↓", () => swap(k, k + 1), { disabled: k === picks.length - 1, aria: `Move ${p.name} down` }],
        ["Remove", () => { picks.splice(k, 1); renderFeatured(); }],
      ]);
    }),
  );
  $("featured-rows").replaceChildren(
    ...F.projects
      .filter((p) => !picks.includes(p.slug))
      .map((p) => featuredRow(p, [["Feature", () => { picks.push(p.slug); renderFeatured(); }, { primary: !full, disabled: full }]])),
  );
  const changed = picks.join() !== F.saved.join();
  const missing = picks.filter((s) => !bySlug.has(s)).length;
  const left = FEATURED_COUNT - picks.length;
  $("featured-status").textContent =
    left > 0
      ? `${picks.length} of ${FEATURED_COUNT} picked. Pick ${left} more.`
      : `${FEATURED_COUNT} of ${FEATURED_COUNT} picked.` + (changed ? " Save to update the live page." : " This is what the live page shows.");
  $("featured-bar").hidden = !changed;
  $("featured-save").disabled = picks.length !== FEATURED_COUNT || missing > 0;
  $("featured-error").textContent =
    picks.length !== FEATURED_COUNT ? `Pick exactly ${FEATURED_COUNT} to save.` : missing ? "Replace the hidden or removed pick to save." : "";
}

async function saveFeatured() {
  const F = state.feat;
  $("featured-save").disabled = true;
  try {
    await owner.writeDoc("public", "featured", { slugs: [...F.picks] });
    F.saved = [...F.picks];
    renderFeatured();
    $("featured-status").textContent = "Saved. The live page shows these now.";
  } catch (err) {
    $("featured-error").textContent = describeError(err);
    $("featured-save").disabled = false;
  }
}

function rowAction(act, i) {
  const p = state.projects;
  // Hiding or showing by hand is a decision the sync shouldn't undo, so drop the "hidden until it has a live site" flag.
  if (act === "toggle") {
    if (p[i].hidden) delete p[i].hidden;
    else p[i].hidden = true;
    delete p[i].autoHidden;
  }
  if (act === "up" && i > 0) [p[i - 1], p[i]] = [p[i], p[i - 1]];
  if (act === "down" && i < p.length - 1) [p[i + 1], p[i]] = [p[i], p[i + 1]];
  if (act === "remove" && confirm(`Remove "${p[i].name}"? Hide it instead if you might want it back.`)) p.splice(i, 1);
  if (act === "edit") return openEditor(i);
  renderList();
}

// ---------- editor ----------

const form = () => $("edit-form");
const splitList = (s) => s.split(",").map((x) => x.trim()).filter(Boolean);
const slugify = (s) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

function openEditor(index) {
  state.editing = index;
  const p = index === -1 ? { links: [] } : state.projects[index];
  const f = form();
  $("editor-title").textContent = index === -1 ? "Add project" : `Edit ${p.name}`;
  f.name.value = p.name ?? "";
  f.slug.value = p.slug ?? "";
  f.slug.dataset.auto = index === -1 ? "1" : "";
  f.tagline.value = p.tagline ?? "";
  if (p.category && ![...f.category.options].some((o) => o.value === p.category)) f.category.add(new Option(p.category, p.category));
  f.category.value = p.category ?? "";
  f.description.value = (p.description ?? []).join("\n");
  f.skills.value = (p.skills ?? []).join(", ");
  f.stack.value = (p.stack ?? []).join(", ");
  f.icon.value = p.icon ?? "";
  f.iconFile.value = "";
  f.hidden.checked = !!p.hidden;
  f.private.checked = !!p.private;
  f.summarySync.checked = p.summarySync !== false;
  f.iconSync.checked = p.iconSync !== false;
  f.linkSync.checked = p.linkSync !== false;
  state.draftLinks = structuredClone(p.links ?? []);
  $("edit-error").textContent = "";
  renderLinks();
  renderPreview();
  show("editor");
  f.name.focus();
}

function renderLinks() {
  const el = $("links");
  el.replaceChildren(
    ...state.draftLinks.map((l, i) => {
      const row = document.createElement("div");
      row.className = "link-row";
      row.innerHTML = `
        <input aria-label="Link ${i + 1} label" placeholder="Label" value="${escape(l.label ?? "")}" data-k="label">
        <input aria-label="Link ${i + 1} URL" placeholder="https://…" value="${escape(l.url ?? "")}" data-k="url" type="url">
        <label class="check"><input type="radio" name="primary" ${l.primary ? "checked" : ""}> Main</label>
        <button class="btn btn-sm" type="button" data-act="up" aria-label="Move link up" ${i === 0 ? "disabled" : ""}>↑</button>
        <button class="btn btn-sm btn-danger" type="button" data-act="remove" aria-label="Remove link">✕</button>`;
      row.querySelectorAll("input[data-k]").forEach((input) =>
        input.addEventListener("input", () => {
          l[input.dataset.k] = input.value;
          renderPreview();
        }),
      );
      row.querySelector('input[type="radio"]').addEventListener("change", () => {
        state.draftLinks.forEach((x) => delete x.primary);
        l.primary = true;
        renderPreview();
      });
      row.querySelector('[data-act="remove"]').addEventListener("click", () => {
        state.draftLinks.splice(i, 1);
        renderLinks();
        renderPreview();
      });
      row.querySelector('[data-act="up"]').addEventListener("click", () => {
        [state.draftLinks[i - 1], state.draftLinks[i]] = [state.draftLinks[i], state.draftLinks[i - 1]];
        renderLinks();
        renderPreview();
      });
      return row;
    }),
  );
}

function readForm() {
  const f = form();
  const p = {
    slug: f.slug.value.trim(),
    name: f.name.value.trim(),
    category: f.category.value || undefined,
    tagline: f.tagline.value.trim(),
    description: f.description.value.split("\n").map((x) => x.trim()).filter(Boolean),
    icon: f.icon.value.trim() || undefined,
    skills: splitList(f.skills.value),
    stack: splitList(f.stack.value),
    links: state.draftLinks
      .map((l) => ({ label: (l.label ?? "").trim(), url: (l.url ?? "").trim(), ...(l.primary ? { primary: true } : {}) }))
      .filter((l) => l.label || l.url),
  };
  if (f.private.checked) p.private = true;
  if (f.hidden.checked) p.hidden = true;
  if (!f.summarySync.checked) p.summarySync = false;
  if (!f.iconSync.checked) p.iconSync = false;
  if (!f.linkSync.checked) p.linkSync = false;
  // Keep any fields this form doesn't know about.
  const orig = state.editing >= 0 ? state.projects[state.editing] : {};
  const extra = Object.fromEntries(
    Object.entries(orig).filter(([k]) => !(k in p) && !["icon", "category", "private", "hidden", "featured", "summarySync", "iconSync", "linkSync", "autoHidden"].includes(k)),
  );
  if (orig.autoHidden && p.hidden) p.autoHidden = true;
  if (orig.featured && !p.hidden) p.featured = true; // featured is set on the Featured tab; hiding drops it
  return { ...p, ...extra };
}

function validate(p) {
  if (!p.name) return "Give the project a name.";
  if (!/^[A-Za-z0-9_-]+$/.test(p.slug)) return "The slug can only use letters, numbers, - and _.";
  if (state.projects.some((x, i) => x.slug === p.slug && i !== state.editing)) return `Another project already uses the slug "${p.slug}".`;
  for (const l of p.links) {
    if (!l.label || !l.url) return "Every link needs both a label and a URL.";
    if (!/^(https?:\/\/|mailto:|\/|\.\/|[A-Za-z0-9_-])/.test(l.url) || /^(javascript|data|vbscript):/i.test(l.url))
      return `"${l.url}" isn't a usable link. Use a full https:// address.`;
  }
  return null;
}

// Same rule as scripts/sync-summaries.mjs: a GitHub source link (or "readme": "owner/repo").
function readmeRepo(p) {
  if (typeof p.readme === "string" && /^[\w.-]+\/[\w.-]+$/.test(p.readme)) return p.readme;
  for (const l of p.links ?? []) {
    const m = String(l.url ?? "").match(/^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/);
    if (m) return `${m[1]}/${m[2]}`;
  }
  return null;
}

// While the summary syncs from a README, edits here would be overwritten the next day, so lock them.
function renderSyncNote() {
  const f = form();
  const p = readForm();
  const repo = readmeRepo(p);
  const syncing = !!repo && f.summarySync.checked;
  f.summarySync.disabled = !repo;
  $("sync-note").hidden = !syncing;
  $("sync-repo").textContent = repo ?? "";
  f.tagline.readOnly = syncing;
  f.description.readOnly = syncing;
}

function renderPreview() {
  const p = readForm();
  $("preview").replaceChildren(projectCard({ ...p, name: p.name || "Project name" }, { iconSrc: iconSrc(p), shotSrc: p.screenshot && !/^https?:/i.test(p.screenshot) ? `../${p.screenshot}` : undefined }));
  renderSyncNote();
}

function saveEditor(e) {
  e.preventDefault();
  const p = readForm();
  const err = validate(p);
  if (err) {
    $("edit-error").textContent = err;
    return;
  }
  if (state.editing === -1) state.projects.push(p);
  else state.projects[state.editing] = p;
  state.editing = null;
  show("list");
  renderList();
}

async function onIconFile() {
  const f = form();
  const file = f.iconFile.files[0];
  if (!file) return;
  if (file.size > 512 * 1024) {
    $("edit-error").textContent = "That image is over 512 KB. Use a smaller icon.";
    f.iconFile.value = "";
    return;
  }
  const ext = { "image/svg+xml": "svg", "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" }[file.type];
  if (!ext) {
    $("edit-error").textContent = "Use a PNG, SVG, JPEG or WebP image.";
    return;
  }
  const slug = f.slug.value.trim() || slugify(f.name.value) || "project";
  const path = `${ICON_DIR}/${slug}.${ext}`;
  const dataUrl = await new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
  const old = state.icons.get(path);
  if (old) URL.revokeObjectURL(old.objectUrl);
  state.icons.set(path, { base64: dataUrl.split(",")[1], objectUrl: URL.createObjectURL(file) });
  f.icon.value = path;
  f.iconSync.checked = false; // a hand-picked icon shouldn't be replaced by the next sync
  $("edit-error").textContent = "";
  renderPreview();
}

// ---------- private tools (Firestore private/tools: { list: [{ name, url, group?, note? }] }) ----------

async function loadTools() {
  $("tools-status").textContent = "Loading your tools…";
  $("tool-form").hidden = true;
  try {
    const doc = await owner.readDoc("private", "tools");
    state.tools = { list: Array.isArray(doc?.list) ? doc.list : [] };
    renderTools();
  } catch (err) {
    $("tools-status").textContent = describeError(err);
  }
}

const saveTools = () => owner.writeDoc("private", "tools", { list: state.tools.list });

function renderTools() {
  const list = state.tools.list;
  $("tool-add").hidden = false;
  $("tools-status").textContent = list.length
    ? `${list.length} private tool${list.length === 1 ? "" : "s"}. Only your Google account can read this list.`
    : "No private tools yet. Add one to get started.";
  const groups = new Map();
  list.forEach((t, i) => {
    const g = (t.group ?? "").trim() || "Other";
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push([t, i]);
  });
  $("tool-group-names").replaceChildren(...[...groups.keys()].map((g) => new Option(g)));
  $("tool-groups").replaceChildren(
    ...[...groups].map(([name, items]) => {
      const sec = document.createElement("section");
      sec.className = "tool-group";
      const h = document.createElement("h2");
      h.textContent = name;
      const ul = document.createElement("ul");
      ul.className = "tool-list";
      for (const [t, i] of items) {
        const li = document.createElement("li");
        li.className = "tool-card";
        li.innerHTML = `
          <a class="tool-link" href="${escape(safeUrl(t.url))}" target="_blank" rel="noopener noreferrer">
            <strong>${escape(t.name)}</strong>
            <span class="muted tool-host">${escape(hostOf(t.url))}</span>
          </a>
          ${t.note ? `<p class="muted">${escape(t.note)}</p>` : ""}
          <div class="btn-row">
            <button class="btn btn-sm" type="button" data-act="edit">Edit</button>
            <button class="btn btn-sm" type="button" data-act="up" aria-label="Move ${escape(t.name)} up" ${i === 0 ? "disabled" : ""}>↑</button>
            <button class="btn btn-sm btn-danger" type="button" data-act="remove">Remove</button>
          </div>`;
        li.querySelectorAll("button").forEach((b) => b.addEventListener("click", () => toolAction(b.dataset.act, i)));
        ul.append(li);
      }
      sec.append(h, ul);
      return sec;
    }),
  );
}

const hostOf = (u) => {
  try {
    return new URL(u).host;
  } catch {
    return "";
  }
};

async function commitTools(message, revert) {
  $("tools-status").textContent = "Saving…";
  try {
    await saveTools();
    renderTools();
    $("tools-status").textContent = "Saved.";
    return true;
  } catch (err) {
    revert();
    renderTools();
    $("tools-status").textContent = describeError(err);
    return false;
  }
}

function toolAction(act, i) {
  const list = state.tools.list;
  const before = structuredClone(list);
  const revert = () => (state.tools.list = before);
  if (act === "edit") return openToolForm(i);
  if (act === "remove") {
    if (!confirm(`Remove "${list[i].name}" from your private tools?`)) return;
    const [t] = list.splice(i, 1);
    commitTools(`Remove ${t.name}`, revert);
  }
  if (act === "up" && i > 0) {
    [list[i - 1], list[i]] = [list[i], list[i - 1]];
    commitTools("Reorder tools", revert);
  }
}

function openToolForm(i) {
  state.toolEditing = i;
  const t = i === -1 ? {} : state.tools.list[i];
  const f = $("tool-form");
  $("tool-form-title").textContent = i === -1 ? "Add tool" : `Edit ${t.name}`;
  f.name.value = t.name ?? "";
  f.url.value = t.url ?? "";
  f.group.value = t.group ?? (i === -1 ? "Personal finance" : "");
  f.note.value = t.note ?? "";
  $("tool-error").textContent = "";
  f.hidden = false;
  f.scrollIntoView({ block: "nearest" });
  f.name.focus();
}

function wireTools() {
  const f = $("tool-form");
  $("tool-add").addEventListener("click", () => openToolForm(-1));
  $("tool-cancel").addEventListener("click", () => (f.hidden = true));
  f.addEventListener("submit", async (e) => {
    e.preventDefault();
    const t = { name: f.name.value.trim(), url: f.url.value.trim() };
    const group = f.group.value.trim();
    const note = f.note.value.trim();
    if (group) t.group = group;
    if (note) t.note = note;
    if (!t.name) return ($("tool-error").textContent = "Give the tool a name.");
    if (!/^https:\/\/[^\s/]+/i.test(t.url)) return ($("tool-error").textContent = "Use a full https:// address.");
    const list = state.tools.list;
    const before = structuredClone(list);
    const editing = state.toolEditing;
    if (editing === -1) list.push(t);
    else list[editing] = { ...list[editing], ...t, ...(group ? {} : { group: undefined }), ...(note ? {} : { note: undefined }) };
    if (editing !== -1) for (const k of ["group", "note"]) if (list[editing][k] === undefined) delete list[editing][k];
    f.hidden = true;
    const ok = await commitTools(editing === -1 ? `Add ${t.name}` : `Update ${t.name}`, () => (state.tools.list = before));
    if (!ok) f.hidden = false;
  });
}

// ---------- wiring ----------

function describeError(err) {
  if (err instanceof ApiError) {
    if (err.status === 401) return "GitHub didn't accept that token. Check it hasn't expired.";
    if (err.status === 403 || err.status === 404)
      return `That token can't change ${REPO}. Give it Contents: Read and write on that repository.`;
    if (err.status === 422 || err.status === 409)
      return "The site changed on GitHub since you loaded it. Reload, then make your changes again.";
    return `GitHub said: ${err.message}`;
  }
  const fire = {
    "permission-denied": "Firebase refused that for this account.",
    "unavailable": "Couldn't reach Firebase. Check your connection and try again.",
    "auth/popup-blocked": "The browser blocked the sign-in window. Allow pop-ups for this site and try again.",
    "auth/popup-closed-by-user": "The sign-in window was closed before finishing.",
    "auth/unauthorized-domain": "Add this domain under Firebase Authentication → Settings → Authorized domains.",
  }[err?.code];
  return fire ?? (err?.message || String(err));
}

// ---------- Google sign-in gate ----------

function gate(part) {
  for (const id of ["gate-loading", "gate-setup", "gate-signin", "gate-denied"]) $(id).hidden = id !== part;
  state.owner = false;
  show("gate");
}

async function onUser(user) {
  state.user = user;
  $("gate-error").textContent = "";
  if (!user) return gate("gate-signin");
  gate("gate-loading");
  try {
    await loadSavedToken(); // also the owner check: the rules refuse every other account
  } catch (err) {
    if (err?.code !== "permission-denied") {
      gate("gate-signin");
      $("gate-error").textContent = describeError(err);
      return;
    }
    $("gate-email").textContent = user.email ?? user.uid;
    $("gate-uid").textContent = user.uid;
    $("gate-rules").value = state.rulesTemplate.replace("OWNER_UID", user.uid);
    return gate("gate-denied");
  }
  state.owner = true;
  route();
}

function resetSession() {
  state.token = null;
  state.owner = false;
  state.loaded = false;
  state.tools = null;
  state.feat = null;
  state.saved = state.projects = [];
  $("tool-groups").replaceChildren();
  clearIcons();
}

async function boot() {
  if (!owner.configured) return gate("gate-setup");
  try {
    state.rulesTemplate = await (await fetch("admin/firestore.rules")).text();
  } catch {
    state.rulesTemplate = "";
  }
  $("google-signin").addEventListener("click", () =>
    owner.signInWithGoogle().catch((err) => ($("gate-error").textContent = describeError(err))),
  );
  $("gate-retry").addEventListener("click", () => onUser(state.user));
  $("gate-signout").addEventListener("click", () => owner.signOutGoogle());
  $("gate-copy").addEventListener("click", () => navigator.clipboard?.writeText($("gate-rules").value));

  $("signin-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const token = $("token").value.trim();
    $("signin-error").textContent = "";
    state.token = token;
    try {
      await checkToken();
      await storeToken(token);
      $("token").value = "";
      state.loaded = false;
      route();
    } catch (err) {
      state.token = null;
      $("signin-error").textContent = describeError(err);
    }
  });
  $("forget-token").addEventListener("click", async () => {
    if (dirty() && !confirm("You have unpublished changes. Disconnect anyway?")) return;
    if (!confirm("Remove the saved GitHub token from your account? You'll need to paste one again to edit projects.")) return;
    try {
      await clearToken();
      state.token = null;
      state.loaded = false;
      route();
    } catch (err) {
      setStatus(describeError(err));
    }
  });

  $("add").addEventListener("click", () => openEditor(-1));
  $("reload").addEventListener("click", async () => {
    if (dirty() && !confirm("Throw away your unpublished changes and reload from GitHub?")) return;
    state.loaded = false;
    route();
  });
  $("signout").addEventListener("click", async () => {
    if (dirty() && !confirm("You have unpublished changes. Sign out anyway?")) return;
    resetSession();
    await owner.signOutGoogle();
  });
  window.addEventListener("hashchange", () => {
    if (!$("editor").hidden) state.editing = null;
    route();
  });
  wireTools();
  $("featured-save").addEventListener("click", saveFeatured);
  $("featured-reset").addEventListener("click", () => {
    state.feat.picks = [...state.feat.saved];
    renderFeatured();
  });
  $("discard").addEventListener("click", () => {
    if (!confirm("Discard your unpublished changes?")) return;
    state.projects = structuredClone(state.saved);
    clearIcons();
    route();
  });
  $("publish").addEventListener("click", async () => {
    const btn = $("publish");
    btn.disabled = true;
    setStatus("Publishing…");
    try {
      await publish($("commit-msg").value.trim() || "Update projects from the admin panel");
      $("commit-msg").value = "";
      renderList();
      setStatus("Published. The live site updates in about a minute.");
    } catch (err) {
      setStatus(describeError(err));
      $("publish-error").textContent = describeError(err);
    } finally {
      btn.disabled = false;
    }
  });

  const f = form();
  f.addEventListener("submit", saveEditor);
  f.addEventListener("input", (e) => {
    if (e.target === f.slug) f.slug.dataset.auto = "";
    if (e.target === f.name && f.slug.dataset.auto) f.slug.value = slugify(f.name.value);
    if (e.target !== f.iconFile) renderPreview();
  });
  f.iconFile.addEventListener("change", () => onIconFile().catch((err) => ($("edit-error").textContent = describeError(err))));
  $("add-link").addEventListener("click", () => {
    state.draftLinks.push({ label: "", url: "", ...(state.draftLinks.length ? {} : { primary: true }) });
    renderLinks();
    renderPreview();
    $("links").lastElementChild?.querySelector("input")?.focus();
  });
  $("cancel-edit").addEventListener("click", () => {
    state.editing = null;
    show("list");
    renderList();
  });
  window.addEventListener("beforeunload", (e) => {
    if (state.token && dirty()) e.preventDefault();
  });

  gate("gate-loading");
  try {
    await owner.initOwner(onUser);
  } catch (err) {
    gate("gate-signin");
    $("gate-error").textContent = `Google sign-in couldn't load: ${describeError(err)}`;
  }
}

boot();
