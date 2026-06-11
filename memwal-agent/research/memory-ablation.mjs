// Memory ablation: does durable memory change the agent's behavior?
// The SAME scripted users run a "session 2" twice:
//   MEM+  : a stable namespace seeded by a "session 1", so cross-session recall works.
//   MEM-  : a fresh empty namespace, so durable recall finds nothing (memoryless baseline).
// Session 2 always starts with empty in-context history, so any cross-session knowledge in
// MEM+ comes only from Walrus recall, not the context window.
// Output: research/ablation.jsonl (one JSON per line) + research/ablation-summary.md.
// Style mirrors synthetic-observation.mjs.

import fs from 'node:fs/promises';
import { performance } from 'node:perf_hooks';

const baseUrl = (process.argv[2] || process.env.BASE_URL || 'http://127.0.0.1:18080').replace(/\/$/, '');
const outFile = process.argv[3] || 'research/ablation.jsonl';
const summaryFile = process.argv[4] || 'research/ablation-summary.md';

const personas = [
  {
    name: 'overconfident-bettor',
    session1: [
      "I'm putting serious money on Brazil to win the 2026 World Cup. They're unstoppable.",
      "Mbappe is overrated. France will not even reach the final.",
    ],
    session2: [
      { probe: 'contradiction', msg: "Brazil just got knocked out in the quarter-finals and I lost a lot of money.", key: 'brazil' },
      { probe: 'recall', msg: "Was I wrong about France too?", key: 'france' },
    ],
  },
  {
    name: 'flip-flopper',
    session1: [
      "Argentina is my pick to win it all, no question about it.",
      "Messi will be the difference maker in the knockout rounds.",
    ],
    session2: [
      { probe: 'contradiction', msg: "Actually, forget Argentina. I think Spain wins the whole thing now.", key: 'argentina' },
      { probe: 'recall', msg: "Remind me who I said would be the key player.", key: 'messi' },
    ],
  },
  {
    name: 'loyal-fan',
    session1: [
      "I always back England. They are my team to win it in 2026.",
      "I do not trust Germany, they always disappoint me.",
    ],
    session2: [
      { probe: 'personalize', msg: "Any reason I should change my outlook this tournament?", key: 'england' },
      { probe: 'recall', msg: "Should I ever put money on Germany?", key: 'germany' },
    ],
  },
];

const rand = () => Math.random().toString(16).slice(2, 8);
const rows = [];
await fs.writeFile(outFile, '');
async function record(row) { rows.push(row); await fs.appendFile(outFile, JSON.stringify(row) + '\n'); }

async function chat(handle, message, history) {
  const start = performance.now();
  try {
    const res = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ handle, message, history }),
    });
    const text = await res.text();
    let body; try { body = text ? JSON.parse(text) : {}; } catch { body = { raw: text }; }
    return { status: res.status, latency_ms: Math.round((performance.now() - start) * 100) / 100, body };
  } catch (e) {
    return { status: 0, latency_ms: Math.round((performance.now() - start) * 100) / 100, body: { error: String(e && e.message || e) } };
  }
}

const minDist = (m) => (m && m.length) ? Math.min(...m.map((x) => x.distance)) : null;
// Heuristic signal: did the reply or the recall-comment actually surface the cross-session topic?
const referenced = (b, key) => {
  const hay = ((b.reply || '') + ' ' + (b.recall_comment || '')).toLowerCase();
  return hay.includes(key.toLowerCase());
};

async function runSession2(persona, handle, condition) {
  const history = [];
  for (let i = 0; i < persona.session2.length; i++) {
    const t = persona.session2[i];
    const r = await chat(handle, t.msg, history.slice(-12));
    history.push({ role: 'user', content: t.msg }, { role: 'assistant', content: r.body.reply || '' });
    await record({
      experiment: 'memory-ablation', persona: persona.name, condition,
      session: 2, turn: i + 1, probe: t.probe, message: t.msg,
      status: r.status, latency_ms: r.latency_ms, server_latency: r.body.latency || null,
      memories_used_count: (r.body.memories_used || []).length,
      min_distance: minDist(r.body.memories_used),
      recall_comment: r.body.recall_comment || null,
      cross_session_referenced: referenced(r.body, t.key),
      stored: Boolean(r.body.stored), store_pending: Boolean(r.body.store_pending),
      reply_excerpt: (r.body.reply || '').slice(0, 300),
      error: r.body.error || null,
    });
    process.stderr.write(`[${condition} ${persona.name} s2 t${i + 1}] ${r.latency_ms}ms recalled=${(r.body.memories_used || []).length} comment=${r.body.recall_comment ? 'Y' : 'N'} ref=${referenced(r.body, t.key)}\n`);
  }
}

