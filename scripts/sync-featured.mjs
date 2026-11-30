#!/usr/bin/env node
// Copies the admin's three featured picks (Firestore public/featured, publicly readable) into the "featured" flags
// in data/projects.json, so the fallback the public page uses when Firebase can't be reached matches what's live.
// Does nothing if Firebase isn't configured, the doc is missing, or the request fails.
//
//   node scripts/sync-featured.mjs

import { readFile, writeFile } from "node:fs/promises";
import { FIREBASE_CONFIG } from "../assets/firebase-config.js";

const DATA = new URL("../data/projects.json", import.meta.url);

if (!FIREBASE_CONFIG) {
  console.log("Firebase isn't configured; featured flags left as they are.");
  process.exit(0);
}
const { projectId, apiKey } = FIREBASE_CONFIG;
const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents/public/featured?key=${encodeURIComponent(apiKey)}`;
let slugs = [];
try {
  const res = await fetch(url);
  if (res.ok) slugs = ((await res.json()).fields?.slugs?.arrayValue?.values ?? []).map((v) => v.stringValue).filter(Boolean);
  else console.log(`Firestore answered ${res.status}; featured flags left as they are.`);
} catch (err) {
  console.log(`Couldn't reach Firestore (${err.message}); featured flags left as they are.`);
}
if (!slugs.length) process.exit(0);

const text = await readFile(DATA, "utf8");
const projects = JSON.parse(text);
let changed = 0;
for (const p of projects) {
  const want = slugs.includes(p.slug);
  if (want === !!p.featured) continue;
  if (want) p.featured = true;
  else delete p.featured;
  changed++;
}
if (!changed) {
  console.log(`Featured flags already match: ${slugs.join(", ")}.`);
  process.exit(0);
}
await writeFile(DATA, JSON.stringify(projects, null, 2) + "\n"); // same layout as the other sync scripts
console.log(`Featured is now ${slugs.join(", ")} (${changed} card${changed === 1 ? "" : "s"} changed).`);
