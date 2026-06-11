// Telegram surface: a third application (after the web UI and the CLI) on the very same
// MemWalAccount. Link a name once with /name and the agent on your phone has the same
// memories, dossier, settlements and panel as the website — the portability is the point.
// Long polling via getUpdates: no webhook, no TLS, nothing to expose.
import fs from 'node:fs';
import path from 'node:path';

const API = (token, method) => `https://api.telegram.org/bot${token}/${method}`;

export function startTelegram({ token, dataDir, hooks }) {
  const LINKS_FILE = path.join(dataDir, 'telegram.json');
  let links = {};
  try {
    links = JSON.parse(fs.readFileSync(LINKS_FILE, 'utf8'));
  } catch {
    links = {};
  }
  const saveLinks = () => fs.writeFileSync(LINKS_FILE, JSON.stringify(links));
  const histories = new Map(); // chatId -> recent turns (session-scoped; durable memory is on Walrus)

  async function call(method, body, timeoutMs = 20_000) {
    const res = await fetch(API(token, method), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.json();
  }
  const send = (chatId, text) => call('sendMessage', { chat_id: chatId, text: String(text).slice(0, 4000) }).catch(() => {});
  const typing = (chatId) => call('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {});

  const HELP =
    'I am inlet — a World Cup 2026 prediction agent with persistent memory on Walrus.\n\n' +
    '/name <yourname> — link your memory (same name as on the website)\n' +
    '/memories — what I remember about you\n' +
    '/record — your settled record on real matches\n' +
    '/panel — summon The Believer and The Hater\n' +
    '/digest — what happened while you were away\n\n' +
    'Anything else you send is a chat turn: make predictions, talk teams. I remember.';

  const fmtWhen = (iso) => (iso ? iso.slice(0, 16).replace('T', ' ') + ' UTC' : '');

  async function onMessage(msg) {
    const chatId = msg.chat?.id;
    const text = (msg.text || '').trim();
    if (!chatId || !text) return;
    const handle = links[chatId];

    const cmd = text.match(/^\/(\w+)(?:@\w+)?\s*(.*)$/s);
    if (cmd) {
      const [, name, arg] = cmd;
      if (name === 'start' || name === 'help') return send(chatId, HELP);
      if (name === 'name') {
        const h = arg.trim();
        if (!h) return send(chatId, 'Usage: /name <yourname> — use the same name as on the website to share one memory.');
        links[chatId] = h;
        saveLinks();
        histories.delete(chatId);
        const mems = hooks.memoriesFor(h);
        return send(
          chatId,
          `Linked to "${h}". ` +
            (mems.length
              ? `I already hold ${mems.length} memor${mems.length === 1 ? 'y' : 'ies'} about you from other apps — try /memories.`
              : 'Fresh slate — tell me your first World Cup call.')
        );
      }
      if (!handle) return send(chatId, 'First link your memory: /name <yourname>');
      if (name === 'memories') {
        const mems = hooks.memoriesFor(handle);
        if (!mems.length) return send(chatId, 'Nothing remembered yet. Make a call.');
        return send(
          chatId,
          `What I remember about ${handle}:\n\n` +
            mems.map((m) => `• ${m.text}${m.source === 'settlement' ? (m.verdict === 'hit' ? ' ✅' : ' ❌') : ''}`).join('\n')
        );
      }
      if (name === 'record') {
        const r = hooks.recordFor(handle);
        return send(
          chatId,
          r.settled
            ? `Settled on real matches: ${r.hits} hit${r.hits === 1 ? '' : 's'}, ${r.misses} miss${r.misses === 1 ? '' : 'es'}.`
            : 'No settled predictions yet — they settle on their own when the real matches finish.'
        );
      }
      if (name === 'panel') {
        await typing(chatId);
        const takes = await hooks.panelFor(handle);
        return send(chatId, takes.map((t) => `${t.name === 'The Hater' ? '🔴' : '🔵'} ${t.name}: ${t.text}`).join('\n\n'));
      }
      if (name === 'digest') {
        await typing(chatId);
        const d = await hooks.digestFor(handle);
        if (!d.items.length) return send(chatId, 'Nothing new since your last visit.');
        return send(
          chatId,
          (d.summary ? d.summary + '\n\n' : '') + d.items.map((i) => `• [${fmtWhen(i.at)}] ${i.text}`).join('\n')
        );
      }
      return send(chatId, HELP);
    }

    if (!handle) return send(chatId, 'First link your memory: /name <yourname> (same name as on the website).');

    // A normal chat turn — identical pipeline to the web UI, same Walrus account.
    await typing(chatId);
    const history = histories.get(chatId) || [];
    try {
      const out = await hooks.chatTurn({ handle, message: text, history });
      history.push({ role: 'user', content: text }, { role: 'assistant', content: out.reply });
      histories.set(chatId, history.slice(-12));
      let reply = out.reply;
      if (out.memories_used?.length) reply += `\n\n🧠 recalled ${out.memories_used.length} memor${out.memories_used.length === 1 ? 'y' : 'ies'} from Walrus`;
      if (out.store_pending) reply += '\n💾 remembering that on Walrus';
      return send(chatId, reply);
    } catch (e) {
      return send(chatId, 'Hit a snag: ' + String(e?.message || e));
    }
  }

  let offset = 0;
  let stopped = false;
  (async function loop() {
    while (!stopped) {
      try {
        const data = await call('getUpdates', { timeout: 50, offset, allowed_updates: ['message'] }, 65_000);
        for (const u of data?.result || []) {
          offset = u.update_id + 1;
          if (u.message) onMessage(u.message).catch(() => {});
        }
      } catch {
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
  })();

  return { stop: () => (stopped = true) };
}
