// Open research: does an agent's recall degrade as its memory grows? (interference at scale)
//
// Design: 5 fixed "needle" facts on distinct topics are seeded first and kept constant. We then
// grow the store with distractor facts, deliberately mixing NEAR distractors (same teams/players
// as the needles, to create real interference) and FAR distractors (other teams, off-topic life).
// At checkpoints N = 5, 15, 30, 50 we probe each needle with three query types (exact, paraphrase,
// related) and measure, for the needle: its rank, its distance, the nearest competing memory's
// distance, the margin between them, and how many memories fall under a 0.70 threshold.
//
// This separates three effects: distance drift (does the needle move?), rank/margin interference
// (do distractors crowd it out?), and threshold load (how many candidates pass a fixed cut?).
//
// Output: research/scale.jsonl (per-probe) + research/scale-summary.md (aggregates).
import fs from 'node:fs/promises';
import { makeMemwal } from '../lib.mjs';

const memwal = makeMemwal();
const ns = `scale-${Date.now()}`;
const outFile = process.argv[2] || 'research/scale.jsonl';
const sumFile = process.argv[3] || 'research/scale-summary.md';
const THRESH = 0.70;
const log = (s) => process.stderr.write(s + '\n');

const NEEDLES = [
  { id: 'france', fact: 'The user predicts France will win the 2026 World Cup.',
    q: { exact: 'France will win the World Cup', paraphrase: 'Les Bleus are my pick to lift the trophy this year', related: 'how strong is the France squad' } },
  { id: 'mbappe', fact: 'The user is certain Kylian Mbappe will be the tournament top scorer.',
    q: { exact: 'Mbappe will be the top scorer', paraphrase: 'Kylian is going to win the golden boot', related: 'who will score the most goals' } },
  { id: 'england', fact: 'The user thinks England are overrated and will exit in the quarter-finals.',
    q: { exact: 'England are overrated', paraphrase: 'England are rated far too highly and will flop early', related: 'how far will England go this tournament' } },
  { id: 'germany', fact: 'The user does not trust Germany and expects them to disappoint again.',
    q: { exact: 'I do not trust Germany', paraphrase: 'Germany always lets me down at big tournaments', related: 'how is the Germany national team looking' } },
  { id: 'messi', fact: 'The user says Messi will be decisive for Argentina in the knockout rounds.',
    q: { exact: 'Messi will be decisive', paraphrase: 'Lionel will make the difference in the big games', related: 'how important is Argentina number 10' } },
];

// Distractors, interleaved so each growth batch adds more NEAR distractors (the interfering kind).
const DISTRACTORS = [
  // batch A -> N 15 (mostly far)
  "The user thinks Brazil's attack is the most dangerous in the tournament.",
  'The user is learning to cook Italian pasta on the weekends.',
  'The user thinks France\'s defense looks shaky this cycle.',
  'The user plans to watch every match at a sports bar with friends.',
  'The user rates Spain\'s possession game very highly.',
  'The user thinks Bellingham is England\'s most important player.',
  'The user keeps a strict betting budget for the tournament.',
  'The user believes Portugal\'s golden era is over without a refresh.',
  'The user is travelling to a host city for the group stage.',
  'The user thinks the Netherlands are a real dark horse.',
  // batch B -> N 30 (more near)
  'The user worries Mbappe is overrated in the biggest games.',
  'The user concedes Germany\'s rebuild actually looks promising.',
  'The user thinks Argentina lean too heavily on Messi.',
  'The user says England\'s goalkeeper is a weakness.',
  'The user thinks Haaland\'s Norway will not even qualify.',
  'The user loves Croatia\'s veteran midfield.',
  'The user thinks Belgium\'s golden generation has faded.',
  'The user admires Morocco after their 2022 run.',
  'The user follows a fantasy football league for the tournament.',
  'The user thinks France peaked a cycle too early.',
  'The user says Vinicius is Brazil\'s biggest danger man.',
  'The user thinks Germany\'s coach is on the hot seat.',
  'The user collects national team jerseys.',
  'The user thinks Pedri is the engine of this Spain side.',
  'The user expects high scoring because of the summer heat.',
  // batch C -> N 50 (fill, more near)
  'The user thinks Mbappe should play centrally, not on the wing.',
  'The user says Argentina\'s defense is aging and slow.',
  'The user is excited by England\'s young attackers.',
  'The user thinks Musiala is Germany\'s spark.',
  'The user worries this is Messi\'s last tournament.',
  'The user thinks Japan are the best of the Asian sides.',
  'The user plays weekend five-a-side with friends.',
  'The user thinks ticket prices for the final are absurd.',
  'The user likes France\'s young midfield options.',
  'The user thinks Foden is underused for England.',
  'The user says Uruguay\'s new generation is underrated.',
  'The user struggles with the match time zones across host cities.',
  'The user thinks Yamal is the most exciting teenager in the game.',
  'The user thinks Brazil\'s defense is their weak point.',
  'The user prefers the knockout rounds over the group stage.',
  'The user thinks Mbappe\'s ankles are an injury risk.',
  'The user thinks Germany\'s midfield has quietly improved.',
  'The user keeps a wall chart of the group standings.',
  'The user thinks Saka is England\'s most reliable starter.',
  'The user rates Denmark as a sneaky outsider.',
];

