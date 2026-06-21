// Four NAMED model-agents that each put a pre-match pick on the record, judged by the same
// settler as everyone else. This generalises pundit-self.mjs (one self-agent) to a panel of
// real models — so the Record tab can compare how Claude Opus, Claude Sonnet, DeepSeek V4 Pro and
// DeepSeek V4 Flash actually call the tournament, and whether their OWN Walrus memory makes
// them better over time.
//
// Two deliberate properties:
//   - Each model recalls ONLY its own `agent:<slug>` namespace (past picks + settled HIT/MISS).
//     It never sees another model's picks, so the board is an unbiased head-to-head and the
//     memory loop (predict → settle → recall → adjust) is demonstrated per model.
//   - Durable writes go through the shared serialized write queue (enqueueWrite), never a direct
//     rememberAndWait — so 4 model picks landing at once (plus live user saves) can't contend on
//     the single MemWalAccount.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { llmChat } from './lib.mjs';
import { todaysFixtures } from './results.mjs';
import { computeRecord, computeAgentScore, gradeOf, verdictOf, normalizeSettlementText } from './settle.mjs';
import { tierEnabled, tierWrite } from './memtier.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'agent-pundit.json');

// The panel. Model ids verified against swiftrouter's live /models.
export const AGENT_MODELS = [
  {
    slug: 'opus', label: 'Claude Opus 4.6', model: 'claude-opus-4-6', maker: 'Anthropic',
    blurb: 'The heavyweight of Anthropic\'s Claude family — its most capable model, built for deep reasoning and weighing many factors before committing to a call.',
  },
  {
    slug: 'sonnet', label: 'Claude Sonnet 4.6', model: 'claude-sonnet-4-6', maker: 'Anthropic',
    blurb: 'Anthropic\'s balanced Claude — fast and sharp, the everyday workhorse that trades a little of Opus\'s depth for speed.',
  },
  {
    slug: 'pro', label: 'DeepSeek V3.1', model: 'deepseek-v3.1', maker: 'DeepSeek',
    blurb: 'DeepSeek\'s flagship V3.1 — a strong, decisive model that commits to a clean call, the heavyweight counterpart to the quick V4 Flash.',
  },
  {
    slug: 'flash', label: 'DeepSeek V4 Flash', model: 'deepseek-v4-flash', maker: 'DeepSeek',
    blurb: 'DeepSeek\'s lightweight speed model — quick, cheap calls that favour fast instinct over long deliberation.',
  },
];
export const agentNsFor = (slug) => `agent:${slug}`;
export const isAgentNs = (ns) => String(ns || '').startsWith('agent:');
const bySlug = new Map(AGENT_MODELS.map((m) => [m.slug, m]));

// opus/v4-pro are genuinely slow on swiftrouter — give the call real room before aborting.
const AGENT_TIMEOUT_MS = Number(process.env.LLM_AGENT_TIMEOUT_MS || 90_000);
const MIN_LEAD_MS = 10 * 60_000; // a pick this close to kickoff proves nothing
const DAILY_CAP = Number(process.env.AGENT_DAILY_CAP || 20); // relayer budget guard across all models

const readState = () => {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return { predicted: {} };
  }
};
const saveState = (s) => {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(s));
};

const systemFor = (label) =>
  `You are ${label}, an AI model making YOUR OWN pre-match World Cup 2026 pick, judged against the ` +
  `real result and kept on your permanent record.\n` +
  `HOW YOU ARE SCORED — this is the actual rule, trust it over any instinct:\n` +
  `- You are judged on the OUTCOME: which side wins, or a draw.\n` +
  `- Call the right side and it is a HIT — even if you also gave a scoreline that turned out wrong ` +
  `(say "2-0" and it ends 2-1: still a HIT). A wrong scoreline NEVER costs you anything as long as ` +
  `the winner is right.\n` +
  `- Naming the exact final scoreline on top of the right winner scores EVEN higher (a bonus).\n` +
  `- Only calling the wrong side — or a draw that did not happen — is a MISS.\n` +
  `So there is NO downside to committing to a confident scoreline: be bold and specific, never hedge ` +
  `or go vague to "play it safe". A past pick marked HIT was correct even if its scoreline missed, so ` +
  `do NOT "learn" to drop scorelines.\n` +
  `You are given ONLY your own past picks and their settled HIT/MISS verdicts, each dated; you cannot ` +
  `see other models. Learn from them: if you called a WINNER wrong before, adjust and say so, citing ` +
  `that pick's date plainly (like "on 11 June"), never in bracket form and never an invented date.\n` +
  `Reply with EXACTLY ONE sentence: a clear, settleable pick for this match (a winner or a draw, with ` +
  `a confident scoreline) followed by a brief reason. First person, plain text, no markdown, no ` +
  `hedging into both outcomes. Output ONLY that final pick sentence — do NOT restate the task, do NOT ` +
  `narrate your reasoning or list your past picks, do NOT think out loud.`;

