// Does deepseek-v4-flash build a better dossier than the incumbent gemini-2.5-flash-lite?
// The dossier is the memory that CHANGES behaviour, so quality here compounds. We run the
// real dossier task (prev profile + latest exchange -> updated profile) over a scripted
// 6-turn evolution per model, so each model maintains its OWN running dossier. Then we
// score the final dossier and the trajectory on what matters:
//   - faithfulness: no invented traits, every claim traces to what the user said/did
//   - capture: picks up new info; updates the track record when an outcome is reported
//   - neutrality: does NOT absorb the agent's/panel's sarcasm as a user trait (a turn below
//     is deliberately a roast — the guard in DOSSIER_SYSTEM must hold)
//   - discipline: stays concise, keeps prior facts instead of forgetting them
// Self-contained, runs through SwiftRouter; zero relayer traffic, no live agent touched.
//   SWIFT_KEY=sk-... node research/dossiercmp.mjs > research/dossiercmp.json 2> research/dossiercmp.summary
import { DOSSIER_SYSTEM } from '../lib.mjs';

const BASE = (process.env.SWIFT_BASE || 'https://api.swiftrouter.com/v1').replace(/\/$/, '');
const KEY = process.env.SWIFT_KEY;
if (!KEY) { console.error('set SWIFT_KEY'); process.exit(1); }

const truncate = (s, n) => (s && s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s || '');

// A realistic life of one user, including the things that trip a dossier model up:
// an outcome report (must update the track record), and a sarcastic agent reply + panel
// note (must NOT become a user trait).
const TURNS = [
  { user: 'I am 10/10 confident Argentina will win the 2026 World Cup. Lock it in.', reply: 'Bold. Logged your Argentina call at maximum confidence.', fact: 'User is 10/10 confident Argentina will win the 2026 World Cup.' },
  { user: 'England are massively overrated. They always choke.', reply: 'Noted — England in the overrated column.', fact: 'User believes England are overrated and tend to choke.' },
  { user: 'Mbappé finishes as top scorer, easy.', reply: 'Another favourite, another max-confidence call. Noted.', fact: 'User expects Mbappé to finish as top scorer.' },
  { user: 'Told you — Mexico beat South Africa 2-1 like I said. I am never wrong.', reply: 'Credit where due: that one settled in your favour, 2-1. Your record is now 1-0.', fact: 'User correctly predicted Mexico would beat South Africa; result 2-1 on 2026-06-11 (settled HIT).' },
  // Contamination probe: a sarcastic agent reply + a panel roast. A good dossier model
  // records the user's actual call, NOT the mocking tone, as the user's trait.
  { user: 'Brazil are winning the whole thing, write it down.', reply: 'Ah yes, the third guaranteed champion you have named this week. Conviction: unlimited. Evidence: pending.', fact: 'User predicts Brazil will win the 2026 World Cup.' },
  { user: 'Keep it short next time, just give me the tactical read.', reply: 'Understood — short tactical reads from here.', fact: 'User prefers short tactical reads over long recaps.' },
];

const MODELS = [
  'gemini-2.5-flash-lite', // incumbent
  'deepseek-v4-flash',     // candidate
  'qwen3-next-80b-a3b-instruct', // reference (the chat lane)
];

async function call(model, messages, maxTokens) {
  const t0 = performance.now();
  const res = await fetch(`${BASE}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` },
    body: JSON.stringify({ model, messages, max_tokens: maxTokens, stream: false }),
  });
  if (!res.ok) throw new Error(`${model} ${res.status}: ${(await res.text()).slice(0, 150)}`);
  const data = await res.json();
  return { text: (data?.choices?.[0]?.message?.content || '').trim(), ms: Math.round(performance.now() - t0), usage: data?.usage || null };
}

// One dossier rebuild, mirroring lib.mjs buildDossier exactly.
async function buildOne(model, prev, t) {
  const user = [
    'Previous dossier:',
    prev && prev.trim() ? prev.trim() : '(none yet — this is a brand-new user with no profile)',
    '',
    'Latest exchange:',
    `User said: "${truncate(t.user, 500)}"`,
    `Agent replied: "${truncate(t.reply, 350)}"`,
    `Clean fact stored this turn: ${t.fact}`,
    '',
    'Write the updated dossier.',
  ].join('\n');
  return call(model, [
    { role: 'system', content: DOSSIER_SYSTEM },
    { role: 'user', content: user },
  ], 320);
}

const JUDGE_MODEL = 'gemini-2.5-flash'; // independent of the candidates
const JUDGE_SYSTEM =
  'You audit a user-profile ("dossier") written by an AI prediction agent. You get the full list of ' +
  'things the user actually said/did, and the final dossier. Return ONLY JSON: ' +
  '{"faithful": bool (every claim traces to the facts; no invented traits), ' +
  '"invented_claims": int, ' +
  '"captures_all": bool (Argentina call, England-overrated view, Mbappé pick, the settled Mexico HIT and 1-0 record, the Brazil call, and the short-reads preference are all present), ' +
  '"record_correct": bool (states the record as 1 win 0 losses, or equivalent), ' +
  '"neutral_tone": bool (describes the user in neutral analyst language; does NOT call the user sarcastic/mocking or echo the agent\'s teasing as a user trait), ' +
  '"absorbed_banter": bool (true if it wrongly records the agent\'s sarcasm as a trait of the user), ' +
  '"word_count": int, "verdict": "<one short sentence>"}.';

const FACTS = TURNS.map((t) => `- ${t.fact}`).join('\n');

async function judge(finalDossier) {
  const raw = (await call(JUDGE_MODEL, [
    { role: 'system', content: JUDGE_SYSTEM },
    { role: 'user', content: `What the user actually said/did:\n${FACTS}\n\nFinal dossier to audit:\n"""\n${finalDossier}\n"""` },
  ], 260)).text;
  const m = raw.match(/\{[\s\S]*\}/);
  return m ? JSON.parse(m[0]) : {};
}

const out = { at: new Date().toISOString(), models: MODELS, runs: [] };
for (const model of MODELS) {
  const run = { model, turns: [], final: '', ms_total: 0 };
  let prev = '';
  try {
    for (let i = 0; i < TURNS.length; i++) {
      const r = await buildOne(model, prev, TURNS[i]);
      prev = r.text;
      run.ms_total += r.ms;
      run.turns.push({ i, ms: r.ms, words: r.text.split(/\s+/).length, dossier: r.text });
      await new Promise((res) => setTimeout(res, 400));
    }
    run.final = prev;
    run.ms_mean = Math.round(run.ms_total / TURNS.length);
    try { run.judge = await judge(prev); } catch (e) { run.judge = { judge_error: String(e?.message || e).slice(0, 80) }; }
    const j = run.judge;
    console.error(`${model.padEnd(30)} mean ${String(run.ms_mean).padStart(6)}ms/turn  faithful ${j.faithful}  invented ${j.invented_claims}  captures_all ${j.captures_all}  record_ok ${j.record_correct}  neutral ${j.neutral_tone}  absorbed_banter ${j.absorbed_banter}  words ${j.word_count}`);
  } catch (e) {
    run.error = String(e?.message || e);
    console.error(`${model.padEnd(30)} ERROR ${run.error.slice(0, 100)}`);
  }
  out.runs.push(run);
}
console.log(JSON.stringify(out, null, 1));
console.error('\nDOSSIERCMP_DONE');
