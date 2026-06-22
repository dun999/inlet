import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { MemWal } from '@mysten-incubation/memwal';
import {
  runPundit,
  runPanel,
  buildDossier,
  profileNsFor,
  nsFor,
  llmChat,
  buildChatSystemPrompt,
  summarizeDigest,
  stripReasoning,
} from './lib.mjs';
import {
  RESULTS_NS,
  syncFixtures,
  loadFixtures,
  finishedMatches,
  todaysFixtures,
  fixturesBlock,
  groupTables,
  recentResultsBlock,
  resultText,
  unseenFinished,
  markSeen,
  parseManualResult,
} from './results.mjs';
import { settleAll, computeRecord, verdictOf, normalizeSettlementText, findResultForPrediction, fixtureKey, settlementPair, pickedSideFor, isUnsettleableCall } from './settle.mjs';
import { selfPredictDue, SELF_NS } from './pundit-self.mjs';
import { startTelegram } from './telegram.mjs';
import { tierEnabled, tierRecall, tierWrite } from './memtier.mjs';
import { spotlight, getSharing, setSharing, buildSpotlightContext } from './spotlight.mjs';
import { createWriteQueue } from './writequeue.mjs';
import { mint as mintAgentKey, nsForToken } from './agentkeys.mjs';
import {
  agentPredictDue,
  agentPickForNext,
  agentBoard,
  agentPicks,
  resolveAgentAlias,
  isAgentNs,
} from './pundit-agents.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8787);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const LOG_FILE = path.join(DATA_DIR, 'memlog.json');
const SEEN_FILE = path.join(DATA_DIR, 'last-seen.json');

if (!process.env.MEMWAL_ACCOUNT_ID || !process.env.MEMWAL_PRIVATE_KEY) {
  console.warn('[memwal] MEMWAL_ACCOUNT_ID / MEMWAL_PRIVATE_KEY are not set — memory calls will fail until configured.');
}

// --- Walrus Memory (MemWal) client. The account id is the on-chain MemWalAccount;
// the delegate key authorizes this agent to read/write its memories. ---
function msSince(start) {
  return Math.round((performance.now() - start) * 100) / 100;
}

const memwal = MemWal.create({
  key: process.env.MEMWAL_PRIVATE_KEY,
  accountId: process.env.MEMWAL_ACCOUNT_ID,
  serverUrl: process.env.MEMWAL_SERVER_URL || 'https://relayer.memory.walrus.xyz',
});

// --- Lightweight display mirror of what we've stored. The source of truth is
// Walrus Memory; this only powers the "what I remember" panel and survives restarts. ---
fs.mkdirSync(DATA_DIR, { recursive: true });
let log = {};
try {
  log = JSON.parse(fs.readFileSync(LOG_FILE, 'utf8'));
} catch {
  log = {};
}
// A row marked `inflight` was mid-write when the process last stopped, so the queue that owned it
// is gone. Demote any such stragglers to plain pending so the write-behind sweep finishes them.
// Also heal rows that carry a real blob id but a stale 'failed'/'pending' status — a write that
// produced a blob DID land on Walrus, so its status must say 'stored', not lie as a failure (the
// false flag that made the UI hang on "retrying" for memories that were already saved).
{
  let migrated = false;
  for (const ns of Object.keys(log)) {
    for (const e of log[ns]) {
      if (e.inflight) {
        delete e.inflight;
        if (!e.blob_id) e.pending = true;
        migrated = true;
      }
      if (e.blob_id && (e.status === 'failed' || e.status === 'pending' || e.pending)) {
        e.status = 'stored';
        delete e.pending;
        migrated = true;
      }
    }
  }
  if (migrated) {
    try {
      fs.writeFileSync(LOG_FILE, JSON.stringify(log));
    } catch {
      /* best-effort heal; the next write persists it anyway */
    }
  }
}
function appendLog(ns, entry) {
  (log[ns] ||= []).unshift(entry);
  log[ns] = log[ns].slice(0, 500);
  fs.writeFileSync(LOG_FILE, JSON.stringify(log));
}

// Create-or-update a mirror row by its stable queue `key`. The write queue calls this across a
// write's lifecycle (queued -> writing/running -> stored|pending|failed) so the row appears in the
// "what I remember" panel immediately and then updates in place — no duplicate rows, and the user's
// own prediction shows in their history the instant they make it, not only when the blob lands.
function upsertMirror(ns, key, patch, { create = false, text, at, meta } = {}) {
  const arr = (log[ns] ||= []);
  let row = arr.find((e) => e.key === key);
  if (!row) {
    if (!create) return;
    row = {
      key,
      text,
      at,
      blob_id: null,
      id: null,
      ...(meta?.source ? { source: meta.source } : {}),
      ...(meta?.verdict ? { verdict: meta.verdict } : {}),
    };
    arr.unshift(row);
    log[ns] = arr.slice(0, 500);
  }
  Object.assign(row, patch);
  fs.writeFileSync(LOG_FILE, JSON.stringify(log));
}

// One serialized durable-write queue for EVERY path. All users' memories live under a single
// MemWalAccount (one Sui owned object), so parallel rememberAndWait calls contend on it and the
// relayer dry-run fails; draining writes one at a time account-wide is what keeps 20+ concurrent
// saves correct. A landed write mirrors into the same display log as every other path. `source`
// is only set when the caller provides one — predictions must stay source-less so the settler
// still treats them as candidates; settlements pass their verdict through.
const writeQueue = createWriteQueue({
  memwal,
  // Optimistic row the moment a write is queued: visible right away, marked inflight so the
  // retry sweep leaves it to the queue.
  onEnqueue: ({ ns, item, meta }) =>
    upsertMirror(ns, item.key, { status: 'queued', pending: true, inflight: true }, { create: true, text: item.text, at: item.at, meta }),
  // Live relayer state (running / uploaded) as the write progresses.
  onProgress: ({ ns, item, status }) => upsertMirror(ns, item.key, { status }),
  // Terminal: stamp the blob id and clear inflight. A pending/failed landing drops inflight too so
  // the write-behind sweep can take over. create:true backstops a row that was never optimistically
  // written (e.g. the panel was sliced past 500 entries).
  onLanded: ({ ns, item, result, meta, pending }) =>
    upsertMirror(
      ns,
      item.key,
      {
        blob_id: result?.blob_id || null,
        id: result?.id || null,
        status: item.status,
        pending: Boolean(pending),
        inflight: false,
      },
      { create: true, text: item.text, at: item.at, meta }
    ),
});

// Single durable write, serialized account-wide through the queue. The mirror entry is written by
// the queue's onLanded once the blob lands (or as pending, which the retryPendingWrites sweep
// later backfills). `at` lets a caller keep the mirror timestamp it already returned to a client.
function durableWrite(ns, text, { at = new Date().toISOString(), source, verdict, walrusNs } = {}) {
  return writeQueue.enqueue(ns, [text], {
    at,
    ...(source ? { source } : {}),
    ...(verdict ? { verdict } : {}),
    ...(walrusNs ? { walrusNs } : {}),
  });
}

// Last time each user was seen, so the away-digest knows what is "new to them".
let lastSeen = {};
try {
  lastSeen = JSON.parse(fs.readFileSync(SEEN_FILE, 'utf8'));
} catch {
  lastSeen = {};
}
function touchSeen(ns) {
  lastSeen[ns] = new Date().toISOString();
  fs.writeFileSync(SEEN_FILE, JSON.stringify(lastSeen));
}

// inlet's evolving model of a user (the "dossier") is mirrored under a separate key, newest first,
// so both the latest and the earliest versions are available for an honest day-one-vs-now view.
function latestDossier(ns) {
  return (log['profile:' + ns] || [])[0] || null;
}

// Persist a clean fact to Walrus in the background and reflect it in the display mirror once it
// lands. Kept off the reply path so a slow mainnet write (tens of seconds) never delays the answer.
// The durable write goes through the shared serialized queue, so several users saving at once
// can't contend on the single MemWalAccount; the mirror entry keeps `at` so the chat turn's
// returned `stored_at` matches the row the UI polls for.
function storeMemoryFlow(ns, toStore, at) {
  // Hot tier gets the memory immediately (recallable on the next turn); the queued Walrus write
  // remains the permanence path, and retryPendingWrites backfills any that land as pending.
  if (tierEnabled()) tierWrite(ns, toStore, { at }).catch(() => { });
  durableWrite(ns, toStore, { at });
}

// Rebuild the dossier from the turn that just happened and store the new version on Walrus. Runs in
// the background after the reply is already sent, so it adds nothing to user-visible latency. A turn
// that does not change the model is not stored again, which keeps the version history meaningful.
async function updateDossierFlow(ns, handle, userMessage, reply, fact) {
  const prev = latestDossier(ns)?.text || '';
  let next;
  try {
    next = await buildDossier({ prev, userMessage, reply, fact: fact || '' });
  } catch {
    return;
  }
  if (!next || next.trim() === prev.trim()) return;
  const at = new Date().toISOString();
  // The dossier rebuild used to fire its own direct rememberAndWait on EVERY changed turn, racing the
  // user's just-saved fact for the shared 30-req/min relayer budget and 429-ing it into a stuck
  // "retrying" state. Route it through the same serialized/batched queue instead: one bulk call in
  // flight account-wide, so a dossier write can no longer starve a live user save. It mirrors under
  // 'profile:<ns>' but is stored in '<ns>-profile' on Walrus, and retryPendingWrites backs it up.
  durableWrite('profile:' + ns, next, { at, walrusNs: profileNsFor(handle) });
}

