// Firestore storage for the Documents vault. Every document this writes is ciphertext except vault_meta (salts,
// wrapped keys, the inbox public key) and vault_scan (Gmail message ids already read, counts, times).
//
// Owner-only docs (admin/firestore.rules → private/{doc}):
//   private/vault_meta         { json: meta from crypto.createVault }
//   private/vault_index[_N]    the whole vault (items, pending Gmail finds, dismissed, settings) as one AES-GCM
//                              ciphertext, split into ~900 KB parts: vault_index { iv, ct, n }, vault_index_1 { ct }, …
//   private/vault_f_<id>[_N]   one attached file (photo, PDF) the same way, sealed as "vault:file:<id>"
//   private/vault_inbox        { json: { items: [{ id, epk, iv, ct }] } } findings the daily Gmail job sealed to the
//                              inbox public key; the page moves them into the index and removes them
//   private/vault_scan         { json: { seen: [gmail message ids], scannedAt, by, read, found } }

import * as owner from "../owner.js";
import { seal, open, toB64, fromB64 } from "./crypto.js";

const PART = 900000; // characters of base64 per Firestore doc (the limit is 1 MiB per doc)

async function readJson(id) {
  const d = await owner.readDoc("private", id);
  if (!d?.json) return null;
  try {
    return JSON.parse(d.json);
  } catch {
    return null;
  }
}
const writeJson = (id, data) => owner.writeDoc("private", id, { json: JSON.stringify(data) });

export const readMeta = () => readJson("vault_meta");
export const writeMeta = (meta) => writeJson("vault_meta", meta);
export const readScan = () => readJson("vault_scan");
export const writeScan = (s) => writeJson("vault_scan", s);
export const readInbox = async () => (await readJson("vault_inbox"))?.items || [];
export const writeInbox = (items) => writeJson("vault_inbox", { items });

// ---------- sealed blobs split across docs ----------

async function putBlob(base, key, bytes, label) {
  const box = await seal(key, bytes, label);
  const parts = box.ct.match(new RegExp(`.{1,${PART}}`, "gs")) || [""];
  const old = (await owner.readDoc("private", base).catch(() => null))?.n || 1;
  for (let i = parts.length - 1; i >= 1; i--) await owner.writeDoc("private", `${base}_${i}`, { ct: parts[i] });
  await owner.writeDoc("private", base, { iv: box.iv, ct: parts[0], n: parts.length });
  for (let i = parts.length; i < old; i++) await owner.deleteDoc("private", `${base}_${i}`).catch(() => {});
}

async function getBlob(base, key, label) {
  const head = await owner.readDoc("private", base);
  if (!head) return null;
  const rest = await Promise.all(Array.from({ length: (head.n || 1) - 1 }, (_, i) => owner.readDoc("private", `${base}_${i + 1}`)));
  return open(key, { iv: head.iv, ct: [head.ct, ...rest.map((d) => d?.ct || "")].join("") }, label);
}

async function dropBlob(base) {
  const head = await owner.readDoc("private", base).catch(() => null);
  for (let i = 1; i < (head?.n || 1); i++) await owner.deleteDoc("private", `${base}_${i}`).catch(() => {});
  await owner.deleteDoc("private", base).catch(() => {});
}

const te = new TextEncoder();
const td = new TextDecoder();

export async function readIndex(dek) {
  const bytes = await getBlob("vault_index", dek, "vault:index");
  return bytes ? JSON.parse(td.decode(bytes)) : null;
}
export const writeIndex = (dek, index) => putBlob("vault_index", dek, te.encode(JSON.stringify(index)), "vault:index");

const fileDoc = (id) => `vault_f_${String(id).replace(/[^a-z0-9]/gi, "")}`;
export const readFile = (dek, id) => getBlob(fileDoc(id), dek, `vault:file:${id}`);
export const writeFile = (dek, id, bytes) => putBlob(fileDoc(id), dek, bytes, `vault:file:${id}`);
export const deleteFile = (id) => dropBlob(fileDoc(id));

// ---------- encrypted backup (ciphertext only) and wiping ----------

// A JSON file of the raw Firestore docs: still encrypted, opens with the same passphrase or recovery key.
export async function backup() {
  const docs = {};
  for (const { id, data } of await owner.listDocs("private", "vault_")) {
    if (id === "vault_inbox") continue;
    delete data.updatedAt;
    docs[id] = data;
  }
  return { kind: "patmendus-vault-backup", v: 1, at: new Date().toISOString(), docs };
}

export async function restore(file) {
  if (file?.kind !== "patmendus-vault-backup" || !file.docs?.vault_meta) throw new Error("That isn't a vault backup file.");
  await wipe();
  for (const [id, d] of Object.entries(file.docs)) {
    if (!/^vault_[a-z0-9_]+$/i.test(id)) continue;
    await owner.writeDoc("private", id, d);
  }
}

// Deletes every vault doc (works while locked, for a forgotten passphrase and recovery key).
export async function wipe() {
  for (const { id } of await owner.listDocs("private", "vault_")) await owner.deleteDoc("private", id);
}

export { toB64, fromB64 };
