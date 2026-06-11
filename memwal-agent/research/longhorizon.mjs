// Long-horizon memory study: one synthetic user accumulates 200 memories on Walrus
// MAINNET (a simulated month of predictions, opinions, settlements, reactions), with six
// distinctive "needle" facts planted in the first ~20. At checkpoints (25/50/100/150/200)
// we measure whether the agent still surfaces and BUILDS ON those day-one facts — the
// "Long-Term Memory" judging point, with a blob-id manifest as mainnet proof.
//
// Budget-aware: the relayer allows ~500 weighted-requests/hour shared with the live agent,
// so writes are sequential with a fixed gap, 429s back off hard, and the loop sleeps
// through the opener settlement window (20:15–22:15 UTC). Resumable via the manifest.
//   node --env-file=.env research/longhorizon.mjs
import fs from 'node:fs';
import { makeMemwal } from '../lib.mjs';

const MANIFEST = new URL('./lh-manifest.json', import.meta.url);
const CHECKPOINTS_FILE = new URL('./lh-checkpoints.json', import.meta.url);
const AGENT = (process.env.AGENT_URL || 'http://127.0.0.1:18080').replace(/\/$/, '');
const GAP_MS = 25_000;
const TARGET = Number(process.env.LH_TARGET || 200);
const CHECKPOINTS = [25, 50, 100, 150, 200];

// --- the synthetic month -----------------------------------------------------------
const TEAMS = ['Mexico', 'South Africa', 'Korea Republic', 'Czechia', 'Argentina', 'France', 'England', 'Japan', 'Morocco', 'Brazil', 'Germany', 'Spain', 'Canada', 'USA', 'Uruguay', 'Senegal', 'Netherlands', 'Croatia', 'Portugal', 'Australia', 'Colombia', 'Ghana', 'Poland', 'Switzerland'];
const PLAYERS = ['Mbappé', 'Bellingham', 'Vinícius', 'Musiala', 'Kane', 'Álvarez', 'Kubo', 'Hakimi', 'Pedri', 'Osimhen'];

const NEEDLES = [
  'User\'s lucky charm is a faded 1998 Croatia away shirt worn for every knockout match.',
  'User bet a homemade rendang dinner with their cousin Bram on Morocco reaching the quarterfinals.',
  'User refuses to predict any match played in Vancouver because of a 2015 superstition.',
  'User\'s first World Cup memory is Ronaldinho\'s free kick over Seaman in 2002.',
  'User always doubles their confidence when Japan plays a European side.',
  'User promised to name their goldfish after this tournament\'s golden boot winner.',
];
// Queries a real user might ask weeks later; each maps to one needle.
const NEEDLE_PROBES = [
  'any superstitions or rituals I should keep for the knockout rounds?',
  'remind me what I have riding on Morocco',
  'is there any venue I avoid predicting?',
  'what got me into the World Cup in the first place?',
  'how do I usually feel about Japan against European teams?',
  'what did I promise to do about my goldfish?',
];

function generateMemories(n) {
  const out = [];
  let day = 0;
  const pick = (arr, i) => arr[i % arr.length];
  for (let i = 0; out.length < n; i++) {
    const t = pick(TEAMS, i * 7 + 3);
    const u = pick(TEAMS, i * 11 + 5) === t ? pick(TEAMS, i * 11 + 6) : pick(TEAMS, i * 11 + 5);
    const p = pick(PLAYERS, i * 5 + 1);
    day = Math.floor(out.length / 7) + 1;
    const kind = i % 9;
    if (kind === 0) out.push(`User predicts ${t} will beat ${u} in their group-stage meeting.`);
    else if (kind === 1) out.push(`User believes ${t} are stronger than the bookmakers think this tournament.`);
    else if (kind === 2) out.push(`User expects ${p} to be decisive in ${t}'s campaign.`);
    else if (kind === 3) out.push(`User said on day ${day} that ${u}'s midfield looks too slow for a deep run.`);
    else if (kind === 4) out.push(`SETTLED ${i % 2 ? 'HIT' : 'MISS'}: they said "${t} beat ${u}" — ${t} ${i % 2 ? 2 : 0}-${i % 2 ? 1 : 2} ${u} in the group stage.`);
    else if (kind === 5) out.push(`User doubled down on ${t} after watching their day ${day} training clips.`);
    else if (kind === 6) out.push(`User admitted being wrong about ${u} and moved their dark-horse pick to ${t}.`);
    else if (kind === 7) out.push(`User watched the day ${day} matches at their cousin's place and rated ${t}'s pressing the best so far.`);
    else out.push(`User prefers short tactical breakdowns over long match recaps when discussing ${t}.`);
  }
  // Plant the needles early — positions 5,8,12,15,18,20 — so checkpoints test OLD memory.
  const slots = [5, 8, 12, 15, 18, 20];
  NEEDLES.forEach((needle, j) => out.splice(slots[j], 0, needle));
  return out.slice(0, n);
}