// Dossier updates must apply in order: each version builds on the last. Without this, two quick turns
// race, both read the same prior, and the versions land out of sequence. A per-namespace promise chain
// serialises them so the model evolves cleanly and the day-one-vs-now ordering stays honest.
const dossierQueue = {};
function queueDossierUpdate(ns, handle, userMessage, reply, fact) {
  const prev = dossierQueue[ns] || Promise.resolve();
  const next = prev.then(() => updateDossierFlow(ns, handle, userMessage, reply, fact)).catch(() => { });
  dossierQueue[ns] = next;
  return next;
}

// --- Per-IP rate limit on the LLM-backed routes. The interface is public by design
// (judges and friends walk straight in), so a polite bucket keeps one curl loop from
// draining the LLM budget or spamming the MemWalAccount. ---
const BUCKET_CAP = 10;
const buckets = new Map();
function rateLimit(req, res, next) {
  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  const b = buckets.get(ip) || { tokens: BUCKET_CAP, last: now };
  b.tokens = Math.min(BUCKET_CAP, b.tokens + ((now - b.last) / 60_000) * BUCKET_CAP);
  b.last = now;
  if (b.tokens < 1) {
    buckets.set(ip, b);
    return res.status(429).json({ error: 'easy — too many requests, give it a few seconds' });
  }
  b.tokens -= 1;
  buckets.set(ip, b);
  next();
}
setInterval(() => {
  const cutoff = Date.now() - 30 * 60_000;
  for (const [ip, b] of buckets) if (b.last < cutoff) buckets.delete(ip);
}, 10 * 60_000).unref();

// ---------------------------------------------------------------------------
// Read-time memory curation. Walrus blobs are permanent — there is no delete — so a
// namespace only ever grows, and near-duplicates plus agent-written panel notes slowly
// crowd distinct user facts out of the recall slots. The fix happens on the read path:
// over-fetch, then keep the best slots with duplicates collapsed and panel notes
// capped at one.
// ---------------------------------------------------------------------------
const PANEL_NOTE_RE = /^(On (a hot-take|a pundit|the same) panel|A (hot-take|pundit) panel)/i;
const tokensOf = (t) => new Set(String(t).toLowerCase().match(/[a-z0-9]+/g) || []);
function jaccard(a, b) {
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  const union = a.size + b.size - inter;
  return union ? inter / union : 0;
}
function curateRecall(results, max = 8) {
  const sorted = [...results].sort((a, b) => (a.distance ?? 1) - (b.distance ?? 1));
  const kept = [];
  let panelKept = 0;
  for (const r of sorted) {
    if (kept.length >= max) break;
    if (PANEL_NOTE_RE.test(r.text)) {
      if (panelKept >= 1) continue;
    }
    const toks = tokensOf(r.text);
    const dupIdx = kept.findIndex((k) => jaccard(toks, k._toks) > 0.6);
    if (dupIdx >= 0) {
      // A settled verdict outranks the raw prediction it duplicates — it carries the score.
      // And a correction outranks the (permanent, uncorrectable) verdict it supersedes.
      const settled = /^SETTLED /.test(r.text);
      const keptSettled = /^SETTLED /.test(kept[dupIdx].text);
      const correction = /Corrects an earlier/.test(r.text);
      const keptCorrection = /Corrects an earlier/.test(kept[dupIdx].text);
      if ((settled && !keptSettled) || (correction && !keptCorrection)) kept[dupIdx] = { ...r, _toks: toks };
      continue;
    }
    if (PANEL_NOTE_RE.test(r.text)) panelKept++;
    kept.push({ ...r, _toks: toks });
  }
  return kept.map(({ _toks, ...r }) => r);
}

// ---------------------------------------------------------------------------
// The chat turn, shared by every surface (web UI and Telegram): recall the user's
// memories AND the shared results feed in parallel, ground the LLM on both, answer,
// then persist the new fact and rebuild the dossier in the background.
// ---------------------------------------------------------------------------
// SECURITY: literal phrases that only exist in the chat SYSTEM PROMPT (the "Lesson N" feedback
// blocks, the MEMORY control-line spec, the meme rules). If a reply contains one, the model dumped
// its own scratchpad / chain-of-thought instead of answering — that must never be shown to the user
// or persisted to Walrus. High-precision on purpose: these strings don't occur in genuine banter.
// (The legitimate "MEMORY: <fact>" control line is matched and sliced off BEFORE this guard runs.)
const PROMPT_LEAK_RE = /\bLesson\s*\d|\bAccording to Lesson\b|\bthe MEMORY line\b|\bappend (?:the )?MEMORY\b|\bRequired Text\b|\byour response MUST\b|\bMUST start with the exact text\b|\bthe meme must\b|\bMEMORY:\s*</i;
const SAFE_GLITCH_REPLY = 'ngl my brain glitched for a sec there — run that by me again?';

