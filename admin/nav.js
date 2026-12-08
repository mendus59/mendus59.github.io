// The admin nav bar: the same links on every admin page, pinned to the top while scrolling and switching tabs.
// To add a page, add one <a> to the .admin-nav block in each admin page (admin/, apps/, finance/, gmail/, ...).
// This marks the current page, shows "Sign out" only once the page is past its Google sign-in gate, and puts a small
// clock at the right end of the bar (click it to switch between 12- and 24-hour time; the choice stays in this browser).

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

const CLOCK_KEY = "nav.clock24";

function addClock() {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "admin-nav-clock";
  btn.title = "Switch between 12- and 24-hour time";
  const date = document.createElement("span");
  date.className = "admin-nav-clock-date";
  const time = document.createElement("time");
  time.className = "admin-nav-clock-time";
  btn.append(date, time);
  const h24 = () => {
    try {
      return localStorage.getItem(CLOCK_KEY) === "1";
    } catch {
      return false;
    }
  };
  const draw = () => {
    const now = new Date();
    date.textContent = now.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" }) + " · ";
    time.textContent = now.toLocaleTimeString([], { hour: "numeric", minute: "2-digit", hour12: !h24() });
    time.dateTime = now.toISOString();
  };
  btn.addEventListener("click", () => {
    try {
      localStorage.setItem(CLOCK_KEY, h24() ? "0" : "1");
    } catch {}
    draw();
  });
  draw();
  // Redraw on the minute, then every minute after that.
  setTimeout(() => {
    draw();
    setInterval(draw, 60000);
  }, 60000 - (Date.now() % 60000) + 50);
  document.addEventListener("visibilitychange", () => !document.hidden && draw());
  const out = nav.querySelector("#signout");
  (out?.parentElement ?? nav.querySelector(".admin-nav-inner") ?? nav).insertBefore(btn, out ?? null);
}

if (nav) {
  addClock();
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
