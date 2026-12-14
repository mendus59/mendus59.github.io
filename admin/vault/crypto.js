// Encryption for the Documents vault (/admin/vault/). Runs in the browser and in Node 22 (both have WebCrypto), and
// has no other dependencies. Firestore only ever receives what these functions output: ciphertext, salts, IVs and a
// public key. Nothing here is secret; the security comes from the passphrase and the keys it unlocks.
//
// Keys
//   passphrase --PBKDF2-SHA256, 600,000 rounds, random salt--> KEK (never stored)
//   recovery key (random 160 bits, shown once) --PBKDF2--> recovery KEK (never stored)
//   DEK: a random AES-256-GCM key that encrypts everything. Stored only wrapped (AES-GCM) by the KEK and by the
//        recovery KEK, so changing the passphrase re-wraps the DEK instead of re-encrypting the vault.
//   Inbox key pair: ECDH P-256. The public key is stored as-is so the daily Gmail job can encrypt what it finds
//        (ECIES: ephemeral ECDH + HKDF-SHA256 + AES-256-GCM); the private key is stored encrypted with the DEK, so only
//        an unlocked browser can read the inbox. The job can add to the inbox but can't read the vault or the inbox.
// Every AES-GCM ciphertext is bound to what it is (additional data like "vault:index" or "vault:file:<id>:<part>"),
// so a ciphertext can't be swapped into another slot without failing to decrypt.

const subtle = globalThis.crypto.subtle;
const enc = new TextEncoder();
const dec = new TextDecoder();

export const KDF_ROUNDS = 600000; // OWASP's 2023 figure for PBKDF2-HMAC-SHA256
export const VERSION = 1;

// ---------- bytes ----------

export const rand = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n));