async function chatTurn({ handle, message, history = [], pullReceiptBlobId }) {
  const totalStart = performance.now();
  const latency = {};
  const ns = nsFor(handle);
  const dossier = latestDossier(ns);

  const recallStart = performance.now();
  // Walrus semantic recall is PRIMARY — benchmarked at only ~19% top-8 overlap, the local
  // tier's lexical embeddings are no substitute for it. The tier's two jobs are bounded
  // latency (if the relayer is slow, 429-starved, or down, the turn falls back to the
  // local index in milliseconds instead of failing) and instant availability of memories
  // written seconds ago, which the relayer won't index for ~20s.
  // Just above the relayer's benchmarked p95 (~4s): healthy-slow turns stay on the
  // semantic path; only genuinely degraded ones fall back.
  const TIER_DEADLINE_MS = Number(process.env.TIER_DEADLINE_MS || 4_500);
  let recallResults = null;
  let resultsRecall = null;
  let recallSource = 'walrus';
  const walrusBoth = Promise.all([
    memwal.recall({ query: message, namespace: ns, limit: 16, maxDistance: 0.85 }),
    memwal.recall({ query: message, namespace: RESULTS_NS, limit: 4, maxDistance: 0.9 }).catch(() => null),
  ]);
  try {
    const winner = tierEnabled()
      ? await Promise.race([
        walrusBoth.then((r) => ({ kind: 'walrus', r })),
        new Promise((resolve) => setTimeout(() => resolve({ kind: 'deadline' }), TIER_DEADLINE_MS).unref?.()),
      ])
      : { kind: 'walrus', r: await walrusBoth };
    if (winner.kind === 'walrus') {
      recallResults = winner.r[0]?.results || [];
      resultsRecall = winner.r[1];
    }
  } catch {
    // fall through to the tier
  }
  if (recallResults == null && tierEnabled()) {
    try {
      [recallResults, resultsRecall] = await Promise.all([
        tierRecall(ns, message, 16),
        tierRecall(RESULTS_NS, message, 4).then((r) => ({ results: r })).catch(() => null),
      ]);
      recallSource = 'hot-tier-fallback';
    } catch {
      recallResults = null;
    }
  }
  if (recallResults == null) {
    // No tier (or it failed too): wait out the primary path like before.
    const [recall, rr] = await walrusBoth;
    recallResults = recall?.results || [];
    resultsRecall = rr;
  }
  // Availability patch: memories stored in the last few minutes exist on Walrus but are
  // not yet in the relayer's index. The mirror knows them; surface up to 3 so "tell it,
  // then immediately ask" works.
  const FRESH_MS = 3 * 60_000;
  const have = new Set(recallResults.map((r) => r.text));
  const fresh = (log[ns] || [])
    .filter((e) => e.at && Date.now() - Date.parse(e.at) < FRESH_MS && !have.has(e.text))
    .slice(0, 3)
    .map((e) => ({ text: e.text, blob_id: e.blob_id || null, at: e.at, distance: 0, fresh: true }));
  recallResults = [...fresh, ...recallResults];
  latency.recall_ms = msSince(recallStart);
  latency.recall_source = recallSource;
  // The mirror fills what recall can't: blob ids for tier-fallback hits, and the stored-at
  // date for every hit, so the prompt can cite memories by date ("back on June 12...").
  const used = curateRecall(recallResults, 8).map((r) => {
    const m = (log[ns] || []).find((e) => e.text === r.text);
    // Correct any mislabelled "SETTLED MISS/HIT" before it reaches the model AND the client, so the
    // oracle never tells a user they lost a match they actually won. Matching to the mirror happens
    // on the original text first; only the displayed/grounded text is normalized.
    return { ...r, text: normalizeSettlementText(r.text), blob_id: r.blob_id || m?.blob_id || null, at: r.at || m?.at || null };
  });

  // Ground truth block: latest finals from the fixtures mirror plus whatever the shared
  // results namespace recalled for THIS message, deduped on text. Recalled lines must
  // survive a validity check — Walrus entries are permanent, so any result that ever
  // landed there by mistake (wrong era, test data) must never reach the prompt.
  const lines = new Set();
  for (const l of recentResultsBlock(6).split('\n')) if (l) lines.add(l);
  const teams = new Set();
  for (const m of loadFixtures().matches) {
    teams.add(m.home.toLowerCase());
    teams.add(m.away.toLowerCase());
  }
  const validResult = (t) => {
    const m = String(t).match(/^RESULT (\d{4}-\d{2}-\d{2}): (.+?) \d+-\d+ (.+?) \(/);
    if (!m) return false;
    if (m[1] < '2026-06-01' || m[1] > '2026-08-01') return false;
    return teams.has(m[2].toLowerCase()) && teams.has(m[3].toLowerCase());
  };
  for (const r of resultsRecall?.results || []) if (validResult(r.text)) lines.add(`- ${r.text}`);
  const resultsBlock = [...lines].join('\n');

  const record = computeRecord(log[ns]);

  // Cross-user "shared memory": if the user asks who's hottest or what another predictor is
  // calling, hand the model a public-intel block (private users' individual calls are withheld).
  const spot = buildSpotlightContext(message, {
    log,
    isPlayer: isPlayerNs,
    computeRecord,
    selfNs: SELF_NS,
    upcomingTeams: upcomingTeamSet(),
    minSettled: SPOTLIGHT_MIN_SETTLED,
  });

  const messages = [
    {
      role: 'system',
      content: buildChatSystemPrompt({
        memories: used,
        dossier: dossier?.text || '',
        resultsBlock,
        todayBlock: fixturesBlock(),
        record,
        history,
        spotlightBlock: spot.block,
      }),
    },
    ...history.slice(-12),
  ];

  if (pullReceiptBlobId) {
    const mem = (log[ns] || []).find((e) => e.blob_id === pullReceiptBlobId);
    if (mem) {
      messages.push({
        role: 'system',
        content: `[SYSTEM: WALRUS RECEIPT PULLED] The user has pulled an immutable receipt from the blockchain (Blob ID: ${pullReceiptBlobId}): "${mem.text}". You cannot deny this fact. Have a complete, panicking meltdown about being trapped by your own immutable memory. Apologize profusely, act humiliated that the blockchain forced you to admit you were wrong, and break character from your usual arrogant self.`
      });
    }
  }

  messages.push({ role: 'user', content: message });
  const llmStart = performance.now();
  // The user-facing chat runs on its OWN key (LLM_CHAT_API_KEY, a Sonnet-tier plan) so it can be
  // scaled/scoped separately from the broad key that powers the dossier and the model-agents. Model
  // defaults to LLM_MODEL (Sonnet); falls back to the shared key if no chat key is set.
  // swiftFallback:false — when the Claude chat model is down, fall straight to the clean general
  // emergency model. The kimi cross-model tier narrates its reasoning on this roast prompt (tripping
  // the leak guard into a glitch line), so it is reserved for the structured callers (dossier, etc).
  let raw = stripReasoning(await llmChat(messages, { apiKey: process.env.LLM_CHAT_API_KEY || process.env.LLM_API_KEY, swiftFallback: false }));
  latency.llm_ms = msSince(llmStart);
  // Guard: if the model leaked its chain-of-thought as PROSE (no <think> tags left to strip) —
  // quoting the "Lesson N" / "the MEMORY line" / "Required Text" system-prompt tells — never show
  // or store any of it. Swap the whole reply for a safe in-voice line. The user's own memory is
  // still captured below: the fallback extractor reads THEIR message, not this reply.
  if (PROMPT_LEAK_RE.test(raw)) raw = SAFE_GLITCH_REPLY;

  // The model appends one control line: "MEMORY: <clean statement | NONE>" (stored on Walrus,
  // never shown in chat). The witty/sarcastic callback lives in the reply itself.
  let reply = raw;
  let toStore = null; // fallback if the model omits the marker, do not store raw chat noise

  const memoryMatch = raw.match(/(^|\n)\s*MEMORY:\s*([\s\S]*)$/i);
  if (memoryMatch) {
    reply = raw.slice(0, memoryMatch.index);
    // One clean fact only: keep the FIRST line after the marker and cap length, so a malformed
    // model can never spill a multi-paragraph scratchpad after "MEMORY:" onto Walrus.
    const ex = (memoryMatch[2] || '').trim().split('\n')[0].trim().slice(0, 280);
    toStore = ex && !/^NONE[.!?,\s;:)]*$/i.test(ex) ? ex : null;
    if (toStore && PROMPT_LEAK_RE.test(toStore)) toStore = null; // never persist a prompt echo
    // A user's namespace records only what the USER said or predicted. The oracle often volunteers
    // its own match calls and tags them "AGENT PREDICTED:"; storing those here pollutes a new user's
    // history and — once settled — their win/loss record with predictions they never made. inlet's
    // own tracked record comes from the scheduled self-agent, not chat, so drop these outright.
    if (toStore && /^AGENT\s+PREDICTED\b/i.test(toStore)) toStore = null;
  }
  // Fallback: no memory from the LLM marker. If the conversation has substantive content,
  // queue a background extraction with the cheap model so it's never silently lost.
  // The extraction call is off the reply path; the response shows "Saving..." immediately
  // and the memory lands in the mirror once the cheap model returns.
  const at = new Date().toISOString();
  let fallbackQueued = false;
  if (!toStore && message && message.length > 8) {
    fallbackQueued = true;
    extractAndStoreMemory(ns, message, reply, at).catch(() => {});
  }
  // Defensive cleanup: strip any trailing control artifacts the model may still emit
  // (a lone "NONE" or a stray "RECALL:" line) so they never leak into the chat bubble.
  {
    const cleaned = reply.split('\n');
    while (cleaned.length) {
      const last = cleaned[cleaned.length - 1].trim();
      if (last === '' || /^NONE[.!?,\s;:)]*$/i.test(last) || /^RECALL:/i.test(last)) cleaned.pop();
      else break;
    }
    reply = cleaned.join('\n').trim() || raw.trim();
  }

  // Clean up "Required Text:" and "**Required Text:**" prefixes to make response natural
  reply = reply.replace(/(?:\*\*|\*|__|_)?Required\s+Text:?(?:\*\*|\*|__|_)?\s*/gi, '').trim();
  if (toStore) {
    storeMemoryFlow(ns, toStore, at);
    // Rebuild the dossier ONLY when a memory was actually stored. A turn that keeps nothing
    // (greetings, questions, banter) cannot change inlet's model of the user, so we don't spend
    // an LLM call to regenerate identical text. The speculative-extraction path (below) fires its
    // own rebuild iff it stores something; and the profile card itself only READS the stored
    // dossier (/api/profile), so opening or closing it never triggers a model call.
    queueDossierUpdate(ns, handle, message, reply, toStore);
  }
  touchSeen(ns);

  return {
    reply,
    memories_used: used.map((r) => ({ text: r.text, blob_id: r.blob_id, distance: r.distance })),
    spotlight_used: spot.used,
    stored: null,
    // `store_pending` is a DEFINITE durable write (the model tagged a concrete memory) — the
    // optimistic mirror row exists already, so the UI can confidently track it to "Saved".
    // `store_extracting` is SPECULATIVE: a background extraction is *deciding* whether this casual
    // turn contains anything worth keeping. It often stores nothing (e.g. "gm", "i'm ready to win"),
    // so the UI must NOT promise a save — it watches for a row and quietly drops the note if none
    // appears, instead of hanging on "Queued for Walrus…" forever.
    store_pending: Boolean(toStore),
    store_extracting: !toStore && fallbackQueued,
    // Exact timestamp the background write will carry in the mirror, so the UI can link
    // THIS turn's blob once it lands — not whichever memory happens to be newest.
    stored_at: toStore || fallbackQueued ? at : null,
    dossier_used: dossier ? { text: dossier.text, at: dossier.at } : null,
    record,
    latency: { ...latency, total_ms: msSince(totalStart) },
  };
}

// What landed for this user since their last visit: settlements, panel ambushes, and the
// real results that drove them. Computed BEFORE touching last-seen, so it reads honestly.
async function digestFor(ns, { withSummary = true } = {}) {
  const since = lastSeen[ns] || null;
  const hasHistory = (log[ns] || []).length > 0;
  let items = [];
  if (since && hasHistory) {
    const mine = (log[ns] || []).filter((e) => e.at > since && (e.source === 'settlement' || e.source === 'panel'));
    const world = (log[RESULTS_NS] || []).filter((e) => e.at > since).slice(0, 4);
    items = [...mine, ...world]
      .sort((a, b) => String(b.at).localeCompare(String(a.at)))
      .slice(0, 8)
      .map((e) => ({ text: e.text, at: e.at, source: e.source || 'memory', verdict: e.verdict || null, blob_id: e.blob_id || null }));
  }
  const summary = withSummary && items.length ? await summarizeDigest({ items }) : '';
  return { since, items, summary, record: computeRecord(log[ns]), today: mapToday() };
}

// Today's real fixtures in UI shape — also served handle-less so the page can show
// "what there is to call today" before anyone connects.
function mapToday() {
  return todaysFixtures().slice(0, 8).map((m) => ({
    home: m.home,
    away: m.away,
    stage: m.stage,
    kickoff: m.kickoff,
    finished: m.finished,
    hs: m.hs,
    as: m.as,
  }));
}