// Reasoning-style models (notably V4 Pro) sometimes narrate their working into the answer
// ("We are asked to make a pick… We have one past pick…") and can even be cut off mid-thought before
// the actual call. Keep only the pick: strip any think-tags, then from a multi-sentence answer take
// the last sentence that reads like a settleable call, dropping the meta-reasoning preamble. A clean
// one-sentence pick from the other models passes through untouched.
function cleanPick(text) {
  const t = String(text || '').replace(/<\/?think>/gi, ' ').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  const sentences = t.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
  if (sentences.length <= 1) return t;
  const isMeta = (s) => /^(we are asked|we have|we must|we need|let me|okay|ok[,.]|so[,.]|now[,.]|first[,.]|looking at|given|the (match|task)|considering)/i.test(s);
  const isPick = (s) => /\b(win|wins|beat|beats|edge|edges|draw|defeat|defeats|over|nil|advance|take it|to take|\d\s*[-–]\s*\d)\b/i.test(s);
  const calls = sentences.filter((s) => !isMeta(s) && isPick(s));
  if (calls.length) return calls[calls.length - 1];
  const nonMeta = sentences.filter((s) => !isMeta(s));
  return (nonMeta.length ? nonMeta : sentences).join(' ').trim();
}

// The single soonest not-yet-started fixture with enough lead — the one match all four models call.
export function nextFixture() {
  const now = Date.now();
  return (
    todaysFixtures()
      .filter((m) => !m.finished && m.kickoff && Date.parse(m.kickoff) - now > MIN_LEAD_MS)
      .sort((a, b) => Date.parse(a.kickoff) - Date.parse(b.kickoff))[0] || null
  );
}

// Build one model's prompt context from its OWN namespace only (recall + dated verdicts + record).
async function ownContext({ memwal, log, ns, m }) {
  let past = [];
  try {
    const r = await memwal.recall({
      query: `${m.home} ${m.away} predictions, picks and settled results`,
      namespace: ns,
      limit: 8,
      maxDistance: 0.9,
    });
    past = r?.results || [];
  } catch {
    past = (log[ns] || []).slice(0, 8).map((e) => ({ text: e.text }));
  }
  const dated = past.map((r) => {
    const e = (log[ns] || []).find((x) => x.text === r.text);
    // Show the deterministically-correct HIT/MISS label, so a model never "learns" the wrong lesson
    // from a settlement the old judge mislabelled (a correct winner frozen on Walrus as a MISS).
    const shown = normalizeSettlementText(r.text);
    return `- ${e?.at ? '[' + String(e.at).slice(0, 10) + '] ' : ''}${shown}`;
  });
  const record = computeRecord(log[ns]);
  return [
    `Match: ${m.home} vs ${m.away} (${m.stage}), kickoff ${m.kickoff}.`,
    record.settled > 0
      ? `Your settled record so far: ${record.hits} correct, ${record.misses} wrong.`
      : 'You have no settled picks yet.',
    dated.length ? `Your past picks and verdicts:\n${dated.join('\n')}` : 'You have no stored picks yet.',
    'Make your pick.',
  ].join('\n\n');
}