export function toB64(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = "";
  for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(bin);
}
export function fromB64(s) {
  const bin = atob(String(s || ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
const aad = (label) => enc.encode(String(label));

// ---------- AES-GCM ----------

export async function seal(key, bytes, label) {
  const iv = rand(12);
  const ct = await subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad(label) }, key, bytes);
  return { iv: toB64(iv), ct: toB64(ct) };
}
export async function open(key, box, label) {
  const pt = await subtle.decrypt({ name: "AES-GCM", iv: fromB64(box.iv), additionalData: aad(label) }, key, fromB64(box.ct));
  return new Uint8Array(pt);
}
export const sealJson = (key, obj, label) => seal(key, enc.encode(JSON.stringify(obj)), label);
export const openJson = async (key, box, label) => JSON.parse(dec.decode(await open(key, box, label)));

// ---------- passphrase and recovery key ----------

async function kek(secret, salt, rounds) {
  const base = await subtle.importKey("raw", enc.encode(secret.normalize("NFKC")), "PBKDF2", false, ["deriveKey"]);
  return subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt, iterations: rounds }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

// Recovery keys look like "K7QM-2XRA-...": 32 Crockford base32 characters (160 bits), so they can be typed back in.
const B32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export function newRecoveryKey() {
  const r = rand(20);
  let bits = 0,
    val = 0,
    out = "";
  for (const b of r) {
    val = (val << 8) | b;
    bits += 8;
    while (bits >= 5) out += B32[(val >>> (bits -= 5)) & 31];
  }
  return out.match(/.{4}/g).join("-");
}
export const normalizeRecovery = (s) =>
  String(s || "")
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");

// A rough strength check: the passphrase is the only thing between a copy of the ciphertext and the documents.
export function passphraseProblem(p) {
  const s = String(p || "");
  if (s.length < 12) return "Use at least 12 characters (four or more random words works well).";
  if (new Set(s.toLowerCase()).size < 6) return "Too repetitive. Mix in more different characters or words.";
  if (/^(?:password|passphrase|letmein|qwerty|123456)/i.test(s)) return "That starts like a common password. Pick something else.";
  return "";
}

async function wrapDek(dekRaw, secret, rounds, label) {
  const salt = rand(16);
  return { salt: toB64(salt), rounds, ...(await seal(await kek(secret, salt, rounds), dekRaw, label)) };
}
async function unwrapDek(wrapped, secret, label) {
  return open(await kek(secret, fromB64(wrapped.salt), wrapped.rounds), wrapped, label);
}
const importDek = (raw, extractable = false) => subtle.importKey("raw", raw, { name: "AES-GCM" }, extractable, ["encrypt", "decrypt"]);

// ---------- inbox key pair (ECIES) ----------

const EC = { name: "ECDH", namedCurve: "P-256" };

async function hkdfKey(shared, salt, label) {
  const base = await subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  return subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt, info: enc.encode(label) }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

// Encrypts an object to the vault's public key (used by the daily Gmail job and the page's own Gmail scan).
export async function sealTo(publicJwk, obj) {
  const pub = await subtle.importKey("jwk", publicJwk, EC, false, []);
  const eph = await subtle.generateKey(EC, true, ["deriveBits"]);
  const shared = await subtle.deriveBits({ name: "ECDH", public: pub }, eph.privateKey, 256);
  const epk = await subtle.exportKey("raw", eph.publicKey);
  const key = await hkdfKey(shared, new Uint8Array(epk), "vault:inbox");
  return { epk: toB64(epk), ...(await sealJson(key, obj, "vault:inbox")) };
}
export async function openFrom(privateKey, box) {
  const epkRaw = fromB64(box.epk);
  const epk = await subtle.importKey("raw", epkRaw, EC, false, []);
  const shared = await subtle.deriveBits({ name: "ECDH", public: epk }, privateKey, 256);
  return openJson(await hkdfKey(shared, epkRaw, "vault:inbox"), box, "vault:inbox");
}

// ---------- vault meta (the one plaintext-shaped doc: salts, wrapped keys, public key) ----------

// Makes a new vault. Returns { meta (to store), keys (kept in memory while unlocked), recoveryKey (show once) }.
export async function createVault(passphrase) {
  const dekRaw = rand(32);
  const dek = await importDek(dekRaw);
  const recoveryKey = newRecoveryKey();
  const pair = await subtle.generateKey(EC, true, ["deriveBits"]);
  const publicJwk = await subtle.exportKey("jwk", pair.publicKey);
  const pkcs8 = await subtle.exportKey("pkcs8", pair.privateKey);
  const meta = {
    v: VERSION,
    byPass: await wrapDek(dekRaw, passphrase, KDF_ROUNDS, "vault:dek:pass"),
    byRecovery: await wrapDek(dekRaw, normalizeRecovery(recoveryKey), 100000, "vault:dek:recovery"),
    inboxPublic: publicJwk,
    inboxPrivate: await seal(dek, new Uint8Array(pkcs8), "vault:inbox-private"),
    // The public key, sealed with the DEK: an unlocked page checks it matches, so a swapped public key gets noticed.
    inboxPublicCheck: await sealJson(dek, publicJwk, "vault:inbox-public"),
    createdAt: new Date().toISOString(),
  };
  dekRaw.fill(0);
  return { meta, keys: { dek, inbox: await subtle.importKey("pkcs8", pkcs8, EC, false, ["deriveBits"]) }, recoveryKey };
}

const sameJwk = (a, b) => a && b && a.kty === b.kty && a.crv === b.crv && a.x === b.x && a.y === b.y;

// Unlocks with the passphrase (how = "pass") or the recovery key (how = "recovery"). Throws "wrong" on a bad secret.
export async function unlock(meta, secret, how = "pass") {
  let raw;
  try {
    raw = how === "recovery" ? await unwrapDek(meta.byRecovery, normalizeRecovery(secret), "vault:dek:recovery") : await unwrapDek(meta.byPass, secret, "vault:dek:pass");
  } catch {
    throw new Error("wrong");
  }
  const dek = await importDek(raw);
  raw.fill(0);
  const pkcs8 = await open(dek, meta.inboxPrivate, "vault:inbox-private");
  const inbox = await subtle.importKey("pkcs8", pkcs8, EC, false, ["deriveBits"]);
  const pubOk = sameJwk(await openJson(dek, meta.inboxPublicCheck, "vault:inbox-public").catch(() => null), meta.inboxPublic);
  return { keys: { dek, inbox }, pubOk };
}

// New passphrase (and, if asked, a new recovery key). Needs the current passphrase or recovery key.
export async function rewrap(meta, secret, how, newPassphrase, newRecovery = false) {
  let raw;
  try {
    raw = how === "recovery" ? await unwrapDek(meta.byRecovery, normalizeRecovery(secret), "vault:dek:recovery") : await unwrapDek(meta.byPass, secret, "vault:dek:pass");
  } catch {
    throw new Error("wrong");
  }
  const out = { ...meta, byPass: await wrapDek(raw, newPassphrase, KDF_ROUNDS, "vault:dek:pass") };
  let recoveryKey = null;
  if (newRecovery) {
    recoveryKey = newRecoveryKey();
    out.byRecovery = await wrapDek(raw, normalizeRecovery(recoveryKey), 100000, "vault:dek:recovery");
  }
  // Re-seal the public key check too, in case the old meta was from a page that didn't have one.
  const dek = await importDek(raw);
  out.inboxPublicCheck = await sealJson(dek, meta.inboxPublic, "vault:inbox-public");
  raw.fill(0);
  return { meta: out, recoveryKey };
}

// A fresh inbox key pair for an unlocked vault (Security → "Reset the Gmail inbox key"). Returns the meta fields to
// replace and the new private key for this session.
export async function newInboxKey(dek) {
  const pair = await subtle.generateKey(EC, true, ["deriveBits"]);
  const publicJwk = await subtle.exportKey("jwk", pair.publicKey);
  const pkcs8 = await subtle.exportKey("pkcs8", pair.privateKey);
  return {
    fields: { inboxPublic: publicJwk, inboxPrivate: await seal(dek, new Uint8Array(pkcs8), "vault:inbox-private"), inboxPublicCheck: await sealJson(dek, publicJwk, "vault:inbox-public") },
    inbox: await subtle.importKey("pkcs8", pkcs8, EC, false, ["deriveBits"]),
  };
}
