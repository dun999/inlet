// The settler: an autonomous agent that closes the loop between what users predicted and
// what actually happened on the pitch. It reads each user's stored predictions, judges them
// against the finished matches from the shared results namespace, and writes HIT/MISS
// settlements back into the user's own namespace — so the chat agent, the dossier and the
// pundit panel all "find out" through Walrus Memory, never through a direct call.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { llmChat, runPanel } from './lib.mjs';
import { resultText } from './results.mjs';
import { tierEnabled, tierWrite } from './memtier.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'settle-state.json');

// Cheap, fast model: settlement is many small strict-JSON calls, not prose.
const SETTLE_MODEL = () => process.env.LLM_SETTLE_MODEL || process.env.LLM_DOSSIER_MODEL || 'gemma-3-27b';

export function loadSettleState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return { settled: {}, panelReactAt: {} };
  }
}
export function saveSettleState(state) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state));
}

const hashOf = (text) => crypto.createHash('sha1').update(String(text)).digest('hex').slice(0, 12);

// A user's settled record, straight from their display-mirror entries. Hit/miss is taken from the
// DETERMINISTIC score re-grade (verdictOf), not the raw stored verdict — so a right-winner/wrong-
// scoreline call counts as a hit, and the ~29% of legacy rows the old LLM judge mislabelled
// self-correct here without rewriting any blob.
export function computeRecord(entries = []) {
  let hits = 0;
  let misses = 0;
  for (const e of entries) {
    if (e?.source !== 'settlement') continue;
    const v = verdictOf(e);
    if (v === 'hit') hits += 1;
    else if (v === 'miss') misses += 1;
  }
  return { hits, misses, settled: hits + misses };
}

// Re-derive a settlement's grade DETERMINISTICALLY from its own text, which carries both the
// prediction and the final score in a fixed shape: `… "<prediction>" — <home> <hs>-<as> <away>
// on <date>. …`. This is authoritative and screen-/LLM-independent: it correctly scores an exact
// scoreline as "exact", a right winner with the wrong score as "winner", and a wrong call as
// "wrong" — and it FIXES picks the LLM judge mis-graded (incl. legacy rows frozen on Walrus that
// the old judge wrongly marked MISS for a correct winner), all without rewriting the blob.
// Which side did the prediction pick to WIN? The default is "the team named first" ("Spain to beat
// Saudi", "Spain 2-0 Saudi"). But loss / passive framing INVERTS that — "Saudi to LOSE to Spain",
// "Saudi BEATEN BY Spain", "Saudi to FALL to Spain" all pick Spain — so we read the clause between the
// two teams and flip when the first-named team is framed as the loser. A bare negated win with no
// opponent-as-winner ("Spain won't win") is genuinely ambiguous (draw or loss?) and returns null so
// the caller defers rather than guessing wrong.
const LOSE_VERB = /\b(lose|loses|lost|losing|fall|falls|fell|falling|beaten|defeated|bow(?:s|ed|ing)?\s+out|crash(?:es|ed|ing)?\s+out|knocked\s+out|eliminated|edged\s+out|go(?:es|ing)?\s+down|going\s+down)\b/;
const WIN_VERB = /\b(beat|beats|beating|defeat|defeats|defeating|win|wins|winning|edge|edges|edging|down|downs|sees?\s+off|overcome|overcomes|sink|sinks|to\s+beat|to\s+win|over|past|sees?\s+past)\b/;
const NEG_WIN = /\b(?:wo|will|do|does|did|ca|could|wouldn|can)?n'?t\s+(?:win|beat)\b|\b(?:will\s+not|cannot|can\s+not)\s+(?:win|beat)\b/;
const TEAM_OF = (pred, home, away) => {
  const hi = pred.indexOf(home.toLowerCase());
  const ai = pred.indexOf(away.toLowerCase());
  if (hi === -1 && ai === -1) return null;
  if (hi === -1) return 'away';
  if (ai === -1) return 'home';
  const firstTeam = hi <= ai ? 'home' : 'away';
  const other = firstTeam === 'home' ? 'away' : 'home';
  const span = pred.slice(Math.min(hi, ai), Math.max(hi, ai)); // the clause linking the two teams
  // "Spain won't win against Saudi" — could be a draw or a Saudi win. Ambiguous → defer to caller.
  if (NEG_WIN.test(span) && !LOSE_VERB.test(span)) return null;
  // First-named team framed as the loser (and not also as the winner) → the pick is the other team.
  if (LOSE_VERB.test(span) && !WIN_VERB.test(span)) return other;
  return firstTeam;
};

