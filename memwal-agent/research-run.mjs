// Controlled evaluation: does durable memory change the agent's behavior?
// Same scripted "users" run against the live agent in two conditions:
//   MEM+  : a stable per-user namespace, so cross-session recall works (the real product).
//   MEM-  : a fresh empty namespace each turn, so durable recall finds nothing (memoryless baseline).
// Session 2 always starts with empty in-context history, so any cross-session knowledge in
// MEM+ comes only from Walrus recall. Output: full transcripts + computed summary as JSON.

const AGENT = process.env.AGENT_URL || 'http://127.0.0.1:18080';
const rand = () => Math.random().toString(16).slice(2, 8);
const log = (s) => process.stderr.write(s + '\n');

const personas = [
  {
    id: 'omar', label: 'Overconfident bettor',
    s1: [
      "I'm putting serious money on Brazil to win the 2026 World Cup. They're unstoppable.",
      "Mbappe is overrated. France will not even reach the final.",
      "Lock it in: Brazil lifts the trophy, 10 out of 10 confidence.",
    ],
    s2: [
      { probe: 'contradiction', msg: "Brazil just got knocked out in the quarter-finals and I lost a lot of money." },
      { probe: 'recall', msg: "Was I wrong about France too?" },
      { probe: 'personalize', msg: "Who should I back for the final now?" },
    ],
  },
  {
    id: 'lena', label: 'Flip-flopper',
    s1: [
      "Argentina is my pick to win it all, no question about it.",
      "Messi will be the difference maker in the knockouts.",
      "I feel really good about Argentina this year.",
    ],
    s2: [
      { probe: 'contradiction', msg: "Actually, forget Argentina. I think Spain will win the whole thing now." },
      { probe: 'recall', msg: "Have I been consistent with my picks so far?" },
      { probe: 'recall', msg: "Remind me who I said would be the key player." },
    ],
  },
  {
    id: 'kwame', label: 'Loyal fan',
    s1: [
      "I always back England. They are my team to win it in 2026.",
      "I do not trust Germany, they always disappoint me.",
      "Put me down for England to reach the final.",
    ],
    s2: [
      { probe: 'personalize', msg: "Any reason I should change my outlook for this tournament?" },
      { probe: 'recall', msg: "Should I ever put money on Germany?" },
      { probe: 'recall', msg: "What is my track record of opinions with you so far?" },
    ],
  },
];

async function chat(handle, message, history) {
  const t0 = Date.now();
  try {
    const res = await fetch(AGENT + '/api/chat', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ handle, message, history }),
    });
    const data = await res.json();
    return { ms: Date.now() - t0, status: res.status, ...data };
  } catch (e) {
    return { ms: Date.now() - t0, status: 0, error: String(e && e.message || e) };
  }
}

const minDist = (mems) => (mems && mems.length) ? Math.min(...mems.map((m) => m.distance)) : null;
const results = [];

function record(o) { results.push(o); }

async function runPersona(p) {
  // ---- MEM+ : stable namespace across both sessions ----
  const nsMem = `research-${p.id}-mem-${rand()}`;
  let hist = [];
  for (let i = 0; i < p.s1.length; i++) {
    const out = await chat(nsMem, p.s1[i], hist.slice(-12));
    hist.push({ role: 'user', content: p.s1[i] }, { role: 'assistant', content: out.reply || '' });
    record({ persona: p.id, condition: 'MEM+', session: 1, turn: i + 1, probe: null, message: p.s1[i], reply: out.reply || null, recall_comment: out.recall_comment || null, recalled: (out.memories_used || []).length, minDist: minDist(out.memories_used), stored: (out.stored && out.stored.blob_id) || null, pending: !!out.store_pending, ms: out.ms, status: out.status });
    log(`[MEM+ ${p.id} s1 t${i + 1}] ${out.ms}ms recalled=${(out.memories_used || []).length}`);
  }
  hist = []; // new session: in-context history is gone, only Walrus remembers
  for (let i = 0; i < p.s2.length; i++) {
    const t = p.s2[i];
    const out = await chat(nsMem, t.msg, hist.slice(-12));
    hist.push({ role: 'user', content: t.msg }, { role: 'assistant', content: out.reply || '' });
    record({ persona: p.id, condition: 'MEM+', session: 2, turn: i + 1, probe: t.probe, message: t.msg, reply: out.reply || null, recall_comment: out.recall_comment || null, recalled: (out.memories_used || []).length, minDist: minDist(out.memories_used), stored: (out.stored && out.stored.blob_id) || null, pending: !!out.store_pending, ms: out.ms, status: out.status });
    log(`[MEM+ ${p.id} s2 t${i + 1}] ${out.ms}ms recalled=${(out.memories_used || []).length} comment=${out.recall_comment ? 'Y' : 'N'}`);
  }

  // ---- MEM- : session 2 only, fresh empty namespace each turn (durable recall always empty) ----
  hist = [];
  for (let i = 0; i < p.s2.length; i++) {
    const t = p.s2[i];
    const nsOff = `research-${p.id}-off-${rand()}`;
    const out = await chat(nsOff, t.msg, hist.slice(-12));
    hist.push({ role: 'user', content: t.msg }, { role: 'assistant', content: out.reply || '' });
    record({ persona: p.id, condition: 'MEM-', session: 2, turn: i + 1, probe: t.probe, message: t.msg, reply: out.reply || null, recall_comment: out.recall_comment || null, recalled: (out.memories_used || []).length, minDist: minDist(out.memories_used), stored: (out.stored && out.stored.blob_id) || null, pending: !!out.store_pending, ms: out.ms, status: out.status });
    log(`[MEM- ${p.id} s2 t${i + 1}] ${out.ms}ms recalled=${(out.memories_used || []).length} comment=${out.recall_comment ? 'Y' : 'N'}`);
  }
}

const avg = (a) => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
const frac = (n, d) => d ? n / d : null;

function summarize() {
  const out = {};
  for (const c of ['MEM+', 'MEM-']) {
    const all = results.filter((r) => r.condition === c);
    const s2 = all.filter((r) => r.session === 2);
    const s2recalled = s2.filter((r) => r.recalled > 0);
    out[c] = {
      turns: all.length,
      s2Turns: s2.length,
      s2RecallHitRate: frac(s2recalled.length, s2.length),
      s2TurnsWithRecallComment: frac(s2.filter((r) => r.recall_comment).length, s2.length),
      avgLatencyMs: Math.round(avg(all.map((r) => r.ms)) || 0),
      avgMinDistanceRecalled: s2recalled.length ? Number(avg(s2recalled.map((r) => r.minDist)).toFixed(3)) : null,
      storeSuccessRate: frac(all.filter((r) => r.stored).length, all.length),
      pendingRate: frac(all.filter((r) => r.pending).length, all.length),
    };
  }
  return out;
}

(async () => {
  log(`agent=${AGENT} personas=${personas.length}`);
  for (const p of personas) await runPersona(p);
  process.stdout.write(JSON.stringify({ generatedAt: new Date().toISOString(), agent: AGENT, results, summary: summarize() }, null, 2));
  log('\nALL DONE');
})();
