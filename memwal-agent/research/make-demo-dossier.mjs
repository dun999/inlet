// Build a dossier for the 200-memory long-horizon demo profile and store it on Walrus,
// so the Profile tab shows an evolved model of the user (the "builds on prior interactions"
// point) alongside the 200 episodic memories. One dossier write; reads the manifest only.
//   node --env-file=.env research/make-demo-dossier.mjs
import fs from 'node:fs';
import { makeMemwal, buildDossier, profileNsFor } from '../lib.mjs';

const NS = 'research-lh-fdd822';
const manifest = JSON.parse(fs.readFileSync(new URL('./lh-manifest.json', import.meta.url), 'utf8'));
const texts = [...new Set(manifest.writes.map((w) => w.text))];

// Feed the dossier model a representative spread: the distinctive day-one facts plus a
// sample of the prediction history, so the profile it writes is grounded in what is stored.
const needleLike = texts.filter((t) => /lucky charm|rendang|Vancouver|Ronaldinho|doubles their confidence|goldfish/i.test(t));
const sample = texts.filter((t) => !needleLike.includes(t)).slice(0, 40);
const exchange = {
  prev: '',
  userMessage: 'Here is everything I have told you across the tournament so far.',
  reply: '(summarising the user from their full stored history)',
  fact: [...needleLike, ...sample].join(' | '),
};

const memwal = makeMemwal();
const dossier = await buildDossier(exchange);
if (!dossier) { console.error('empty dossier'); process.exit(1); }
const at = new Date().toISOString();
const r = await memwal.rememberAndWait(dossier, profileNsFor(NS), { timeoutMs: 90_000 });
const outFile = new URL('./demo-dossier.json', import.meta.url);
fs.writeFileSync(outFile, JSON.stringify({ ns: NS, text: dossier, blob_id: r?.blob_id || null, id: r?.id || null, at }, null, 1));
console.log('DOSSIER stored blob:', r?.blob_id);
console.log(dossier);
