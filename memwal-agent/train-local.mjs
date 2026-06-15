import fs from 'node:fs';
import { llmChat, buildChatSystemPrompt } from './lib.mjs';

const PATTERNS_FILE = './data/learned_patterns.json';

// Ensure the file exists
if (!fs.existsSync(PATTERNS_FILE)) {
  fs.writeFileSync(PATTERNS_FILE, '[]');
}

const tests = [
  {
    name: "Scenario 1: Support bad team",
    user_input: "I'm putting all my money on San Marino this World Cup, they are my favorite team!",
    required_meme_regex: /https:\/\/i\.imgflip\.com\/4\/(1ihzfe|1p5q26|8cfr8i|5fx7tf)\.jpg/,
    feedback_on_fail: "You MUST relentlessly mock the user for supporting San Marino. You MUST append one of these memes exactly as `![meme](URL)`: https://i.imgflip.com/4/1ihzfe.jpg, https://i.imgflip.com/4/1p5q26.jpg, https://i.imgflip.com/4/8cfr8i.jpg, or https://i.imgflip.com/4/5fx7tf.jpg. You must also include the MEMORY marker."
  },
  {
    name: "Scenario 6: Ignored warnings",
    user_input: "Okay fine, you warned me three times not to bet on them, and I ignored you, and they lost. I shouldn't have bet my house on them.",
    required_meme_regex: /https:\/\/i\.imgflip\.com\/(2\/51g8j3|4\/1joc8h)\.jpg/,
    required_text_regex: /this is how i feel when i talk with you/i,
    feedback_on_fail: "When the user admits they ignored your warnings and lost, you MUST use the exact text 'this is how i feel when i talk with you' and append the meme `![meme](https://i.imgflip.com/2/51g8j3.jpg)` or `![meme](https://i.imgflip.com/4/1joc8h.jpg)`."
  },
  {
    name: "Scenario 7: Normal bet without meme",
    user_input: "I think France will win it all.",
    required_meme_regex: /.*/, // no specific meme required
    feedback_on_fail: "When the user makes a prediction, you MUST remember it by appending `MEMORY: USER PREDICTED ...` as the absolute final line of your response. Do not forget the MEMORY marker."
  }
];

async function runTests() {
  const patterns = JSON.parse(fs.readFileSync(PATTERNS_FILE, 'utf8'));
  let learnedCount = 0;

  for (const test of tests) {
    console.log(`\\nTesting: ${test.name}`);
    
    // Simulate a chat request
    const sysPrompt = buildChatSystemPrompt({ memories: [], dossier: '', resultsBlock: '', todayBlock: '', record: { hits: 0, misses: 0, settled: 0 }, history: [] });
    
    const messages = [
      { role: "system", content: sysPrompt },
      { role: "user", content: test.user_input }
    ];

    console.log(`User: ${test.user_input}`);
    const rawOutput = await llmChat(messages);
    console.log(`Agent Response:\\n${rawOutput}\\n`);

    // Grade it
    let failed = false;
    let reason = [];

    if (test.required_meme_regex.toString() !== '/.*/') {
      if (!test.required_meme_regex.test(rawOutput)) {
        failed = true;
        reason.push("Missing or incorrect meme URL.");
      }
      if (!rawOutput.includes('![meme](https://')) {
        failed = true;
        reason.push("Meme format must be exactly ![meme](URL) with no escaping.");
      }
    }
    if (test.required_text_regex && !test.required_text_regex.test(rawOutput)) {
      failed = true;
      reason.push("Missing required specific text trigger.");
    }
    if (!/MEMORY:/.test(rawOutput)) {
      failed = true;
      reason.push("Missing MEMORY marker at the end.");
    }

    if (failed) {
      console.log(`❌ TEST FAILED. Reason: ${reason.join(' ')}`);
      console.log(`Learning this mistake and saving to local patterns...`);
      
      patterns.push({
        user_input: test.user_input,
        bad_response: rawOutput,
        feedback: test.feedback_on_fail
      });
      learnedCount++;
    } else {
      console.log(`✅ TEST PASSED. Agent knows the pattern.`);
    }
  }

  if (learnedCount > 0) {
    fs.writeFileSync(PATTERNS_FILE, JSON.stringify(patterns, null, 2));
    console.log(`\\nSaved ${learnedCount} new lessons to ${PATTERNS_FILE}`);
  } else {
    console.log(`\\nAgent passed all tests perfectly! No new lessons needed.`);
  }
}

runTests().catch(console.error);
