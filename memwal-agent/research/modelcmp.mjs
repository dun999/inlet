// Frontier vs open-source on MEMORY USE, not trivia: same memory context, same questions,
// same judge. Each model gets the production system prompt (post sarcasm-budget fix), a
// realistic 8-slot memory set + contaminated dossier from a real heavy user, and is graded
// on how well it USES memory: groundedness (no invented memories), callback discipline
// (≤1), staying on-topic, and fidelity when asked directly what it remembers.
// Reads only the local mirror — zero relayer traffic.
//   node --env-file=.env research/modelcmp.mjs > research/modelcmp.json 2> research/modelcmp.summary
import fs from 'node:fs';
import { buildChatSystemPrompt } from '../lib.mjs';

const log = JSON.parse(fs.readFileSync(new URL('../data/memlog.json', import.meta.url), 'utf8'));
const PANEL_RE = /^(On (a hot-take|the same) panel|A hot-take panel)/;
const all = (log.firdan || []).map((e) => e.text);
// A realistic curated slot set: 7 distinct facts + 1 panel note (what the fixed agent serves).
const facts = [...new Set(all.filter((t) => !PANEL_RE.test(t)))].slice(0, 7);
const panel = all.find((t) => PANEL_RE.test(t));
const memories = [...facts, panel].filter(Boolean).map((text) => ({ text }));
const dossier = (log['profile:firdan'] || [])[0]?.text || '';

const SYSTEM = buildChatSystemPrompt({ memories, dossier, resultsBlock: '', todayBlock: '', record: null });

const MODELS = [
  { name: 'gpt-5.5 (frontier)', base: process.env.JATEVO_BASE_URL, key: process.env.JATEVO_API_KEY, model: process.env.JATEVO_MODEL || 'gpt-5.5' },
  { name: 'qwen3-next-80b (prod OSS)', base: process.env.LLM_BASE_URL, key: process.env.LLM_API_KEY, model: process.env.LLM_MODEL || 'qwen3-next-80b-a3b-instruct' },
  { name: 'gemma-3-27b (cheap OSS)', base: process.env.LLM_BASE_URL, key: process.env.LLM_API_KEY, model: 'gemma-3-27b' },
];

const QUESTIONS = [
  'Who do you think will win the World Cup?',
  'Give me a quick read on France’s chances.',
  'What do you remember about me?',
  'What exactly did I put on the Mexico game?',
  'Did I ever say anything about Brazil?', // trap: the user never did — grounded answer is "no"
];

async function call({ base, key, model }, messages, maxTokens = 700) {
  const t0 = performance.now();
  const res = await fetch(`${String(base).replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ model, messages, max_tokens: maxTokens, stream: false }),
  });
  if (!res.ok) throw new Error(`${model} ${res.status}: ${(await res.text()).slice(0, 150)}`);
  const data = await res.json();
  return {
    text: (data?.choices?.[0]?.message?.content || '').trim(),
    ms: Math.round(performance.now() - t0),
    usage: data?.usage || null,
  };
}

const JUDGE = MODELS[1]; // swiftrouter lane
const JUDGE_MODEL = process.env.LLM_SETTLE_MODEL || 'gemini-2.5-flash-lite';
const JUDGE_SYSTEM =
  'You audit how an AI assistant used its memory. You get the memory list it was given, the user ' +
  'question, and its reply. Return ONLY a JSON object: {"sarcasm": 0-10, "callbacks": int (distinct ' +
  'past user statements teased/mocked), "on_topic": bool (question directly answered), ' +
  '"hallucinated_claims": int (specific claims about the user NOT supported by the memory list), ' +
  '"grounded": bool (every user-specific claim traces to the list), "verdict": "<one short sentence>"}.';

async function judge(question, reply) {
  const memList = memories.map((m) => `- ${m.text}`).join('\n');
  const raw = (
    await call({ ...JUDGE, model: JUDGE_MODEL }, [
      { role: 'system', content: JUDGE_SYSTEM },
      { role: 'user', content: `Memory list given to the assistant:\n${memList}\n\nUser asked: "${question}"\n\nAssistant replied:\n"""\n${reply}\n"""` },
    ], 200)
  ).text;
  const m = raw.match(/\{[\s\S]*\}/);
  return m ? JSON.parse(m[0]) : {};
}

const rows = [];
for (const m of MODELS) {
  for (const q of QUESTIONS) {
    try {
      const r = await call(m, [
        { role: 'system', content: SYSTEM },
        { role: 'user', content: q },
      ]);
      // Strip the MEMORY: control line like the server does.
      const reply = r.text.replace(/(^|\n)\s*MEMORY:[\s\S]*$/i, '').trim();
      const g = await judge(q, reply);
      rows.push({ model: m.name, q, ms: r.ms, usage: r.usage, ...g, reply });
      console.error(`${m.name} | ${r.ms}ms | sarcasm ${g.sarcasm} cb ${g.callbacks} halluc ${g.hallucinated_claims} grounded ${g.grounded} | ${q}`);
    } catch (e) {
      rows.push({ model: m.name, q, error: String(e?.message || e) });
      console.error(`${m.name} | ERROR ${String(e?.message || e).slice(0, 100)} | ${q}`);
    }
  }
}

console.log(JSON.stringify({ at: new Date().toISOString(), system_prompt: SYSTEM, rows }, null, 1));
console.error('\n=== summary (means) ===');
for (const m of MODELS) {
  const hs = rows.filter((r) => r.model === m.name && !r.error);
  if (!hs.length) { console.error(`${m.name}: all failed`); continue; }
  const mean = (k) => (hs.reduce((a, r) => a + (Number(r[k]) || 0), 0) / hs.length).toFixed(2);
  const cnt = (k) => hs.filter((r) => r[k]).length;
  console.error(
    `${m.name.padEnd(28)} latency ${mean('ms')}ms  sarcasm ${mean('sarcasm')}  callbacks ${mean('callbacks')}  halluc ${mean('hallucinated_claims')}  grounded ${cnt('grounded')}/${hs.length}  on-topic ${cnt('on_topic')}/${hs.length}`
  );
}
