// World state for the tournament: real fixtures and final scores. Finished matches are
// written into ONE shared Walrus namespace (RESULTS_NS) that every agent reads — the chat
// agent grounds its replies on it, the settler judges predictions against it, the pundits
// see it through recall. The fixtures file is only the display/lookup mirror of that feed,
// same pattern as memlog.json: Walrus is the source of truth.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const FIXTURES_FILE = path.join(DATA_DIR, 'fixtures-2026.json');
const STATE_FILE = path.join(DATA_DIR, 'results-state.json');

export const RESULTS_NS = 'wc2026-results';

// Primary feed: football-data.org (FOOTBALL_DATA_TOKEN) — one call returns the entire
// WC2026 season (competition 2000) with authoritative FINISHED statuses and UTC kickoffs.
// Fallback: TheSportsDB free tier ("123" is the documented public test key — no signup).
// FIFA World Cup is league 4429 there; the free key caps each endpoint to a ~15-event
// window, so we read three windows and merge by match id.
const FD_TOKEN = () => process.env.FOOTBALL_DATA_TOKEN || '';
const FD_URL = 'https://api.football-data.org/v4/competitions/2000/matches';
const SPORTSDB_KEY = process.env.SPORTSDB_KEY || '123';
const SPORTSDB_BASE = () => `https://www.thesportsdb.com/api/v1/json/${SPORTSDB_KEY}`;
const SPORTSDB_URLS = () => [
  `${SPORTSDB_BASE()}/eventsseason.php?id=4429&s=${process.env.SPORTSDB_SEASON || '2026'}`,
  `${SPORTSDB_BASE()}/eventsnextleague.php?id=4429`,
  `${SPORTSDB_BASE()}/eventspastleague.php?id=4429`,
];

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}
function writeJson(file, obj) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj));
}

// WC2026 group stage is rounds 1–3; later rounds arrive with whatever label the feed uses.
function stageLabel(round) {
  const n = Number(round);
  if (n >= 1 && n <= 3) return `group stage, round ${n}`;
  return round ? `round ${round}` : 'unknown round';
}

// TheSportsDB timestamps are UTC but come without a zone suffix.
function kickoffISO(e) {
  const ts = e.strTimestamp || (e.dateEvent && e.strTime ? `${e.dateEvent}T${e.strTime}` : null);
  if (!ts) return null;
  return /Z$|[+-]\d\d:?\d\d$/.test(ts) ? ts : ts + 'Z';
}

function normalize(e) {
  const hs = e.intHomeScore == null || e.intHomeScore === '' ? null : Number(e.intHomeScore);
  const as = e.intAwayScore == null || e.intAwayScore === '' ? null : Number(e.intAwayScore);
  const kickoff = kickoffISO(e);
  const status = (e.strStatus || '').toLowerCase();
  const statusFinished = /match finished|^ft$|aet|pen/.test(status);
  // Defensive "finished": a stated final status, or both scores present on a match whose
  // kickoff is comfortably in the past (the free feed sometimes lags the status field).
  const longOver = kickoff ? Date.now() - Date.parse(kickoff) > 3 * 3600_000 : false;
  return {
    id: String(e.idEvent),
    date: e.dateEvent || (kickoff || '').slice(0, 10),
    kickoff,
    round: e.intRound || null,
    stage: e.strGroup || e.strStage || stageLabel(e.intRound),
    home: e.strHomeTeam,
    away: e.strAwayTeam,
    hs,
    as,
    finished: hs != null && as != null && (statusFinished || longOver),
  };
}

// football-data v4 match -> our shape. Ids are prefixed so the two feeds' id spaces
// can never collide in results-state.
function fdStage(m) {
  if (m.group) return m.group.replace('GROUP_', 'Group ') + (m.matchday ? `, matchday ${m.matchday}` : '');
  return String(m.stage || 'unknown stage').toLowerCase().replace(/_/g, ' ');
}
function normalizeFD(m) {
  const hs = m.score?.fullTime?.home ?? null;
  const as = m.score?.fullTime?.away ?? null;
  return {
    id: 'fd-' + m.id,
    date: (m.utcDate || '').slice(0, 10),
    kickoff: m.utcDate || null,
    round: m.matchday || null,
    stage: fdStage(m),
    home: m.homeTeam?.name,
    away: m.awayTeam?.name,
    // fullTime carries the final score (incl. extra time when played). The API can flip
    // status to FINISHED minutes before the score fields populate; a match without both
    // scores must never count as finished or the settler judges against "null-null"
    // (happened with the 2026-06-11 opener).
    hs,
    as,
    finished: m.status === 'FINISHED' && hs != null && as != null,
  };
}

async function fetchFootballData() {
  const res = await fetch(FD_URL, { headers: { 'X-Auth-Token': FD_TOKEN() }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`football-data ${res.status}`);
  const data = await res.json();
  const matches = (data?.matches || []).map(normalizeFD).filter((m) => m.home && m.away);
  if (!matches.length) throw new Error('football-data returned no matches');
  return matches;
}

async function fetchSportsDb() {
  const batches = await Promise.allSettled(
    SPORTSDB_URLS().map((u) =>
      fetch(u, { signal: AbortSignal.timeout(20_000) }).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`sportsdb ${r.status}`))))
    )
  );
  const events = [];
  for (const b of batches) {
    if (b.status !== 'fulfilled') continue;
    const arr = b.value?.events || b.value?.results || [];
    if (Array.isArray(arr)) events.push(...arr);
  }
  if (!events.length) throw new Error('sportsdb returned no events');
  return events.map(normalize).filter((m) => m.home && m.away);
}

