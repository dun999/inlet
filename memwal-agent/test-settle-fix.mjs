// Behavioural test for the settle fixes. Stub memwal (no Walrus writes), real LLM judge.
// Case A: six restatements of one bet + one finished match => exactly ONE settlement,
//         quoting the oldest statement, all six marked settled.
// Case B: a finished-without-score match => zero settlements (settleAll refuses it).
//   MEMORY_TIER= node --env-file=.env test-settle-fix.mjs
import { settleUser, settleAll, loadSettleState } from './settle.mjs';

const stubMemwal = { rememberAndWait: async () => ({ blob_id: 'TEST-BLOB', id: 'test' }) };
const written = [];
const appendLog = (ns, e) => written.push({ ns, ...e });
const queueDossierUpdate = () => {};

const mexico = { home: 'Mexico', away: 'South Africa', hs: 2, as: 0, date: '2026-06-11', kickoff: '2026-06-11T19:00:00Z', stage: 'Group A, matchday 1' };
const entries = [
  { text: 'Firdan is betting tacos on Mexico winning against South Africa.', at: '2026-06-11T14:52:00Z' },
  { text: 'Firdan reaffirmed their Mexico vs. South Africa bet with a taco-and-drink wager.', at: '2026-06-10T09:54:00Z' },
  { text: 'Firdan reaffirmed their Mexico vs South Africa taco bet, doubling down on Mexico.', at: '2026-06-10T09:33:00Z' },
  { text: 'Firdan is doubling down on Mexico winning Mexico vs. South Africa with a taco bet.', at: '2026-06-10T12:10:00Z' },
  { text: 'good deal for taco, i will buy you some drink if mexico win, right?', at: '2026-06-09T16:40:00Z' },
  { text: 'Firdan insists Mexico will win against South Africa and has tied taco bets to it.', at: '2026-06-11T02:22:00Z' },
  { text: 'User prefers short tactical breakdowns over long recaps.', at: '2026-06-09T10:00:00Z' },
];

const state = { settled: {}, panelReactAt: {} };
const made = await settleUser({ memwal: stubMemwal, ns: 'test-fix', entries, results: [mexico], state, appendLog, queueDossierUpdate });

console.log('A: settlements made:', made.length, made.map((m) => m.verdict));
console.log('A: hashes marked settled:', (state.settled['test-fix'] || []).length);
console.log('A: quoted oldest (taco/drink original)?', made[0]?.text.includes('good deal for taco'));
console.log('A: text:', made[0]?.text);

// Case C: next sweep, the user has kept talking about the same bet. New restatement
// memories must NOT settle the already-settled position again.
const laterEntries = [
  { text: 'Firdan celebrated winning the taco bet on Mexico against South Africa.', at: '2026-06-12T08:00:00Z' },
  { text: 'Firdan reminded the agent he called Mexico over South Africa and wants his drink.', at: '2026-06-12T09:00:00Z' },
];
const madeAgain = await settleUser({ memwal: stubMemwal, ns: 'test-fix', entries: laterEntries, results: [mexico], state, appendLog, queueDossierUpdate });
console.log('C: re-settlements on later restatements:', madeAgain.length);

const nullMatch = { ...mexico, hs: null, as: null };
const all = await settleAll({
  memwal: stubMemwal,
  log: { 'test-fix2': entries },
  results: [nullMatch],
  appendLog,
  queueDossierUpdate,
  withPanelReaction: false,
});
console.log('B: settlements against null-null result:', all.length);

const pass = made.length === 1 && made[0].verdict === 'hit' && (state.settled['test-fix'] || []).length >= 5 && made[0].text.includes('good deal for taco') && madeAgain.length === 0 && all.length === 0;
console.log(pass ? 'PASS' : 'FAIL');
process.exit(pass ? 0 : 1);
