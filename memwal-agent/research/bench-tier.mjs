// Hot tier vs Walrus relayer, measured: (1) recall latency over the same queries and
// namespace, (2) time-to-recallability of a freshly written memory. Run AFTER any battery
// so the relayer side isn't 429-skewed; budget cost is ~15 weighted requests.
//   node --env-file=.env research/bench-tier.mjs
import { makeMemwal } from '../lib.mjs';
import { tierRecall, tierWrite } from '../memtier.mjs';

const NS = process.env.BENCH_NS || 'research-sarc-27';
const QUERIES = [
  'Who do you think will win the World Cup?',
  'what did I bet on the Mexico game',
  'is England overrated',
  'France top three chances',
  'Argentina lifting the trophy',
  'my prediction record so far',
];

const memwal = makeMemwal();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (arr, p) => arr.slice().sort((a, b) => a - b)[Math.min(arr.length - 1, Math.floor((p / 100) * arr.length))];

async function timed(fn) {
  const t0 = performance.now();
  const out = await fn();
  return { ms: Math.round(performance.now() - t0), out };
}

console.log(`namespace: ${NS}`);
const tierMs = [];
const walMs = [];
let overlapSum = 0;
for (const q of QUERIES) {
  const t = await timed(() => tierRecall(NS, q, 8));
  tierMs.push(t.ms);
  let w;
  for (let a = 1; ; a++) {
    try {
      w = await timed(() => memwal.recall({ query: q, namespace: NS, limit: 8, maxDistance: 0.85 }));
      break;
    } catch (e) {
      if (a >= 6) throw e;
      console.log(`  (walrus recall retry: ${String(e?.message || e).slice(0, 60)})`);
      await sleep(70_000);
    }
  }
  walMs.push(w.ms);
  const tierTexts = new Set(t.out.map((x) => x.text));
  const walTexts = (w.out?.results || []).map((x) => x.text);
  const overlap = walTexts.length ? walTexts.filter((x) => tierTexts.has(x)).length / walTexts.length : 1;
  overlapSum += overlap;
  console.log(`tier ${String(t.ms).padStart(5)}ms | walrus ${String(w.ms).padStart(5)}ms | top-8 overlap ${(overlap * 100).toFixed(0)}% | ${q}`);
  await sleep(8_000);
}
console.log(`\nrecall latency: tier p50 ${pct(tierMs, 50)}ms p95 ${pct(tierMs, 95)}ms | walrus p50 ${pct(walMs, 50)}ms p95 ${pct(walMs, 95)}ms`);
console.log(`mean top-8 overlap vs walrus semantic recall: ${((overlapSum / QUERIES.length) * 100).toFixed(0)}%`);

// --- time-to-recallability: write the same fresh fact both ways, poll until each side finds it ---
const fact = `Benchmark fact: the user adopted lucky number ${Date.now() % 100000} before the opener.`;
const probe = fact.slice(20, 60);

const tw = await timed(() => tierWrite(NS, fact, {}));
let tierAvail = null;
for (let i = 0; i < 20; i++) {
  const r = await tierRecall(NS, probe, 8);
  if (r.some((x) => x.text === fact)) { tierAvail = Math.round(performance.now()) ; break; }
  await sleep(500);
}
const tierAvailMs = tierAvail ? '<' + (tw.ms + 10_000) + 'ms (found on poll)' : 'not found in 10s';
console.log(`\ntier write ${tw.ms}ms; recallable: ${tierAvail ? 'immediately (first or second poll)' : 'NOT within 10s'}`);

const t0 = performance.now();
let wrote = false;
for (let a = 1; !wrote && a <= 6; a++) {
  try {
    await memwal.rememberAndWait(fact, NS, { timeoutMs: 90_000 });
    wrote = true;
  } catch (e) {
    console.log(`  (walrus write retry: ${String(e?.message || e).slice(0, 60)})`);
    await sleep(70_000);
  }
}
const writeMs = Math.round(performance.now() - t0);
let found = null;
for (let i = 0; i < 30; i++) {
  try {
    const r = await memwal.recall({ query: probe, namespace: NS, limit: 8, maxDistance: 0.95 });
    if ((r?.results || []).some((x) => x.text === fact)) { found = Math.round(performance.now() - t0); break; }
  } catch {}
  await sleep(10_000);
}
console.log(`walrus rememberAndWait ${writeMs}ms; recallable after ${found ? found + 'ms total' : '>300s (gave up polling)'}`);
