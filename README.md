# Inlet

Inlet is a World Cup 2026 prediction agent whose long-term memory lives on Walrus
mainnet through [Walrus Memory](https://memory.walrus.xyz). Users tell it predictions,
it stores each one as a permanent blob, an autonomous settler judges them against real
match results, and the agent's behaviour changes as its memory of each user grows. It
also puts its own pick on the record before each kickoff and is judged the same way.

Live at [firdanrifaldi.com/work/inlet](https://firdanrifaldi.com/work/inlet).

## Repository layout

- [`memwal-agent/`](memwal-agent/README.md) is the agent itself: the Node service,
  Telegram surface, CLI, background settler and self pundit, plus the research
  runners and their raw data. Start with its README; it covers the architecture, the
  memory layout, and setup.
- [`memwal-agent/web/`](memwal-agent/web/README.md) is the web interface (Astro): the
  interactive demo and the writeup. The agent serves static files from
  `memwal-agent/public/`, so building the web UI there is all the deploy needs.
- The Rust code at the repo root is the optional hot memory tier described below.

## Run the product

```sh
# 1) the agent (API on :18080)
cd memwal-agent && npm install && cp .env.example .env   # fill in MemWal + LLM keys
node server.mjs

# 2) the web interface
cd memwal-agent/web && npm install && npm run dev         # http://localhost:4321
```
On `localhost` the web UI runs a scripted preview, so you can see it without any keys.
The optional Rust hot tier is described below.
- Research write-ups are published at
  [firdanrifaldi.com/research/memory-at-scale](https://firdanrifaldi.com/research/memory-at-scale);
  the runners and raw data behind them are in `memwal-agent/research/`.

## Rust memory backend (hot tier)

A Rust backend (axum, Postgres, pgvector) that indexes memories locally. In the live
deployment it runs next to the Node agent as a read fallback: Walrus Memory is the
primary recall on every turn, and the tier answers only when the relayer is slower
than the chat deadline, or for memories written seconds ago that the relayer has not
indexed yet. Measured against Walrus recall it is around 200 times faster (8 ms vs
1.7 s p50) but much worse at picking the right memory, which is why it never became
primary. It holds nothing that is not already on Walrus.

### Setup

1. Create a Postgres database and enable `pgvector`.
2. Set `DATABASE_URL` from `.env.example`.
3. Run migrations with `sqlx migrate run`.
4. Start the server with `cargo run`.

When `API_AUTH_TOKEN` is set, every endpoint except `GET /health` requires
`Authorization: Bearer <token>`; unset means unauthenticated, for local dev only.

### HTTP API

- `GET /health` (no auth)
- `POST /users` `{ "external_ref": "<handle>" }` create or resolve a persistent user
- `POST /memories` write a memory
- `POST /memories/list` `{ "user_id", "limit?" }` a user's active memories, newest first
- `POST /memories/verify` `{ "memory_id" }` re-fetch the blob and check its integrity proof
- `POST /memories/restore` `{ "memory_id" }` rebuild the embedding index from the durable blob
- `POST /recall`, `POST /context/build`, `POST /predictions`, `POST /matches/settle`

### Invariants

- Predictions are append-only through revisions; the canonical one is the latest valid
  version before kickoff.
- Every memory has provenance. Private memories are excluded from public recall.
- Calibration is created only from settled official results.
- A failed durable write must never produce a successful receipt.