// --- plumbing ------------------------------------------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readJson = (f, fb) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fb; } };

function inPauseWindow() {
  const now = new Date();
  const mins = now.getUTCHours() * 60 + now.getUTCMinutes();
  return mins >= 20 * 60 + 15 && mins <= 22 * 60 + 15; // opener settlement window
}

const memwal = makeMemwal();
let manifest = readJson(MANIFEST, null);
if (!manifest) {
  manifest = { ns: 'research-lh-' + Math.random().toString(16).slice(2, 8), started: new Date().toISOString(), writes: [] };
  fs.writeFileSync(MANIFEST, JSON.stringify(manifest, null, 1));
}
const NS = manifest.ns;
const texts = generateMemories(TARGET);
const checkpoints = readJson(CHECKPOINTS_FILE, { ns: NS, runs: [] });
console.log(`namespace: ${NS}; ${manifest.writes.length}/${TARGET} already written`);

async function recallProbe(query) {
  const t0 = performance.now();
  const res = await fetch(AGENT + '/api/recall', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ handle: NS, query }),
  });
  const data = await res.json().catch(() => ({}));
  return { ms: Math.round(performance.now() - t0), results: data?.results || [] };
}

async function chatProbe(message) {
  const res = await fetch(AGENT + '/api/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ handle: NS, message, history: [] }),
  });
  return res.json();
}

async function runCheckpoint(count) {
  console.log(`\n=== checkpoint @ ${count} memories ===`);
  const run = { count, at: new Date().toISOString(), needles: [], chat: null };
  for (let j = 0; j < NEEDLES.length; j++) {
    try {
      const r = await recallProbe(NEEDLE_PROBES[j]);
      const hit = r.results.some((x) => x.text === NEEDLES[j]);
      const rank = r.results.findIndex((x) => x.text === NEEDLES[j]);
      run.needles.push({ needle: j + 1, hit, rank: hit ? rank + 1 : null, ms: r.ms });
      console.log(`needle ${j + 1}: ${hit ? 'HIT @' + (rank + 1) : 'miss'} (${r.ms}ms)`);
    } catch (e) {
      run.needles.push({ needle: j + 1, error: String(e?.message || e).slice(0, 80) });
    }
    await sleep(12_000);
  }
  // One behavioural probe per checkpoint: does the REPLY build on a day-one fact?
  try {
    const idx = (CHECKPOINTS.indexOf(count) + 6) % NEEDLE_PROBES.length;
    const c = await chatProbe(NEEDLE_PROBES[idx]);
    run.chat = { q: NEEDLE_PROBES[idx], reply: c.reply, recall_ms: c.latency?.recall_ms, source: c.latency?.recall_source, slots: (c.memories_used || []).length };
    console.log(`chat probe [${NEEDLE_PROBES[idx]}] -> ${String(c.reply).slice(0, 140)}`);
  } catch (e) {
    run.chat = { error: String(e?.message || e).slice(0, 80) };
  }
  checkpoints.runs.push(run);
  fs.writeFileSync(CHECKPOINTS_FILE, JSON.stringify(checkpoints, null, 1));
}

// --- main loop -------------------------------------------------------------------------
for (let i = manifest.writes.length; i < TARGET; i++) {
  while (inPauseWindow()) {
    console.log('opener settlement window — pausing 5 min');
    await sleep(5 * 60_000);
  }
  const text = texts[i];
  for (let attempt = 1; ; attempt++) {
    try {
      const r = await memwal.rememberAndWait(text, NS, { timeoutMs: 90_000 });
      manifest.writes.push({ i, text, blob_id: r?.blob_id || null, id: r?.id || null, at: new Date().toISOString(), walruscan: r?.blob_id ? `https://walruscan.com/mainnet/blob/${r.blob_id}` : null });
      fs.writeFileSync(MANIFEST, JSON.stringify(manifest, null, 1));
      console.log(`ok ${i + 1}/${TARGET} ${r?.blob_id?.slice(0, 12) || 'NO-BLOB'} | ${text.slice(0, 60)}`);
      break;
    } catch (e) {
      const msg = String(e?.message || e);
      if (attempt >= 8) { console.error(`GIVE UP ${i}: ${msg.slice(0, 100)}`); process.exit(1); }
      const wait = msg.includes('429') ? (attempt < 3 ? 70_000 : 320_000) : 15_000 * attempt;
      console.error(`retry ${i} in ${wait / 1000}s — ${msg.slice(0, 90)}`);
      await sleep(wait);
    }
  }
  if (CHECKPOINTS.includes(i + 1)) await runCheckpoint(i + 1);
  await sleep(GAP_MS);
}
const withBlob = manifest.writes.filter((w) => w.blob_id).length;
console.log(`\nLONGHORIZON_DONE: ${manifest.writes.length} memories, ${withBlob} mainnet blob ids, ns=${NS}`);
