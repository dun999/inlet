// Seed the sarcasm-scaling experiment namespaces by replaying one real user's memory
// history at three sizes: oldest 1, oldest 9, all 27. Same distribution as production
// (facts, editorialized facts, panel notes) because it IS production data. Namespaces
// start with "research" so TEST_NS filters them out of the leaderboard.
//
// The relayer rate-limits the delegate key (30 weighted-requests/min) and the live
// agent shares that key, so writes go SEQUENTIALLY with a fixed gap and 429s back off
// for the advertised retry window. Progress is checkpointed so re-runs never duplicate
// a blob (Walrus has no delete).
//   node --env-file=.env research/seed-sarc.mjs
import fs from 'node:fs';
import { makeMemwal } from '../lib.mjs';

const SOURCE_NS = process.env.SEED_SOURCE_NS || 'firdan';
const STATE_FILE = new URL('./seed-state.json', import.meta.url);
const GAP_MS = 15_000; // ~4 writes/min, leaves headroom for the live agent
const log = JSON.parse(fs.readFileSync(new URL('../data/memlog.json', import.meta.url), 'utf8'));
// Mirror entries are newest-first; replay chronologically.
const texts = (log[SOURCE_NS] || []).map((e) => e.text).reverse();
if (texts.length < 27) {
  console.error(`source ns "${SOURCE_NS}" has only ${texts.length} memories; need 27`);
  process.exit(1);
}

const plan = [
  ['research-sarc-1', texts.slice(0, 1)],
  ['research-sarc-9', texts.slice(0, 9)],
  ['research-sarc-27', texts.slice(0, 27)],
];

let state = { done: [] };
try {
  state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
} catch {}
const doneSet = new Set(state.done);
const save = () => fs.writeFileSync(STATE_FILE, JSON.stringify({ done: [...doneSet] }));

const jobs = [];
for (const [ns, list] of plan)
  list.forEach((t, i) => {
    const key = `${ns}#${i}`;
    if (!doneSet.has(key)) jobs.push({ ns, t, key });
  });
console.log(`${jobs.length} writes to go (${doneSet.size} already done)`);

const memwal = makeMemwal();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

for (const { ns, t, key } of jobs) {
  for (let attempt = 1; ; attempt++) {
    try {
      await memwal.rememberAndWait(t, ns, { timeoutMs: 90_000 });
      doneSet.add(key);
      save();
      console.log(`ok ${key} (${doneSet.size}/37)`);
      break;
    } catch (e) {
      const msg = String(e?.message || e);
      const is429 = msg.includes('429');
      if (attempt >= 5) {
        console.error(`GIVE UP ${key} — ${msg.slice(0, 120)}`);
        break;
      }
      const wait = is429 ? 65_000 : 10_000 * attempt;
      console.error(`retry ${key} in ${wait / 1000}s (attempt ${attempt}) — ${msg.slice(0, 100)}`);
      await sleep(wait);
    }
  }
  await sleep(GAP_MS);
}
console.log(`seeding finished: ${doneSet.size}/37 done`);
