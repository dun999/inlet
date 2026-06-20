# Inlet — web UI

The Astro web interface the agent presents: the interactive demo
(`/work/inlet/tryinlet` — connect a Sui wallet or a name, chat, the 3D memories
globe, standings, the persona read) and the writeup (`/work/inlet`). Root `/`
redirects to the demo.

It talks to the agent over `/api/inlet/*`.

## Run
```sh
npm install
npm run dev      # http://localhost:4321  → redirects to the demo
```
On `localhost` the demo runs a scripted preview (no backend needed). To exercise
the real agent, run the agent (`../server.mjs`, port 18080) and proxy `/api/inlet/*`
to it, or build and let the agent serve the static output:
```sh
npm run build    # -> dist/  (copy into ../public, which server.mjs serves)
```
