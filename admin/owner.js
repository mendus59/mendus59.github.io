// Google sign-in and the owner's Firestore data (private tools, saved GitHub token, featured picks).
// The Firebase SDK loads only on the admin page. Firestore rules (admin/firestore.rules) restrict every private
// document to the owner's UID, so this file decides nothing about access; it just calls Firebase.

import { FIREBASE_CONFIG } from "../assets/firebase-config.js";

const SDK = "https://www.gstatic.com/firebasejs/10.14.1";
let fb = null; // { auth, db, api }

export const configured = !!FIREBASE_CONFIG;

export async function initOwner(onUser) {
  const [app, auth, fs] = await Promise.all([
    import(`${SDK}/firebase-app.js`),
    import(`${SDK}/firebase-auth.js`),
    import(`${SDK}/firebase-firestore.js`),
  ]);
  const a = app.initializeApp(FIREBASE_CONFIG);
  fb = { auth: auth.getAuth(a), db: fs.getFirestore(a), authApi: auth, fs };
  auth.onAuthStateChanged(fb.auth, (user) => {
    setPublicAdminLink(!!user);
    return onUser(user);
  });
}

// Tells patmendus.com (a different origin) to show or hide its "Admin" header link, through a hidden frame of
// assets/owner-flag.html. Only a yes/no flag crosses over; the sign-in itself never leaves this origin.
const PUBLIC_SITE = "https://patmendus.com";
function setPublicAdminLink(on) {
  const want = on ? "1" : "0";
  if (sessionStorage.getItem("owner.linkSent") === want) return;
  if (!/^https:\/\/admin\.patmendus\.com$/.test(location.origin)) return;
  const frame = document.createElement("iframe");
  frame.hidden = true;
  frame.src = `${PUBLIC_SITE}/assets/owner-flag.html`;
  const done = (event) => {
    if (event.origin !== PUBLIC_SITE || event.data !== "owner-link:done") return;
    sessionStorage.setItem("owner.linkSent", want);
    window.removeEventListener("message", done);
    frame.remove();
  };
  window.addEventListener("message", done);
  frame.onload = () => frame.contentWindow.postMessage(on ? "owner-link:on" : "owner-link:off", PUBLIC_SITE);
  setTimeout(() => frame.remove(), 15000);
  document.body.append(frame);
}

export function signInWithGoogle() {
  const { authApi, auth } = fb;
  const provider = new authApi.GoogleAuthProvider();
  provider.setCustomParameters({ prompt: "select_account" });
  return authApi.signInWithPopup(auth, provider);
}

export const signOutGoogle = () => fb.authApi.signOut(fb.auth);

const ref = (col, id) => fb.fs.doc(fb.db, col, id);

// Resolves to the document's data (or null if it doesn't exist); rejects with code "permission-denied"
// when this Google account isn't the owner named in the rules.
export async function readDoc(col, id) {
  const snap = await fb.fs.getDoc(ref(col, id));
  return snap.exists() ? snap.data() : null;
}

export const writeDoc = (col, id, data) =>
  fb.fs.setDoc(ref(col, id), { ...data, updatedAt: fb.fs.serverTimestamp() });

export const deleteDoc = (col, id) => fb.fs.deleteDoc(ref(col, id));

// A short-lived Google OAuth access token for one extra scope (for example Gmail), asked for in a popup on top of the
// existing sign-in. Nothing is saved to Firestore: the token lives in this tab's sessionStorage until it expires (~1 hour).
export async function googleAccessToken(scope, key) {
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) || "null");
    if (saved && saved.exp > Date.now() + 60000) return saved.token;
  } catch {}
  const { authApi, auth } = fb;
  const provider = new authApi.GoogleAuthProvider();
  provider.addScope(scope);
  provider.setCustomParameters({ login_hint: auth.currentUser?.email || "" });
  const res = await authApi.reauthenticateWithPopup(auth.currentUser, provider);
  const token = authApi.GoogleAuthProvider.credentialFromResult(res)?.accessToken;
  if (!token) throw new Error("Google didn't return an access token.");
  try {
    sessionStorage.setItem(key, JSON.stringify({ token, exp: Date.now() + 55 * 60000 }));
  } catch {}
  return token;
}

export function forgetAccessToken(key) {
  try {
    sessionStorage.removeItem(key);
  } catch {}
}

// Ids of the documents in `col` whose id starts with `prefix` (a range query on the id, so only those are read).
export async function listDocs(col, prefix) {
  const { fs, db } = fb;
  const q = fs.query(fs.collection(db, col), fs.where(fs.documentId(), ">=", prefix), fs.where(fs.documentId(), "<", prefix + ""));
  const snap = await fs.getDocs(q);
  return snap.docs.map((d) => ({ id: d.id, data: d.data() }));
}