// Statements that are NOT a single-match winner/draw call and must never be settled by one finished
// match: tournament-outcome and group-advancement claims ("X will win the World Cup", "X and Y will
// advance from Group B", "top scorer", "reach the final"). These resolve only from final standings the
// system doesn't track, so the LLM judge matching them to a lone match produced false HITs (e.g.
// "Switzerland and Canada will advance" stamped HIT off one 4-1 win). Single-match picks ("X to beat
// Y", "X wins 2-0") are unaffected.
const UNSETTLEABLE =
  /\b(advance|advances|advancing|advancement|qualif(?:y|ies|ying)|progress(?:es|ing)?\s+from|go(?:es|ing)?\s+through|top\s+scorer|golden\s+boot|win\s+(?:the\s+)?(?:group|world\s+cup|tournament|title|trophy)|finish(?:es)?\s+(?:top|first|in\s+the\s+top)|top\s+of\s+(?:the\s+)?group|reach(?:es|ing)?\s+the\s+(?:final|semi|quarter|knockout|last\s+\d+)|win\s+their\s+group)\b/i;
function isUnsettleableCall(text) {
  return UNSETTLEABLE.test(String(text || ''));
}
export function regradeFromText(text) {
  const s = String(text || '');
  // The structured score tail (— home hs-as away on date) always follows the prediction's CLOSING
  // quote. Anchor on that, never on the first "—": a model's reasoning frequently contains em-dashes
  // INSIDE the quoted prediction (Opus especially), and anchoring on the first "—" mis-captured the
  // home team as garbage, flipped the winner, and graded a correct call as "wrong". Parsing only the
  // tail after the closing quote makes the grade independent of the prediction's punctuation.
  const quoted = s.match(/"([^"]*)"/);
  const tail = quoted ? s.slice(s.indexOf(quoted[0]) + quoted[0].length) : s;
  const m = tail.match(/(.+?)\s+(\d+)\s*-\s*(\d+)\s+(.+?)\s+on\s+\d{4}-\d{2}-\d{2}/);
  if (!m) return null;
  // The leading capture may include the structural separator dash — strip it so the team name is clean.
  const home = m[1].replace(/^\s*[—–-]\s*/, '').trim(), hs = +m[2], as = +m[3], away = m[4].trim();
  const pred = (quoted ? quoted[1] : s).toLowerCase();
  const actual = hs > as ? 'home' : as > hs ? 'away' : 'draw';
  const drawCall = /\b(draw|tie|tied|level|all square|stalemate|deadlock|goalless|share the (spoils|points)|split the points|points apiece|honours? even)\b/.test(pred);
  const predWinner = drawCall ? 'draw' : TEAM_OF(pred, home, away);
  if (!predWinner) return null; // can't identify the call — let the caller fall back
  if (predWinner !== actual) return 'wrong';
  // Correct outcome: exact only if the predicted scoreline matches (compared winner-first, so
  // "2-1" scores exact against a 2-1 win regardless of which team was written first).
  const ps = pred.match(/\b(\d{1,2})\s*-\s*(\d{1,2})\b/);
  if (!ps) return 'winner';
  const pHi = Math.max(+ps[1], +ps[2]), pLo = Math.min(+ps[1], +ps[2]);
  const aHi = Math.max(hs, as), aLo = Math.min(hs, as);
  return pHi === aHi && pLo === aLo ? 'exact' : 'winner';
}

// Map a settlement entry to its score grade. The deterministic text re-grade is authoritative;
// only when it can't parse the entry do we fall back to a stored grade or the hit/miss verdict.
export function gradeOf(entry) {
  if (entry?.source !== 'settlement') return null;
  const fromText = regradeFromText(entry?.text);
  if (fromText) return fromText;
  const g = entry?.grade;
  if (g === 'exact' || g === 'winner' || g === 'wrong') return g;
  if (entry?.verdict === 'hit') return 'winner';
  if (entry?.verdict === 'miss') return 'wrong';
  return null;
}

// Authoritative hit/miss for a settlement, derived from its deterministic score grade. Calling the
// right side is a HIT (grade exact or winner); only the wrong side is a MISS. Falls back to the
// stored verdict only when the text can't be re-graded (e.g. an unusual phrasing the parser misses).
export function verdictOf(entry) {
  const g = gradeOf(entry);
  if (g) return g === 'wrong' ? 'miss' : 'hit';
  return entry?.verdict || null;
}

