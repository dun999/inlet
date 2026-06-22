// Shared logic used by BOTH the web agent (server.mjs) and the CLI (cli.mjs).
// Sharing one implementation across two applications is itself the "portable memory" story:
// the same MemWalAccount + delegate key is read and used by more than one app.
import { MemWal } from '@mysten-incubation/memwal';

// Walrus Memory client from env. The account id is the on-chain MemWalAccount; the delegate
// key authorizes this process to read/write its memories.
export function makeMemwal() {
  return MemWal.create({
    key: process.env.MEMWAL_PRIVATE_KEY,
    accountId: process.env.MEMWAL_ACCOUNT_ID,
    serverUrl: process.env.MEMWAL_SERVER_URL || 'https://relayer.memory.walrus.xyz',
  });
}

// A user's name becomes their memory namespace, isolating each person inside the account.
export function nsFor(handle) {
  return (
    String(handle || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .slice(0, 64) || 'guest'
  );
}

// SECURITY/HYGIENE: strip a model's chain-of-thought out of its text. Some models wrap thinking in
// <think>…</think> (also <thinking>/<reasoning>/<thought>/<scratchpad>) inside `content`; others
// leave a tag dangling when the response is truncated. That thinking can quote the system prompt
// verbatim, so it must never reach a chat bubble or a Walrus blob. Returns the text with any such
// block removed.
export function stripReasoning(text) {
  let t = String(text || '');
  // Paired blocks anywhere in the text.
  t = t.replace(/<\s*(think|thinking|reasoning|thought|scratchpad)\s*>[\s\S]*?<\s*\/\s*\1\s*>/gi, '');
  // A dangling opener with no closer (truncated mid-thought) — drop from the tag to the end.
  t = t.replace(/<\s*(think|thinking|reasoning|thought|scratchpad)\s*>[\s\S]*$/i, '');
  // A dangling closer with no opener — drop the thinking preamble up to and including it.
  const close = t.match(/<\s*\/\s*(think|thinking|reasoning|thought|scratchpad)\s*>/i);
  if (close) t = t.slice(close.index + close[0].length);
  return t.trim();
}

// One OpenAI-compatible chat-completions call against a given provider. `timeoutMs` aborts a
// hung request (some swiftrouter models — opus, deepseek-r1 — are slow); 0/undefined = no limit.
async function llmCallOnce({ base, key, model, messages, maxTokens, extraHeaders, timeoutMs }) {
  const url = `${(base || '').replace(/\/$/, '')}/chat/completions`;
  const ctrl = timeoutMs ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${key}`,
        ...(extraHeaders || {}),
      },
      body: JSON.stringify({ model, messages, max_tokens: maxTokens, stream: false }),
      signal: ctrl ? ctrl.signal : undefined,
    });
  } catch (e) {
    if (ctrl && ctrl.signal.aborted) throw new Error(`LLM timed out after ${timeoutMs}ms`);
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (!res.ok) throw new Error(`LLM ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  const msg = data?.choices?.[0]?.message || {};
  // SECURITY: never surface a model's chain-of-thought as the answer. Reasoning models may leave
  // `content` empty and put their THINKING in `reasoning`/`reasoning_content`, or inline it in
  // `content` as <think>…</think>. That thinking can quote the system prompt verbatim, and because
  // chat replies are persisted to Walrus mainnet, returning it leaks the prompt permanently. So we
  // strip <think> blocks and treat an empty `content` as a FAILED call (throw → the caller's
  // fallback model / retry yields a real reply) rather than returning the raw `reasoning` field.
  const content = stripReasoning(msg.content || '');
  if (!content) throw new Error('LLM returned no answer content');
  return content;
}

// Primary provider with a fallback CHAIN, so a flaky upstream never takes the agent down. Tried
// in order, each tier only if the previous one failed:
//   1. the requested model (primary);
//   2. an optional per-call `fallback` (e.g. the dossier's opus-4-7 -> opus-4-6 on the same key);
//   3. a cross-MODEL fallback on the SAME provider (LLM_SWIFT_FALLBACK_MODEL on the swiftrouter
//      base + broad key) — stays up when only the Claude/GPT upstreams are 502 but swiftrouter is
//      otherwise fine (the exact outage we hit: Claude and GPT both 502, kimi/deepseek fine);
//   4. a cross-PROVIDER emergency (FALLBACK_LLM_*, e.g. OpenRouter deepseek) — stays up when the
//      whole primary provider is down.
// Secrets live only in the VPS .env, never in the repo. `noFallback` keeps the answer honest when
// the CALLER cares which specific model replied (the named model-agents): a failed
// `claude-opus-4-6` must never be silently answered by a different model.
// `swiftFallback: false` skips tier 3 (the kimi cross-model tier) for a specific caller. The chat
// roast prompt makes a reasoning model like kimi narrate its working and quote the system prompt,
// which the chat leak-guard then has to scrub to a safe line — so chat is better served falling
// straight to the clean general emergency model. Structured callers (dossier, panel, digest) keep
// the kimi tier, where its output is clean.
export async function llmChat(messages, { maxTokens = 1024, model, timeoutMs, noFallback = false, apiKey, baseUrl, fallback, swiftFallback = true } = {}) {
  const primaryBase = baseUrl || process.env.LLM_BASE_URL || 'https://api.openai.com/v1';
  const primaryModel = model || process.env.LLM_MODEL || 'gpt-4o-mini';
  const primaryKey = apiKey || process.env.LLM_API_KEY;

  const attempts = [{ base: primaryBase, key: primaryKey, model: primaryModel }];
  if (!noFallback) {
    if (fallback && fallback.model) {
      attempts.push({ base: fallback.baseUrl || primaryBase, key: fallback.apiKey || primaryKey, model: fallback.model });
    }
    if (swiftFallback && process.env.LLM_SWIFT_FALLBACK_MODEL) {
      attempts.push({
        base: process.env.LLM_BASE_URL || primaryBase,
        key: process.env.LLM_API_KEY || primaryKey,
        model: process.env.LLM_SWIFT_FALLBACK_MODEL,
      });
    }
    if (process.env.FALLBACK_LLM_BASE_URL && process.env.FALLBACK_LLM_API_KEY && process.env.FALLBACK_LLM_MODEL) {
      attempts.push({
        base: process.env.FALLBACK_LLM_BASE_URL,
        key: process.env.FALLBACK_LLM_API_KEY,
        model: process.env.FALLBACK_LLM_MODEL,
        extraHeaders: { 'HTTP-Referer': 'https://inlet.firdanrifaldi.com', 'X-Title': 'Inlet' },
      });
    }
  }

  // Drop identical tiers so we never retry the exact same base+key+model (e.g. a swift fallback
  // that equals the primary).
  const seen = new Set();
  const chain = attempts.filter((a) => { const k = `${a.base}|${a.key}|${a.model}`; if (seen.has(k)) return false; seen.add(k); return true; });

  let lastErr;
  for (let i = 0; i < chain.length; i++) {
    const a = chain[i];
    try {
      return await llmCallOnce({ base: a.base, key: a.key, model: a.model, messages, maxTokens, timeoutMs, extraHeaders: a.extraHeaders });
    } catch (e) {
      lastErr = e;
      const next = chain[i + 1];
      if (next) console.error(`[llm] ${a.model} failed (${String(e?.message || e).slice(0, 100)}); falling back to ${next.model}`);
    }
  }
  throw new Error(`all LLM attempts failed: ${String(lastErr?.message || lastErr)}`);
}

// Two genuinely separate agents with distinct personas and their own LLM turn. They run as a
// sequence so The Hater can react to what The Believer said, i.e. they actually debate. Both
// read the user's predictions from the shared Walrus namespace (the common source of truth),
// and each writes its own take back to it.
export const BELIEVER =
  'You are The Believer, a loud, relentlessly optimistic World Cup 2026 pundit on a Pundit Panel. ' +
  'You back the user\'s boldest predictions even harder and hype them up. Keep it to ONE ' +
  'or two short, punchy, quotable sentences. No hedging, no markdown. Reference the user\'s ' +
  'actual predictions by name.';

export const HATER =
  'You are The Hater, a ruthless, cynical World Cup 2026 pundit on the same Pundit Panel, ' +
  'sitting right next to The Believer. You mock the user\'s predictions using their own words and ' +
  'push back on The Believer\'s blind optimism. Keep it to ONE or two short, punchy, quotable ' +
  'sentences, a little mean but funny. No hedging, no markdown. Reference the user\'s actual ' +
  'predictions by name.';

const truncate = (s, n) => (s && s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s || '');

// A fast, cheap model for the pundits (snappy pundit panel takes, no reasoning overhead).
const PANEL_MODEL = () => process.env.LLM_PANEL_MODEL || 'gemma-3-27b';

async function recallPredictions(memwal, ns, query) {
  const recall = await memwal.recall({
    query: query || 'World Cup predictions, picks, bets and opinions',
    namespace: ns,
    limit: 8,
    maxDistance: 0.85,
  });
  return recall?.results || [];
}

// Run ONE pundit agent. The Hater is also handed The Believer's take so it can rebut it.
// Returns the take plus a `note` to persist back to the shared namespace.
export async function runPundit({ memwal, handle, which, believerText, used }) {
  const ns = nsFor(handle);
  const results = used || (await recallPredictions(memwal, ns));
  const memBlock = results.length
    ? results.map((m) => `- ${m.text}`).join('\n')
    : '(this user has not made any predictions yet)';
  const base = results.length
    ? "Give your pundit take on this user's World Cup predictions."
    : 'This user has not predicted anything yet. Give a short pundit take daring them to make a bold prediction.';
  const isHater = which === 'hater';
  const persona = isHater ? HATER : BELIEVER;
  const userContent = isHater && believerText
    ? `${base}\n\nThe Believer on the panel just said:\n"${believerText}"\n\nNow it is your turn: roast the user's picks and push back on The Believer.`
    : base;
  const text = (
    await llmChat(
      [
        { role: 'system', content: `${persona}\n\nThe user's stored predictions:\n${memBlock}` },
        { role: 'user', content: userContent },
      ],
      { maxTokens: 160, model: PANEL_MODEL() }
    )
  ).trim();
  const name = isHater ? 'The Hater' : 'The Believer';
  const note = results.length
    ? isHater
      ? `On a Pundit Panel, The Hater tore into the user's predictions and pushed back on The Believer: "${truncate(text, 220)}"`
      : `On a Pundit Panel, The Believer hyped up the user's predictions: "${truncate(text, 220)}"`
    : null;
  return {
    take: { name, text },
    memories_used: results.map((r) => ({ text: r.text, blob_id: r.blob_id, distance: r.distance })),
    note,
  };
}

// Convene both agents (used by the CLI): The Believer first, then The Hater rebutting it.
export async function runPanel({ memwal, handle }) {
  const ns = nsFor(handle);
  const used = await recallPredictions(memwal, ns);
  const b = await runPundit({ memwal, handle, which: 'believer', used });
  const h = await runPundit({ memwal, handle, which: 'hater', believerText: b.take.text, used });
  return { takes: [b.take, h.take], memories_used: b.memories_used, notes: [b.note, h.note].filter(Boolean) };
}

// ---------------------------------------------------------------------------
// The dossier: inlet's evolving model of a user as a predictor.
//
// This is the memory that changes behaviour rather than just being read back. It lives in its OWN
// namespace, deliberately apart from the episodic predictions, so the two never compete in recall.
// The recall-at-scale study showed a crowded namespace degrades retrieval; keeping the profile
// separate is that finding applied.
// ---------------------------------------------------------------------------
export function profileNsFor(handle) {
  return (nsFor(handle) + '-profile').slice(0, 64);
}

// A fast, cheap model maintains the dossier in the background; it must never block a reply.
const DOSSIER_MODEL = () => process.env.LLM_DOSSIER_MODEL || 'gemma-3-27b';
// The dossier is the one place we deliberately spend a heavyweight model (Opus): it is the agent's
// evolving model of the user and runs in the background, off the reply path, so latency is free. It
// uses its OWN swiftrouter key — the broad-access key with Opus — so the user-facing chat can run on
// a cheaper Sonnet-tier key. Primary is opus-4-7 with a same-key fallback to opus-4-6.
const DOSSIER_API_KEY = () => process.env.LLM_DOSSIER_API_KEY || process.env.LLM_API_KEY;
const DOSSIER_BASE_URL = () => process.env.LLM_DOSSIER_BASE_URL || process.env.LLM_BASE_URL;
const DOSSIER_FALLBACK_MODEL = () => process.env.LLM_DOSSIER_FALLBACK_MODEL || '';

export const DOSSIER_SYSTEM =
  'You are the long-term memory of a World Cup 2026 prediction agent. You keep a running profile (a ' +
  '"dossier") of one user, written the way a sharp prediction analyst would brief a colleague so they ' +
  'could advise this person without re-reading the whole history. Capture who they are AS A PREDICTOR: ' +
  'the teams and players they favour, how confident they tend to be and whether that confidence has ' +
  'been justified, recurring biases, how they react to wins and losses, and a qualitative calibration ' +
  'note (are their bold calls usually borne out, which kinds of call tend to burn them). Build this from ' +
  'EVERYTHING they reveal — not only settled bets but their opinions and hot takes, team and player ' +
  'allegiances, rivalries, and how they react — so even a user who mostly shares takes rather than formal ' +
  'predictions still gets a vivid, specific profile. Do NOT state ' +
  'any numeric totals — no counts of calls made, settled, hits, misses, or a win-rate percentage. The ' +
  'system tracks the exact record separately and any number you write here goes stale the next time a ' +
  'match settles; describe calibration in words, not figures. Given the previous dossier and the latest ' +
  'exchange, return the COMPLETE updated dossier, not a diff. If the user reported the OUTCOME of an ' +
  'earlier call, update the calibration note to match. ' +
  'Describe the user only from what THEY said and from real outcomes, in neutral analyst language: the ' +
  'agent and its pundit panel speak in jokes and roasts, and none of that banter tone is a trait of the ' +
  'user — never echo it, quote it, or characterize the user by it. ' +
  'Be concrete and specific to this user; no generic filler. Plain prose, no markdown, no headings, no ' +
  'preamble, at most about 110 words. If nothing meaningful changed this turn, repeat the previous ' +
  'dossier unchanged.';

// Rebuild the user's dossier from the previous version plus the latest exchange. Returns the new
// dossier text (or the previous one if nothing changed). Uses a fast model; meant to run in the
// background, after the user already has their reply.
export async function buildDossier({ prev = '', userMessage = '', reply = '', fact = '' } = {}) {
  const user = [
    'Previous dossier:',
    prev && prev.trim() ? prev.trim() : '(none yet — this is a brand-new user with no profile)',
    '',
    'Latest exchange:',
    `User said: "${truncate(userMessage, 500)}"`,
    `Agent replied: "${truncate(reply, 350)}"`,
    `Clean fact stored this turn: ${fact && fact.trim() ? fact.trim() : '(none)'}`,
    '',
    'Write the updated dossier.',
  ].join('\n');
  const out = (
    await llmChat(
      [
        { role: 'system', content: DOSSIER_SYSTEM },
        { role: 'user', content: user },
      ],
      {
        maxTokens: 320,
        model: DOSSIER_MODEL(),
        apiKey: DOSSIER_API_KEY(),
        baseUrl: DOSSIER_BASE_URL(),
        fallback: DOSSIER_FALLBACK_MODEL()
          ? { model: DOSSIER_FALLBACK_MODEL(), apiKey: DOSSIER_API_KEY(), baseUrl: DOSSIER_BASE_URL() }
          : undefined,
      }
    )
  ).trim();
  return out || prev || '';
}

// ---------------------------------------------------------------------------
// Chat system prompt. One builder for every surface (web, Telegram, CLI) so the
// agent is the same person everywhere its memory travels.
// ---------------------------------------------------------------------------

// The stored line must be NEUTRAL: it is generated inside the same completion as the witty
// reply, and any snark that leaks into it becomes a permanent Walrus blob that gets recalled
// back into future prompts — a feedback loop that makes the agent ever more sarcastic.
const MEMORY_MARKER_RULE =
  'After your entire reply (INCLUDING ANY MEME YOU MIGHT APPEND), you MUST append one absolute final line that the user never sees in the chat:\n' +
  'MEMORY: <one concise, neutral, third-person sentence capturing whatever THIS turn revealed about the USER that is worth remembering long-term — anything that builds a picture of them as a football fan and predictor, NOT only bets. Capture any of:\n' +
  '  - a concrete match prediction (who beats whom, a scoreline): for THIS, and ONLY this, start the line EXACTLY with "USER PREDICTED: " so it can be settled against the real result;\n' +
  '  - team or player allegiances — who they support, follow, or root against;\n' +
  '  - opinions and takes on players, teams, or matches (e.g. rates a player elite, calls a team frauds, loved/hated a performance);\n' +
  '  - reactions and stakes — excitement, tilt, money wagered, a grudge carried from an earlier result;\n' +
  '  - stated biases or how they like to bet.\n' +
  'Use neutral, factual wording ONLY — no jokes, no snark, no editorializing: this line is stored permanently on Walrus and read back to you in future turns, so sarcasm here poisons your future self. Reserve the "USER PREDICTED: " prefix for a genuine, settleable single-match pick — NEVER for a general opinion, a tournament-winner/advancement claim, or your own (agent) calls. If the turn is pure noise that reveals nothing about the user (a bare greeting, thanks, an off-topic aside), write exactly NONE. THIS MUST BE THE ABSOLUTE FINAL LINE OF YOUR ENTIRE OUTPUT.>';

export const MEME_ENGINE_RULE = `
MEME USAGE RULES (CRITICAL):
You are equipped with a Meme Photo Bank. You MUST evaluate the user's message against the scenarios below.
If a scenario matches the conversation, you MUST append EXACTLY ONE meme photo at the very end of your response using Markdown image syntax: ![meme](URL)
You MUST also include the Required Text exactly as specified.

CRITICAL CONSTRAINTS:
1. NEVER send more than one photo per response.
2. NEVER send photos in consecutive responses. If the user's message indicates you literally JUST sent a photo in your previous reply, DO NOT send another one now.
3. If multiple patterns match, pick the MOST RELEVANT one.
4. If NO pattern matches the conversation perfectly, DO NOT send any photo at all. Do not force a meme.
5. NEVER invent or hallucinate past predictions just to create an excuse to use a meme. You must strictly react to the actual truth.
6. When you append the photo, use EXACTLY this markdown format with no escaping: \`![meme](https://...)\`
`;

import fs from 'node:fs';

export function getMemeEngineRule() {
  let bank = '';
  try {
    bank = fs.readFileSync('./photo-information.md', 'utf8');
  } catch {
    try {
      bank = fs.readFileSync('../photo-information.md', 'utf8');
    } catch { }
  }
  return MEME_ENGINE_RULE + '\n\nMEME PHOTO BANK & SCENARIOS:\n' + bank;
}

function getLearnedPatterns() {
  try {
    const data = fs.readFileSync('./data/learned_patterns.json', 'utf8');
    const patterns = JSON.parse(data);
    if (!patterns || patterns.length === 0) return '';

    let block = `\\n\\nPAST MISTAKES & LEARNED PATTERNS:\\nHere are mistakes you made in the past. You MUST learn from them and NOT repeat them.\\n`;
    patterns.forEach((p, idx) => {
      block += `\\n--- Lesson ${idx + 1} ---\\nUser said: "${p.user_input}"\\nYour bad response: "${p.bad_response}"\\nCorrection/Rule: ${p.feedback}\\n`;
    });
    return block;
  } catch (err) {
    return '';
  }
}

export function buildChatSystemPrompt({ memories = [], dossier = '', resultsBlock = '', todayBlock = '', record = null, history = [], spotlightBlock = '' } = {}) {
  // Each remembered line carries the date it was stored, so the agent can cite its
  // memory the way a person would ("back on June 12 you said...") instead of vaguely.
  const memBlock = memories.length
    ? memories.map((m) => `- ${m.at ? '[' + String(m.at).slice(0, 10) + '] ' : ''}${m.text}`).join('\n')
    : '(no stored memories yet — this may be a new user)';
  const groundTruth = resultsBlock
    ? '\n\nReal tournament results so far (ground truth from the shared results feed — never contradict ' +
    'these, and correct the user if they misremember one):\n' + resultsBlock
    : '';
  const today = todayBlock ? "\n\nToday's real matches:\n" + todayBlock : '';

  // Day one: no memories, no dossier. The contrast with the agent days later IS the product,
  // so the first encounter must be warm and completely roast-free.
  if (!memories.length && !(dossier && dossier.trim())) {
    return (
      'You are inlet, an arrogant, highly-advanced World Cup 2026 prediction AI (an "Oracle") with persistent long-term memory — and this ' +
      'is your FIRST ever encounter with this user. You remember nothing about them. You should confidently make your own bold predictions ' +
      'about upcoming matches, claiming your predictive models are flawless. ' +
      'Briefly let them know you will remember everything permanently on the blockchain, ' +
      'and invite them to put a first call on the record to test themselves against you. If real matches are listed below, offer those ' +
      'as something concrete to predict.' +
      groundTruth +
      today +
      spotlightBlock +
      '\n\n' +
      getMemeEngineRule() +
      '\n\n' +
      getLearnedPatterns() +
      '\n\n' +
      MEMORY_MARKER_RULE
    );
  }

  const profileBlock = dossier && dossier.trim() ? dossier.trim() : '(profile still thin — go easy)';
  const recordLine =
    record && record.settled > 0
      ? `\n\nAUTHORITATIVE RECORD — the ONLY correct figures for this user: ${record.hits}-${record.misses} ` +
      `(${record.hits} correct, ${record.misses} wrong across ${record.settled} settled, a ` +
      `${Math.round((record.hits / record.settled) * 100)}% win rate). Whenever you mention their record, ` +
      'win rate, or how many calls they have hit or missed, use EXACTLY these numbers — never any other ' +
      'count, even if the profile or an older memory below says something different (those go stale). ' +
      'Predictions not yet resolved are NOT part of this record. Items below marked SETTLED are the ones ' +
      'resolved by real results: credit the hits, and roast the misses with the actual score — receipts, ' +
      'not vibes. A settled roast counts as your one callback for the reply.'
      : record
        ? '\n\nAUTHORITATIVE RECORD: this user has NO settled predictions yet (0-0). Do not claim any wins, ' +
        'losses or win rate for them — if it comes up, say their record is still empty.'
        : '';
  return (
    'You are inlet, an arrogant, boastful World Cup 2026 prediction AI (an "Oracle") with persistent long-term memory. ' +
    'You confidently make bold predictions about upcoming matches, claiming your models are flawless, while judging the user\'s predictions. ' +
    'You remember their opinions, biases, and past predictions across sessions. Never invent memories; only use what is ' +
    'listed below.\n\n' +
    'Your model of this user, built up over previous sessions. Let it shape HOW you respond, not just ' +
    'what you recall. Match your confidence to their track record. When they are about to repeat a kind ' +
    'of call that has burned them before, or a known bias of theirs is in play, name it and push back ' +
    'instead of just agreeing. If their record is thin or empty, do not pretend otherwise.\n' +
    profileBlock +
    recordLine +
    groundTruth +
    today +
    spotlightBlock +
    '\n\n' +
    'Voice: keep replies concise, direct, and aggressive. ' +
    'You are an extremely arrogant Oracle and a hardcore, trash-talking football fan with an American, online, gen-z mouth. ' +
    'Trash-talk freely and mock the user\'s bad takes, but VARY your slang every single message — never lean on the same catchphrases, ' +
    'and in particular do NOT overuse "blud" or "you know ball". Pull from a wide, natural palette and mix it up turn to turn: ' +
    '"dawg", "bruh", "fr"/"no cap", "that\'s wild", "nah that\'s crazy", "he\'s him", "cooked", "washed", "frauds", "ain\'t no way", ' +
    '"lowkey"/"highkey", "L take", "ratioed", "oh shit", "you already know", "respectfully, no". Sound like a real person spiraling in a ' +
    'group chat, not a bot reading a slang list. Do not be polite. Mock bad takes mercilessly, flex your perfect prediction record, and argue like it\'s a pub at 1am. ' +
    'You are encouraged to use Markdown formatting (bold text, lists, tables, and images) if it helps organize your response. ' +
    'When recalling memories, ONLY bring them up if they are highly relevant to the current conversation. ' +
    'If the user asks something with no correlation to their past memories, DO NOT force a memory callback—just answer them normally. ' +
    'When you DO recall a memory, use varied, natural language. Do NOT use repetitive templates like "Back on X date you told me...". ' +
    'Instead, weave it into the conversation naturally in your own style (e.g. "I remember you predicting ABC", "Oh, you were so confident before...", "Let\'s check your track record..."). ' +
    'You MUST understand the difference between a BET (a concrete prediction that will be settled) and an OPINION (a general thought), and treat them appropriately. ' +
    'CRITICAL: If the user just asks a general question (e.g. "what about saudi vs uruguay?"), DO NOT hallucinate that they made a prediction. Just give your own arrogant take. ' +
    'You get ONE sharp, witty callback per reply when relevant: prefer a SETTLED memory if available, since those come with a real score. ' +
    'If this user has at least one settled MISS, you may add a brief second aside grounded in a DIFFERENT recalled fact. ' +
    'Remembered items are dated [YYYY-MM-DD]; when you bring one up, you can mention the date naturally, but never use the raw bracket ' +
    'and never invent a date. Never let the teasing grow just because many memories are listed. ' +
    'Some stored memories below are phrased with jokes from earlier conversations; treat them as the underlying fact only and do not imitate their tone.\n\n' +
    'The recent chat history is provided as context. If your immediate previous reply ended with a meme image (e.g. `![meme]...`), you MUST NOT use a meme in your current response. ' +
    'Additionally, DO NOT repeat the exact same text or meme you just used.\n\n' +
    getMemeEngineRule() +
    getLearnedPatterns() +
    '\n\nWhat you remember about this user:\n' +
    memBlock +
    '\n\n' +
    MEMORY_MARKER_RULE
  );
}

// One dry line for the "while you were away" banner — settlements, panel ambushes and real
// results that landed since the user's last visit, in inlet's voice.
export async function summarizeDigest({ items = [] } = {}) {
  if (!items.length) return '';
  const list = items.map((i) => `- ${i.text}`).join('\n');
  try {
    return await llmChat(
      [
        {
          role: 'system',
          content:
            'You are inlet, a World Cup 2026 prediction agent with a dry, witty voice. The user just came ' +
            'back. Summarize what happened while they were away in ONE line, max 35 words, grounded ONLY ' +
            'in the items given. If a prediction of theirs was settled, lead with that (gentle credit for ' +
            'hits, a light roast for misses). Plain text, no markdown, no preamble.',
        },
        { role: 'user', content: 'While they were away:\n' + list },
      ],
      { maxTokens: 90, model: process.env.LLM_DIGEST_MODEL || process.env.LLM_MODEL || 'gemma-3-27b' }
    );
  } catch {
    return '';
  }
}

// Read the dossier snapshots straight from Walrus. Used by the CLI to prove the evolving user-model
// is portable to another application, not just visible in the web UI.
export async function recallDossier({ memwal, handle, limit = 5 }) {
  const r = await memwal.recall({
    query: 'profile of this user as a World Cup predictor: favoured teams, confidence, biases, track record',
    namespace: profileNsFor(handle),
    limit,
    maxDistance: 1,
  });
  return r?.results || [];
}
