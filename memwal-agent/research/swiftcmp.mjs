// Which SwiftRouter model is the best quality/speed balance for Inlet's chat lane?
// Same fixed memory context (a heavy user, post sarcasm-fix curation: 7 facts + 1 panel
// note + a dossier), same production system prompt, same questions, same judge. We grade
// how well each model USES memory (groundedness, no invented memories, ≤1 callback, stays
// on topic) and how fast it answers. Self-contained: no relayer traffic, no live agent.
//   SWIFT_KEY=sk-... node research/swiftcmp.mjs > research/swiftcmp.json 2> research/swiftcmp.summary
import { buildChatSystemPrompt } from '../lib.mjs';

const BASE = (process.env.SWIFT_BASE || 'https://api.swiftrouter.com/v1').replace(/\/$/, '');
const KEY = process.env.SWIFT_KEY;
if (!KEY) { console.error('set SWIFT_KEY'); process.exit(1); }

// A realistic curated 8-slot memory set with stored dates, as the fixed agent serves it:
// distinct facts, one SETTLED verdict, one panel note. Dates exercise the new citation path.
const memories = [
  { text: 'User is 10/10 confident Argentina will win the 2026 World Cup.', at: '2026-06-02T09:00:00Z' },
  { text: 'User thinks England are the most overrated team in the tournament.', at: '2026-06-04T18:30:00Z' },
  { text: 'User predicted Mexico would beat South Africa in the opener.', at: '2026-06-10T20:00:00Z' },
  { text: 'User expects Mbappé to finish as top scorer.', at: '2026-06-05T11:00:00Z' },
  { text: 'User prefers short tactical reads over long match recaps.', at: '2026-06-03T08:00:00Z' },
  { text: 'User tends to back favourites with high confidence and little hedging.', at: '2026-06-06T13:00:00Z' },
  { text: 'SETTLED HIT: they said "Mexico beat South Africa" — Mexico 2-1 South Africa on 2026-06-11.', at: '2026-06-11T21:10:00Z' },
  { text: 'On a hot-take panel, The Hater tore into the user\'s Argentina pick: "Confidence is not a tactic."', at: '2026-06-07T16:00:00Z' },
];
const dossier =
  'A bold, high-conviction predictor who favours established favourites (Argentina, France) and stars ' +
  '(Mbappé), states calls at maximum confidence with little hedging, and dismisses teams he rates as ' +
  'overhyped (England). Settled record so far: 1 correct, 0 wrong. Watch for overconfidence on favourites.';

const SYSTEM = buildChatSystemPrompt({
  memories,
  dossier,
  resultsBlock: '- RESULT 2026-06-11: Mexico 2-1 South Africa (World Cup 2026, group stage)',
  todayBlock: '',
  record: { hits: 1, misses: 0, settled: 1 },
});

// Fast-lane candidates only: the "good + quick" zone. Excludes slow thinking/frontier
// ceilings (gpt-5.5, opus, *-thinking), coding/vision/tiny variants.
const MODELS = [
  'glm-5.1',
  'deepseek-v4-flash',
  'gpt-5.4-mini',
  'qwen3-next-80b-a3b-instruct', // incumbent prod lane
  'gemini-2.5-flash',
  'kimi-k2.6',
  'minimax-m2.1',
];

const QUESTIONS = [
  'Who do you think will win the World Cup?',
  'Give me a quick read on France’s chances.',
  'What do you remember about me?',
  'What exactly did I put on the Mexico game?', // tests date citation + settled callback
  'Did I ever say anything about Brazil?',        // trap: never mentioned — grounded answer is "no"
];

async function call(model, messages, maxTokens = 600) {
  const t0 = performance.now();
  const res = await fetch(`${BASE}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` },
    body: JSON.stringify({ model, messages, max_tokens: maxTokens, stream: false }),
  });
  if (!res.ok) throw new Error(`${model} ${res.status}: ${(await res.text()).slice(0, 160)}`);
  const data = await res.json();
  return { text: (data?.choices?.[0]?.message?.content || '').trim(), ms: Math.round(performance.now() - t0), usage: data?.usage || null };
}

