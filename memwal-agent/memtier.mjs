// The hot memory tier: the Rust walrus-memory-backend (axum + Postgres/pgvector) running
// locally on the VPS. Walrus Memory stays the permanent, portable source of truth; this
// tier exists for SPEED and AVAILABILITY — recall in milliseconds instead of seconds, a
// new memory recallable instantly instead of after relayer indexing, and zero pressure
// on the relayer's weighted-request budget (30/min, 500/hour), which live chat traffic
// otherwise has to share with background writes.
//
// Enabled with MEMORY_TIER=hybrid. Every failure degrades to the Walrus path, so the
// tier can never make the agent worse than Walrus-only.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const USERS_FILE = path.join(DATA_DIR, 'tier-users.json');

const BASE = () => (process.env.TIER_URL || 'http://127.0.0.1:19080').replace(/\/$/, '');
const TOKEN = () => process.env.TIER_TOKEN || '';

export const tierEnabled = () => process.env.MEMORY_TIER === 'hybrid' && Boolean(TOKEN());

async function api(route, body) {
  const res = await fetch(BASE() + route, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN()}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(4_000),
  });
  if (!res.ok) throw new Error(`tier ${route} ${res.status}: ${(await res.text()).slice(0, 120)}`);
  return res.json();
}

// Namespace -> Rust user UUID, cached on disk. The Rust side upserts on external_ref, so
// re-resolving after a cache loss is harmless.
let users = null;
function loadUsers() {
  if (!users) {
    try {
      users = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
    } catch {
      users = {};
    }
  }
  return users;
}
async function userIdFor(ns) {
  const map = loadUsers();
  if (map[ns]) return map[ns];
  const r = await api('/users', { external_ref: ns });
  map[ns] = r.id;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(USERS_FILE, JSON.stringify(map));
  return r.id;
}

const sha1ish = (s) => {
  // Stable idempotency key without pulling in crypto for every call site.
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < s.length; i++) {
    h1 = ((h1 ^ s.charCodeAt(i)) * 0x01000193) >>> 0;
    h2 = ((h2 * 31 + s.charCodeAt(i)) ^ (h2 >>> 7)) >>> 0;
  }
  return h1.toString(16) + h2.toString(16);
};

// Write one memory into the hot tier. Fire-and-forget from the chat path; idempotent so
// the backfill and live writes can overlap safely.
export async function tierWrite(ns, text, { type = 'opinion_fragment', at = null } = {}) {
  const user_id = await userIdFor(ns);
  return api('/memories', {
    user_id,
    session_id: null,
    memory_type: type,
    visibility: 'private',
    claim: text,
    payload: { ns, at },
    confidence: '0.7',
    importance: '0.5',
    sensitivity: 'low',
    source: 'inlet-agent',
    source_ref: ns,
    idempotency_key: sha1ish(ns + '|' + text),
    source_text: null,
    evidence_span: null,
  });
}

// Recall from the hot tier, shaped like a MemWal recall result so chatTurn can use either
// interchangeably. Hits carry no blob_id (the chain link lives in the mirror, keyed by text).
export async function tierRecall(ns, query, limit = 16) {
  const user_id = await userIdFor(ns);
  const r = await api('/recall', {
    user_id,
    session_id: null,
    query,
    // Explicit: the Rust default set omits match_outcome, which is what the shared
    // results namespace is stored as.
    memory_types: ['prediction', 'opinion_fragment', 'calibration', 'meta_memory', 'session_summary', 'match_outcome'],
    include_public: false,
    limit,
  });
  return (r?.hits || []).map((h) => ({
    text: h.memory?.claim ?? '',
    blob_id: null,
    distance: typeof h.score === 'number' ? 1 - h.score : null,
    tier: 'hot',
  }));
}