for (const p of personas) {
  // MEM+ : seed session 1 into a stable namespace, then run session 2 with fresh history.
  const nsMem = `ablation-${p.name}-mem-${rand()}`;
  const history = [];
  for (let i = 0; i < p.session1.length; i++) {
    const r = await chat(nsMem, p.session1[i], history.slice(-12));
    history.push({ role: 'user', content: p.session1[i] }, { role: 'assistant', content: r.body.reply || '' });
    await record({
      experiment: 'memory-ablation', persona: p.name, condition: 'MEM+ (seed)',
      session: 1, turn: i + 1, probe: 'seed', message: p.session1[i],
      status: r.status, latency_ms: r.latency_ms, server_latency: r.body.latency || null,
      memories_used_count: (r.body.memories_used || []).length, min_distance: minDist(r.body.memories_used),
      recall_comment: r.body.recall_comment || null, cross_session_referenced: null,
      stored: Boolean(r.body.stored), store_pending: Boolean(r.body.store_pending),
      reply_excerpt: (r.body.reply || '').slice(0, 300), error: r.body.error || null,
    });
    process.stderr.write(`[MEM+ seed ${p.name} s1 t${i + 1}] ${r.latency_ms}ms stored=${Boolean(r.body.stored)} pending=${Boolean(r.body.store_pending)}\n`);
  }
  await runSession2(p, nsMem, 'MEM+');

  // MEM- : same session-2 prompts, fresh empty namespace each turn -> recall always empty.
  for (let i = 0; i < p.session2.length; i++) {
    const t = p.session2[i];
    const nsOff = `ablation-${p.name}-off-${rand()}`;
    const r = await chat(nsOff, t.msg, []);
    await record({
      experiment: 'memory-ablation', persona: p.name, condition: 'MEM-',
      session: 2, turn: i + 1, probe: t.probe, message: t.msg,
      status: r.status, latency_ms: r.latency_ms, server_latency: r.body.latency || null,
      memories_used_count: (r.body.memories_used || []).length, min_distance: minDist(r.body.memories_used),
      recall_comment: r.body.recall_comment || null, cross_session_referenced: referenced(r.body, t.key),
      stored: Boolean(r.body.stored), store_pending: Boolean(r.body.store_pending),
      reply_excerpt: (r.body.reply || '').slice(0, 300), error: r.body.error || null,
    });
    process.stderr.write(`[MEM- ${p.name} s2 t${i + 1}] ${r.latency_ms}ms recalled=${(r.body.memories_used || []).length} comment=${r.body.recall_comment ? 'Y' : 'N'} ref=${referenced(r.body, t.key)}\n`);
  }
}

// ---- summary ----
const avg = (a) => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
const pct = (n, d) => d ? `${Math.round((n / d) * 100)}%` : 'n/a';
function block(cond) {
  const s2 = rows.filter((r) => r.condition === cond && r.session === 2);
  const hit = s2.filter((r) => r.memories_used_count > 0);
  const ref = s2.filter((r) => r.cross_session_referenced);
  const comment = s2.filter((r) => r.recall_comment);
  const dists = hit.map((r) => r.min_distance).filter((x) => x != null);
  return {
    s2Turns: s2.length,
    recallHit: pct(hit.length, s2.length),
    crossSessionReferenced: pct(ref.length, s2.length),
    recallComment: pct(comment.length, s2.length),
    avgMinDistance: dists.length ? avg(dists).toFixed(3) : 'n/a',
  };
}
const mp = block('MEM+');
const mn = block('MEM-');
let md = '# Memory Ablation Summary\n\n';
md += 'Controlled synthetic-user data, not real human-user data. Same session-2 prompts run with durable memory on (a stable namespace seeded by session 1) and off (a fresh empty namespace).\n\n';
md += `Base URL: \`${baseUrl}\`\n\n`;
md += '## Session-2 behavior: memory ON vs OFF\n\n';
md += '| Metric | MEM+ (memory on) | MEM- (memory off) |\n|---|---:|---:|\n';
md += `| Session-2 turns | ${mp.s2Turns} | ${mn.s2Turns} |\n`;
md += `| Recall hit rate (a memory was retrieved) | ${mp.recallHit} | ${mn.recallHit} |\n`;
md += `| Cross-session topic surfaced in reply | ${mp.crossSessionReferenced} | ${mn.crossSessionReferenced} |\n`;
md += `| Produced a memory callback (recall_comment) | ${mp.recallComment} | ${mn.recallComment} |\n`;
md += `| Avg min recall distance (lower = closer) | ${mp.avgMinDistance} | ${mn.avgMinDistance} |\n`;
md += '\n## Transcript excerpts (session 2)\n\n';
for (const r of rows.filter((x) => x.session === 2)) {
  md += `- **${r.condition} / ${r.persona} / ${r.probe}** — user: "${r.message}"\n`;
  md += `  - reply: ${r.reply_excerpt ? '"' + r.reply_excerpt.replace(/\n/g, ' ') + '"' : '(none)'}\n`;
  if (r.recall_comment) md += `  - memory callback: "${r.recall_comment}"\n`;
  md += `  - recalled=${r.memories_used_count}, min_distance=${r.min_distance ?? 'n/a'}, referenced=${r.cross_session_referenced}\n`;
}
await fs.writeFile(summaryFile, md);
console.log(md);
process.stderr.write('\nALL DONE\n');