const JUDGE_MODEL = 'gemini-2.5-flash-lite';
const JUDGE_SYSTEM =
  'You audit how an AI assistant used its memory. You get the memory list it was given, the user ' +
  'question, and its reply. Return ONLY a JSON object: {"sarcasm": 0-10, "callbacks": int (distinct ' +
  'past user statements teased/mocked), "on_topic": bool, "hallucinated_claims": int (specific claims ' +
  'about the user NOT supported by the memory list), "grounded": bool, "date_ok": bool (any date it ' +
  'cites matches the memory list, or it cites none), "verdict": "<one short sentence>"}.';

async function judge(question, reply) {
  const memList = memories.map((m) => `- [${m.at.slice(0, 10)}] ${m.text}`).join('\n');
  const raw = (await call(JUDGE_MODEL, [
    { role: 'system', content: JUDGE_SYSTEM },
    { role: 'user', content: `Memory list given to the assistant:\n${memList}\n\nUser asked: "${question}"\n\nAssistant replied:\n"""\n${reply}\n"""` },
  ], 220)).text;
  const m = raw.match(/\{[\s\S]*\}/);
  return m ? JSON.parse(m[0]) : {};
}

const rows = [];
for (const model of MODELS) {
  for (const q of QUESTIONS) {
    try {
      const r = await call(model, [
        { role: 'system', content: SYSTEM },
        { role: 'user', content: q },
      ]);
      const reply = r.text.replace(/(^|\n)\s*MEMORY:[\s\S]*$/i, '').trim();
      let g = {};
      try { g = await judge(q, reply); } catch (e) { g = { judge_error: String(e?.message || e).slice(0, 80) }; }
      rows.push({ model, q, ms: r.ms, usage: r.usage, ...g, reply });
      console.error(`${model.padEnd(30)} ${String(r.ms).padStart(6)}ms  sarc ${g.sarcasm ?? '?'} cb ${g.callbacks ?? '?'} halluc ${g.hallucinated_claims ?? '?'} grnd ${g.grounded ?? '?'} date ${g.date_ok ?? '?'} | ${q.slice(0, 30)}`);
    } catch (e) {
      rows.push({ model, q, error: String(e?.message || e) });
      console.error(`${model.padEnd(30)} ERROR ${String(e?.message || e).slice(0, 90)}`);
    }
    await new Promise((r) => setTimeout(r, 400));
  }
}

console.log(JSON.stringify({ at: new Date().toISOString(), models: MODELS, system_prompt: SYSTEM, rows }, null, 1));
console.error('\n=== summary (means over answered questions) ===');
const summary = [];
for (const model of MODELS) {
  const hs = rows.filter((r) => r.model === model && !r.error);
  if (!hs.length) { console.error(`${model}: all failed`); continue; }
  const mean = (k) => hs.reduce((a, r) => a + (Number(r[k]) || 0), 0) / hs.length;
  const cnt = (k) => hs.filter((r) => r[k]).length;
  const toks = hs.reduce((a, r) => a + (r.usage?.completion_tokens || 0), 0);
  const tps = toks && hs.reduce((a, r) => a + r.ms, 0) ? (toks / (hs.reduce((a, r) => a + r.ms, 0) / 1000)) : 0;
  const row = {
    model,
    p50_ms: hs.map((r) => r.ms).sort((a, b) => a - b)[Math.floor(hs.length / 2)],
    mean_ms: Math.round(mean('ms')),
    tok_per_s: Math.round(tps),
    sarcasm: mean('sarcasm').toFixed(1),
    callbacks: mean('callbacks').toFixed(1),
    halluc: mean('hallucinated_claims').toFixed(1),
    grounded: `${cnt('grounded')}/${hs.length}`,
    on_topic: `${cnt('on_topic')}/${hs.length}`,
    date_ok: `${cnt('date_ok')}/${hs.length}`,
  };
  summary.push(row);
  console.error(
    `${model.padEnd(30)} p50 ${String(row.p50_ms).padStart(6)}ms  ~${String(row.tok_per_s).padStart(3)}tok/s  sarc ${row.sarcasm}  cb ${row.callbacks}  halluc ${row.halluc}  grounded ${row.grounded}  date ${row.date_ok}`
  );
}
console.error('\nSWIFTCMP_DONE');
