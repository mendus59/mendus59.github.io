// The admin moved to its own origin, https://admin.patmendus.com, so the project sites on patmendus.com can't reach
// its sign-in. pages.yml serves this file from every old /admin/ page once the new address
// is live (the old /admin/ pages only). It forgets the admin's old Firebase sign-in on this origin (only the admin's key: the project apps keep
// their own sign-ins), drops the weather cache that held a location, and sends old admin links to the new address.
import { FIREBASE_CONFIG } from "./firebase-config.js";

const NEW_ORIGIN = "https://admin.patmendus.com";

async function forgetOldSession() {
  if (!FIREBASE_CONFIG || !indexedDB.databases) return;
  const dbs = await indexedDB.databases();
  if (!dbs.some((d) => d.name === "firebaseLocalStorageDb")) return;
  const db = await new Promise((ok, fail) => {
    const req = indexedDB.open("firebaseLocalStorageDb");
    req.onsuccess = () => ok(req.result);
    req.onerror = () => fail(req.error);
  });
  try {
    if (!db.objectStoreNames.contains("firebaseLocalStorage")) return;
    await new Promise((ok) => {
      const tx = db.transaction("firebaseLocalStorage", "readwrite");
      tx.objectStore("firebaseLocalStorage").delete(`firebase:authUser:${FIREBASE_CONFIG.apiKey}:[DEFAULT]`);
      tx.oncomplete = tx.onerror = tx.onabort = () => ok();
    });
  } finally {
    db.close();
  }
}

function forgetCaches() {
  for (let i = localStorage.length - 1; i >= 0; i--) {
    const k = localStorage.key(i);
    if (k && k.startsWith("wxClim:")) localStorage.removeItem(k);
  }
}

try {
  forgetCaches();
} catch {}
await forgetOldSession().catch(() => {});
if (location.pathname.startsWith("/admin")) {
  location.replace(NEW_ORIGIN + location.pathname + location.search + location.hash);
}
