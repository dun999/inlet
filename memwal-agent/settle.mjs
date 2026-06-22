// The settler: an autonomous agent that closes the loop between what users predicted and
// what actually happened on the pitch. It reads each user's stored predictions, judges them
// against the finished matches from the shared results namespace, and writes HIT/MISS
// settlements back into the user's own namespace — so the chat agent, the dossier and the
// pundit panel all "find out" through Walrus Memory, never through a direct call.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runPanel } from './lib.mjs';
import { tierEnabled, tierWrite } from './memtier.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'settle-state.json');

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
  const seen = new Set(); // collapse duplicate settlements of the same match -> one verdict
  for (const e of entries) {
    if (e?.source !== 'settlement') continue;
    const key = settlementPair(e.text);
    if (key) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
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

// --- Deterministic prediction -> match matching (NO LLM) -------------------------------------
// A prediction settles against a finished match identified purely by its TEAM PAIR: both of the
// match's teams must be named in the prediction. This replaces the old LLM "judge" that decided
// which match a statement referred to — that model silently dropped eligible picks (a pre-kickoff
// "New Zealand to beat Egypt" that finished 1-3 and never got graded) and could hallucinate
// matches. Names are normalised (diacritics, case, punctuation) with a small alias table so a feed
// spelling ("Cape Verde Islands", "Bosnia-Herzegovina") matches the casual one a user types.
const DRAW_RE = /\b(draw|tie|tied|level|all square|stalemate|deadlock|goalless|share the (spoils|points)|split the points|points apiece|honours? even)\b/;

function normTeam(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Casual spellings the score feed doesn't use verbatim, keyed by the NORMALISED feed name.
const TEAM_ALIASES = {
  'cape verde islands': ['cape verde'],
  'bosnia herzegovina': ['bosnia', 'herzegovina'],
  'congo dr': ['dr congo', 'democratic republic of congo', 'drc'],
  'south korea': ['korea republic', 'korea'],
  'north korea': ['korea dpr'],
  'united states': ['usa', 'united states of america', 'america'],
  'czechia': ['czech republic', 'czech'],
  'ivory coast': ['cote d ivoire'],
  'saudi arabia': ['saudi'],
};

// Index of a whole-word team phrase in already-normalised text, or -1. Whole-word boundaries so
// "Austria" never matches inside "Australia" and "Iran" never matches inside "Iraq".
function phrasePos(hay, needle) {
  if (!needle) return -1;
  const re = new RegExp('(?:^|\\s)' + needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?:\\s|$)');
  const m = re.exec(hay);
  return m ? m.index + (/^\s/.test(m[0]) ? 1 : 0) : -1;
}

// Earliest position at which a feed team (by full name or any alias) is named in the prediction.
function teamPos(normPred, feedName) {
  const key = normTeam(feedName);
  let best = -1;
  for (const cand of [key, ...(TEAM_ALIASES[key] || [])]) {
    const i = phrasePos(normPred, cand);
    if (i !== -1 && (best === -1 || i < best)) best = i;
  }
  return best;
}

// The finished match a prediction is about: the one whose BOTH teams are named and (if several
// share a team) the pair named closest together — so "Argentina beat Austria" pins Argentina vs
// Austria, not an Argentina vs Algeria mentioned later in the same breath. Null if no pair matches.
export function findResultForPrediction(predText, results) {
  const pred = normTeam(predText);
  let best = null;
  let bestSpan = Infinity;
  for (const m of results) {
    const hPos = teamPos(pred, m.home);
    const aPos = teamPos(pred, m.away);
    if (hPos === -1 || aPos === -1) continue;
    const span = Math.abs(hPos - aPos);
    if (span < bestSpan) {
      bestSpan = span;
      best = m;
    }
  }
  return best;
}

// Which side a prediction picked to WIN against a specific match: 'home' | 'away' | 'draw' | null
// (ambiguous). Mirrors TEAM_OF but with normalised/alias matching, reading the clause between the
// two teams so loss-framing ("Austria to lose to Argentina") inverts to the right pick.
export function pickedSideFor(predText, match) {
  const pred = normTeam(predText);
  const hPos = teamPos(pred, match.home);
  const aPos = teamPos(pred, match.away);
  if (hPos === -1 || aPos === -1) return null; // both teams must be named to read a side
  const first = hPos <= aPos ? 'home' : 'away';
  const other = first === 'home' ? 'away' : 'home';
  const span = pred.slice(Math.min(hPos, aPos), Math.max(hPos, aPos));
  // A negated win between the teams ("Spain won't win against Saudi") is ambiguous — draw or loss —
  // so defer. Loss-framing ("Austria to lose to Argentina") inverts to the other team.
  if (NEG_WIN.test(span) && !LOSE_VERB.test(span)) return null;
  if (LOSE_VERB.test(span) && !WIN_VERB.test(span)) return other;
  if (WIN_VERB.test(span)) return first;
  // An explicit scoreline orients the pick: the first-named team takes the first number; an equal
  // scoreline is a draw call.
  const score = String(predText).match(/\b(\d{1,2})\s*-\s*(\d{1,2})\b/);
  if (score) {
    const a = +score[1];
    const b = +score[2];
    if (a === b) return 'draw';
    return a > b ? first : other;
  }
  // A draw term is a draw CALL only when NO winner is stated anywhere — so a genuine "Spain and
  // Saudi will draw" / "level" / "all square" settles as a draw, but a stray "draw" in reasoning
  // about ANOTHER match ("…factoring in Saudi's ability to hold Uruguay to a draw") never hijacks a
  // clear "Spain will win 3-0" (read as a winner above). A bare mention of both teams with no
  // directional cue — "Korea vs Czechia, no pick" — still defers (null) rather than guess.
  if (DRAW_RE.test(pred) && !WIN_VERB.test(pred) && !LOSE_VERB.test(pred)) return 'draw';
  return null;
}

// Deterministic grade of a prediction against a FINISHED match: 'exact' | 'winner' | 'wrong' | null
// (couldn't read the pick). Outcome decides hit/miss; an explicit scoreline that matches earns
// "exact". Single source of truth for users (shown hit/miss) and agents (points weight exact).
export function gradeFor(predText, match) {
  const side = pickedSideFor(predText, match);
  if (!side) return null;
  const actual = match.hs > match.as ? 'home' : match.as > match.hs ? 'away' : 'draw';
  if (side !== actual) return 'wrong';
  const ps = String(predText).match(/\b(\d{1,2})\s*-\s*(\d{1,2})\b/);
  if (!ps) return 'winner';
  const pHi = Math.max(+ps[1], +ps[2]);
  const pLo = Math.min(+ps[1], +ps[2]);
  const aHi = Math.max(match.hs, match.as);
  const aLo = Math.min(match.hs, match.as);
  return pHi === aHi && pLo === aLo ? 'exact' : 'winner';
}

// One match, one key — an unordered normalised team pair plus date. Used to collapse DUPLICATE
// settlements of the same match: a legacy row written by old code under a different prediction
// phrasing, plus a fresh deterministic one, must count ONCE. Date guards the rare case of the same
// two teams meeting twice (group + final).
export function fixtureKey(home, away, date) {
  return [normTeam(home), normTeam(away)].sort().join('|') + '@' + (date || '');
}

// The match a SETTLEMENT row refers to, as a fixtureKey, parsed from its score tail
// (`… "<pred>" — <home> <hs>-<as> <away> on <date>.`). Anchored AFTER the prediction's closing
// quote so an em-dash inside the pick can't throw the parse off. Null if the text isn't a settlement.
export function settlementPair(text) {
  const s = String(text || '');
  const q = s.match(/"([^"]*)"/);
  const tail = q ? s.slice(s.indexOf(q[0]) + q[0].length) : s;
  const m = tail.match(/(.+?)\s+(\d+)\s*-\s*(\d+)\s+(.+?)\s+on\s+(\d{4}-\d{2}-\d{2})/);
  if (!m) return null;
  return fixtureKey(m[1].replace(/^\s*[—–-]\s*/, ''), m[4], m[5]);
}

// Statements that are NOT a single-match winner/draw call and must never be settled by one finished
// match: tournament-outcome and group-advancement claims ("X will win the World Cup", "X and Y will
// advance from Group B", "top scorer", "reach the final"). These resolve only from final standings the
// system doesn't track, so the LLM judge matching them to a lone match produced false HITs (e.g.
// "Switzerland and Canada will advance" stamped HIT off one 4-1 win). Single-match picks ("X to beat
// Y", "X wins 2-0") are unaffected.
const UNSETTLEABLE =
  /\b(advance|advances|advancing|advancement|qualif(?:y|ies|ying)|progress(?:es|ing)?\s+from|go(?:es|ing)?\s+through|top\s+scorer|golden\s+boot|win\s+(?:the\s+)?(?:group|world\s+cup|tournament|title|trophy)|finish(?:es)?\s+(?:top|first|in\s+the\s+top)|top\s+of\s+(?:the\s+)?group|reach(?:es|ing)?\s+the\s+(?:final|semi|quarter|knockout|last\s+\d+)|win\s+their\s+group)\b/i;
export function isUnsettleableCall(text) {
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
  // The predicted scoreline, read up front: an equal scoreline is itself a draw call, and an
  // unequal one means a winner was stated (so a stray "draw" word can't be a draw call).
  const ps = pred.match(/\b(\d{1,2})\s*-\s*(\d{1,2})\b/);
  const eqScore = ps && +ps[1] === +ps[2];
  // A draw term counts as a draw CALL only when no winner is stated anywhere — otherwise a stray
  // "draw" in the reasoning ("…factoring in Saudi's ability to hold Uruguay to a draw") would
  // wrongly mark a clear "Spain will win 3-0" as a draw, and thus a miss. Mirrors pickedSideFor.
  let predWinner;
  if (eqScore) predWinner = 'draw';
  else if (DRAW_RE.test(pred) && !WIN_VERB.test(pred) && !LOSE_VERB.test(pred)) predWinner = 'draw';
  else predWinner = TEAM_OF(pred, home, away);
  if (!predWinner) return null; // can't identify the call — let the caller fall back
  if (predWinner !== actual) return 'wrong';
  // Correct outcome: exact only if the predicted scoreline matches (compared winner-first, so
  // "2-1" scores exact against a 2-1 win regardless of which team was written first).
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
  // Collapse duplicate settlements of the same match to a single grade (latest wins), so a model's
  // points can't be inflated or dented twice for one fixture. Rows whose match can't be parsed are
  // kept individually.
  const byPair = new Map();
  const loose = [];
  for (const e of entries) {
    if (e?.source !== 'settlement') continue;
    const grade = gradeOf(e);
    if (!grade) continue;
    const at = e.at || '';
    const key = settlementPair(e.text);
    if (!key) {
      loose.push({ at, grade });
      continue;
    }
    const prev = byPair.get(key);
    if (!prev || String(at) >= String(prev.at)) byPair.set(key, { at, grade });
  }
  const settled = [...byPair.values(), ...loose].sort((a, b) => String(a.at).localeCompare(String(b.at))); // oldest → newest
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

// Settle one user. Writes each settlement to their Walrus namespace and the mirror, then
// queues a dossier rebuild so the track record reflects reality without a user turn.
export const matchKey = (m) => `${m.home}|${m.away}|${m.date}`;

export async function settleUser({ memwal, ns, entries, results, state, appendLog, queueDossierUpdate }) {
  const settledHashes = new Set(state.settled[ns] || []);
  // A position (this user, this match) settles once, ever. Statements about a match the
  // user is already settled on (later restatements, post-match banter) never re-settle it.
  const doneMatches = new Set((state.settledMatches || {})[ns] || []);
  // "Already settled" derived from BOTH the state file AND the existing settlement ROWS, so a match
  // settled by an older code version (which never populated settledMatches) is still never settled
  // again under a different prediction phrasing. This is what prevents duplicate verdict rows.
  const doneKeys = new Set();
  for (const mk of doneMatches) {
    const p = String(mk).split('|'); // home|away|date
    if (p.length >= 3) doneKeys.add(fixtureKey(p[0], p[1], p[2]));
  }
  for (const e of entries) {
    if (e?.source === 'settlement') {
      const key = settlementPair(e.text);
      if (key) doneKeys.add(key);
    }
  }
  const avail = results.filter(
    (m) => m.hs != null && m.as != null && !doneMatches.has(matchKey(m)) && !doneKeys.has(fixtureKey(m.home, m.away, m.date))
  );
  const candidates = entries
    .filter((e) => e && e.text && !e.source && !settledHashes.has(hashOf(e.text)) && !isUnsettleableCall(e.text))
    .slice(0, 80);
  if (!candidates.length || !avail.length) return [];

  // DETERMINISTIC settlement — no LLM. Match each prediction to a finished match by TEAM PAIR,
  // enforce "stored before kickoff" on the clock, and grade from the final score. One position =
  // one predictor x one match, settled ONCE from the LATEST pre-kickoff pick — so a user who
  // CHANGES their call ("France... actually Argentina") is judged on the last pick, never twice.
  // Distinct matches that share a team (Argentina vs Austria vs Argentina vs Algeria) stay
  // separate because the pair, not a single team, is the key.
  const byMatch = new Map(); // matchKey -> { cand, match, clean, grade }
  let dirty = false;
  for (const cand of candidates) {
    const clean = cand.text.replace(/^(AGENT|USER)\s+PREDICTED:?\s*/i, '');
    const match = findResultForPrediction(clean, avail);
    if (!match) continue;
    // Stored-before-kickoff gate. With a real kickoff TIME, a statement stamped at/after it can
    // never settle that match (no hindsight). With only a date, trust the pick.
    const k = match.kickoff && /T\d\d:\d\d/.test(String(match.kickoff)) ? Date.parse(match.kickoff) : NaN;
    const at = cand.at ? Date.parse(cand.at) : NaN;
    if (!Number.isNaN(k) && !Number.isNaN(at) && at >= k) continue;
    const grade = gradeFor(clean, match);
    if (!grade) continue; // couldn't read which side they picked — defer, never guess
    // Accounted for: this statement can never spawn a second verdict, even if an older restatement
    // loses the latest-pick race below.
    (state.settled[ns] ||= []).push(hashOf(cand.text));
    dirty = true;
    const mk = matchKey(match);
    const prev = byMatch.get(mk);
    if (!prev || String(cand.at || '') >= String(prev.cand.at || '')) byMatch.set(mk, { cand, match, clean, grade });
  }
  if (dirty) saveSettleState(state);
  if (!byMatch.size) return [];

  const made = [];
  for (const { cand, match, clean, grade } of byMatch.values()) {
    let prefixText = 'they said';
    if (/^AGENT\s+PREDICTED:?/i.test(cand.text)) prefixText = 'AGENT PREDICTED';
    else if (/^USER\s+PREDICTED:?/i.test(cand.text)) prefixText = 'USER PREDICTED';
    const verdict = grade === 'wrong' ? 'miss' : 'hit';
    const tail = `${match.home} ${match.hs}-${match.as} ${match.away} on ${match.date}`;
    // A self-explanatory reason so the row teaches the rule on sight and on recall.
    const reason =
      grade === 'exact'
        ? 'Exact scoreline — nailed it.'
        : grade === 'winner'
          ? 'Right winner — a hit even if the scoreline differed.'
          : 'Wrong side called.';
    const text = `SETTLED ${verdict.toUpperCase()}: ${prefixText} "${clean}" — ${tail}. ${reason}`;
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
