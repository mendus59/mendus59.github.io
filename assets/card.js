// Card rendering shared by the public page and the admin preview.

export const escape = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// Only http(s), mailto and same-site relative links; anything else (javascript:, data:) becomes "#".
export function safeUrl(url) {
  const u = String(url ?? "").trim();
  if (/^(https?:|mailto:)/i.test(u)) return u;
  if (/^[a-z][a-z0-9+.-]*:/i.test(u) || u.startsWith("//")) return "#";
  return u;
}

export function projectCard(p, { iconSrc, shotSrc } = {}) {
  const li = document.createElement("li");
  li.className = "card";
  li.id = p.slug;
  const icon = iconSrc ?? (p.icon ? safeUrl(p.icon) : "");
  const shot = shotSrc ?? (p.screenshot ? safeUrl(p.screenshot) : "");
  const main = (p.links ?? []).find((l) => l.primary) ?? (p.links ?? [])[0];
  const shotImg = shot
    ? `<img class="card-shot" src="${escape(shot)}" alt="Screenshot of ${escape(p.name)}" width="1280" height="800" loading="lazy" decoding="async">`
    : "";
  li.innerHTML = `
    ${shot ? (main ? `<a class="card-shot-link" href="${escape(safeUrl(main.url))}" tabindex="-1" aria-hidden="true">${shotImg}</a>` : shotImg) : ""}
    <div class="card-head">
      ${icon ? `<img class="card-icon" src="${escape(icon)}" alt="" width="56" height="56">` : ""}
      <div>
        <h4>${escape(p.name)}${p.private ? ' <span class="badge">Private</span>' : ""}</h4>
        <p class="card-tagline">${escape(p.tagline ?? "")}</p>
      </div>
    </div>
    <ul class="card-points">${(p.description ?? []).map((d) => `<li>${escape(d)}</li>`).join("")}</ul>
    <ul class="stack" aria-label="Built with">${(p.stack ?? []).map((s) => `<li>${escape(s)}</li>`).join("")}</ul>
    <div class="card-links">${(p.links ?? [])
      .map((l) => `<a class="btn${l.primary ? " btn-primary" : ""}" href="${escape(safeUrl(l.url))}">${escape(l.label)}</a>`)
      .join("")}</div>`;
  return li;
}

// Compact row for the "All projects" list. On wide screens it is one line (icon, name and tagline,
// buttons) with a "What it does" expander; on phones the list scrolls sideways and each row becomes a
// small card with its screenshot (see .rows in styles.css).
export function projectRow(p) {
  const li = document.createElement("li");
  li.className = "row";
  li.id = p.slug;
  const links = p.links ?? [];
  const main = links.find((l) => l.primary) ?? links[0];
  const source = links.find((l) => l !== main && /^source$/i.test(l.label ?? ""));
  const extra = links.filter((l) => l !== main && l !== source);
  const btn = (l, cls = "") =>
    `<a class="btn btn-sm${cls}" href="${escape(safeUrl(l.url))}">${escape(l.label)}</a>`;
  const shot = p.screenshot ? safeUrl(p.screenshot) : "";
  li.innerHTML = `
    ${shot && main ? `<a class="row-shot" href="${escape(safeUrl(main.url))}" tabindex="-1" aria-hidden="true"><img src="${escape(shot)}" alt="" width="1280" height="800" loading="lazy" decoding="async"></a>` : ""}
    ${p.icon ? `<img class="row-icon" src="${escape(safeUrl(p.icon))}" alt="" width="40" height="40" loading="lazy">` : '<span class="row-icon"></span>'}
    <div class="row-text">
      <h4>${escape(p.name)}${p.private ? ' <span class="badge">Private</span>' : ""}</h4>
      <p class="row-tagline">${escape(p.tagline ?? "")}</p>
      ${(p.description ?? []).length || extra.length ? `<details class="row-more">
        <summary>What it does</summary>
        <ul class="card-points">${(p.description ?? []).map((d) => `<li>${escape(d)}</li>`).join("")}</ul>
        <ul class="stack" aria-label="Built with">${(p.stack ?? []).map((s) => `<li>${escape(s)}</li>`).join("")}</ul>
        ${extra.length ? `<div class="card-links">${extra.map((l) => btn(l)).join("")}</div>` : ""}
      </details>` : ""}
    </div>
    <div class="row-links">${main ? btn(main, " btn-primary") : ""}${source ? btn(source) : ""}</div>`;
  return li;
}
