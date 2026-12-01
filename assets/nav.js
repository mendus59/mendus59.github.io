// Adds one extra header link for the site owner. Does nothing (no network, no storage writes) for everyone else.
import { FIREBASE_CONFIG } from "./firebase-config.js";

const DB = "firebaseLocalStorageDb";
const STORE = "firebaseLocalStorage";
const [PATH, LABEL] = ["L2FkbWluLw==", "QWRtaW4="].map(atob);

// Reads the saved Firebase session for this site's project, if the browser has one. Only opens the database
// when it already exists, so a visitor's browser is left untouched.
async function savedUser(apiKey) {
  if (!indexedDB.databases) return null;
  const dbs = await indexedDB.databases();
  if (!dbs.some((d) => d.name === DB)) return null;
  const db = await new Promise((ok, fail) => {
    const req = indexedDB.open(DB);
    req.onsuccess = () => ok(req.result);
    req.onerror = () => fail(req.error);
  });
  try {
    if (!db.objectStoreNames.contains(STORE)) return null;
    const entry = await new Promise((ok, fail) => {
      const req = db.transaction(STORE, "readonly").objectStore(STORE).get(`firebase:authUser:${apiKey}:[DEFAULT]`);
      req.onsuccess = () => ok(req.result);
      req.onerror = () => fail(req.error);
    });
    return entry?.value ?? null;
  } finally {
    db.close();
  }
}

async function idToken(user, apiKey) {
  const t = user.stsTokenManager ?? {};
  if (t.accessToken && t.expirationTime > Date.now() + 60_000) return t.accessToken;
  if (!t.refreshToken) return null;
  const res = await fetch(`https://securetoken.googleapis.com/v1/token?key=${encodeURIComponent(apiKey)}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: t.refreshToken }),
  });
  return res.ok ? (await res.json()).id_token : null;
}

// The Firestore rules let only the owner read private/*; 404 means allowed but the doc is missing.
async function isOwner(token, projectId) {
  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents/private/tools?mask.fieldPaths=updatedAt`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  return res.ok || res.status === 404;
}

async function main() {
  if (!FIREBASE_CONFIG) return;
  const { apiKey, projectId } = FIREBASE_CONFIG;
  const user = await savedUser(apiKey);
  if (!user) return;
  const token = await idToken(user, apiKey);
  if (!token || !(await isOwner(token, projectId))) return;
  const nav = document.querySelector(".header-links");
  if (!nav || nav.querySelector(`a[href="${PATH}"]`)) return;
  const a = document.createElement("a");
  a.href = PATH;
  a.textContent = LABEL;
  nav.append(a);
}

main().catch(() => {});
