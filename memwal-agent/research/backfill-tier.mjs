// Load the display mirror (memlog.json) into the hot tier so the local index starts life
// already knowing everything Walrus knows. Idempotent (stable idempotency keys), purely
// local — no relayer traffic. Re-run any time the tier's Postgres is rebuilt: this is the
// cheap restore path, while MemWal's own restore remains the cryptographic one.
//   node --env-file=.env research/backfill-tier.mjs
import fs from 'node:fs';
import { tierWrite } from '../memtier.mjs';

const log = JSON.parse(fs.readFileSync(new URL('../data/memlog.json', import.meta.url), 'utf8'));
let ok = 0;
let fail = 0;
for (const [ns, entries] of Object.entries(log)) {
  if (ns.startsWith('profile:')) continue; // dossiers are read from the mirror, not recalled
  for (const e of entries || []) {
    const type = ns === 'wc2026-results' ? 'match_outcome' : e.source === 'settlement' ? 'calibration' : 'opinion_fragment';
    try {
      await tierWrite(ns, e.text, { type, at: e.at });
      ok++;
    } catch (err) {
      fail++;
      console.error(`FAIL [${ns}] ${String(e.text).slice(0, 50)}… — ${String(err?.message || err).slice(0, 100)}`);
    }
  }
}
console.log(`backfill done: ${ok} ok, ${fail} failed`);
