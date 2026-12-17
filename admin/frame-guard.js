// Clickjacking guard for every admin page. GitHub Pages can't send X-Frame-Options or a frame-ancestors header,
// and a <meta> CSP can't set frame-ancestors, so if another site loads an admin page inside a frame we hide it
// before anything renders and try to break out to the real page.
if (window.top !== window.self) {
  document.documentElement.style.display = "none";
  try {
    window.top.location = window.self.location.href;
  } catch {}
  throw new Error("Admin pages can't be shown inside a frame.");
}
