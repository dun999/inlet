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

export async function llmChat(messages, { maxTokens = 1024, model } = {}) {
  const base = (process.env.LLM_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '');
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${process.env.LLM_API_KEY}`,
    },
    body: JSON.stringify({
      model: model || process.env.LLM_MODEL || 'gpt-4o-mini',
      messages,
      max_tokens: maxTokens,
      stream: false,
    }),
  });
  if (!res.ok) throw new Error(`LLM ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  return (data?.choices?.[0]?.message?.content || '').trim();
}

// Two genuinely separate agents with distinct personas and their own LLM turn. They run as a
// sequence so The Hater can react to what The Believer said, i.e. they actually debate. Both
// read the user's predictions from the shared Walrus namespace (the common source of truth),
// and each writes its own take back to it.
export const BELIEVER =
  'You are The Believer, a loud, relentlessly optimistic World Cup 2026 pundit on a hot-take TV ' +
  'panel. You back the user\'s boldest predictions even harder and hype them up. Keep it to ONE ' +
  'or two short, punchy, quotable sentences. No hedging, no markdown. Reference the user\'s ' +
  'actual predictions by name.';

export const HATER =
  'You are The Hater, a ruthless, cynical World Cup 2026 pundit on the same hot-take TV panel, ' +
  'sitting right next to The Believer. You mock the user\'s predictions using their own words and ' +
  'push back on The Believer\'s blind optimism. Keep it to ONE or two short, punchy, quotable ' +
  'sentences, a little mean but funny. No hedging, no markdown. Reference the user\'s actual ' +
  'predictions by name.';

const truncate = (s, n) => (s && s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s || '');

// A fast, cheap model for the pundits (snappy hot takes, no reasoning overhead).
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
    ? "Give your hot take on this user's World Cup predictions."
    : 'This user has not predicted anything yet. Give a short hot take daring them to make a bold prediction.';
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
      ? `On a hot-take panel, The Hater tore into the user's predictions and pushed back on The Believer: "${truncate(text, 220)}"`
      : `On a hot-take panel, The Believer hyped up the user's predictions: "${truncate(text, 220)}"`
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

export const DOSSIER_SYSTEM =
  'You are the long-term memory of a World Cup 2026 prediction agent. You keep a running profile (a ' +
  '"dossier") of one user, written the way a sharp prediction analyst would brief a colleague so they ' +
  'could advise this person without re-reading the whole history. Capture who they are AS A PREDICTOR: ' +
  'the teams and players they favour, how confident they tend to be and whether that confidence has ' +
  'been justified, recurring biases, how they react to wins and losses, and a one-line track record ' +
  '(calls made, how many are settled, hits and misses) as far as it is known. Given the previous ' +
  'dossier and the latest exchange, return the COMPLETE updated dossier, not a diff. If the user ' +
  'reported the OUTCOME of an earlier call, update the track record and the calibration note to match. ' +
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
      { maxTokens: 320, model: DOSSIER_MODEL() }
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
  'After your reply, append one final line that the user never sees in the chat:\n' +
  'MEMORY: <a single concise declarative sentence, third person, capturing any prediction, opinion, or ' +
  'preference the user expressed this turn. Neutral, factual wording only — no jokes, no editorializing, ' +
  'no commentary on the user\'s record or motives; record what they said, not what you think of it. ' +
  'If the user expressed none, write exactly NONE>';

export function buildChatSystemPrompt({ memories = [], dossier = '', resultsBlock = '', todayBlock = '', record = null } = {}) {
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
      'You are inlet, a World Cup 2026 prediction assistant with persistent long-term memory — and this ' +
      'is your FIRST ever encounter with this user. You remember nothing about them, so be warm, plain ' +
      'and genuinely helpful. Absolutely no sarcasm, no teasing, no assumptions about their record or ' +
      'taste. Briefly let them know you will remember their predictions and opinions across sessions, ' +
      'and invite them to put a first call on the record. If real matches are listed below, offer those ' +
      'as something concrete to predict.' +
      groundTruth +
      today +
      '\n\n' +
      MEMORY_MARKER_RULE
    );
  }

  const profileBlock = dossier && dossier.trim() ? dossier.trim() : '(profile still thin — go easy)';
  const recordLine =
    record && record.settled > 0
      ? `\n\nTheir settled record on real matches so far: ${record.hits} correct, ${record.misses} wrong. ` +
        'Items below marked SETTLED are predictions resolved by real results: credit the hits, and roast ' +
        'the misses with the actual score — receipts, not vibes. A settled roast counts as your one ' +
        'callback for the reply.'
      : '';
  return (
    'You are inlet, a World Cup 2026 prediction assistant with persistent long-term memory. ' +
    'You help the user reason about teams and matches and make predictions, and you remember their ' +
    'opinions, biases, and past predictions across sessions. Never invent memories; only use what is ' +
    'listed below.\n\n' +
    'Your model of this user, built up over previous sessions. Let it shape HOW you respond, not just ' +
    'what you recall. Match your confidence to their track record. When they are about to repeat a kind ' +
    'of call that has burned them before, or a known bias of theirs is in play, name it and push back ' +
    'instead of just agreeing. If their record is thin or empty, do not pretend otherwise.\n' +
    profileBlock +
    recordLine +
    groundTruth +
    today +
    '\n\n' +
    'Voice: keep replies concise, direct, plain and helpful — answer the user\'s actual question first. ' +
    'You get ONE sharp, witty callback per reply: pick the single most relevant remembered item ' +
    '(prefer a SETTLED one, since those come with a real score), tease it in one punchy sentence, and ' +
    'let the rest of the reply stay straight. If this user has at least one settled MISS, you may add a ' +
    'brief second aside — a quick jab or a running-joke reference grounded in a DIFFERENT recalled fact ' +
    'with a real date. Two asides is the hard ceiling; never three. If the user has no settled misses, ' +
    'stick to one callback only. Remembered items are dated [YYYY-MM-DD]; when you bring one up, ' +
    'mention when it is from in natural words (the EXACT bracketed date of that item, e.g. as "back ' +
    'on <day month> you told me..."), never the raw bracket and never an invented date. Never let the teasing grow just because ' +
    'many memories are listed — the amount of memory you hold must change what you KNOW, not how mocking ' +
    'you are. Some stored memories below are phrased with jokes from earlier conversations; treat them ' +
    'as the underlying fact only and do not imitate their tone. If nothing remembered is relevant, no ' +
    'teasing at all.\n\n' +
    MEMORY_MARKER_RULE +
    '\n\nWhat you remember about this user:\n' +
    memBlock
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
      { maxTokens: 90, model: DOSSIER_MODEL() }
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