// Rewrite a settlement line's "SETTLED HIT|MISS" prefix to agree with the deterministic re-grade, so
// every surface that shows the raw text — chat grounding, an agent's recalled record, a user's own
// history — reflects the real outcome instead of whatever the LLM judge first (mis)labelled. The
// blob on Walrus is permanent and unchanged; only what we DISPLAY/recall is corrected. Non-settlement
// text passes through untouched.
export function normalizeSettlementText(text) {
  const s = String(text || '');
  if (!/^SETTLED\s+(HIT|MISS)\b/i.test(s)) return s;
  const g = regradeFromText(s);
  if (!g) return s;
  const want = g === 'wrong' ? 'MISS' : 'HIT';
  return s.replace(/^SETTLED\s+(HIT|MISS)\b/i, `SETTLED ${want}`);
}

// The agent scoreboard. Every model starts at 5 points; an exact-scoreline win is +1, a
// right-winner-wrong-score (or winner-only) call is +0.5, a wrong call is −1. The running
// total is clamped to [0, 10] after every settlement (so the cap is real, not just a display
// limit). Trust grade: ≤3 D · ≤6 C · ≤8 B · >8 A, and A+ once a model sits at the 10-point
// ceiling on a streak of at least 5 correct calls in a row.
const POINTS_START = 5;
const POINTS_MIN = 0;
const POINTS_MAX = 10;
const GRADE_POINTS = { exact: 1, winner: 0.5, wrong: -1 };

export function trustLetter(points, streak = 0) {
  if (points >= POINTS_MAX && streak >= 5) return 'A+';
  if (points <= 3) return 'D';
  if (points <= 6) return 'C';
  if (points <= 8) return 'B';
  return 'A';
}

export function computeAgentScore(entries = []) {
  const settled = entries
    .filter((e) => e?.source === 'settlement')
    .map((e) => ({ at: e.at || '', grade: gradeOf(e) }))
    .filter((e) => e.grade)
    .sort((a, b) => String(a.at).localeCompare(String(b.at))); // oldest → newest
  let points = POINTS_START;
  let hits = 0;
  let misses = 0;
  let exact = 0;
  let streak = 0; // current run of correct calls, counted from the newest backward
  for (const s of settled) {
    points = Math.min(POINTS_MAX, Math.max(POINTS_MIN, points + GRADE_POINTS[s.grade]));
    if (s.grade === 'wrong') misses += 1;
    else { hits += 1; if (s.grade === 'exact') exact += 1; }
  }
  for (let i = settled.length - 1; i >= 0; i -= 1) {
    if (settled[i].grade === 'wrong') break;
    streak += 1;
  }
  points = Math.round(points * 10) / 10; // one decimal, e.g. 7.5
  return { points, grade: trustLetter(points, streak), streak, settled: settled.length, hits, misses, exact };
}

const JUDGE_SYSTEM =
  'You are a strict settler of football predictions for World Cup 2026. You get FINISHED matches ' +
  '(with kickoff times) and stored statements (which may start with "AGENT PREDICTED:" or "USER PREDICTED:"). Decide which statements ' +
  'are now settled by these specific finished matches.\n' +
  'A prediction is judged on the OUTCOME (which side won, or a draw), NOT on guessing the exact score. ' +
  'Calling the right winner is a hit even if the scoreline is off — "Japan to win 2-0" when Japan win 4-0 is still a HIT.\n' +
  'Rules:\n' +
  '- verdict "hit": the statement called the correct outcome of one listed match — the winning side, or ' +
  'a draw — AND was stored BEFORE that match kicked off.\n' +
  '- verdict "miss": the statement called a winner or draw for one listed match and got the outcome ' +
  'wrong (the other side won, or it was a draw they did not call), stored before kickoff.\n' +
  '- anything else — future or unlisted matches, whole-tournament calls (e.g. "X will win the World Cup"), ' +
  'vague opinions, statements stored after kickoff — is NOT settled: leave it out entirely.\n' +
  'Also return a "grade" scoring how precise a HIT was (for a miss, always "wrong"):\n' +
  '- "exact": correct outcome AND the statement gave an explicit final scoreline that exactly matches the result.\n' +
  '- "winner": correct outcome but no exact scoreline match (no score given, or a different score).\n' +
  '- "wrong": the outcome was wrong (always pair this with verdict "miss").\n' +
  'Respond with ONLY a JSON array, no prose, no code fences: ' +
  '[{"c": <statement index>, "r": <match index>, "verdict": "hit"|"miss", "grade": "exact"|"winner"|"wrong", "reason": "<one short sentence>"}]. ' +
  'Empty array if nothing settles. Be conservative: when in doubt, leave it out.';