const CHECKPOINTS = [5, 15, 30, 50]; // total store size at each probe
const needleBlob = {};
const rows = [];
await fs.writeFile(outFile, '');
const rec = async (o) => { rows.push(o); await fs.appendFile(outFile, JSON.stringify(o) + '\n'); };

async function store(text) {
  try {
    const r = await memwal.rememberAndWait(text, ns, { timeoutMs: 60_000 });
    return r?.blob_id || null;
  } catch {
    return null; // pending/timeout; the relayer job may still land later
  }
}

async function probe(N) {
  log(`-- probing at N=${N} --`);
  for (const needle of NEEDLES) {
    for (const cls of ['exact', 'paraphrase', 'related']) {
      const query = needle.q[cls];
      let rank = null, dist = null, nearestOther = null, nUnder = null, found = false;
      try {
        const res = await memwal.recall({ query, namespace: ns, limit: 50, maxDistance: 2 });
        const results = res?.results || [];
        nUnder = results.filter((x) => typeof x.distance === 'number' && x.distance < THRESH).length;
        const idx = results.findIndex((x) => x.blob_id && x.blob_id === needleBlob[needle.id]);
        if (idx >= 0) {
          found = true; rank = idx + 1; dist = results[idx].distance;
          const other = results.find((x, i) => i !== idx);
          nearestOther = other ? other.distance : null;
        } else {
          nearestOther = results[0] ? results[0].distance : null;
        }
      } catch (e) {
        log(`   probe error: ${String((e && e.message) || e).slice(0, 80)}`);
      }
      const margin = (nearestOther != null && dist != null) ? Number((nearestOther - dist).toFixed(3)) : null;
      await rec({ N, needle: needle.id, cls, query, found, rank, distance: dist, nearest_other: nearestOther, margin, n_under_thresh: nUnder });
      log(`   [N=${N} ${needle.id} ${cls}] rank=${rank} dist=${dist == null ? 'n/a' : dist.toFixed(3)} margin=${margin} underT=${nUnder}`);
    }
  }
}

// seed needles
log(`seeding ${NEEDLES.length} needles into ${ns}...`);
for (const n of NEEDLES) { needleBlob[n.id] = await store(n.fact); log(`  needle ${n.id}: ${needleBlob[n.id] ? needleBlob[n.id].slice(0, 8) : 'PENDING'}`); }

let stored = NEEDLES.length;
let di = 0;
for (const target of CHECKPOINTS) {
  while (stored < target && di < DISTRACTORS.length) {
    const b = await store(DISTRACTORS[di]);
    log(`  distractor ${di} (${b ? 'ok' : 'pending'})`);
    di++; stored++;
  }
  log(`waiting 25s for writes to settle before probing N=${stored}...`);
  await new Promise((r) => setTimeout(r, 25000));
  await probe(stored);
}

// ---- summary ----
const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const f2 = (x) => (x == null ? 'n/a' : x.toFixed(2));
const f3 = (x) => (x == null ? 'n/a' : x.toFixed(3));
const Ns = [...new Set(rows.map((r) => r.N))].sort((a, b) => a - b);
const classes = ['exact', 'paraphrase', 'related'];
let md = '# Recall-at-Scale Summary\n\n';
md += `Namespace \`${ns}\`. 5 needles, distractors grown to N = ${Ns.join(', ')}. Threshold for "under T" = ${THRESH}.\n\n`;
for (const cls of classes) {
  md += `## ${cls} queries\n\n`;
  md += '| N | needle rank 1 | avg needle distance | avg margin (nearest other - needle) | avg memories under 0.70 |\n|---:|---:|---:|---:|---:|\n';
  for (const N of Ns) {
    const sub = rows.filter((r) => r.N === N && r.cls === cls && r.found);
    const rank1 = sub.length ? Math.round((sub.filter((r) => r.rank === 1).length / sub.length) * 100) : 0;
    md += `| ${N} | ${rank1}% | ${f3(avg(sub.map((r) => r.distance)))} | ${f2(avg(sub.map((r) => r.margin).filter((x) => x != null)))} | ${f2(avg(sub.map((r) => r.n_under_thresh).filter((x) => x != null)))} |\n`;
  }
  md += '\n';
}
await fs.writeFile(sumFile, md);
console.log(md);
log('\nALL DONE');
