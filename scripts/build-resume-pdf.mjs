// Rebuilds resume/patrick-mendus-resume.pdf from resume/index.html using its print styles.
// Run from the repo root after editing the résumé:  node scripts/build-resume-pdf.mjs
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

// Loaded with require so a globally installed Playwright works too (NODE_PATH="$(npm root -g)").
const { chromium } = createRequire(import.meta.url)("playwright");

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto(pathToFileURL(path.join(root, "resume/index.html")).href, { waitUntil: "load" });
await page.emulateMedia({ media: "print" });
await page.pdf({
  path: path.join(root, "resume/patrick-mendus-resume.pdf"),
  format: "Letter",
  printBackground: false,
  preferCSSPageSize: true,
});
await browser.close();
console.log("Wrote resume/patrick-mendus-resume.pdf");