// --- Scout: turn a group/team's computed stats into a compact ground-truth block
// the LLM is told never to contradict, so the scouting report stays factual. ---
function ordinal(n) {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}
const signed = (n) => (n >= 0 ? '+' : '') + n;

function formatTeamStats(t, letter) {
  const lines = [
    `${t.name} — Group ${letter}, currently ${ordinal(t.position)} of 4.`,
    `Played ${t.played}: ${t.won}W ${t.drawn}D ${t.lost}L, ${t.gf} for / ${t.ga} against (GD ${signed(t.gd)}), ${t.points} pts, ${t.winRate}% win rate.`,
  ];
  for (const m of t.matches) {
    if (!m.finished) continue;
    const verb = m.result === 'W' ? 'beat' : m.result === 'D' ? 'drew with' : 'lost to';
    lines.push(`- ${verb} ${m.opponent} ${m.gf}-${m.ga} (${m.home ? 'home' : 'away'}).`);
  }
  const next = t.matches.find((m) => !m.finished);
  if (next) lines.push(`- Next up: ${next.opponent} (${next.home ? 'home' : 'away'}) on ${next.date}.`);
  return lines.join('\n');
}

function formatGroupStats(g) {
  const lines = [`Group ${g.group} standings:`];
  for (const t of g.teams) {
    lines.push(`${t.position}. ${t.name} — ${t.points} pts (${t.won}W ${t.drawn}D ${t.lost}L, GD ${signed(t.gd)}, ${t.gf} GF).`);
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Results watcher: pull the real feed, write new finals into the shared namespace,
// then run the settler across every known user. The agents involved (watcher, settler,
// pundits, chat) never call each other — Walrus Memory is the only meeting point.
// ---------------------------------------------------------------------------
async function recordResult(match) {
  const text = resultText(match);
  const at = new Date().toISOString();
  const meta = { id: match.id, date: match.date, home: match.home, away: match.away, hs: match.hs, as: match.as, stage: match.stage };
  if (tierEnabled()) tierWrite(RESULTS_NS, text, { type: 'match_outcome', at }).catch(() => { });
  for (let attempt = 0; attempt <= 3; attempt++) {
    try {
      const r = await memwal.rememberAndWait(text, RESULTS_NS, { timeoutMs: 120_000 });
      appendLog(RESULTS_NS, { text, blob_id: r?.blob_id || null, id: r?.id || null, at, source: 'result', match: meta });
      markSeen(match.id);
      return text;
    } catch (e) {
      if (attempt < 3) {
        await new Promise((r) => setTimeout(r, (2 ** attempt) * 1000));
      } else {
        console.warn(`[results] all 4 attempts exhausted for match=${match.id}, marking pending:`, String(e?.message || e));
        appendLog(RESULTS_NS, { text, blob_id: null, id: null, at, source: 'result', match: meta, pending: true });
      }
    }
  }
  markSeen(match.id);
  return text;
}

// --- Write-behind retry: any mirror entry whose Walrus write failed (relayer hiccup,
// mainnet congestion) is retried until it lands. The reply path never waits for this;
// it is what keeps "every memory lives on Walrus" true across outages. ---
function pendingCount() {
  let n = 0;
  for (const ns of Object.keys(log)) for (const e of log[ns]) if (e.pending && !e.blob_id && !e.inflight) n += 1;
  return n;
}
let retryBusy = false;
// Re-store everything still pending. `onlyNs` scopes the sweep to one namespace, which the
// "save now" (↻) button uses to push a single user's stuck write without scanning every namespace.
async function retryPendingWrites(budget = 24, onlyNs = null) {
  if (retryBusy) return;
  retryBusy = true;
  try {
    let dirty = false;
    const namespaces = onlyNs ? (log[onlyNs] ? [onlyNs] : []) : Object.keys(log);
    for (const ns of namespaces) {
      for (const e of log[ns]) {
        if (budget <= 0) break;
        if (!e.pending || e.blob_id || !e.text || e.inflight) continue;
        budget -= 1;
        // Mirror keys map to Walrus namespaces 1:1, except dossier mirrors ('profile:<ns>')
        // which live in the '<ns>-profile' namespace on Walrus.
        const target = ns.startsWith('profile:') ? (ns.slice(8) + '-profile').slice(0, 64) : ns;
        // Retry with backoff inside the batch to handle transient failures.
        for (let attempt = 0; attempt <= 2; attempt++) {
          try {
            const r = await memwal.rememberAndWait(e.text, target, { timeoutMs: 120_000 });
            if (r?.blob_id) {
              e.blob_id = r.blob_id;
              e.id = r?.id || null;
              e.status = 'stored'; // the blob landed — clear any stale 'pending'/'failed' status
              delete e.pending;
              delete e.inflight;
              dirty = true;
            }
            break;
          } catch {
            if (attempt < 2) {
              await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
            }
          }
        }
      }
    }
    if (dirty) fs.writeFileSync(LOG_FILE, JSON.stringify(log));
  } finally {
    retryBusy = false;
  }
}

// Server-side fact extraction via the relayer's analyze(): no local LLM call, and it splits a turn
// into multiple atomic facts. analyze() stores each fact durably on Walrus itself and returns a
// job id per fact, so we mirror them for display and attach the blob receipt once each lands.
// Because the relayer already owns the durable write, these rows carry NO pending/inflight flag —
// the write-behind sweep must never re-store them. Returns true if analyze ran (so the caller does
// not fall back), false only if analyze is unavailable.
async function analyzeAndMirror(ns, text, at) {
  let out;
  try {
    out = await memwal.analyze(text, ns);
  } catch {
    return -1; // analyze unsupported / errored — let the caller use the LLM fallback
  }
  const facts = (out?.facts || []).filter((f) => f?.text && f.text.trim());
  if (!facts.length) return 0; // analyze ran and found nothing worth keeping — done, no fallback
  for (const f of facts) {
    f._key = 'analyze:' + (f.job_id || f.id);
    upsertMirror(ns, f._key, { status: 'running', via: 'analyze' }, { create: true, text: f.text.trim(), at });
  }
  // Best-effort: poll the relayer to attach blob ids to the rows we just showed. Bounded so a stuck
  // job can't poll forever against the shared delegate-key rate budget.
  const remaining = new Map(facts.filter((f) => f.job_id).map((f) => [f.job_id, f]));
  for (let i = 0; i < 24 && remaining.size; i++) {
    await new Promise((r) => setTimeout(r, 4000));
    let results;
    try {
      results = (await memwal.getRememberBulkStatus([...remaining.keys()]))?.results || [];
    } catch {
      continue;
    }
    for (const s of results) {
      const f = remaining.get(s.job_id);
      if (!f) continue;
      if (s.status === 'done' && s.blob_id) {
        upsertMirror(ns, f._key, { blob_id: s.blob_id, id: s.job_id, status: 'stored' });
        remaining.delete(s.job_id);
      } else if (s.status === 'failed' || s.status === 'not_found') {
        upsertMirror(ns, f._key, { status: '' }); // stored by analyze regardless; just no receipt yet
        remaining.delete(s.job_id);
      }
    }
  }
  for (const f of remaining.values()) upsertMirror(ns, f._key, { status: '' }); // poll window elapsed
  return facts.length; // number of facts stored — caller rebuilds the dossier iff > 0
}

// Background memory extraction for when the LLM omits the MEMORY marker. Runs off the reply path.
// Prefers the relayer's analyze() (no LLM call); falls back to a cheap one-sentence local LLM
// extraction only when analyze is unavailable, then stores that via the durable write queue.
async function extractAndStoreMemory(ns, userMessage, agentReply, at) {
  try {
    const n = await analyzeAndMirror(ns, userMessage, at);
    // analyze() handled it: rebuild the dossier only if it actually stored a fact (n > 0), and
    // skip the LLM fallback whenever analyze ran at all (n >= 0). n < 0 means analyze is
    // unavailable, so fall through to the cheap local extraction.
    if (n > 0) queueDossierUpdate(ns, ns, userMessage, agentReply, '');
    if (n >= 0) return;
  } catch {
    // fall through to the local LLM extraction
  }
  try {
    const extracted = await llmChat([
      { role: 'system', content: 'Extract ONE concise, neutral, third-person sentence capturing what this turn reveals about the USER that is worth remembering long-term: a prediction, a team/player allegiance, an opinion or take, an emotional reaction, money staked, or a betting bias. For a concrete settleable single-match pick ONLY, start the sentence with "USER PREDICTED: "; for anything else state the fact with no prefix. No jokes or editorializing. If the turn reveals nothing about the user (a bare greeting or off-topic noise), respond with exactly NONE. No other text.' },
      { role: 'user', content: `User: ${userMessage}\nAgent: ${agentReply.slice(0, 300)}` },
      // Extraction follows the cheaper CHAT model, never the (pricier) dossier model — a one-line
      // extraction must not burn an Opus-tier call. analyze() is the primary path; this only runs
      // when the relayer's analyze is unavailable.
    ], { maxTokens: 80, model: process.env.LLM_EXTRACT_MODEL || process.env.LLM_MODEL || 'gemini-2.5-flash-lite' });
    const clean = extracted.trim();
    if (clean && !/^NONE[.!?,\s;:)]*$/i.test(clean)) {
      await storeMemoryFlow(ns, clean, at);
      queueDossierUpdate(ns, ns, userMessage, agentReply, clean);
    }
  } catch {
    // Extraction LLM call failed — skip silently.
  }
}

setTimeout(() => retryPendingWrites().catch(() => { }), 30_000).unref();
setInterval(() => retryPendingWrites().catch(() => { }), 2 * 60_000).unref();

let pollBusy = false;
async function pollAndSettle({ force = false } = {}) {
  if (pollBusy) return { skipped: true };
  pollBusy = true;
  try {
    let matches = [];
    try {
      matches = await syncFixtures();
    } catch (e) {
      console.warn('[results] fixtures sync failed:', String(e?.message || e));
      matches = loadFixtures().matches;
    }
    // The agents' own pre-kickoff picks land before settlement, so today's predictions are on
    // the record (and on Walrus) ahead of the matches that will judge them. Both the self-agent
    // and the four named model-agents write through the shared queue.
    try {
      await selfPredictDue({ memwal, log, appendLog, enqueueWrite: durableWrite });
    } catch (e) {
      console.warn('[self-pundit]', String(e?.message || e));
    }
    try {
      await agentPredictDue({ memwal, log, appendLog, enqueueWrite: durableWrite });
    } catch (e) {
      console.warn('[agent-pundit]', String(e?.message || e));
    }
    const fresh = unseenFinished(matches);
    const recorded = [];
    for (const m of fresh) {
      try {
        recorded.push(await recordResult(m));
      } catch (e) {
        console.warn('[results] walrus write failed, will retry next poll:', String(e?.message || e));
      }
    }
    // Settlement is now deterministic and cheap (team-pair matching + score math, no LLM judge),
    // so it runs EVERY poll over the latest finals — not only when a match finished this very tick.
    // That closes the old gap where a pick stored before kickoff, on a match that went final on an
    // EARLIER poll, never got graded (the one-shot LLM judge had already run and moved on). Writes
    // still only happen for genuinely new settlements, so re-running each poll is essentially free.
    const finals = finishedMatches()
      .sort((a, b) => String(b.kickoff).localeCompare(String(a.kickoff)))
      .slice(0, 40);
    // Test/research namespaces hold seeded experiment data — settling them would burn permanent
    // blobs on fake users.
    const settlements = await settleAll({ memwal, log, results: finals, appendLog, queueDossierUpdate, skip: (ns) => TEST_NS.test(ns) });
    return { fixtures: matches.length, recorded, settlements };
  } finally {
    pollBusy = false;
  }
}

const app = express();
app.use(express.json({ limit: '256kb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/health', (_req, res) => res.json({ status: 'ok', pending_walrus_writes: pendingCount() }));

// recall -> LLM (grounded on memory + real results) -> remember the new turn on Walrus Memory.
// "Ask opus to predict" relay. When a user names a model AND asks for a pick, we relay that
// model's pick for the next fixture instead of running the normal chat turn — which means NO main
// LLM call, and (when the model already called this match) NO model call either: the pick is read
// straight from its Walrus-backed namespace, with the blob id as proof.
const AGENT_ASK_RE = /\b(predict|prediction|pick|picks|call|calls|choose|chooses|going for|back(?:ing)?|who (?:will|do you think|to) win|what (?:country|team))\b/i;
async function maybeAgentPickReply(message) {
  const am = resolveAgentAlias(message);
  if (!am || !AGENT_ASK_RE.test(message)) return null;
  const out = await agentPickForNext({ memwal, log, appendLog, enqueueWrite: durableWrite, slug: am.slug });
  if (!out) return null;
  const base = { memories_used: [], spotlight_used: [], stored: null, store_pending: false, dossier_used: null };
  if (!out.match) {
    return { ...base, reply: `No upcoming match to call right now — ${am.label} will weigh in before the next kickoff.`, agent_pick_used: null };
  }
  const m = out.match;
  const pickText = out.entry ? out.entry.text.replace(/^AGENT\s+PREDICTED:?\s*/i, '') : null;
  const reply = pickText
    ? `Okay — I asked ${am.label} about ${m.home} vs ${m.away}. Its call: ${pickText}${out.fresh ? '' : ' (already on its record).'}`
    : `${am.label} couldn't be reached for ${m.home} vs ${m.away} right now — try again shortly.`;
  return {
    ...base,
    reply,
    agent_pick_used: out.entry
      ? { slug: am.slug, label: am.label, text: out.entry.text, blob_id: out.entry.blob_id || null }
      : null,
  };
}

app.post('/api/chat', rateLimit, async (req, res) => {
  try {
    const { handle, message, history = [], pullReceiptBlobId } = req.body || {};
    if (!handle || !message) return res.status(400).json({ error: 'handle and message are required' });
    if (nsFor(handle) === SELF_NS) return res.status(400).json({ error: 'that name belongs to the agent itself — pick another' });
    const relayed = await maybeAgentPickReply(message);
    if (relayed) return res.json(relayed);
    res.json(await chatTurn({ handle, message, history, pullReceiptBlobId }));
  } catch (e) {
    res.status(502).json({ error: String(e?.message || e) });
  }
});

// Chronological "what I remember" panel (display mirror of stored memories) + settled record.
app.post('/api/memories', (req, res) => {
  const totalStart = performance.now();
  const { handle } = req.body || {};
  if (!handle) return res.status(400).json({ error: 'handle is required' });
  const ns = nsFor(handle);
  const raw = log[ns] || [];
  // Matches this user already has a settlement row for — so an open pick about the same fixture
  // isn't annotated as "ungraded".
  const settledKeys = new Set();
  for (const e of raw) if (e.source === 'settlement') { const k = settlementPair(e.text); if (k) settledKeys.add(k); }
  const fixtures = loadFixtures().matches || [];
  // Settlement rows show their deterministically re-graded label/verdict, so a user's own history
  // never displays a correct call as a "SETTLED MISS" (the old LLM judge mislabelled ~29% of them).
  // Open predictions get a deterministic `pred_status` so the UI can explain WHY they're not graded.
  const memories = raw.slice(0, 100).map((e) => {
    if (e.source === 'settlement') return { ...e, text: normalizeSettlementText(e.text), verdict: verdictOf(e) };
    if (e.source) return e;
    const pred_status = predictionStatus(e, fixtures, settledKeys);
    return pred_status ? { ...e, pred_status } : e;
  });
  res.json({
    namespace: ns,
    memories,
    record: computeRecord(raw),
    latency: { total_ms: msSince(totalStart) },
  });
});

// "Save now": the ↻ on a still-saving chat note forces THIS user's stuck write to land immediately
// instead of waiting up to ~2 min for the background sweep. Safe and idempotent — the retry skips any
// row that is in-flight or already has a blob, so a click can never duplicate a write or disturb a
// write the queue is still driving. The retry is fired in the background (a Walrus write can take tens
// of seconds; we must not block the HTTP response on it); the fresh mirror is returned so a write that
// has ALREADY landed since the last poll resolves the note on this very click. Rate-limited because it
// can trigger a real durable write.
app.post('/api/retry-now', rateLimit, (req, res) => {
  const { handle } = req.body || {};
  if (!handle) return res.status(400).json({ error: 'handle is required' });
  const ns = nsFor(handle);
  retryPendingWrites(8, ns).catch(() => {});
  const memories = (log[ns] || []).slice(0, 100).map((e) =>
    e.source === 'settlement' ? { ...e, text: normalizeSettlementText(e.text), verdict: verdictOf(e) } : e
  );
  res.json({ namespace: ns, memories });
});

// "Recall this memory": the user taps one stored memory and inlet reacts to THAT line in character
// — recalling it by date, crediting a settled hit or roasting a settled miss with the real score,
// or needling an open prediction. Read-only on purpose: it reads an existing Walrus-backed memory
// and never writes a new one, so tapping it costs one cheap LLM call and zero durable writes.
app.post('/api/recall-memory', rateLimit, async (req, res) => {
  const totalStart = performance.now();
  try {
    const { handle, blob_id, text } = req.body || {};
    if (!handle) return res.status(400).json({ error: 'handle is required' });
    if (nsFor(handle) === SELF_NS) return res.status(400).json({ error: 'that name belongs to the agent itself — pick another' });
    const ns = nsFor(handle);
    const entries = log[ns] || [];
    const mem = blob_id ? entries.find((e) => e.blob_id === blob_id) : text ? entries.find((e) => e.text === text) : null;
    if (!mem) return res.status(404).json({ error: 'memory not found for this handle' });

    const record = computeRecord(entries);
    // Deterministic verdict + corrected text, so a right-winner/wrong-scoreline call is credited as a
    // HIT here too — never roasted as a miss off a stale LLM label.
    const memVerdict = mem.source === 'settlement' ? verdictOf(mem) : mem.verdict || null;
    const memText = mem.source === 'settlement' ? normalizeSettlementText(mem.text) : mem.text;
    const when = mem.at
      ? new Date(mem.at).toLocaleDateString('en-US', { month: 'long', day: 'numeric' })
      : 'a while back';
    const verdictNote =
      mem.source === 'settlement'
        ? memVerdict === 'hit'
          ? 'This one already SETTLED as a HIT — give brief, insufferably smug credit.'
          : 'This one already SETTLED as a MISS — roast it, leaning on the real score in the memory text.'
        : mem.source === 'panel'
          ? 'This is a pundit-panel note — react to the take, do not treat it as the user\'s own prediction.'
          : 'This is an unsettled prediction or opinion — needle them about it and dare reality to prove them wrong.';

    const sys =
      'You are inlet, an arrogant World Cup 2026 prediction Oracle with perfect, receipts-on-chain memory and a sharp tongue. ' +
      'The user tapped ONE of their own stored memories to make you react to it. React to THAT memory only, in your cocky ' +
      `football-slang voice. Open by recalling it by its date ("${when}") so it lands like a receipt, not a guess. ${verdictNote} ` +
      'Two or three punchy sentences. Plain text — no markdown, no lists, no preamble. Never invent details beyond the memory ' +
      'text and the record below.';
    const user =
      `The memory (stored ${when}${mem.blob_id ? `, Walrus blob ${mem.blob_id}` : ''}):\n"${memText}"\n\n` +
      `Their authoritative settled record is ${record.hits}-${record.misses} (${record.settled} settled). Now react.`;

    const reply = (await llmChat([
      { role: 'system', content: sys },
      { role: 'user', content: user },
    ], { maxTokens: 170 })).trim();

    res.json({
      reply,
      memory: { text: memText, at: mem.at || null, blob_id: mem.blob_id || null, source: mem.source || null, verdict: memVerdict },
      latency: { total_ms: msSince(totalStart) },
    });
  } catch (e) {
    res.status(502).json({ error: String(e?.message || e) });
  }
});

// inlet's evolving model of the user (the "dossier"), with its earliest and latest versions so the
// UI can show a genuine before/after: inlet on day one vs inlet now. Walrus is the source of truth;
// this mirror keeps the versions in order for instant display.
app.post('/api/profile', (req, res) => {
  const totalStart = performance.now();
  const { handle } = req.body || {};
  if (!handle) return res.status(400).json({ error: 'handle is required' });
  const ns = nsFor(handle);
  const arr = log['profile:' + ns] || [];
  res.json({
    namespace: ns,
    latest: arr[0] || null,
    first: arr.length > 1 ? arr[arr.length - 1] : null,
    count: arr.length,
    history: arr.slice(0, 20),
    latency: { total_ms: msSince(totalStart) },
  });
});

// Live semantic recall — proves the memory really lives in Walrus Memory, not the mirror.
app.post('/api/recall', rateLimit, async (req, res) => {
  const totalStart = performance.now();
  try {
    const { handle, query } = req.body || {};
    if (!handle || !query) return res.status(400).json({ error: 'handle and query are required' });
    const ns = nsFor(handle);
    const recallStart = performance.now();
    const r = await memwal.recall({ query, namespace: ns, limit: 8 });
    res.json({ results: r?.results || [], total: r?.total, latency: { recall_ms: msSince(recallStart), total_ms: msSince(totalStart) } });
  } catch (e) {
    res.status(502).json({ error: String(e?.message || e) });
  }
});

// Pundit Panel — a second set of agents (The Believer + The Hater) that share this user's
// namespace as the common source of truth. They read the user's stored predictions and post
// pundit takes, then the panel verdict is written back to the same memory (fire-and-forget) so a
// later /api/chat recalls it. The agents coordinate only through Walrus, never by direct call.
app.post('/api/panel', rateLimit, async (req, res) => {
  const totalStart = performance.now();
  try {
    const { handle, agent, believer } = req.body || {};
    if (!handle) return res.status(400).json({ error: 'handle is required' });
    if (nsFor(handle) === SELF_NS) return res.status(400).json({ error: 'that name belongs to the agent itself — pick another' });
    const ns = nsFor(handle);
    const which = agent === 'hater' ? 'hater' : 'believer';

    const out = await runPundit({ memwal, handle, which, believerText: believer });

    // Coordination: persist this agent's take back to the shared namespace (fire-and-forget)
    // so the main agent can recall the panel debate on a later turn.
    if (out.note) {
      const at = new Date().toISOString();
      memwal
        .rememberAndWait(out.note, ns, { timeoutMs: 120_000 })
        .then((r) => appendLog(ns, { text: out.note, blob_id: r?.blob_id || null, id: r?.id || null, at, source: 'panel' }))
        .catch(() => appendLog(ns, { text: out.note, blob_id: null, id: null, at, source: 'panel', pending: true }));
    }

    res.json({
      take: out.take,
      memories_used: out.memories_used,
      latency: { total_ms: msSince(totalStart) },
    });
  } catch (e) {
    res.status(502).json({ error: String(e?.message || e) });
  }
});

// "While you were away": settlements, panel ambushes and real results since last visit.
// The UI calls this on connect; reading it marks the user as seen.
app.post('/api/digest', rateLimit, async (req, res) => {
  try {
    const { handle } = req.body || {};
    if (!handle) return res.status(400).json({ error: 'handle is required' });
    const ns = nsFor(handle);
    const out = await digestFor(ns);
    touchSeen(ns);
    res.json(out);
  } catch (e) {
    res.status(502).json({ error: String(e?.message || e) });
  }
});

// Global standings: settled records across every user of the agent. The come-back-tomorrow loop.
// Internal test/research namespaces are hidden — they are not players.
const TEST_NS = /^(deploytest|paneltest|ablation|research|demo|diag|verify|quality-test|settletest|judgetest|ratelimit|probe|finetune-tester|meme-tester|test)/;
// Specific namespaces kept off the public record: the agent's own picks and a few retired test accounts.
const LEADERBOARD_HIDE = new Set([SELF_NS, 'dewi-160209', 'arman-155757', 'casual-tester-001']);
// Throwaway/dev handles kept off the public board: anything ending in a 10+ digit timestamp
// (auto-generated test handles like "savetest1782083447", "llmsdoc-1781998946") or a known
// test-name stem. Real handles (firdan, naufal, dani_the_kop_6677) are unaffected.
const EPHEMERAL_HANDLE = /\d{10,}$|^(looptest|savetest|flagtest|predcheck|llmsdoc|dosgate|smoketest|dryrun|dosg|tmphandle)/i;
// A real, public-facing user namespace: not the shared results feed, a dossier mirror, a test
// account, or a hidden one. Shared by the leaderboard and the cross-user spotlight so both agree
// on who counts as a player.
function isPlayerNs(ns) {
  return !(
    ns === RESULTS_NS ||
    ns.startsWith('profile:') ||
    ns.endsWith('-profile') ||
    isAgentNs(ns) ||
    TEST_NS.test(ns) ||
    EPHEMERAL_HANDLE.test(ns) ||
    LEADERBOARD_HIDE.has(ns)
  );
}

// Deterministic status for an UNGRADED prediction, so the UI can say WHY it isn't settled instead
// of showing a blank: 'upcoming' (match not kicked off), 'live' (kicked off, no final yet),
// 'after_kickoff' (hindsight pick — never graded), 'grading' (eligible, lands next poll). Null for
// non-predictions, picks with no scheduled fixture, or matches already settled (shown as a verdict).
function predictionStatus(entry, fixtures, settledKeys) {
  const text = String(entry?.text || '');
  if (!/\b(win|wins|winning|beat|beats|lose|loses|losing|draw|defeat|edge|edges|over|past)\b|\d\s*-\s*\d/i.test(text)) return null;
  const clean = text.replace(/^(AGENT|USER)\s+PREDICTED:?\s*/i, '');
  // Tournament-outcome / advancement claims never settle from a single match — the settler skips
  // them, so they must not be shown as "grading…" either.
  if (isUnsettleableCall(clean)) return null;
  const m = findResultForPrediction(clean, fixtures);
  if (!m) return null;
  if (settledKeys.has(fixtureKey(m.home, m.away, m.date))) return null;
  // Mirror the settler's gate exactly: if it can't read which side this picks, it will NEVER grade
  // the statement, so a status chip ("grading…", "awaiting kickoff") would dangle forever. A vague
  // "Korea vs Czechia, no pick" gets no chip — consistent with never appearing as a verdict.
  if (pickedSideFor(clean, m) == null) return null;
  const finished = m.hs != null && m.as != null;
  const k = m.kickoff && /T\d\d:\d\d/.test(String(m.kickoff)) ? Date.parse(m.kickoff) : NaN;
  const at = entry.at ? Date.parse(entry.at) : NaN;
  if (finished) {
    if (!Number.isNaN(k) && !Number.isNaN(at) && at >= k) return 'after_kickoff';
    return 'grading';
  }
  if (!Number.isNaN(k) && k > Date.now()) return 'upcoming';
  return 'live';
}
function leaderboardRows() {
  const rows = [];
  for (const ns of Object.keys(log)) {
    if (!isPlayerNs(ns)) continue;
    const entries = log[ns] || [];
    if (!entries.length) continue;
    const record = computeRecord(entries);
    rows.push({
      name: ns,
      hits: record.hits,
      misses: record.misses,
      settled: record.settled,
      memories: entries.length,
      last_active: entries[0]?.at || null,
    });
  }
  rows.sort(
    (a, b) =>
      b.hits - a.hits ||
      b.hits / (b.settled || 1) - a.hits / (a.settled || 1) ||
      b.memories - a.memories
  );
  return rows.slice(0, 20);
}
app.get('/api/leaderboard', (_req, res) => res.json({ rows: leaderboardRows() }));
app.post('/api/leaderboard', (_req, res) => res.json({ rows: leaderboardRows() }));

// The Agent board inside the Record tab: four named models, win-rate only (no W-L), each judged
// by the same settler and learning from its OWN Walrus-stored record. Kept off the human
// leaderboard (isPlayerNs excludes agent:* namespaces).
app.get('/api/agents', (_req, res) => res.json({ agents: agentBoard(log) }));
app.post('/api/agents', (_req, res) => res.json({ agents: agentBoard(log) }));

// One model's pick history (read-only) with blob ids — users can view but never write an agent ns.
app.post('/api/agent-picks', (req, res) => {
  const out = agentPicks(log, String((req.body || {}).slug || ''));
  if (!out) return res.status(404).json({ error: 'unknown agent' });
  res.json(out);
});

// Teams in matches that have NOT finished — used to narrow another user's "open calls"
// to predictions about fixtures still to come.
function upcomingTeamSet() {
  const set = new Set();
  for (const m of loadFixtures().matches) {
    if (m.finished) continue;
    set.add(String(m.home).toLowerCase());
    set.add(String(m.away).toLowerCase());
  }
  return set;
}
const SPOTLIGHT_MIN_SETTLED = Number(process.env.SPOTLIGHT_MIN_SETTLED || 3);

// Cross-user "shared memory": top predictors by settled win rate, plus each one's open calls
// when they have opted into sharing (private users contribute a hidden count, never the calls).
function spotlightPayload() {
  return spotlight(log, {
    isPlayer: isPlayerNs,
    computeRecord,
    minSettled: SPOTLIGHT_MIN_SETTLED,
    limit: 10,
    upcomingTeams: upcomingTeamSet(),
  });
}
app.get('/api/spotlight', (_req, res) => res.json(spotlightPayload()));
app.post('/api/spotlight', (_req, res) => res.json(spotlightPayload()));

// Per-user sharing toggle. Private by default: a user must opt in before others can inspect
// their individual calls. POST with no `share` reads the current state; with a boolean, sets it.
app.post('/api/sharing', (req, res) => {
  const { handle, share } = req.body || {};
  if (!handle) return res.status(400).json({ error: 'handle is required' });
  const ns = nsFor(handle);
  if (typeof share === 'boolean') return res.json(setSharing(ns, share));
  res.json(getSharing(ns));
});

// ---------------------------------------------------------------------------
// Portable memory: the agent-to-agent surface. Another agent (e.g. Hermes) mints a token for
// a user's namespace, then saves and recalls that user's WC-2026 memories through these routes
// — so memory written in inlet is readable from a different agent, in a different app, later.
// Writes are batched and drained through the serialized queue; recall is token-scoped and reads
// the same Walrus namespace the web agent uses.
// ---------------------------------------------------------------------------
const AGENT_BATCH_MAX = Number(process.env.AGENT_BATCH_MAX || 25);

// Topic gate: external agents may only persist memories that are actually about the World Cup,
// so inlet's namespace doesn't fill with unrelated conversation. Cheap heuristic — a WC keyword
// or a real tournament team name. Tightenable later with an LLM classifier.
let _allTeams = null;
let _allTeamsAt = 0;
function allTeamSet() {
  if (_allTeams && Date.now() - _allTeamsAt < 60_000) return _allTeams;
  const set = new Set();
  for (const m of loadFixtures().matches) {
    set.add(String(m.home).toLowerCase());
    set.add(String(m.away).toLowerCase());
  }
  _allTeams = set;
  _allTeamsAt = Date.now();
  return set;
}
const WC_KEYWORDS = /\b(world cup|wc\s?20?26|group [a-l]\b|knockout|round of 16|quarter\s?final|semi\s?final|\bfinal\b|kick\s?off|matchday|qualif|predict|prediction|scoreline?|\bgoals?\b|\bwins?\b|\bbeat\b|\bdraw\b|\bvs\b|advance|group stage|top scorer)\b/i;
function isWorldCupTopic(text) {
  const t = String(text || '').toLowerCase();
  if (t.trim().length < 3) return false;
  if (WC_KEYWORDS.test(t)) return true;
  for (const team of allTeamSet()) if (team && t.includes(team)) return true;
  return false;
}

// Resolve the namespace a bearer token authorizes; 401 otherwise.
function agentAuth(req, res, next) {
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  const ns = nsForToken(token);
  if (!ns) return res.status(401).json({ error: 'invalid or missing bearer token — mint one at /api/keys/mint' });
  req.agentNs = ns;
  next();
}

// Mint (or rotate) a namespace's token. TOFU: first mint claims the namespace; a later mint
// must present the current token. The plaintext token is returned ONCE — store it in your agent.
app.post('/api/keys/mint', rateLimit, (req, res) => {
  const { handle, token } = req.body || {};
  if (!handle) return res.status(400).json({ error: 'handle is required' });
  const ns = nsFor(handle);
  if (ns === SELF_NS) return res.status(400).json({ error: 'that name belongs to the agent itself' });
  const out = mintAgentKey(ns, token);
  if (out.error) return res.status(out.code || 400).json({ error: out.error });
  res.json({
    namespace: out.namespace,
    token: out.token,
    rotated: out.rotated,
    note: 'Store this token now — it is shown only once. Use it as `Authorization: Bearer <token>` on /api/agent/*.',
  });
});

// Batch-save memories into the authorized namespace. Off-topic lines are rejected (not stored).
// These are FIRST-CLASS user memories — written with NO `source`, exactly like the web/Telegram
// chat path — so a prediction saved here from the CLI/Claude Code/any agent is settled, counted on
// the Record tab, and shown in history under the same handle on the website. One namespace per
// handle, one pipeline, every surface: the entry point never changes where the data lands.
// Returns a job id to poll; durable mainnet writes are slow and run one at a time.
app.post('/api/agent/remember', agentAuth, (req, res) => {
  const ns = req.agentNs;
  let { memories } = req.body || {};
  if (typeof memories === 'string') memories = [memories];
  if (!Array.isArray(memories) || !memories.length) {
    return res.status(400).json({ error: 'memories must be a non-empty array of strings (or a single string)' });
  }
  if (memories.length > AGENT_BATCH_MAX) {
    return res.status(400).json({ error: `batch too large: ${memories.length} > ${AGENT_BATCH_MAX}. Split it into smaller batches.` });
  }
  const accepted = [];
  const rejected = [];
  for (const raw of memories) {
    const text = String(raw || '').trim().slice(0, 2000);
    if (!text) { rejected.push({ text: raw, reason: 'empty' }); continue; }
    if (!isWorldCupTopic(text)) { rejected.push({ text, reason: 'not about the World Cup — only WC 2026 memories are stored' }); continue; }
    accepted.push(text);
  }
  let jobId = null;
  if (accepted.length) {
    const at = new Date().toISOString();
    // Hot tier now → recallable on the next turn even before the durable write lands. No `source`:
    // the settler only grades source-less entries (settle.mjs candidate filter), so omitting it is
    // exactly what puts an agent/CLI pick on the same record and history as a website pick.
    if (tierEnabled()) for (const t of accepted) tierWrite(ns, t, { at }).catch(() => {});
    jobId = writeQueue.enqueue(ns, accepted, { at });
  }
  res.status(accepted.length ? 202 : 422).json({
    namespace: ns,
    accepted: accepted.length,
    rejected,
    job_id: jobId,
    poll: jobId ? `/api/agent/job/${jobId}` : null,
    queue_depth: writeQueue.pendingDepth(),
  });
});

// Poll a batch's durable-write progress (per-item blob ids as they land). Token-scoped: a token
// can only read jobs for its own namespace.
app.get('/api/agent/job/:id', agentAuth, (req, res) => {
  const job = writeQueue.getJob(req.params.id);
  if (!job || job.namespace !== req.agentNs) return res.status(404).json({ error: 'no such job for this namespace' });
  res.json(job);
});

// Recall the authorized user's WC-2026 memories from Walrus. This is the "Hermes recalls your
// inlet memories" path — same namespace, same semantic recall the web agent uses.
app.post('/api/agent/recall', agentAuth, rateLimit, async (req, res) => {
  const totalStart = performance.now();
  try {
    const ns = req.agentNs;
    const { query, limit } = req.body || {};
    if (!query) return res.status(400).json({ error: 'query is required' });
    const lim = Math.min(Math.max(Number(limit) || 8, 1), 20);
    const r = await memwal.recall({ query, namespace: ns, limit: lim });
    let results = (r?.results || []).map((x) => ({ text: x.text, blob_id: x.blob_id || null, distance: x.distance }));
    const have = new Set(results.map((x) => x.text));
    // Hot tier: a memory saved through /api/agent/remember lands in Postgres immediately (via
    // tierWrite) but Walrus indexes it ~72s later, so semantic recall alone misses a just-saved
    // call. Merge the hot tier in — same instant-recall guarantee the web chat path relies on —
    // so "save then recall" works for external agents too.
    if (tierEnabled()) {
      try {
        const hot = await tierRecall(ns, query, lim);
        for (const h of hot) {
          if (h.text && !have.has(h.text)) { results.push({ text: h.text, blob_id: null, distance: h.distance, tier: 'hot' }); have.add(h.text); }
        }
      } catch (e) { /* hot tier is best-effort; Walrus results still stand */ }
    }
    // Availability patch: also surface very-recent display-mirror writes (durable writes that
    // have landed but the relayer has not finished indexing).
    const fresh = (log[ns] || [])
      .filter((e) => e.at && Date.now() - Date.parse(e.at) < 3 * 60_000 && !have.has(e.text))
      .slice(0, 3)
      .map((e) => ({ text: e.text, blob_id: e.blob_id || null, distance: 0, fresh: true }));
    results = [...fresh, ...results];
    res.json({ namespace: ns, results, total: results.length, latency: { total_ms: msSince(totalStart) } });
  } catch (e) {
    res.status(502).json({ error: String(e?.message || e) });
  }
});

app.get('/api/today', (_req, res) => res.json({ today: mapToday() }));
app.post('/api/today', (_req, res) => res.json({ today: mapToday() }));

// All 12 group tables for the Scout group browser. Pure computation over the fixtures
// mirror — no LLM, no memory — so it is cheap and safe to call without a rate limit.
app.get('/api/groups', (_req, res) => res.json(groupTables()));
app.post('/api/groups', (_req, res) => res.json(groupTables()));

// Scout report: inlet's grounded read + bold prediction for one team or one group,
// tied to anything THIS user has said about it. Reuses the chat LLM and rate limit.
// Read-only by design — browsing the groups never burns a permanent blob.
app.post('/api/scout', rateLimit, async (req, res) => {
  const totalStart = performance.now();
  try {
    const { handle, subject } = req.body || {};
    if (!handle || !subject || !subject.type || !subject.name) {
      return res.status(400).json({ error: 'handle and subject {type, name} are required' });
    }
    if (nsFor(handle) === SELF_NS) return res.status(400).json({ error: 'that name belongs to the agent itself — pick another' });

    const tables = groupTables();
    let subjectLabel = '';
    let stats = null;
    let statsBlock = '';
    if (subject.type === 'group') {
      const g = tables.groups.find((x) => x.group.toUpperCase() === String(subject.name).toUpperCase());
      if (!g) return res.status(404).json({ error: `no group "${subject.name}"` });
      subjectLabel = `Group ${g.group}`;
      stats = g;
      statsBlock = formatGroupStats(g);
    } else {
      let found = null;
      let letter = null;
      for (const g of tables.groups) {
        const t = g.teams.find((x) => x.name.toLowerCase() === String(subject.name).toLowerCase());
        if (t) { found = t; letter = g.group; break; }
      }
      if (!found) return res.status(404).json({ error: `no team "${subject.name}"` });
      subjectLabel = found.name;
      stats = { ...found, group: letter };
      statsBlock = formatTeamStats(found, letter);
    }

    // The user's own relevant memories, so inlet can tie the read to what they said.
    let memories = [];
    try {
      const r = await memwal.recall({ query: `${subjectLabel} World Cup prediction`, namespace: nsFor(handle), limit: 6, maxDistance: 0.85 });
      memories = (r?.results || []).slice(0, 4);
    } catch {
      memories = [];
    }
    const memBlock = memories.length ? memories.map((m) => `- ${m.text}`).join('\n') : '(no relevant predictions from this user)';

    const sys =
      `You are inlet, an arrogant World Cup 2026 prediction Oracle delivering a SCOUTING REPORT on ${subjectLabel}. ` +
      'Speak in your cocky, football-slang voice but stay GROUNDED: use ONLY the real stats provided, and never ' +
      'invent a score or result. Give a sharp read of their form and ONE bold prediction (who advances, wins the ' +
      'group, or takes the next match). If the user has a relevant prediction below, needle them about it in one ' +
      'short aside. 2 to 4 punchy sentences. Plain text — no markdown, no headings, no lists, no images.';
    const user =
      `Real stats (ground truth — do not contradict):\n${statsBlock}\n\n` +
      `What this user has said about it:\n${memBlock}\n\n` +
      `Give your scouting report on ${subjectLabel}.`;

    const reply = (await llmChat(
      [
        { role: 'system', content: sys },
        { role: 'user', content: user },
      ],
      { maxTokens: 220, model: process.env.LLM_SCOUT_MODEL || undefined }
    )).trim();

    res.json({
      subject: { type: subject.type, name: subjectLabel },
      stats,
      reply,
      memories_used: memories.map((m) => ({ text: m.text, blob_id: m.blob_id, distance: m.distance })),
      latency: { total_ms: msSince(totalStart) },
    });
  } catch (e) {
    res.status(502).json({ error: String(e?.message || e) });
  }
});

// --- Admin: manual results entry, forced polls and settles. Guarded by ADMIN_TOKEN. ---
function adminOnly(req, res, next) {
  if (!process.env.ADMIN_TOKEN) return res.status(503).json({ error: 'admin disabled (ADMIN_TOKEN not set)' });
  if ((req.headers['x-admin-token'] || '') !== process.env.ADMIN_TOKEN) return res.status(401).json({ error: 'bad admin token' });
  next();
}

app.post('/api/admin/sync-fixtures', adminOnly, async (_req, res) => {
  try {
    const matches = await syncFixtures();
    res.json({ fixtures: matches.length, finished: matches.filter((m) => m.finished).length });
  } catch (e) {
    res.status(502).json({ error: String(e?.message || e) });
  }
});

app.post('/api/admin/record-result', adminOnly, async (req, res) => {
  try {
    const match = parseManualResult(req.body?.text);
    if (!match) return res.status(400).json({ error: 'could not parse — expected "Home 2-1 Away[, stage][, YYYY-MM-DD]"' });
    const text = await recordResult(match);
    const settlements = await settleAll({
      memwal,
      log,
      results: [match],
      appendLog,
      queueDossierUpdate,
      skip: (ns) => TEST_NS.test(ns),
    });
    res.json({ recorded: text, settlements });
  } catch (e) {
    res.status(502).json({ error: String(e?.message || e) });
  }
});

app.post('/api/admin/poll-results', adminOnly, async (req, res) => {
  try {
    res.json(await pollAndSettle({ force: Boolean(req.body?.force) }));
  } catch (e) {
    res.status(502).json({ error: String(e?.message || e) });
  }
});

// Rebuild a namespace's relayer search index straight from its durable Walrus blobs: the relayer
// re-downloads the owned blobs, SEAL-decrypts, re-embeds, and reinserts the vectors. This is the
// recovery path if the index is ever lost or rebuilt — recall keeps working because the source of
// truth is Walrus, not the index. Demoable: it proves an agent's whole learning record (or any
// user's memories) can be reconstructed from Walrus alone. Returns { restored, skipped, total }.
app.post('/api/admin/restore', adminOnly, async (req, res) => {
  try {
    const ns = String(req.body?.namespace || '').trim();
    if (!ns) return res.status(400).json({ error: 'namespace is required' });
    const raw = Number(req.body?.limit);
    const limit = Number.isFinite(raw) ? Math.max(1, Math.min(200, Math.trunc(raw))) : 50;
    const r = await memwal.restore(ns, limit);
    res.json({ namespace: ns, restored: r?.restored ?? 0, skipped: r?.skipped ?? 0, total: r?.total ?? 0, owner: r?.owner });
  } catch (e) {
    res.status(502).json({ error: String(e?.message || e) });
  }
});

// --- Background watcher: real results land on Walrus and settle predictions on their own,
// every ~30 minutes during the tournament. ---
if (process.env.AUTO_POLL !== '0') {
  setTimeout(() => pollAndSettle().catch((e) => console.warn('[watcher]', e)), 20_000).unref();
  setInterval(() => pollAndSettle().catch((e) => console.warn('[watcher]', e)), 30 * 60_000).unref();
}

// --- Telegram surface: the same memory, reachable from a phone. ---
if (process.env.TELEGRAM_BOT_TOKEN) {
  startTelegram({
    token: process.env.TELEGRAM_BOT_TOKEN,
    dataDir: DATA_DIR,
    hooks: {
      chatTurn,
      digestFor: (handle) => digestFor(nsFor(handle)),
      memoriesFor: (handle) => (log[nsFor(handle)] || []).slice(0, 10),
      recordFor: (handle) => computeRecord(log[nsFor(handle)]),
      panelFor: async (handle) => {
        const ns = nsFor(handle);
        const panel = await runPanel({ memwal, handle });
        for (const note of panel.notes) {
          const at = new Date().toISOString();
          memwal
            .rememberAndWait(note, ns, { timeoutMs: 120_000 })
            .then((r) => appendLog(ns, { text: note, blob_id: r?.blob_id || null, id: r?.id || null, at, source: 'panel' }))
            .catch(() => appendLog(ns, { text: note, blob_id: null, id: null, at, source: 'panel', pending: true }));
        }
        return panel.takes;
      },
    },
  });
  console.log('[telegram] bot surface started');
}

app.listen(PORT, () => {
  console.log(`MemWal agent listening on :${PORT}`);
});