export async function judgeSettlements({ candidates, results }) {
  const user = JSON.stringify({
    finished_matches: results.map((m, i) => ({
      i,
      text: resultText(m),
      kickoff: m.kickoff || `${m.date}T00:00:00Z`,
    })),
    statements: candidates.map((c, i) => ({ i, text: c.text, stored_at: c.at || null })),
  });
  let raw;
  try {
    raw = await llmChat(
      [
        { role: 'system', content: JUDGE_SYSTEM },
        { role: 'user', content: user },
      ],
      { maxTokens: 700, model: SETTLE_MODEL() }
    );
  } catch {
    return [];
  }
  try {
    const cleaned = raw.replace(/^```(?:json)?/m, '').replace(/```\s*$/m, '').trim();
    const arr = JSON.parse(cleaned.slice(cleaned.indexOf('['), cleaned.lastIndexOf(']') + 1));
    if (!Array.isArray(arr)) return [];
    return arr
      .filter(
        (x) =>
          x &&
          Number.isInteger(x.c) &&
          Number.isInteger(x.r) &&
          candidates[x.c] &&
          results[x.r] &&
          (x.verdict === 'hit' || x.verdict === 'miss')
      )
      .map((x) => {
        // Normalise grade so it always agrees with the verdict: a miss is always "wrong", and a
        // hit defaults to "winner" unless the model explicitly graded an exact scoreline.
        let grade = x.grade;
        if (x.verdict === 'miss') grade = 'wrong';
        else if (grade !== 'exact' && grade !== 'winner') grade = 'winner';
        return { ...x, grade };
      });
  } catch {
    return [];
  }
}

// Settle one user. Writes each settlement to their Walrus namespace and the mirror, then
// queues a dossier rebuild so the track record reflects reality without a user turn.
export const matchKey = (m) => `${m.home}|${m.away}|${m.date}`;

export async function settleUser({ memwal, ns, entries, results, state, appendLog, queueDossierUpdate }) {
  const settledHashes = new Set(state.settled[ns] || []);
  // A position (this user, this match) settles once, ever. Statements about a match the
  // user is already settled on (later restatements, post-match banter) never re-settle it.
  const doneMatches = new Set((state.settledMatches || {})[ns] || []);
  results = results.filter((m) => !doneMatches.has(matchKey(m)));
  const candidates = entries
    .filter((e) => e && e.text && !e.source && !settledHashes.has(hashOf(e.text)) && !isUnsettleableCall(e.text))
    .slice(0, 30);
  if (!candidates.length || !results.length) return [];

  const judged = (await judgeSettlements({ candidates, results: results.slice(0, 25) })).filter((j) => {
    // Deterministic "stored before kickoff" gate. The judge is TOLD to drop post-kickoff statements,
    // but it's an LLM and sometimes settles a hindsight call ("Spain won 4-0" typed after the final
    // whistle) as a hit. When the match has a real kickoff TIME (not just a date), enforce it with the
    // clock: a statement stamped at/after kickoff can never settle that match. If only a date is known,
    // trust the judge rather than risk rejecting a legitimate same-day pre-match pick.
    const m = results[j.r];
    const k = m && m.kickoff && /T\d\d:\d\d/.test(String(m.kickoff)) ? Date.parse(m.kickoff) : NaN;
    const at = candidates[j.c]?.at ? Date.parse(candidates[j.c].at) : NaN;
    if (Number.isNaN(k) || Number.isNaN(at)) return true;
    return at < k;
  });
  // One position = one predictor x one match, and it settles ONCE. A user may restate or
  // CHANGE their call across turns (each statement is its own permanent memory), but only a
  // single verdict per match is written — taken from the LATEST pick stored before kickoff.
  // So "France beats Argentina... actually, Argentina" is one entry judged on Argentina, never
  // two rows with an unmatched W/L. The older statement is still marked settled (below) so it
  // can never spawn its own verdict. Only same-match picks collapse here: France-vs-Argentina
  // and France-vs-Senegal are different matches (different result index j.r) and stay separate.
  const byMatch = new Map();
  for (const j of judged) {
    (state.settled[ns] ||= []).push(hashOf(candidates[j.c].text));
    const prev = byMatch.get(j.r);
    if (!prev || String(candidates[j.c].at || '') >= String(candidates[prev.c].at || '')) {
      byMatch.set(j.r, j);
    }
  }
  if (judged.length) saveSettleState(state);
  const made = [];
  for (const j of byMatch.values()) {
    const cand = candidates[j.c];
    const match = results[j.r];
    let prefixText = 'they said';
    if (/^AGENT\s+PREDICTED:?/i.test(cand.text)) {
      prefixText = 'AGENT PREDICTED';
    } else if (/^USER\s+PREDICTED:?/i.test(cand.text)) {
      prefixText = 'USER PREDICTED';
    }

    const cleanCandText = cand.text.replace(/^(AGENT|USER)\s+PREDICTED:?\s*/i, '');
    const tail = `${match.home} ${match.hs}-${match.as} ${match.away} on ${match.date}`;
    // Win/loss and grade are computed DETERMINISTICALLY from the final score, never from the LLM
    // judge — which mis-graded ~29% of calls (e.g. a correct winner with the wrong scoreline marked
    // a MISS, teaching agents to stop committing to scorelines). The judge's only job is matching a
    // statement to a finished match that was stored before kickoff; the scoreboard itself is math.
    const rg = regradeFromText(`"${cleanCandText}" — ${tail}.`);
    const grade = rg || j.grade || (j.verdict === 'hit' ? 'winner' : 'wrong');
    const verdict = grade === 'wrong' ? 'miss' : 'hit';
    // A self-explanatory reason so the row teaches the rule on sight and on recall, instead of an
    // LLM line that could contradict the deterministic grade.
    const reason = rg
      ? (grade === 'exact'
          ? 'Exact scoreline — nailed it.'
          : grade === 'winner'
            ? 'Right winner — a hit even if the scoreline differed.'
            : 'Wrong side called.')
      : (j.reason || '');
    const text =
      `SETTLED ${verdict.toUpperCase()}: ${prefixText} "${cleanCandText}" — ` +
      `${tail}.` +
      (reason ? ` ${reason}` : '');
    const at = new Date().toISOString();
    if (tierEnabled()) tierWrite(ns, text, { type: 'calibration', at }).catch(() => {});
    try {
      const r = await memwal.rememberAndWait(text, ns, { timeoutMs: 120_000 });
      appendLog(ns, { text, blob_id: r?.blob_id || null, id: r?.id || null, at, source: 'settlement', verdict, grade });
    } catch {
      appendLog(ns, { text, blob_id: null, id: null, at, source: 'settlement', verdict, grade, pending: true });
    }
    ((state.settledMatches ||= {})[ns] ||= []).push(matchKey(match));
    saveSettleState(state);
    queueDossierUpdate(ns, ns, '(a real match result settled one of their predictions)', '', text);
    made.push({ ns, verdict, text });
  }
  return made;
}

