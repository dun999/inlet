#!/usr/bin/env node
// Portable memory demo: a SECOND application (a terminal tool, no web server) that reads and
// uses the very same MemWalAccount the web agent writes to. Run with the same credentials:
//   node --env-file=.env cli.mjs <name> list
//   node --env-file=.env cli.mjs <name> recall "France top scorer"
//   node --env-file=.env cli.mjs <name> panel
//   node --env-file=.env cli.mjs <name> dossier
//   node --env-file=.env cli.mjs <name> digest
// Tournament operations go through the running agent (mirror + state live there):
//   node --env-file=.env cli.mjs leaderboard
//   node --env-file=.env cli.mjs admin sync                       — refresh fixtures from the feed
//   node --env-file=.env cli.mjs admin poll [force]               — ingest new finals + settle
//   node --env-file=.env cli.mjs admin result "Mexico 2-1 South Africa, group stage, 2026-06-11"
import { makeMemwal, nsFor, runPanel, recallDossier } from './lib.mjs';

const AGENT_URL = (process.env.AGENT_URL || 'http://127.0.0.1:18080').replace(/\/$/, '');

async function agentApi(path, body, admin = false) {
  const res = await fetch(AGENT_URL + path, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(admin ? { 'x-admin-token': process.env.ADMIN_TOKEN || '' } : {}),
    },
    body: JSON.stringify(body || {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

const [, , name, cmd = 'list', ...rest] = process.argv;
if (!name) {
  console.error(
    'usage: node --env-file=.env cli.mjs <name> [list | recall "<query>" | panel | dossier | digest]\n' +
      '       node --env-file=.env cli.mjs leaderboard\n' +
      '       node --env-file=.env cli.mjs admin [sync | poll [force] | result "<Home 2-1 Away[, stage][, date]>"]'
  );
  process.exit(1);
}

if (name === 'leaderboard') {
  const { rows } = await agentApi('/api/leaderboard', {});
  console.log('# settled records across all users');
  rows.forEach((r, i) =>
    console.log(
      `${String(i + 1).padStart(2)}. ${r.name.padEnd(20)} ${r.hits}W-${r.misses}L (${r.settled} settled, ${r.memories} memories)`
    )
  );
  process.exit(0);
}

if (name === 'admin') {
  if (cmd === 'sync') {
    console.log(JSON.stringify(await agentApi('/api/admin/sync-fixtures', {}, true)));
  } else if (cmd === 'poll') {
    console.log(JSON.stringify(await agentApi('/api/admin/poll-results', { force: rest[0] === 'force' }, true), null, 2));
  } else if (cmd === 'result') {
    const text = rest.join(' ');
    if (!text) { console.error('admin result needs a result string, e.g. "Mexico 2-1 South Africa, group stage, 2026-06-11"'); process.exit(1); }
    console.log(JSON.stringify(await agentApi('/api/admin/record-result', { text }, true), null, 2));
  } else {
    console.error(`unknown admin command: ${cmd}`);
    process.exit(1);
  }
  process.exit(0);
}

const memwal = makeMemwal();
const ns = nsFor(name);

const printMem = (m, i) =>
  console.log(
    `${String(i + 1).padStart(2)}. ${m.text}` +
      (m.blob_id ? `  [${m.blob_id}]` : '') +
      (typeof m.distance === 'number' ? `  (distance ${m.distance.toFixed(3)})` : '')
  );

if (cmd === 'list') {
  // Read straight from Walrus (not any local mirror) via a broad semantic recall.
  const r = await memwal.recall({ query: 'World Cup predictions, picks and opinions', namespace: ns, limit: 50, maxDistance: 1 });
  const results = r?.results || [];
  console.log(`# ${results.length} memories on Walrus for "${name}" (namespace ${ns})`);
  results.forEach(printMem);
} else if (cmd === 'recall') {
  const query = rest.join(' ');
  if (!query) { console.error('recall needs a query, e.g. recall "France top scorer"'); process.exit(1); }
  const r = await memwal.recall({ query, namespace: ns, limit: 8, maxDistance: 0.85 });
  const results = r?.results || [];
  console.log(`# recall "${query}" for "${name}" -> ${results.length} hit(s)`);
  results.forEach(printMem);
} else if (cmd === 'panel') {
  console.log(`# Convening the hot-take panel for "${name}"...\n`);
  const panel = await runPanel({ memwal, handle: name });
  for (const t of panel.takes) {
    console.log(`${t.name}:`);
    console.log('  ' + t.text.replace(/\n/g, '\n  ') + '\n');
  }
  console.log(`(based on ${panel.memories_used.length} stored memories read from Walrus)`);
} else if (cmd === 'dossier') {
  // inlet's evolving model of this user, read straight from Walrus by this separate application.
  const results = await recallDossier({ memwal, handle: name, limit: 5 });
  if (!results.length) {
    console.log(`# no dossier on Walrus yet for "${name}" (namespace ${ns}-profile)`);
  } else {
    console.log(`# inlet's model of "${name}" — ${results.length} snapshot(s) read from Walrus\n`);
    results.forEach((m, i) => {
      console.log(`-- snapshot ${i + 1}${m.blob_id ? `  [${m.blob_id}]` : ''}`);
      console.log('   ' + m.text.replace(/\n/g, '\n   ') + '\n');
    });
  }
} else if (cmd === 'digest') {
  // What landed while this user was away (settlements, panel ambushes, real results) —
  // served by the agent, which owns last-seen state.
  const d = await agentApi('/api/digest', { handle: name });
  if (!d.items.length) {
    console.log(`# nothing new for "${name}" since last visit`);
  } else {
    if (d.summary) console.log(`inlet: ${d.summary}\n`);
    d.items.forEach((i) => console.log(`- [${(i.at || '').slice(0, 16)}] ${i.text}`));
  }
  if (d.record?.settled) console.log(`\nrecord: ${d.record.hits}W-${d.record.misses}L`);
} else {
  console.error(`unknown command: ${cmd}`);
  process.exit(1);
}