const inTournament = (m) => m.date >= '2026-06-01' && m.date <= '2026-08-01';

// Refresh the fixtures mirror. football-data (when a token is set) replaces the file
// wholesale — it serves the complete season, and mixing feeds would duplicate matches
// under different ids and team spellings. TheSportsDB is the keyless fallback; a fresh
// football-data file is never overwritten by it on a mere transient failure.
export async function syncFixtures() {
  if (FD_TOKEN()) {
    try {
      const matches = (await fetchFootballData()).filter(inTournament).sort((a, b) => String(a.kickoff).localeCompare(String(b.kickoff)));
      writeJson(FIXTURES_FILE, { updated: new Date().toISOString(), source: 'football-data', matches });
      return matches;
    } catch (e) {
      const existing = loadFixtures();
      const ageMs = existing.updated ? Date.now() - Date.parse(existing.updated) : Infinity;
      if (existing.source === 'football-data' && ageMs < 24 * 3600_000) return existing.matches;
      // football-data has been down for a while — fall through to the keyless feed.
    }
  }
  const events = await fetchSportsDb();
  // Merge only with prior sportsdb entries: the windows are partial, the file accumulates.
  // The past-events window reaches back beyond this tournament (it happily serves the 2022
  // final), so everything is clamped to WC2026 itself.
  const map = new Map(loadFixtures().matches.filter((m) => !String(m.id).startsWith('fd-')).map((m) => [m.id, m]));
  for (const m of events) map.set(m.id, m);
  const matches = [...map.values()]
    .filter(inTournament)
    .sort((a, b) => String(a.kickoff).localeCompare(String(b.kickoff)));
  writeJson(FIXTURES_FILE, { updated: new Date().toISOString(), source: 'sportsdb', matches });
  return matches;
}

export function loadFixtures() {
  return readJson(FIXTURES_FILE, { updated: null, matches: [] });
}

// The one-line form a result takes everywhere: in the shared namespace, in settlements,
// in prompts. Keeping it stable makes semantic recall over results reliable.
export function resultText(m) {
  return `RESULT ${m.date}: ${m.home} ${m.hs}-${m.as} ${m.away} (World Cup 2026, ${m.stage})`;
}

export function finishedMatches() {
  return loadFixtures().matches.filter((m) => m.finished);
}

// Today's real matches, for the prompt and the UI ("give the user something to call").
export function todaysFixtures(now = new Date()) {
  const today = now.toISOString().slice(0, 10);
  return loadFixtures()
    .matches.filter((m) => m.date === today)
    .sort((a, b) => String(a.kickoff).localeCompare(String(b.kickoff)));
}

export function fixturesBlock(now = new Date()) {
  const lines = todaysFixtures(now)
    .slice(0, 10)
    .map((m) => {
      const hhmm = m.kickoff ? new Date(m.kickoff).toISOString().slice(11, 16) + ' UTC' : '';
      const played = m.finished ? ` — finished ${m.hs}-${m.as}` : hhmm ? ` — kicks off ${hhmm}` : '';
      return `- ${m.home} vs ${m.away} (${m.stage})${played}`;
    });
  return lines.length ? lines.join('\n') : '';
}

// Latest finals for the prompt's ground-truth block (deterministic complement to the
// semantic recall over RESULTS_NS).
export function recentResultsBlock(limit = 6) {
  const lines = finishedMatches()
    .sort((a, b) => String(b.kickoff).localeCompare(String(a.kickoff)))
    .slice(0, limit)
    .map((m) => `- ${resultText(m)}`);
  return lines.length ? lines.join('\n') : '';
}

// --- Poll-state: which finished matches we already wrote to Walrus. ---
function loadState() {
  return readJson(STATE_FILE, { seen: [] });
}
export function unseenFinished(matches) {
  const seen = new Set(loadState().seen);
  return matches.filter((m) => m.finished && !seen.has(m.id));
}
export function markSeen(id) {
  const state = loadState();
  if (!state.seen.includes(id)) state.seen.push(id);
  writeJson(STATE_FILE, state);
}

// Manual entry fallback: "Mexico 2-1 South Africa, group stage round 1, 2026-06-11".
// Same shape as a feed match, so the whole downstream pipeline is identical.
export function parseManualResult(s) {
  const m = String(s || '').match(
    /^\s*(.+?)\s+(\d+)\s*[-:]\s*(\d+)\s+([^,]+?)\s*(?:,\s*([^,]+?))?\s*(?:,\s*(\d{4}-\d{2}-\d{2}))?\s*$/
  );
  if (!m) return null;
  const date = m[6] || new Date().toISOString().slice(0, 10);
  return {
    id: `manual-${m[1]}-${m[4]}-${date}`.toLowerCase().replace(/\s+/g, '-'),
    date,
    kickoff: null,
    round: null,
    stage: (m[5] || 'group stage').trim(),
    home: m[1].trim(),
    away: m[4].trim(),
    hs: Number(m[2]),
    as: Number(m[3]),
    finished: true,
  };
}
