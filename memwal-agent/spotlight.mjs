// ---------------------------------------------------------------------------
// Spotlight: the cross-user "shared memory" read layer.
//
// Every user is an isolated Walrus namespace. This module is the only place that
// reads ACROSS those namespaces, so the rules live in one spot:
//   - The aggregate win-rate ranking is public (it is the leaderboard).
//   - A user's INDIVIDUAL calls are private by default. Another user can only
//     inspect them if the owner has explicitly opted in (the sharing toggle).
// Each surfaced call carries its Walrus blob id, so anything one user shows another
// is provable on-chain — that is the whole point of putting it on Walrus.
// ---------------------------------------------------------------------------
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nsFor } from './lib.mjs';
import { loadSettleState } from './settle.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PREFS_FILE = path.join(DATA_DIR, 'share-prefs.json');

// Must match settle.mjs's statement hash exactly, so "already settled" lines up.
const hashOf = (text) => crypto.createHash('sha1').update(String(text)).digest('hex').slice(0, 12);

// --- Sharing preferences (private by default) --------------------------------
let prefs = {};
try {
  prefs = JSON.parse(fs.readFileSync(PREFS_FILE, 'utf8'));
} catch {
  prefs = {};
}
export function isShared(ns) {
  return prefs[ns]?.share === true;
}
export function getSharing(ns) {
  return { namespace: ns, share: isShared(ns), updated_at: prefs[ns]?.at || null };
}
export function setSharing(ns, share) {
  prefs[ns] = { share: Boolean(share), at: new Date().toISOString() };
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(PREFS_FILE, JSON.stringify(prefs));
  return getSharing(ns);
}

// --- Win-rate ranking --------------------------------------------------------
// `isPlayer` and `computeRecord` are injected so this module never re-derives the
// "which namespaces are real users" rule that server.mjs already owns.
export function winrateRows(log, { isPlayer, computeRecord, minSettled = 3, limit = 10 } = {}) {
  const rows = [];
  for (const ns of Object.keys(log)) {
    if (!isPlayer(ns)) continue;
    const entries = log[ns] || [];
    if (!entries.length) continue;
    const rec = computeRecord(entries);
    if (rec.settled < minSettled) continue;
    rows.push({
      name: ns,
      hits: rec.hits,
      misses: rec.misses,
      settled: rec.settled,
      winRate: Math.round((rec.hits / rec.settled) * 100),
      shared: isShared(ns),
      last_active: entries[0]?.at || null,
    });
  }
  rows.sort((a, b) => b.winRate - a.winRate || b.settled - a.settled || b.hits - a.hits);
  return rows.slice(0, limit);
}

function mentionsTeam(text, teamsSet) {
  if (!teamsSet || !teamsSet.size) return true; // no fixture context → don't over-filter
  const t = String(text).toLowerCase();
  for (const name of teamsSet) if (name && t.includes(name)) return true;
  return false;
}

// A user's OPEN calls: their own raw predictions (no agent-written source tag) that the
// settler has not yet resolved, optionally narrowed to ones about upcoming fixtures. Newest
// first, each with its blob id. Independent of win rate — you can inspect a sharer's calls
// whatever their record.
export function openCallsFor(ns, entries = [], { upcomingTeams = null, limit = 8 } = {}) {
  const state = loadSettleState();
  const settled = new Set(state.settled?.[ns] || []);
  const calls = [];
  for (const e of entries) {
    if (!e || !e.text || e.source) continue; // raw user predictions only
    if (settled.has(hashOf(e.text))) continue; // already resolved by a real result
    if (!mentionsTeam(e.text, upcomingTeams)) continue;
    calls.push({ text: e.text, blob_id: e.blob_id || null, at: e.at || null });
    if (calls.length >= limit) break;
  }
  return calls;
}