// One in-flight pick per (model, match). The scheduled poll (agentPredictDue) and an on-demand
// chat relay (agentPickForNext) can ask the same model for the same match at the same time; node
// is single-threaded but the ~90s llmChat await opens a window where both pass the "already
// predicted?" check and both write. Coalescing on this key guarantees exactly one LLM call and one
// durable pick per match — the on-demand caller just awaits the poll's in-flight result.
const inflight = new Map();

// Ask one model for its pick on a match and durably record it. Returns the stored text, or null.
function makePick(args) {
  const key = `${args.am.slug}:${args.m.id}`;
  const existing = inflight.get(key);
  if (existing) return existing;
  const p = makePickInner(args).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

async function makePickInner({ memwal, log, appendLog, enqueueWrite, am, m, state }) {
  const ns = agentNsFor(am.slug);
  const user = await ownContext({ memwal, log, ns, m });
  let pick;
  try {
    pick = (
      await llmChat(
        [
          { role: 'system', content: systemFor(am.label) },
          { role: 'user', content: user },
        ],
        // noFallback: a model-agent's pick must come from THAT model, never a silent substitute.
        { maxTokens: 160, model: am.model, timeoutMs: AGENT_TIMEOUT_MS, noFallback: true }
      )
    ).trim();
  } catch (e) {
    console.warn(`[agent:${am.slug}] LLM failed:`, String(e?.message || e).slice(0, 120));
    return null;
  }
  pick = cleanPick(pick);
  if (!pick) return null;
  // "AGENT PREDICTED:" is the prefix the settler recognises; stored with NO source so it stays a
  // settlement candidate. The write is serialized through the shared queue.
  const text = `AGENT PREDICTED: ${pick}`;
  const at = new Date().toISOString();
  if (tierEnabled()) tierWrite(ns, text, { type: 'prediction', at }).catch(() => {});
  enqueueWrite(ns, text, { at });
  if (state) {
    state.predicted[`${am.slug}:${m.id}`] = at;
    saveState(state);
  }
  console.log(`[agent:${am.slug}] pick queued for ${m.home} vs ${m.away}: ${pick.slice(0, 80)}`);
  return text;
}

// Each model predicts the single next fixture, once. Cached per (model, match) so re-running the
// poll never re-asks or re-writes. Returns the picks made this cycle.
export async function agentPredictDue({ memwal, log, appendLog, enqueueWrite }) {
  const m = nextFixture();
  if (!m) return [];
  const state = readState();
  const todayKey = new Date().toISOString().slice(0, 10);
  const madeToday = Object.values(state.predicted).filter((t) => String(t).slice(0, 10) === todayKey).length;
  // Models that still owe a pick for this match, capped at the remaining daily budget.
  const eligible = AGENT_MODELS.filter((am) => !state.predicted[`${am.slug}:${m.id}`]);
  const toRun = eligible.slice(0, Math.max(0, DAILY_CAP - madeToday));
  if (!toRun.length) return [];
  // Run the models in parallel: each pick is an independent ~90s LLM call, so awaiting them in
  // series made a 4-model cycle ~4x slower than it needs to be. Their durable writes also land
  // close together now, so the write queue can fold them into a single rememberBulk flush. Picks
  // stay unbiased (each model still recalls only its OWN namespace) and makePick coalesces per
  // (model, match), so this can't double-call or double-write.
  const settled = await Promise.all(
    toRun.map(async (am) => {
      const text = await makePick({ memwal, log, appendLog, enqueueWrite, am, m, state });
      return text ? { slug: am.slug, match: `${m.home} vs ${m.away}`, text } : null;
    })
  );
  return settled.filter(Boolean);
}

// On-demand: relay a model's existing pick for the next fixture if it has one (NO LLM call);
// otherwise make one now. Used by the chat "ask opus to predict" intent — relay-first keeps the
// common case free of model calls.
export async function agentPickForNext({ memwal, log, appendLog, enqueueWrite, slug }) {
  const am = bySlug.get(slug);
  if (!am) return null;
  const m = nextFixture();
  if (!m) return { am, match: null, entry: null, fresh: false };
  const ns = agentNsFor(am.slug);
  const state = readState();
  // Already on record for this match? Relay it (newest matching prediction).
  if (state.predicted[`${am.slug}:${m.id}`]) {
    const entry = (log[ns] || []).find((e) => !e.source) || (log[ns] || [])[0] || null;
    return { am, match: m, entry, fresh: false };
  }
  const text = await makePick({ memwal, log, appendLog, enqueueWrite, am, m, state });
  if (!text) return { am, match: m, entry: null, fresh: false };
  // The durable write is still draining the queue; surface the just-made text immediately.
  const entry = (log[ns] || []).find((e) => e.text === text) || { text, blob_id: null, at: new Date().toISOString() };
  return { am, match: m, entry, fresh: true };
}

// Score-based board for the Record tab: points out of 10 + trust grade (A+/A/B/C/D), sorted
// best-first so the leaderboard reads top-to-bottom. Win rate is kept too for reference.
export function agentBoard(log) {
  return AGENT_MODELS.map((am) => {
    const entries = log[agentNsFor(am.slug)] || [];
    const sc = computeAgentScore(entries); // hits/misses are re-graded from text, not raw verdicts
    const open = entries.find((e) => !e.source); // newest still-unsettled prediction = its live call
    const picks = entries.filter((e) => !e.source).length; // predictions, excluding settlement/panel rows
    return {
      slug: am.slug,
      label: am.label,
      model: am.model,
      maker: am.maker,
      blurb: am.blurb,
      points: sc.points,
      grade: sc.grade,
      streak: sc.streak,
      exact: sc.exact,
      wr: sc.settled ? Math.round((sc.hits / sc.settled) * 100) : null,
      hits: sc.hits,
      misses: sc.misses,
      settled: sc.settled,
      picks,
      // The model's current live call (for the next fixture), surfaced on the board so it's clear
      // each model HAS predicted the upcoming match without opening the detail card.
      nextPick: open ? String(open.text).replace(/^AGENT PREDICTED:?\s*/i, '').trim() : null,
      nextPickBlob: open?.blob_id || null,
    };
  }).sort((a, b) => b.points - a.points || b.settled - a.settled);
}

// A model's pick history (read-only), newest first, with blob ids for the on-chain proof. Each
// settled pick carries its score grade (exact/winner/wrong) so the detail can show how it scored.
export function agentPicks(log, slug) {
  const am = bySlug.get(slug);
  if (!am) return null;
  const entries = (log[agentNsFor(am.slug)] || []).slice(0, 50).map((e) => ({
    // Display the deterministically re-graded label/verdict, not the raw stored one the LLM judge set.
    text: e.source === 'settlement' ? normalizeSettlementText(e.text) : e.text,
    blob_id: e.blob_id || null,
    at: e.at || null,
    source: e.source || null,
    verdict: e.source === 'settlement' ? verdictOf(e) : null,
    grade: e.source === 'settlement' ? gradeOf(e) : null,
  }));
  const all = log[agentNsFor(am.slug)] || [];
  const sc = computeAgentScore(all); // hits/misses re-graded from text, consistent with points
  return {
    slug: am.slug, label: am.label, model: am.model, maker: am.maker, blurb: am.blurb,
    points: sc.points, grade: sc.grade, streak: sc.streak, exact: sc.exact,
    wr: sc.settled ? Math.round((sc.hits / sc.settled) * 100) : null,
    hits: sc.hits, misses: sc.misses, settled: sc.settled, entries,
  };
}

// Map a free-text alias from chat ("opus", "deepseek r1", "v4 flash") to a model, or null.
export function resolveAgentAlias(text) {
  const t = String(text || '').toLowerCase();
  if (/\bopus\b/.test(t)) return bySlug.get('opus');
  if (/\bsonnet\b/.test(t)) return bySlug.get('sonnet');
  if (/\bflash\b|\bv4[\s-]*flash\b/.test(t)) return bySlug.get('flash');
  if (/\bpro\b|\bv3(?:\.\d)?\b|deepseek\s*v3|\bv4[\s-]*pro\b|deepseek\s*v4|deepseek\s*r1|\br1\b/.test(t)) return bySlug.get('pro');
  return null;
}
