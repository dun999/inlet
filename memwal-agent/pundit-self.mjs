// The agent's own skin in the game: before each kickoff, inlet recalls ITS OWN namespace
// (past picks, settled HIT/MISS verdicts written there by the settler) and puts a fresh
// prediction on the record. It is judged by the same settler as everyone else and shows up
// on the same leaderboard — the memory loop demonstrated on the agent itself, end to end:
// predict → settle → recall the settlement → predict differently.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { llmChat } from './lib.mjs';
import { todaysFixtures } from './results.mjs';
import { computeRecord } from './settle.mjs';
import { tierEnabled, tierWrite } from './memtier.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'self-pundit.json');

// The agent's reserved namespace. chat/panel routes refuse this handle so no visitor
// can write into it; only this module and the settler do. Overridable so tests can
// point the whole self-pundit path at a TEST_NS-filtered namespace.
export const SELF_NS = process.env.SELF_PUNDIT_NS || 'inlet';

const DAILY_CAP = 4; // relayer budget is shared with live users — never spend more than this per day
const MIN_LEAD_MS = 10 * 60_000; // skip a match this close to kickoff: a late pick proves nothing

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

const SELF_SYSTEM =
  'You are inlet, a World Cup 2026 prediction agent, making YOUR OWN pre-match pick that will be ' +
  'judged against the real result — a wrong call goes on your permanent record. You are given your ' +
  'own past picks and their settled HIT/MISS verdicts, each dated [YYYY-MM-DD]. Learn from them: if ' +
  'a similar call missed before, adjust and say so, citing that pick\'s exact date written plainly ' +
  '(like "on 11 June"), never in bracket form and never an invented date.\n' +
  'Reply with exactly TWO sentences and nothing else:\n' +
  '1. A clear, settleable prediction for the match (winner or a draw; a scoreline only if confident).\n' +
  '2. One short reason; if a dated past pick or verdict influenced you, cite its exact date.\n' +
  'Plain text, first person, no markdown, no hedging into both outcomes.';

// Make picks for today's not-yet-started fixtures that have none. Returns the texts written.
export async function selfPredictDue({ memwal, log, appendLog }) {
  const state = readState();
  const now = Date.now();
  const todayKey = new Date().toISOString().slice(0, 10);
  const madeToday = Object.values(state.predicted).filter((t) => String(t).slice(0, 10) === todayKey).length;
  const due = todaysFixtures()
    .filter((m) => !m.finished && m.kickoff && Date.parse(m.kickoff) - now > MIN_LEAD_MS && !state.predicted[m.id])
    .slice(0, Math.max(0, DAILY_CAP - madeToday));
  const made = [];
  for (const m of due) {
    // Recall its own history for these teams — settlements included, that is the learning signal.
    let past = [];
    try {
      const r = await memwal.recall({
        query: `${m.home} ${m.away} predictions, picks and settled results`,
        namespace: SELF_NS,
        limit: 8,
        maxDistance: 0.9,
      });
      past = r?.results || [];
    } catch {
      past = (log[SELF_NS] || []).slice(0, 8).map((e) => ({ text: e.text }));
    }
    const dated = past.map((r) => {
      const e = (log[SELF_NS] || []).find((x) => x.text === r.text);
      return `- ${e?.at ? '[' + String(e.at).slice(0, 10) + '] ' : ''}${r.text}`;
    });
    const record = computeRecord(log[SELF_NS]);
    const user = [
      `Match: ${m.home} vs ${m.away} (${m.stage}), kickoff ${m.kickoff}.`,
      record.settled > 0 ? `Your settled record so far: ${record.hits} correct, ${record.misses} wrong.` : 'You have no settled picks yet.',
      dated.length ? `Your past picks and verdicts:\n${dated.join('\n')}` : 'You have no stored picks yet.',
      'Make your pick.',
    ].join('\n\n');
    let text;
    try {
      text = (await llmChat(
        [
          { role: 'system', content: SELF_SYSTEM },
          { role: 'user', content: user },
        ],
        { maxTokens: 140 }
      )).trim();
    } catch (e) {
      console.warn('[self-pundit] LLM failed:', String(e?.message || e).slice(0, 120));
      continue;
    }
    if (!text) continue;
    const at = new Date().toISOString();
    if (tierEnabled()) tierWrite(SELF_NS, text, { type: 'prediction', at }).catch(() => {});
    try {
      const r = await memwal.rememberAndWait(text, SELF_NS, { timeoutMs: 120_000 });
      appendLog(SELF_NS, { text, blob_id: r?.blob_id || null, id: r?.id || null, at });
    } catch {
      appendLog(SELF_NS, { text, blob_id: null, id: null, at, pending: true });
    }
    state.predicted[m.id] = at;
    saveState(state);
    made.push({ match: `${m.home} vs ${m.away}`, text });
    console.log(`[self-pundit] pick on record for ${m.home} vs ${m.away}: ${text.slice(0, 80)}`);
  }
  return made;
}
