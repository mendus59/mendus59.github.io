// Admin: private tool links, the three featured apps, and the full project list.
// No server, no secrets in this public repo: the owner signs in with their own fine-grained token, which stays in
// this browser (sessionStorage, or localStorage if "remember" is ticked). GitHub enforces access: the project data is
// public to read but only that token can commit to it, and the tool links live in a private repo only it can read.

import { projectCard, escape, safeUrl } from "../assets/card.js";

const OWNER = "mendus59";
const REPO = "mendus59.github.io";
const BRANCH = "main";
const DATA_PATH = "data/projects.json";
const ICON_DIR = "assets/icons";
const TOKEN_KEY = "admin.github-token";
const PRIVATE_REPO = "PersonalWebsitePrivate"; // must be a private repo; holds tools.json
const TOOLS_PATH = "tools.json";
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
  tools: null, // { list, sha } once loaded from the private repo
  toolEditing: null, // index, or -1 for a new tool
};

// ---------- storage ----------

function readToken() {
  try {
    return sessionStorage.getItem(TOKEN_KEY) || localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

function storeToken(token, remember) {
  try {
    (remember ? localStorage : sessionStorage).setItem(TOKEN_KEY, token);
  } catch {
    /* storage blocked: token lives in memory for this tab only */
  }
}

function clearToken() {
  try {
    sessionStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(TOKEN_KEY);
  } catch {}
}

// ---------- GitHub API ----------

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function gh(path, { method = "GET", body, repo = REPO } = {}) {
  const res = await fetch(`https://api.github.com/repos/${OWNER}/${repo}${path}`, {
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
    const err = new ApiError(res.status, msg);
    err.repo = repo;
    throw err;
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

const VIEWS = ["signin", "tools", "featured", "list", "editor"];
const HASH_VIEW = { "#tools": "tools", "#featured": "featured", "#projects": "list" };

function show(view) {
  for (const id of VIEWS) $(id).hidden = id !== view;
  $("tabs").hidden = view === "signin";
  const tab = view === "editor" ? "list" : view;
  for (const a of $("tabs").querySelectorAll("a")) {
    if (a.dataset.view === tab) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  // The publish bar holds project changes, made on both the Featured and All projects tabs.
  $("publish-bar").hidden = !(dirty() && (view === "featured" || view === "list"));
  if (view !== "signin" && view !== "editor") state.view = view;
  window.scrollTo(0, 0);
}

function route() {
  if (!state.token) return show("signin");
  const view = HASH_VIEW[location.hash] ?? "tools";
  if (view === "featured") renderFeatured();
  if (view === "list") renderList();
  if (view === "tools" && !state.tools) loadTools();
  show(view);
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
  const isDirty = dirty();
  $("publish-bar").hidden = !(isDirty && (state.view === "featured" || state.view === "list") && $("editor").hidden);
  $("publish-error").textContent = isDirty ? featuredProblem() ?? "" : "";
}

// ---------- featured ----------

const isFeatured = (p) => p.featured && !p.hidden;

// Publishing is blocked unless exactly three visible projects are featured (or every visible one, if fewer exist).
function featuredProblem() {
  const need = Math.min(FEATURED_COUNT, state.projects.filter((p) => !p.hidden).length);
  const n = state.projects.filter(isFeatured).length;
  if (n === need) return null;
  return `Pick exactly ${need} featured apps on the Featured tab before publishing (${n} picked now).`;
}

function featuredRow(p, actions) {
  const li = document.createElement("li");
  li.className = "row-item";
  const src = iconSrc(p);
  li.innerHTML = `
    ${src ? `<img class="card-icon" src="${escape(src)}" alt="" width="40" height="40">` : `<span class="icon-blank"></span>`}
    <div class="row-text">
      <strong>${escape(p.name || "(untitled)")}</strong>
      <p class="muted">${escape(p.tagline || "")}</p>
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
  const P = state.projects;
  const picks = P.filter(isFeatured);
  const full = picks.length >= FEATURED_COUNT;
  // Featured cards appear in projects.json order, so moving a pick swaps it with the previous/next pick in the file.
  const swap = (a, b) => {
    const i = P.indexOf(a);
    const j = P.indexOf(b);
    [P[i], P[j]] = [P[j], P[i]];
    renderFeatured();
  };
  $("featured-picks").replaceChildren(
    ...picks.map((p, k) =>
      featuredRow(p, [
        ["↑", () => swap(p, picks[k - 1]), { disabled: k === 0, aria: `Move ${p.name} up` }],
        ["↓", () => swap(p, picks[k + 1]), { disabled: k === picks.length - 1, aria: `Move ${p.name} down` }],
        ["Remove", () => { delete p.featured; renderFeatured(); }],
      ]),
    ),
  );
  $("featured-rows").replaceChildren(
    ...P.filter((p) => !p.hidden && !p.featured).map((p) =>
      featuredRow(p, [["Feature", () => { p.featured = true; renderFeatured(); }, { primary: !full, disabled: full }]]),
    ),
  );
  const left = FEATURED_COUNT - picks.length;
  $("featured-status").textContent =
    left > 0
      ? `${picks.length} of ${FEATURED_COUNT} picked. Pick ${left} more.`
      : `${FEATURED_COUNT} of ${FEATURED_COUNT} picked. Remove one to swap in another.` +
        (dirty() ? " Publish to update the live site." : "");
  renderPublishBar();
}

function rowAction(act, i) {
  const p = state.projects;
  // Hiding or showing by hand is a decision the sync shouldn't undo, so drop the "hidden until it has a live site" flag.
  if (act === "toggle") {
    if (p[i].hidden) delete p[i].hidden;
    else {
      p[i].hidden = true;
      delete p[i].featured; // a hidden app can't stay featured
    }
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

// ---------- private tools ----------
// tools.json in the private repo: [{ "name", "url", "group"?, "note"? }]. Read and written with the same token;
// nothing about these tools is ever committed to the public site repo.

const textToB64 = (t) => {
  const bytes = new TextEncoder().encode(t);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
};

function toolsSetup(detail) {
  state.tools = null;
  $("tools-setup").hidden = false;
  $("tool-groups").replaceChildren();
  $("tool-add").hidden = true;
  $("tools-setup-detail").textContent = detail ?? "";
  $("tools-status").textContent = "";
}

async function loadTools() {
  $("tools-status").textContent = "Loading your tools…";
  $("tools-setup").hidden = true;
  $("tool-form").hidden = true;
  let repo;
  try {
    repo = await gh("", { repo: PRIVATE_REPO });
  } catch (err) {
    if (err instanceof ApiError && (err.status === 404 || err.status === 403))
      return toolsSetup("This token can't see PersonalWebsitePrivate yet: either the repository doesn't exist or the token wasn't given access to it.");
    $("tools-status").textContent = describeError(err);
    return;
  }
  // Refuse to use it if it was ever made public, so the links can't leak.
  if (!repo.private)
    return toolsSetup("PersonalWebsitePrivate is public. Make it private (Settings → General → Danger Zone → Change visibility) before adding links.");
  try {
    const file = await gh(`/contents/${TOOLS_PATH}`, { repo: PRIVATE_REPO });
    const list = JSON.parse(b64ToText(file.content));
    state.tools = { list: Array.isArray(list) ? list : [], sha: file.sha };
  } catch (err) {
    if (!(err instanceof ApiError && err.status === 404)) {
      $("tools-status").textContent = describeError(err);
      return;
    }
    state.tools = { list: [], sha: null }; // created on the first save
  }
  renderTools();
}

async function saveTools(message) {
  const body = { message, content: textToB64(JSON.stringify(state.tools.list, null, 2) + "\n") };
  if (state.tools.sha) body.sha = state.tools.sha; // stale sha fails with 409 instead of overwriting
  const res = await gh(`/contents/${TOOLS_PATH}`, { method: "PUT", body, repo: PRIVATE_REPO });
  state.tools.sha = res.content.sha;
}

function renderTools() {
  const list = state.tools.list;
  $("tool-add").hidden = false;
  $("tools-status").textContent = list.length
    ? `${list.length} private tool${list.length === 1 ? "" : "s"}. Only your token can read this list.`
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
    await saveTools(message);
    renderTools();
    $("tools-status").textContent = "Saved.";
    return true;
  } catch (err) {
    revert();
    renderTools();
    $("tools-status").textContent =
      err instanceof ApiError && (err.status === 409 || err.status === 422)
        ? "The list changed somewhere else. Reload the page, then try again."
        : describeError(err);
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
  $("tools-retry").addEventListener("click", () => loadTools());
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
      return `That token can't reach ${err.repo ?? REPO}. Give it Contents: Read and write on that repository.`;
    if (err.status === 422 || err.status === 409)
      return "The site changed on GitHub since you loaded it. Reload, then make your changes again.";
    return `GitHub said: ${err.message}`;
  }
  return err.message || String(err);
}

// Sign-in checks the token against the site repo; the private tools load separately so a token without
// PersonalWebsitePrivate access still works for featured and projects (the Tools tab shows how to add it).
async function signIn(token) {
  state.token = token;
  const site = await gh("");
  if (!site.permissions?.push) {
    const err = new ApiError(403, "no push");
    err.repo = REPO;
    throw err;
  }
  await loadFromGitHub();
  state.tools = null;
  route();
}

async function boot() {
  $("signin-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const token = $("token").value.trim();
    $("signin-error").textContent = "";
    try {
      await signIn(token);
      storeToken(token, $("remember").checked);
      $("token").value = "";
    } catch (err) {
      state.token = null;
      show("signin");
      $("signin-error").textContent = describeError(err);
    }
  });

  $("add").addEventListener("click", () => openEditor(-1));
  $("reload").addEventListener("click", async () => {
    if (dirty() && !confirm("Throw away your unpublished changes and reload from GitHub?")) return;
    try {
      setStatus("Loading projects…");
      await loadFromGitHub();
      route();
    } catch (err) {
      setStatus(describeError(err));
    }
  });
  $("signout").addEventListener("click", () => {
    if (dirty() && !confirm("You have unpublished changes. Sign out anyway?")) return;
    clearToken();
    state.token = null;
    state.tools = null;
    state.saved = state.projects = [];
    $("tool-groups").replaceChildren();
    clearIcons();
    show("signin");
  });
  window.addEventListener("hashchange", () => {
    if (!$("editor").hidden) state.editing = null;
    route();
  });
  wireTools();
  $("discard").addEventListener("click", () => {
    if (!confirm("Discard your unpublished changes?")) return;
    state.projects = structuredClone(state.saved);
    clearIcons();
    route();
  });
  $("publish").addEventListener("click", async () => {
    const problem = featuredProblem();
    if (problem) {
      $("publish-error").textContent = problem;
      return;
    }
    const btn = $("publish");
    btn.disabled = true;
    setStatus("Publishing…");
    try {
      await publish($("commit-msg").value.trim() || "Update projects from the admin panel");
      $("commit-msg").value = "";
      route();
      const done = "Published. The live site updates in about a minute.";
      setStatus(done);
      $("featured-status").textContent = done;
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

  const saved = readToken();
  if (!saved) return show("signin");
  try {
    await signIn(saved);
  } catch (err) {
    clearToken();
    state.token = null;
    show("signin");
    $("signin-error").textContent = describeError(err);
  }
}

boot();