// After fresh settlements, let the Pundit Panel react ON ITS OWN (at most once a day per
// user): both pundits recall the user's namespace — which now contains the settlements —
// and their takes are written back, ready for the user's next visit.
export async function reactPanelIfDue({ memwal, ns, state, appendLog }) {
  const last = state.panelReactAt[ns] ? Date.parse(state.panelReactAt[ns]) : 0;
  if (Date.now() - last < 20 * 3600_000) return false;
  state.panelReactAt[ns] = new Date().toISOString();
  saveSettleState(state);
  try {
    const panel = await runPanel({ memwal, handle: ns });
    for (const note of panel.notes) {
      const at = new Date().toISOString();
      if (tierEnabled()) tierWrite(ns, note, { at }).catch(() => {});
      try {
        const r = await memwal.rememberAndWait(note, ns, { timeoutMs: 120_000 });
        appendLog(ns, { text: note, blob_id: r?.blob_id || null, id: r?.id || null, at, source: 'panel' });
      } catch {
        appendLog(ns, { text: note, blob_id: null, id: null, at, source: 'panel', pending: true });
      }
    }
    return panel.notes.length > 0;
  } catch {
    return false;
  }
}

// Run settlement for every user the mirror knows about. `log` is the display mirror object;
// user namespaces are its keys minus the shared results feed and the dossier mirrors.
export async function settleAll({ memwal, log, results, appendLog, queueDossierUpdate, withPanelReaction = true, skip }) {
  // Never judge against a result missing a score: a feed can flip to finished minutes
  // before the score lands, and a "null-null" verdict written to Walrus is permanent.
  results = results.filter((m) => m.hs != null && m.as != null);
  if (!results.length) return [];
  const state = loadSettleState();
  const all = [];
  for (const ns of Object.keys(log)) {
    if (ns === 'wc2026-results' || ns.startsWith('profile:') || ns.endsWith('-profile')) continue;
    if (skip && skip(ns)) continue;
    try {
      const made = await settleUser({ memwal, ns, entries: log[ns] || [], results, state, appendLog, queueDossierUpdate });
      all.push(...made);
      if (made.length && withPanelReaction) await reactPanelIfDue({ memwal, ns, state, appendLog });
    } catch {
      // One user's failure must never block the rest of the sweep.
    }
  }
  return all;
}
