# Inlet

Inlet is a World Cup 2026 prediction agent with persistent, verifiable long-term memory.
Every prediction a user makes is stored as a permanent blob on Walrus mainnet through
[Walrus Memory](https://memory.walrus.xyz) (MemWal). When real matches finish, an
autonomous settler judges those predictions against the actual scores and writes
HIT/MISS verdicts back into the same memory. The agent's behaviour visibly changes as
its memory of you grows: it recalls your old calls by date, credits your hits, roasts
your misses with the real score, and maintains an evolving analyst profile of you as a
predictor. The agent also plays the game itself: it puts its own pick on the record
before each kickoff and is judged by the same settler as everyone else.

The agent process is stateless. All durable state lives in Walrus Memory, which is what
makes the behaviour change provable: each memory is a real blob with a public id,
inspectable on [Walruscan](https://walruscan.com), under one MemWalAccount object on Sui.

## How a chat turn works

```
user message
   |
   v
recall                two parallel semantic recalls from Walrus Memory:
                      the user's namespace (their predictions, settlements,
                      panel notes) and the shared results namespace
   |
   v
curate                over-fetch 16, dedupe near-duplicates, cap agent-written
                      panel notes at one, keep the best 8 (blobs are permanent,
                      so curation happens at read time, not by deletion)
   |
   v
LLM                   the model gets: curated memories (each dated), the user's
                      dossier, their settled record, real results and today's
                      fixtures as ground truth, then answers the question
   |
   v
reply                 sent to the user immediately
   |
   v
remember              in the background, never blocking the reply:
                      - the turn's clean fact is written to the user's namespace
                        (rememberAndWait returns the Walrus blob id)
                      - the dossier is rebuilt and stored in its own namespace
```

The model emits one hidden control line per turn (`MEMORY: <neutral fact | NONE>`).
Only that neutral sentence is stored, never the joke around it: stored memories are
recalled back into future prompts, so any tone that leaks into them compounds forever.

## Architecture

```
 web UI (single page)      Telegram bot           CLI
        \________________________|_________________/
                          |
                   one shared chatTurn
                          |
              +-----------+-----------+
              |   Node agent (Express) |
              |  server.mjs  lib.mjs   |
              +-----------+-----------+
                          |  remember() / recall()  (MemWal SDK)
                          v
            Walrus Memory relayer -> Walrus mainnet blobs
                          |
                MemWalAccount object on Sui
                (ownership + delegate key)

 background agents, coordinating ONLY through Walrus Memory:
   results watcher   polls real fixtures/scores (football-data.org,
                     TheSportsDB fallback), writes each final into the
                     shared `wc2026-results` namespace
   settler           judges stored predictions against finished matches,
                     writes SETTLED HIT/MISS into each user's namespace
   self pundit       puts the agent's own pick on the record before kickoff,
                     learning from its own settled verdicts
   panel             two pundit personas (Believer, Hater) that read the
                     user's memory and write their takes back into it
   dossier builder   rewrites the per-user analyst profile after each turn

   hot tier (optional) local Postgres/pgvector index used only as a latency
                       fallback and a freshness patch; Walrus recall is primary

   learning loop       runs via `train-local.mjs` to test agent responses locally,
                       logging mistakes to `data/learned_patterns.json` and automatically
                       correcting future behaviour without hitting external fine-tuning APIs.
```

No component calls another directly. The watcher, settler, panel, self pundit and chat
agent meet only in Walrus Memory: one writes, another recalls. Killing the process and
restarting it loses nothing.

## Verify it on-chain

All memory lives under one mainnet MemWalAccount, signed by one delegate key. Both are public —
anyone can confirm a stored memory really exists on Walrus without trusting this server.

| What | Value | Inspect |
| ---- | ----- | ------- |
| MemWalAccount object | `0x057359bbb9bc3b6eed2b1c04d51bcbee421b9c802e90543b0ca65844c006d7cb` | [Suiscan](https://suiscan.xyz/mainnet/object/0x057359bbb9bc3b6eed2b1c04d51bcbee421b9c802e90543b0ca65844c006d7cb) |
| Delegate public key (Sui address) | `0x9ba805f777859038a0253118710d928a46e5d8ae3e954eb27d3c9b11845a4004` | [Suiscan](https://suiscan.xyz/mainnet/account/0x9ba805f777859038a0253118710d928a46e5d8ae3e954eb27d3c9b11845a4004) |
| Delegate public key (Ed25519, base64) | `uWr12tg9Js7Qu6XHLAel0FITv8nmavKQajCH4dE+Eho=` | — |

The delegate is authorized by the account to read and write its memories; the matching private
key (`MEMWAL_PRIVATE_KEY`) is a runtime secret and is never committed. Each memory returned by the
API carries a `blob_id` you can open on [Walruscan](https://walruscan.com) to see the permanent blob.

## Memory layout

One mainnet MemWalAccount, many namespaces:

| Namespace        | Contents                                                       |
| ---------------- | -------------------------------------------------------------- |
| `<handle>`       | a user's predictions, opinions, SETTLED verdicts, panel notes  |
| `<handle>-profile` | versioned dossier: the agent's evolving model of that user   |
| `wc2026-results` | shared ground truth: every real final score, one line per match |
| `inlet`          | the agent's own picks and their settled verdicts (reserved)    |

Writes go through `rememberAndWait(text, namespace)` and return a `blob_id`; reads go
through `recall({ query, namespace, limit, maxDistance })`, which is semantic search,
not key lookup. The UI links every memory to its live blob on Walruscan and the account
object on Suiscan, so anyone can verify a memory exists on mainnet without trusting the
server. A local JSON mirror powers the chronological display panel and survives
restarts; Walrus is the source of truth, and a write-behind sweep retries any write
that failed during a relayer outage until it lands.

## What memory changes, concretely

- First visit: warm, plain answers. The agent knows nothing and says so.
- Later visits open with "while you were away": settlements and panel takes that
  landed between sessions, computed from memory alone.
- Replies cite memories by date ("back on June 12 you told me...").
- The dossier page shows the model of you now next to the first version ever stored.
- A leaderboard ranks every user (and the agent itself) by settled record. Nothing is
  self-reported; the settler only counts predictions stored before kickoff.

## Endpoints

- `GET  /health`
- `POST /api/chat` `{ handle, message, history? }` recall, answer, remember
- `POST /api/memories` `{ handle }` chronological memories with blob ids
- `POST /api/recall` `{ handle, query }` raw live semantic recall from Walrus
- `POST /api/profile` `{ handle }` current and first dossier versions
- `POST /api/panel` `{ handle, agent }` one pundit take, written back to memory
- `POST /api/digest` `{ handle }` what happened since the user's last visit
- `GET  /api/agents` win-rate board for the four named model-agents (no W/L)
- `POST /api/agent-picks` `{ slug }` one model's pick history with blob ids (read-only)
- `GET  /api/leaderboard`, `GET /api/today`
- `POST /api/admin/*` manual result entry and forced polls, guarded by `ADMIN_TOKEN`

## CLI

The same memory, without the web app. Reads and writes the same MemWalAccount:

```
node --env-file=.env cli.mjs <name> list              # stored memories, newest first
node --env-file=.env cli.mjs <name> recall "<query>"  # live semantic recall from Walrus
node --env-file=.env cli.mjs <name> panel             # run the pundit panel in the terminal
node --env-file=.env cli.mjs <name> dossier           # current and first profile versions
node --env-file=.env cli.mjs <name> digest            # what happened since last visit
```

## Setup

1. Create a MemWalAccount and delegate key at <https://memory.walrus.xyz> (mainnet).
2. `cp .env.example .env`, fill `MEMWAL_ACCOUNT_ID`, `MEMWAL_PRIVATE_KEY`,
   `MEMWAL_SERVER_URL`, the `LLM_*` values, and optionally `FOOTBALL_DATA_TOKEN`,
   `ADMIN_TOKEN`, `TELEGRAM_BOT_TOKEN`, and the `MEMORY_TIER` block.
3. `npm install`, then `npm start` (Node 20+) and open <http://localhost:8787>.

The results watcher, settler and self pundit start on their own; no cron setup needed.

## Research

Every memory claim above was measured against the live mainnet memory. Runners and raw
data are in `research/`:

- **Memory ablation** (`research-run.mjs`, `research/ablation.jsonl`): the same scripted
  session-2 conversations with durable memory on vs off. With memory on, recall hit on
  100% of turns and every reply made a cross-session callback; with memory off, 0% and
  the agent asked the user to repeat themselves.
- **Recall at scale** (`research/recall-at-scale.mjs`, `scale.jsonl`): a needle's
  distance to its query never moves as the store grows from 5 to 50, but vague queries
  start losing rank to neighbours around 30+, and the pool under a fixed distance cut
  quadruples. This is why recall is curated at read time.
- **Long horizon** (`research/longhorizon.mjs`, `lh-checkpoints.json` on the deployment):
  200 memories written to mainnet with six day-one facts planted early. Five of six were
  still recalled at 200 deep, four still at rank 1, and the chat reply built on the
  day-one fact at every checkpoint.
- **Sarcasm scaling** (`research/seed-sarc.mjs`, `battery-sarc.mjs`): more memories made
  the agent measurably more sarcastic (its own jokes were being stored as facts and
  recalled back). Fixed with neutral extraction, a one-callback budget, and read-time
  curation; scores went flat across 1/9/27 memories.
- **Hot tier benchmark** (`research/bench-tier.mjs`): the local pgvector tier answers in
  8 ms vs 1.7 s through the relayer, but agrees with Walrus recall on under a fifth of
  top results, which is why it stays a fallback and Walrus recall stays primary.
- **Model comparisons** (`research/modelcmp.mjs`, `swiftcmp.mjs`, `dossiercmp.mjs`):
  which chat and dossier models stay grounded in the recalled memories without inventing
  history; the dated results sit next to each runner.

## Notes that matter in practice

- Walrus blobs cannot be deleted. Anything stored is permanent, which is why extraction
  is forced neutral, recall is curated at read time, and test data is filtered by
  namespace rather than removed.
- The relayer rate-limits aggressively (per-key and per-account budgets, and recall,
  writes and job polling all count). Background writes are sequential, retried with
  backoff, and never on the reply path.
- Newly written memories take roughly 20 seconds to become recallable through the
  relayer index; a small freshness patch from the mirror covers that window so
  "tell it, then immediately ask" works.
