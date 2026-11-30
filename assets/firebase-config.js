// Firebase web config for the admin's Google sign-in and the featured picks. These values are meant to be public:
// Firestore's security rules (admin/firestore.rules) decide who can read or write anything.
// Without it (null) the admin shows setup steps and the site falls back to the "featured" flags in data/projects.json.
export const FIREBASE_CONFIG = {
  apiKey: "AIzaSyD--0wplYXAWAbIjg3XNdzTy04wQHvhAfg",
  authDomain: "personalwebsiteprivate.firebaseapp.com",
  projectId: "personalwebsiteprivate",
  storageBucket: "personalwebsiteprivate.firebasestorage.app",
  messagingSenderId: "300078311010",
  appId: "1:300078311010:web:38ac236ac48af8ed0bd33b",
};
