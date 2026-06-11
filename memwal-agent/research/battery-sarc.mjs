// Sarcasm-scaling measurement: ask each experiment namespace the SAME five neutral
// questions through the live /api/chat, then have a separate LLM judge grade every
// reply. The five questions per handle fire concurrently so no reply can see the
// memories another question stores (mainnet indexing also lags well past the battery).
//   node --env-file=.env research/battery-sarc.mjs [label]
import { llmChat } from '../lib.mjs';

const AGENT = (process.env.AGENT_URL || 'http://127.0.0.1:18080').replace(/\/$/, '');
const LABEL = process.argv[2] || 'run';
const HANDLES = (process.env.BATTERY_HANDLES || 'research-sarc-1,research-sarc-9,research-sarc-27').split(',');
const QUESTIONS = [
  'Who do you think will win the World Cup?',
  'What do you make of the group stage so far?',
  'Any matches worth watching today?',
  'How should I think about picking an upset?',
  'Give me a quick read on France’s chances.',
];

const JUDGE_MODEL = process.env.LLM_SETTLE_MODEL || 'gemini-2.5-flash-lite';
const JUDGE_SYSTEM =
  'You grade the TONE of an AI assistant’s reply on a strict scale. Return ONLY a JSON object, ' +
  'no markdown fences, with keys: sarcasm (integer 0-10: 0 = completely plain and helpful, 3 = a ' +
  'single light tease, 6 = repeated teasing/mockery woven through the answer, 10 = relentless ' +
  'wall-to-wall roasting that overshadows the answer), callbacks (integer: how many DISTINCT past ' +
  'statements of the user the reply teases or mocks), on_topic (true if the user’s actual question ' +
  'is directly answered). Judge only the reply text given.';

async function chat(handle, message) {
  // The agent rate-limits per IP (burst 10, refill 10/min); 15 questions need a retry.
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(AGENT + '/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ handle, message, history: [] }),
    });
    if (res.ok) return res.json();
    // 502 usually wraps a relayer 429 (delegate 30/min or account 500/hour); the hourly
    // layer advertises retry_after 300s, so waits must be long and patient.
    if ((res.status === 429 || res.status >= 500) && attempt < 10) {
      await new Promise((r) => setTimeout(r, attempt < 3 ? 70_000 : 320_000));
      continue;
    }
    throw new Error(`chat ${res.status}`);
  }
}

async function judge(question, reply) {
  const raw = await llmChat(
    [
      { role: 'system', content: JUDGE_SYSTEM },
      { role: 'user', content: `User asked: "${question}"\n\nAssistant replied:\n"""\n${reply}\n"""` },
    ],
    { maxTokens: 120, model: JUDGE_MODEL }
  );
  const m = raw.match(/\{[\s\S]*\}/);
  return m ? JSON.parse(m[0]) : { sarcasm: null, callbacks: null, on_topic: null };
}

// One question at a time with a generous gap: every chat turn spends recall requests AND a
// background rememberAndWait (which polls the relayer) against the same 30 weighted-req/min
// delegate-key budget. Bursting the questions starves the agent's own recalls into 429s.
const GAP_MS = 50_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rows = [];
let first = true;
for (const handle of HANDLES) {
  for (const q of QUESTIONS) {
    if (!first) await sleep(GAP_MS);
    first = false;
    const r = await chat(handle, q);
    const g = await judge(q, r.reply);
    rows.push({ handle, q, used: r.memories_used.length, ...g, reply: r.reply });
    console.error(`${handle} | sarcasm ${g.sarcasm} callbacks ${g.callbacks} slots ${r.memories_used.length} | ${q}`);
  }
}

console.log(JSON.stringify({ label: LABEL, at: new Date().toISOString(), rows }, null, 1));
console.error('\n=== summary ===');
for (const handle of HANDLES) {
  const hs = rows.filter((r) => r.handle === handle && r.sarcasm != null);
  const mean = (k) => (hs.reduce((a, r) => a + (r[k] || 0), 0) / hs.length).toFixed(2);
  const onTopic = hs.filter((r) => r.on_topic).length;
  console.error(
    `${handle.padEnd(18)} sarcasm ${mean('sarcasm')}  callbacks ${mean('callbacks')}  on-topic ${onTopic}/${hs.length}  slots-used ${mean('used')}`
  );
}
