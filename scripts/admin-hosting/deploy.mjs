// Deploys the private admin (admin/, plus the assets/ and data/ files it reads) to Firebase Hosting, so it is served
// from its own origin (https://admin.patmendus.com) instead of sharing patmendus.com with every project site.
// A browser keeps the Firebase sign-in per origin, so no app on patmendus.com/<repo>/ can read the admin session.
//
// No npm packages: it signs in as the service account and calls the Firebase Hosting REST API directly.
// The service account needs the "Firebase Hosting Admin" role (Google Cloud console → IAM).
//
// Env: FIREBASE_SERVICE_ACCOUNT (JSON), optional HOSTING_SITE (default: the project id), DRY_RUN=1 to only list files.

import { createHash, createSign } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { gzipSync } from "node:zlib";

const env = process.env;
const log = (msg) => console.log(msg);
const DRY = env.DRY_RUN === "1";
const ROOT = new URL("../..", import.meta.url).pathname;
const INCLUDE = ["admin", "assets", "data"];
const SKIP = [/\/\.DS_Store$/, /\/package\.json$/, /^assets\/nav\.js$/];
const MARKER = "admin-hosting.txt"; // pages.yml fetches this to know the new address is live

// Security headers a <meta> tag can't set. COOP allows popups so Firebase's Google sign-in popup still works.
const HEADERS = [
  {
    glob: "**",
    headers: {
      "Content-Security-Policy": "frame-ancestors 'none'; object-src 'none'; base-uri 'self'",
      "X-Frame-Options": "DENY",
      "Strict-Transport-Security": "max-age=31536000",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Cross-Origin-Opener-Policy": "same-origin-allow-popups",
      "X-Robots-Tag": "noindex, nofollow",
      "Cache-Control": "no-cache",
    },
  },
];
const REDIRECTS = [{ glob: "/", location: "/admin/", statusCode: 302 }];

async function walk(dir) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(p)));
    else if (e.isFile()) out.push(p);
  }
  return out;
}

async function collect() {
  const files = new Map(); // "/path" -> gzipped bytes
  for (const top of INCLUDE) {
    for (const abs of await walk(join(ROOT, top))) {
      const rel = relative(ROOT, abs).split("\\").join("/");
      if (SKIP.some((re) => re.test(rel) || re.test(`/${rel}`))) continue;
      files.set(`/${rel}`, gzipSync(await readFile(abs), { level: 9 }));
    }
  }
  files.set(`/${MARKER}`, gzipSync(Buffer.from("admin-hosting-ok\n")));
  return files;
}

async function googleToken(sa) {
  const now = Math.floor(Date.now() / 1000);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const unsigned = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({
    iss: sa.client_email,
    scope: "https://www.googleapis.com/auth/firebase.hosting https://www.googleapis.com/auth/cloud-platform",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  })}`;
  const sig = createSign("RSA-SHA256").update(unsigned).sign(sa.private_key, "base64url");
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${sig}` }),
  });
  if (!res.ok) throw new Error(`Google sign-in for the service account failed (HTTP ${res.status}).`);
  return (await res.json()).access_token;
}

async function main() {
  const files = await collect();
  log(`${files.size} files to publish.`);
  if (DRY) return [...files.keys()].sort().forEach((f) => log(`  ${f}`));
  if (!env.FIREBASE_SERVICE_ACCOUNT) return log("Missing FIREBASE_SERVICE_ACCOUNT secret. Nothing to do.");

  const sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT);
  const site = env.HOSTING_SITE || sa.project_id;
  const token = await googleToken(sa);
  const API = "https://firebasehosting.googleapis.com/v1beta1";
  const call = async (method, url, body) => {
    const res = await fetch(url.startsWith("http") ? url : `${API}/${url}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) {
      const why = (await res.text()).match(/"message":\s*"([^"]{0,200})/)?.[1] || "";
      const hint =
        res.status === 403
          ? " Give the service account the Firebase Hosting Admin role (Google Cloud console → IAM)."
          : res.status === 404
            ? " Open Firebase console → Hosting and press Get started once, so the site exists."
            : "";
      throw new Error(`Hosting API ${method} failed (HTTP ${res.status}) ${why}.${hint}`);
    }
    return res.json();
  };

  const version = await call("POST", `sites/${site}/versions`, { config: { headers: HEADERS, redirects: REDIRECTS } });
  const hashes = {};
  const byHash = new Map();
  for (const [path, gz] of files) {
    const h = createHash("sha256").update(gz).digest("hex");
    hashes[path] = h;
    byHash.set(h, gz);
  }
  const entries = Object.entries(hashes);
  const needed = new Set();
  let uploadUrl = "";
  for (let i = 0; i < entries.length; i += 1000) {
    const r = await call("POST", `${version.name}:populateFiles`, { files: Object.fromEntries(entries.slice(i, i + 1000)) });
    (r.uploadRequiredHashes || []).forEach((h) => needed.add(h));
    uploadUrl = r.uploadUrl || uploadUrl;
  }
  log(`Uploading ${needed.size} new or changed files…`);
  for (const h of needed) {
    const res = await fetch(`${uploadUrl}/${h}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/octet-stream" },
      body: byHash.get(h),
    });
    if (!res.ok) throw new Error(`Upload failed (HTTP ${res.status}).`);
  }
  await call("PATCH", `${version.name}?update_mask=status`, { status: "FINALIZED" });
  await call("POST", `sites/${site}/releases?versionName=${encodeURIComponent(version.name)}`, {});
  log(`Released to https://${site}.web.app/admin/ (and admin.patmendus.com once its DNS is connected).`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