// Compose a row per top predictor: ranking is always public; the calls behind it are only
// included when that user opted in, otherwise just a hidden count so the UI can say "(N private)".
export function spotlight(log, opts) {
  const { upcomingTeams = null } = opts || {};
  const rows = winrateRows(log, opts).map((r) => {
    const calls = openCallsFor(r.name, log[r.name] || [], { upcomingTeams, limit: 6 });
    if (r.shared) return { ...r, open_calls: calls, hidden_calls: 0 };
    return { ...r, open_calls: null, hidden_calls: calls.length };
  });
  return { min_settled: opts?.minSettled ?? 3, rows };
}

// ---------------------------------------------------------------------------
// Chat intent → a CROSS-USER INTEL block injected into the system prompt, so the
// agent can answer "who's the best predictor?" and "what is Vela calling next?"
// in-character, with blob-id proof, while never leaking a private user's calls.
// Returns { block, used } — `used` carries the blob ids so a later UI can render chips.
// ---------------------------------------------------------------------------
const WINRATE_RE =
  /\b(?:highest|best|top|hottest|most\s+accurate)\b[^.?!]*\b(?:win\s?rate|record|predictor|predictors|accuracy|user|users)\b|\bwho(?:'s| is| has)\b[^.?!]*\b(?:winning|best|hottest|most accurate|highest win)\b|\bbest predictor\b|\bleaderboard\b/i;

function extractLookupName(message) {
  const m = String(message);
  const a = m.match(/(?:what|how|who)\s+(?:do|does|is|are|did)\s+([a-z0-9][a-z0-9 _-]{1,30}?)\s+(?:predict|predicting|calling|picking|pick|think|thinks|betting|bet|going\s+for|say|saying)/i);
  if (a) return a[1].trim();
  const b = m.match(/\b([a-z0-9][a-z0-9_-]{1,30})['’]s\s+(?:prediction|predictions|pick|picks|call|calls|bet|bets|take|takes)\b/i);
  if (b) return b[1].trim();
  return null;
}

export function buildSpotlightContext(message, { log, isPlayer, computeRecord, selfNs, upcomingTeams, minSettled = 3 } = {}) {
  const out = { block: '', used: [] };
  const parts = [];

  if (WINRATE_RE.test(message)) {
    const rows = winrateRows(log, { isPlayer, computeRecord, minSettled, limit: 5 });
    if (rows.length) {
      parts.push(
        'Top predictors by settled win rate (public ranking):\n' +
          rows.map((r) => `- ${r.name}: ${r.winRate}% win rate (${r.hits}/${r.settled} settled)${r.shared ? '' : ' — calls private'}`).join('\n')
      );
    } else {
      parts.push(`No user has at least ${minSettled} settled calls yet, so there is no win-rate ranking to give.`);
    }
  }

  const name = extractLookupName(message);
  if (name) {
    const ns = nsFor(name);
    if (ns && ns !== selfNs && isPlayer(ns) && (log[ns] || []).length) {
      if (isShared(ns)) {
        const calls = openCallsFor(ns, log[ns], { upcomingTeams, limit: 6 });
        if (calls.length) {
          parts.push(
            `${ns} shares their calls publicly. Their open predictions (each provable on Walrus — cite the blob id):\n` +
              calls.map((c) => `- "${c.text}"${c.blob_id ? ` [blob:${c.blob_id}]` : ' [blob pending]'}`).join('\n')
          );
          out.used = calls.map((c) => ({ name: ns, text: c.text, blob_id: c.blob_id }));
        } else {
          parts.push(`${ns} shares their calls, but has no open predictions on upcoming matches right now.`);
        }
      } else {
        parts.push(`${ns} keeps their predictions PRIVATE. You cannot see or reveal their individual calls — do not invent any. You may still mention their public win rate if asked.`);
      }
    }
  }

  if (parts.length) {
    out.block =
      '\n\nCROSS-USER INTEL — other users of inlet (this is the shared-memory feature). Use it ONLY when the user asks about other predictors. ' +
      'When you reveal a shared call, quote it and include its Walrus blob id as proof. NEVER reveal a user marked PRIVATE:\n' +
      parts.join('\n\n');
  }
  return out;
}
