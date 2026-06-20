// ---------------------------------------------------------------------------
// Per-namespace API tokens for the agent-to-agent ("portable memory") surface.
//
// The first-party web UI stays open for the public demo. Programmatic access by OTHER
// agents (e.g. a Hermes agent saving/recalling a user's WC-2026 memories) is token-gated:
// only the holder of a namespace's token can read or write it through /api/agent/*.
//
// Model — trust on first use (TOFU): the first mint for a namespace CLAIMS it; minting
// again requires presenting the current token (a rotation). This is a real, explainable
// access model and a strict improvement over the fully-open endpoints. Documented limits:
//   - a namespace nobody has claimed yet can be claimed by the first caller;
//   - the legacy first-party endpoints (/api/chat, /api/memories, …) remain open — hardening
//     those is tracked separately.
// Upgrade path: issue tokens against a Sui wallet signature (users already connect a wallet),
// which removes the TOFU window entirely.
//
// Only sha-256 HASHES of tokens are stored — the plaintext token is shown to the caller once.
// ---------------------------------------------------------------------------
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const KEYS_FILE = path.join(DATA_DIR, 'agent-keys.json');

let keys = {}; // ns -> { hash, created, rotated }
try {
  keys = JSON.parse(fs.readFileSync(KEYS_FILE, 'utf8'));
} catch {
  keys = {};
}
function save() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(KEYS_FILE, JSON.stringify(keys));
}

const sha = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const newToken = () => 'inlet_sk_' + crypto.randomBytes(24).toString('base64url');

export function isClaimed(ns) {
  return Boolean(keys[ns]);
}

// Mint a token for a namespace. Unclaimed → claim it. Claimed → require the current token to
// rotate. Returns { token, namespace, rotated } or { error, code }.
export function mint(ns, presentedToken) {
  const existing = keys[ns];
  if (existing) {
    if (!presentedToken || existing.hash !== sha(presentedToken)) {
      return { error: 'namespace already claimed — present its current token to rotate', code: 409 };
    }
    const token = newToken();
    keys[ns] = { hash: sha(token), created: existing.created, rotated: new Date().toISOString() };
    save();
    return { token, namespace: ns, rotated: true };
  }
  const token = newToken();
  keys[ns] = { hash: sha(token), created: new Date().toISOString(), rotated: null };
  save();
  return { token, namespace: ns, rotated: false };
}

// Resolve which namespace a bearer token authorizes, or null if unknown.
export function nsForToken(token) {
  if (!token) return null;
  const h = sha(token);
  for (const ns of Object.keys(keys)) if (keys[ns].hash === h) return ns;
  return null;
}
