// Import the 200 long-horizon manifest blobs (already on Walrus mainnet) into the live
// display mirror under research-lh-fdd822, so the Memory panel shows all 200 with their
// Walruscan links and stored dates, and attach the demo dossier. NO new Walrus writes:
// this only mirrors what already exists on-chain for display. Run with the agent STOPPED
// so its in-memory copy does not overwrite the merge.
//   node research/import-demo-mirror.mjs
import fs from 'node:fs';

const NS = 'research-lh-fdd822';
const LOG = '/root/memwal-agent/data/memlog.json';
const manifest = JSON.parse(fs.readFileSync(new URL('./lh-manifest.json', import.meta.url), 'utf8'));

const log = JSON.parse(fs.readFileSync(LOG, 'utf8'));
fs.writeFileSync(LOG + '.bak-demo', JSON.stringify(log));

// Mirror convention is newest-first; manifest is chronological, so reverse it.
const entries = manifest.writes
  .filter((w) => w.text)
  .map((w) => ({ text: w.text, blob_id: w.blob_id || null, id: w.id || null, at: w.at }))
  .reverse();
log[NS] = entries.slice(0, 500);

// Attach the dossier if it was built, so the Profile tab is populated.
try {
  const d = JSON.parse(fs.readFileSync(new URL('./demo-dossier.json', import.meta.url), 'utf8'));
  if (d?.text) log['profile:' + NS] = [{ text: d.text, blob_id: d.blob_id || null, id: d.id || null, at: d.at }];
} catch {
  console.warn('no demo-dossier.json — profile tab will stay empty');
}

fs.writeFileSync(LOG, JSON.stringify(log));
console.log(`imported ${log[NS].length} memories under ${NS}; profile: ${(log['profile:' + NS] || []).length} version(s)`);
console.log('backup written to', LOG + '.bak-demo');
