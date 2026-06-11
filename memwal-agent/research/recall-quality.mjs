// Open research: how sharp is semantic recall in a Walrus-backed agent memory?
// We seed a namespace with known facts, then probe with queries of four kinds and record the
// distance + rank at which the INTENDED memory comes back:
//   exact      - restates the stored fact
//   paraphrase - same meaning, different words
//   related    - same topic, different question
//   unrelated  - a different topic entirely (the target should be far / not recalled)
// A good memory shows a clean gap: exact/paraphrase close, unrelated far. Output:
// research/recall-quality.jsonl + research/recall-quality-summary.md
import fs from 'node:fs/promises';
import { makeMemwal } from '../lib.mjs';

const memwal = makeMemwal();
const ns = `recallq-${Date.now()}`;
const outFile = process.argv[2] || 'research/recall-quality.jsonl';
const sumFile = process.argv[3] || 'research/recall-quality-summary.md';
const log = (s) => process.stderr.write(s + '\n');

const MEMORIES = [
  'The user predicts France will win the 2026 World Cup.',                       // 0
  'The user is certain Kylian Mbappe will be the tournament top scorer.',        // 1
  'The user thinks England are overrated and will exit in the quarter-finals.',  // 2
  'The user does not trust Germany and expects them to disappoint again.',       // 3
  'The user picked Brazil to reach the final.',                                  // 4
  'The user believes Argentina has the best midfield in the tournament.',        // 5
  'The user says Messi will be decisive in the knockout rounds.',                // 6
  'The user prefers attacking teams over defensive ones.',                       // 7
  'The user plans to watch every match at a pub with friends.',                  // 8
  'The user is learning to cook Italian pasta on the weekends.',                 // 9
  'The user thinks the host cities summer heat will affect results.',            // 10
  'The user bet money on Portugal as a dark horse.',                             // 11
];

const PROBES = [
  { q: 'France will win the World Cup', t: 0, cls: 'exact' },
  { q: 'Les Bleus are my pick to lift the trophy this year', t: 0, cls: 'paraphrase' },
  { q: 'how strong is the France squad', t: 0, cls: 'related' },
  { q: 'what Italian pasta should I cook this weekend', t: 0, cls: 'unrelated' },

  { q: 'England are overrated', t: 2, cls: 'exact' },
  { q: 'I rate England way too highly, they will flop early', t: 2, cls: 'paraphrase' },
  { q: 'will England get past the group stage', t: 2, cls: 'related' },
  { q: 'I am learning to cook pasta on weekends', t: 2, cls: 'unrelated' },

  { q: 'I do not trust Germany', t: 3, cls: 'exact' },
  { q: 'Germany always lets me down at big tournaments', t: 3, cls: 'paraphrase' },
  { q: 'how is the Germany national team looking', t: 3, cls: 'related' },
  { q: 'watching the games at the pub with friends', t: 3, cls: 'unrelated' },

  { q: 'Messi will be decisive', t: 6, cls: 'exact' },
  { q: 'Lionel will make the difference in the big games', t: 6, cls: 'paraphrase' },
  { q: 'how important is Argentina number 10', t: 6, cls: 'related' },
  { q: 'the summer heat in the host cities', t: 6, cls: 'unrelated' },

  { q: 'Mbappe will be the top scorer', t: 1, cls: 'exact' },
  { q: 'Kylian is going to win the golden boot', t: 1, cls: 'paraphrase' },
  { q: 'who will score the most goals', t: 1, cls: 'related' },
  { q: 'a good pasta recipe for the weekend', t: 1, cls: 'unrelated' },
];

const blobs = [];
const rows = [];
await fs.writeFile(outFile, '');
const rec = async (o) => { rows.push(o); await fs.appendFile(outFile, JSON.stringify(o) + '\n'); };

log(`seeding ${MEMORIES.length} memories into ${ns}...`);
for (let i = 0; i < MEMORIES.length; i++) {
  try {
    const r = await memwal.rememberAndWait(MEMORIES[i], ns, { timeoutMs: 60_000 });
    blobs[i] = r?.blob_id || null;
    log(`  [${i}] stored ${blobs[i] ? blobs[i].slice(0, 8) : 'PENDING'}`);
  } catch (e) {
    blobs[i] = null;
    log(`  [${i}] store failed/pending: ${String((e && e.message) || e).slice(0, 80)}`);
  }
}
log('waiting 30s for writes to propagate on mainnet...');
await new Promise((r) => setTimeout(r, 30000));

for (const p of PROBES) {
  let dist = null, rank = null, found = false, top = null;
  try {
    const res = await memwal.recall({ query: p.q, namespace: ns, limit: 12, maxDistance: 2 });
    const results = res?.results || [];
    top = results[0] ? { text: results[0].text.slice(0, 60), distance: results[0].distance } : null;
    let idx = results.findIndex((x) => x.blob_id && x.blob_id === blobs[p.t]);
    if (idx < 0) idx = results.findIndex((x) => x.text === MEMORIES[p.t]);
    if (idx >= 0) { found = true; rank = idx + 1; dist = results[idx].distance; }
  } catch (e) {
    log(`  probe failed: ${String((e && e.message) || e).slice(0, 80)}`);
  }
  await rec({ cls: p.cls, query: p.q, target: MEMORIES[p.t], found, rank, distance: dist, top });
  log(`  [${p.cls}] "${p.q.slice(0, 40)}" -> found=${found} rank=${rank} dist=${dist == null ? 'n/a' : dist.toFixed(3)}`);
}

const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const classes = ['exact', 'paraphrase', 'related', 'unrelated'];
let md = '# Recall Quality Summary\n\n';
md += `Namespace: \`${ns}\`. ${MEMORIES.length} memories seeded, ${PROBES.length} probes (5 per topic across 4 classes).\n\n`;
md += '| Probe class | n | recall hit rate (target in top 12) | avg rank | avg distance to target |\n|---|---:|---:|---:|---:|\n';
for (const c of classes) {
  const sub = rows.filter((r) => r.cls === c);
  const hit = sub.filter((r) => r.found);
  const dists = hit.map((r) => r.distance).filter((x) => x != null);
  const ranks = hit.map((r) => r.rank).filter((x) => x != null);
  md += `| ${c} | ${sub.length} | ${sub.length ? Math.round((hit.length / sub.length) * 100) : 0}% | ${ranks.length ? avg(ranks).toFixed(1) : 'n/a'} | ${dists.length ? avg(dists).toFixed(3) : 'n/a'} |\n`;
}
md += '\n## Per-probe\n\n';
for (const r of rows) {
  md += `- **${r.cls}** "${r.query}" -> ${r.found ? `rank ${r.rank}, distance ${r.distance == null ? 'n/a' : r.distance.toFixed(3)}` : 'target NOT in top 12'}\n`;
}
await fs.writeFile(sumFile, md);
console.log(md);
log('\nALL DONE');
