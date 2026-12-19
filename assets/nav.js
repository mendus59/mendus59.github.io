// Public pages: shows an "Admin" header link in the owner's browser only. The admin lives on its own origin
// (https://admin.patmendus.com), so nothing here can see its sign-in. Instead, signing in there drops a harmless
// flag into this site's localStorage through assets/owner-flag.html (and signing out removes it). The flag grants
// nothing: anyone who sets it by hand just sees a link to a sign-in page only the owner can pass.
// It also forgets the admin's old sign-in from before the move, if this browser still holds it.
import { FIREBASE_CONFIG } from "./firebase-config.js";

const FLAG = "owner.adminLink";
const ADMIN = "https://admin.patmendus.com/admin/";

function addLink() {
  if (localStorage.getItem(FLAG) !== "1") return;
  const nav = document.querySelector(".header-links");
  if (!nav || nav.querySelector(`a[href="${ADMIN}"]`)) return;
  const a = document.createElement("a");
  a.href = ADMIN;
  a.textContent = "Admin";
  nav.append(a);
}

// The pre-move admin kept its Firebase session on this origin. Delete only that key; the project apps that also
// use Firebase keep their own sign-ins.
async function forgetOldSession() {
  if (!FIREBASE_CONFIG || !indexedDB.databases) return;
  if (!(await indexedDB.databases()).some((d) => d.name === "firebaseLocalStorageDb")) return;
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

try {
  addLink();
  for (let i = localStorage.length - 1; i >= 0; i--) {
    const k = localStorage.key(i);
    if (k && k.startsWith("wxClim:")) localStorage.removeItem(k);
  }
} catch {}
forgetOldSession().catch(() => {});
