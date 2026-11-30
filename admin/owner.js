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
  auth.onAuthStateChanged(fb.auth, onUser);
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
