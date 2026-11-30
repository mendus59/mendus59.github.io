import { projectCard, projectRow } from "./card.js";

const state = { projects: [], categories: [] };
const OTHER = { id: "other", name: "Other projects" };

// Featured projects (featured: true) come first as full cards. Every project, featured ones included, is
// also a compact row in one headed section per category, in the order of data/categories.json. Rows keep their projects.json
// order inside a section; a project with no known category goes under "Other projects".
function section(cat, projects) {
  const sec = document.createElement("section");
  sec.className = "category";
  sec.id = `category-${cat.id}`;
  sec.setAttribute("aria-labelledby", `${sec.id}-heading`);
  const head = document.createElement("div");
  head.className = "category-head";
  const h = document.createElement("h3");
  h.id = `${sec.id}-heading`;
  h.textContent = cat.name;
  const n = document.createElement("span");
  n.className = "muted";
  n.textContent = String(projects.length);
  head.append(h, n);
  if (cat.blurb) {
    const p = document.createElement("p");
    p.className = "muted category-blurb";
    p.textContent = cat.blurb;
    head.append(p);
  }
  const ul = document.createElement("ul");
  ul.className = "rows";
  ul.replaceChildren(...projects.map((p) => projectRow(p)));
  sec.append(head, ul);
  return sec;
}

function renderProjects() {
  const featured = state.projects.filter((p) => p.featured).slice(0, 3); // the admin keeps this at exactly 3
  document.getElementById("featured").replaceChildren(...featured.map((p) => projectCard(p)));
  document.getElementById("featured-section").hidden = !featured.length;
  const shown = state.projects; // featured projects are listed here too
  const known = new Set(state.categories.map((c) => c.id));
  const groups = [...state.categories, OTHER].map((cat) => [
    cat,
    shown.filter((p) => (cat === OTHER ? !known.has(p.category) : p.category === cat.id)),
  ]);
  document
    .getElementById("projects")
    .replaceChildren(...groups.filter(([, ps]) => ps.length).map(([cat, ps]) => section(cat, ps)));
  const n = state.projects.length;
  document.getElementById("count").textContent = `${n} project${n === 1 ? "" : "s"} in all`;
}

async function init() {
  document.getElementById("year").textContent = new Date().getFullYear();
  try {
    const res = await fetch("data/projects.json");
    state.projects = (await res.json()).filter((p) => !p.hidden);
  } catch {
    document.getElementById("count").textContent = "Projects couldn't load. Try refreshing.";
    return;
  }
  try {
    state.categories = await (await fetch("data/categories.json")).json();
  } catch {
    state.categories = []; // everything falls under "Other projects"
  }
  renderProjects();
}

init();
