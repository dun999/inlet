# Inlet — frontend

The web interface for **Inlet**, a World Cup 2026 prediction agent with persistent
memory on **Walrus** (Sui mainnet). This is the Astro source for the two Inlet pages,
extracted from the site they live in.

- **Live demo:** https://inlet.firdanrifaldi.com
- **About / writeup:** https://firdanrifaldi.com/work/inlet
- **Agent + memory backend:** the rest of this repo (`memwal-agent/`).

## Pages
- `src/pages/work/inlet.astro` — the About / writeup page.
- `src/pages/work/inlet/tryinlet.astro` — the interactive demo: connect a **Sui wallet**
  (Slush, Suiet, Leap, … via wallet-standard) or just use a name; chat with the agent;
  the 3D memories globe; group standings; the persona read with day-one-vs-now proof;
  and the settled record. It talks to the agent over `/api/inlet/*`.

## Run locally
```sh
npm install
npm run dev   # http://localhost:4321/work/inlet/tryinlet
```
On `localhost` the demo runs a scripted local preview (no backend needed). The deployed
site calls the live agent.

## Deploy
A static build, synced to the web root nginx serves:
```sh
npm run build   # -> dist/
# sync dist/ to the server web root
```
