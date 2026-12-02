// The admin nav bar: the same links on every admin page, pinned to the top while scrolling and switching tabs.
// To add a page, add one <a> to the .admin-nav block in each admin page (admin/, apps/, finance/, gmail/, ...).
// This marks the current page and shows "Sign out" only once the page is past its Google sign-in gate.

const nav = document.querySelector(".admin-nav");

function current() {
  const path = location.pathname.replace(/index\.html$/, "");
  if (/\/admin\/?$/.test(path)) return ["#projects", "#featured"].includes(location.hash) ? "projects" : "dashboard";
  return path.match(/\/admin\/([^/]+)/)?.[1] ?? "";
}

function mark() {
  const here = current();
  for (const a of nav.querySelectorAll("a[data-nav]")) {
    if (a.dataset.nav === here) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  // On a narrow screen the links scroll sideways: bring the current one into view without moving the page.
  const strip = nav.querySelector(".admin-nav-links");
  const on = nav.querySelector('[aria-current="page"]');
  if (strip && on)
    strip.scrollLeft += on.getBoundingClientRect().left - strip.getBoundingClientRect().left - (strip.clientWidth - on.offsetWidth) / 2;
}

if (nav) {
  mark();
  window.addEventListener("load", mark); // again once the stylesheet has laid out the strip
  window.addEventListener("hashchange", mark);
  const gate = document.getElementById("gate");
  const out = document.getElementById("signout");
  if (gate && out) {
    const sync = () => (out.hidden = !gate.hidden);
    sync();
    new MutationObserver(sync).observe(gate, { attributes: true, attributeFilter: ["hidden"] });
  }
}
