(function () {
  const API = '/api/inlet';
  // Local preview only: when there is no backend (localhost), play a scripted demo so the
  // bubble layout and the memory callback are visible. The live site always uses the real agent.
  const DEMO = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
  let demoMem = [];
  let demoProfile = [];
  let demoShare = false;

  // ~50 varied example memories so the local-preview Memories Map looks like a real
  // constellation. Reused team/player names create the shared-word links between nodes.
  const DEMO_DAY = 864e5, DEMO_NOW = Date.now();
  const dseed = (d) => new Date(DEMO_NOW - d * DEMO_DAY).toISOString();
  const DEMO_SEED = [
    { text: 'France will win the 2026 World Cup final.', d: 9 },
    { text: 'France have the strongest midfield in the tournament.', d: 9 },
    { text: 'Kylian Mbappé will finish as the World Cup top scorer.', d: 9 },
    { text: 'Mbappé carries France whenever a match really matters.', d: 8 },
    { text: 'Brazil will reach the World Cup final once again.', d: 8 },
    { text: 'Brazil’s defense looks shaky against quick wingers.', d: 8 },
    { text: 'Vinicius Junior is Brazil’s most dangerous player.', d: 7 },
    { text: 'Argentina can defend their World Cup title.', d: 7 },
    { text: 'Lionel Messi has one more magic World Cup run in him.', d: 7 },
    { text: 'Argentina’s midfield controls every game they play.', d: 6 },
    { text: 'England are overrated at this World Cup.', d: 6 },
    { text: 'Jude Bellingham is England’s best player by a distance.', d: 6 },
    { text: 'Harry Kane will finally win silverware with England.', d: 6 },
    { text: 'Spain play the cleanest football of the group stage.', d: 5 },
    { text: 'Spain’s young midfield will run the whole tournament.', d: 5 },
    { text: 'Germany are back to their ruthless tournament best.', d: 5 },
    { text: 'Germany will struggle against fast counter-attacks.', d: 5 },
    { text: 'Portugal depend far too much on Cristiano Ronaldo.', d: 4 },
    { text: 'Portugal’s golden generation can finally deliver.', d: 4 },
    { text: 'Netherlands are my dark horses for the World Cup.', d: 4 },
    { text: 'Erling Haaland is unstoppable but Norway are too thin.', d: 4 },
    { text: 'Belgium’s golden generation is past its peak now.', d: 4 },
    { text: 'Croatia will grind out another deep World Cup run.', d: 3 },
    { text: 'Morocco can repeat their semi-final heroics.', d: 3 },
    { text: 'All three host nations reach the knockout rounds.', d: 3 },
    { text: 'Mexico always flatter to deceive at the World Cup.', d: 3 },
    { text: 'The United States will surprise people on home soil.', d: 3 },
    { text: 'Canada are the weakest of the three host nations.', d: 2 },
    { text: 'Japan will beat at least one European giant.', d: 2 },
    { text: 'An African team reaches the semi-finals this year.', d: 2 },
    { text: 'Uruguay are the most underrated team in the draw.', d: 2 },
    { text: 'Colombia’s attack can trouble any defense.', d: 2 },
    { text: 'Switzerland will frustrate a bigger nation again.', d: 2 },
    { text: 'Senegal are Africa’s best hope this tournament.', d: 1 },
    { text: 'A first-time finalist will emerge from the knockouts.', d: 1 },
    { text: 'Penalties will decide at least one semi-final.', d: 1 },
    { text: 'SETTLED HIT: “Mexico will win the opener” — Mexico beat South Africa 2-0.', s: 'settlement', v: 'hit', d: 8 },
    { text: 'SETTLED HIT: “France beat Senegal comfortably” — France won 3-1.', s: 'settlement', v: 'hit', d: 7 },
    { text: 'SETTLED HIT: “Germany hammer their group” — Germany 7-1 Curaçao.', s: 'settlement', v: 'hit', d: 7 },
    { text: 'SETTLED MISS: “Brazil keep a clean sheet” — Brazil drew Morocco 1-1.', s: 'settlement', v: 'miss', d: 6 },
    { text: 'SETTLED HIT: “United States win big at home” — USA 4-1 Paraguay.', s: 'settlement', v: 'hit', d: 6 },
    { text: 'SETTLED MISS: “Spain blow away Cape Verde” — Spain drew 0-0.', s: 'settlement', v: 'miss', d: 5 },
    { text: 'SETTLED HIT: “Argentina win their opener” — Argentina 3-0 Algeria.', s: 'settlement', v: 'hit', d: 5 },
    { text: 'SETTLED MISS: “Belgium win their opener” — Belgium drew Egypt 1-1.', s: 'settlement', v: 'miss', d: 4 },
    { text: 'SETTLED HIT: “Norway upset Iraq” — Norway won 4-1.', s: 'settlement', v: 'hit', d: 4 },
    { text: 'SETTLED MISS: “England keep it tight” — England 4-2 Croatia, leaked two.', s: 'settlement', v: 'miss', d: 3 },
    { text: 'PANEL: The Hater called my France pick “recency bias with a beret”.', s: 'panel', d: 6 },
    { text: 'PANEL: The Believer says my Argentina faith will be rewarded again.', s: 'panel', d: 5 },
    { text: 'PANEL: The Hater roasted my England optimism as “eternal hope”.', s: 'panel', d: 3 },
    { text: 'PANEL: The Believer backed my Brazil-to-the-final call wholeheartedly.', s: 'panel', d: 2 },
  ];

  const S = { handle: localStorage.getItem('inlet_handle') || '', history: [], groups: null, today: [] };
  const $ = (id) => document.getElementById(id);
  const esc = (s) => { const d = document.createElement('div'); d.textContent = s == null ? '' : String(s); return d.innerHTML; };
  const short = (s) => !s ? '' : (s.length > 12 ? s.slice(0, 10) + '…' : s);
  // Mirror of the server's namespace normalisation, for "is this standings row me?"
  const jsNs = (h) => String(h || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 64) || 'guest';

  // A memory's blob id, linked to the live blob on Walrus mainnet (Walruscan).
  const WALRUSCAN = 'https://walruscan.com/mainnet/blob/';
  function blobChip(blob_id) {
    if (!blob_id) return '';
    const label = esc(short(blob_id));
    if (blob_id.indexOf('demo') === 0) return '<span class="inlet__blob">' + label + '</span>';
    return '<a class="inlet__blob" href="' + WALRUSCAN + encodeURIComponent(blob_id) + '" target="_blank" rel="noopener" title="View this memory blob on Walrus mainnet">' + label + ' ↗</a>';
  }

  function demoDossierFrom(mem) {
    if (!mem.length) return '';
    const n = mem.length;
    return 'Bold, high-confidence predictor. Latest call: "' + mem[0] + '". '
      + (n === 1 ? 'First call on record, nothing settled yet.' : 'Has made ' + n + ' calls, all stated with strong conviction and little hedging.')
      + ' Track record: not settled yet. Watch for overconfidence on favourites. (Local preview profile.)';
  }

  function demoApi(path, body) {
    if (path === '/chat') {
      const msg = (body && body.message) || '';
      const prior = demoMem[0] || null;
      const reply = prior
        ? 'Noted. Though earlier you told me "' + prior + '", so forgive me if I hold the confetti this time.'
        : 'Noted, I have logged that. (Local preview, the live agent gives real predictions.)';
      const stored = { text: msg, blob_id: 'demoBLOB' + Math.random().toString(16).slice(2, 8), at: new Date().toISOString() };
      demoMem.unshift(msg);
      demoProfile.unshift({ text: demoDossierFrom(demoMem), blob_id: 'demoPROF' + Math.random().toString(16).slice(2, 8), at: new Date().toISOString() });
      return { reply, memories_used: prior ? [{ text: prior, blob_id: 'demoBLOB0', distance: 0.3 }] : [], stored, store_pending: false };
    }
    if (path === '/panel') {
      const prior = demoMem[0] || null;
      const used = prior ? [{ text: prior, blob_id: 'demoBLOB0', distance: 0.3 }] : [];
      if (body && body.agent === 'hater') {
        return { take: { name: 'The Hater', text: prior ? '"' + prior + '"? And the Believer actually bought that? Bold. Wrong, probably, but bold. Screenshotting this.' : 'Nothing on the record, and the Believer is hyping thin air. Commit to something.' }, memories_used: used };
      }
      return { take: { name: 'The Believer', text: prior ? 'Love the conviction on "' + prior + '". Champion energy. Back it even harder.' : 'No picks on the board yet? Cowardice. Give me a bold call and I will ride with it.' }, memories_used: used };
    }
    if (path === '/profile') {
      return { namespace: 'demo', latest: demoProfile[0] || null, first: demoProfile.length > 1 ? demoProfile[demoProfile.length - 1] : null, count: demoProfile.length, history: demoProfile.slice(0, 20) };
    }
    if (path === '/memories') {
      const typed = demoMem.map((t, i) => ({ text: t, blob_id: 'demoBLOB' + i, at: new Date().toISOString(), source: 'prediction' }));
      const seed = DEMO_SEED.map((m, i) => ({ text: m.text, blob_id: 'demoSEED' + i, at: dseed(m.d), source: m.s || 'prediction', verdict: m.v }));
      const memories = typed.concat(seed);
      const hits = memories.filter((m) => m.source === 'settlement' && m.verdict === 'hit').length;
      const misses = memories.filter((m) => m.source === 'settlement' && m.verdict === 'miss').length;
      return { memories, record: { hits, misses, settled: hits + misses } };
    }
    if (path === '/recall-memory') {
      const t = (body && body.text) || 'that bold call';
      return { reply: 'Oh, this one — I remember it well. You really put "' + String(t).slice(0, 70) + '" on the record and looked me dead in the eye. Bold. The blockchain never forgets, and neither do I. (Local preview — the live agent roasts for real.)', memory: { text: t, at: null, blob_id: null } };
    }
    if (path === '/digest') {
      return {
        items: [
          { text: 'SETTLED HIT: they said "Mexico will win the opener" — Mexico 2-1 South Africa on 2026-06-11.', at: new Date().toISOString(), source: 'settlement', verdict: 'hit' },
          { text: 'On a hot-take panel, The Hater tore into the user\'s predictions: "Bold calls, shame about the reality."', at: new Date().toISOString(), source: 'panel' },
        ],
        summary: 'One of your calls actually landed while you were out — Mexico delivered. The panel still found something to mock.',
        record: { hits: 1, misses: 0, settled: 1 },
        today: demoToday(),
      };
    }
    if (path === '/leaderboard') {
      return { rows: [
        { name: jsNs(S.handle || 'you'), hits: 1, misses: 0, settled: 1, memories: Math.max(demoMem.length, 1) },
        { name: 'sam', hits: 1, misses: 2, settled: 3, memories: 8 },
        { name: 'alex', hits: 0, misses: 1, settled: 1, memories: 3 },
      ] };
    }
    if (path === '/agents') {
      return { agents: [
        { slug: 'opus', label: 'Claude Opus 4.6', model: 'claude-opus-4-6', maker: 'Anthropic', blurb: 'The heavyweight of Anthropic\'s Claude family — deep reasoning over fast instinct.', points: 8.5, grade: 'A', streak: 4, exact: 2, wr: 80, hits: 4, misses: 1, settled: 5, picks: 6, nextPick: 'Spain to beat Saudi Arabia 3-1' },
        { slug: 'sonnet', label: 'Claude Sonnet 4.6', model: 'claude-sonnet-4-6', maker: 'Anthropic', blurb: 'Anthropic\'s balanced Claude — fast and sharp, the everyday workhorse.', points: 6.5, grade: 'B', streak: 2, exact: 1, wr: 67, hits: 4, misses: 2, settled: 6, picks: 7, nextPick: 'Spain to win over Saudi Arabia' },
        { slug: 'pro', label: 'DeepSeek V3.1', model: 'deepseek-v3.1', maker: 'DeepSeek', blurb: 'DeepSeek\'s flagship V3.1 — a strong, decisive model that commits to a clean call, the heavyweight counterpart to V4 Flash.', points: 5.5, grade: 'C', streak: 1, exact: 1, wr: 60, hits: 3, misses: 2, settled: 5, picks: 6, nextPick: 'Spain by two clear goals' },
        { slug: 'flash', label: 'DeepSeek V4 Flash', model: 'deepseek-v4-flash', maker: 'DeepSeek', blurb: 'DeepSeek\'s lightweight speed model — quick, cheap, instinctive calls.', points: 3.0, grade: 'D', streak: 0, exact: 0, wr: 50, hits: 2, misses: 2, settled: 4, picks: 5, nextPick: 'Saudi Arabia to spring an upset' },
      ] };
    }
    if (path === '/agent-picks') {
      var aslug = (body && body.slug) || 'opus';
      var ad = (demoApi('/agents').agents).find(function (x) { return x.slug === aslug; }) || {};
      return {
        slug: aslug, label: ad.label || aslug, model: ad.model || aslug, maker: ad.maker || '', blurb: ad.blurb || '',
        points: ad.points == null ? 5 : ad.points, grade: ad.grade || 'C', streak: ad.streak || 0, exact: ad.exact || 0,
        wr: ad.wr == null ? null : ad.wr, hits: ad.hits || 0, misses: ad.misses || 0, settled: ad.settled || 0,
        entries: [
          { text: 'SETTLED HIT: AGENT PREDICTED "France beat Senegal 3-1" — France 3-1 Senegal on 2026-06-11.', source: 'settlement', verdict: 'hit', grade: 'exact', blob_id: 'demoAGENTexact', at: dseed(8) },
          { text: 'SETTLED HIT: AGENT PREDICTED "Japan beat Tunisia 2-0" — Tunisia 0-4 Japan on 2026-06-13.', source: 'settlement', verdict: 'hit', grade: 'winner', blob_id: 'demoAGENTwin', at: dseed(6) },
          { text: 'SETTLED MISS: AGENT PREDICTED "Spain to beat Brazil" — Spain 0-2 Brazil on 2026-06-12.', source: 'settlement', verdict: 'miss', grade: 'wrong', blob_id: 'demoAGENTmiss', at: dseed(5) },
          { text: 'AGENT PREDICTED: Brazil edge Morocco in a tight one.', blob_id: 'demoAGENTopen', at: dseed(2) },
        ],
      };
    }
    if (path === '/sharing') {
      if (body && typeof body.share === 'boolean') { demoShare = body.share; }
      return { namespace: jsNs(S.handle || 'you'), share: demoShare, updated_at: new Date().toISOString() };
    }
    if (path === '/today') return { today: demoToday() };
    if (path === '/groups') return demoGroupTables();
    if (path === '/scout') {
      var subj = (body && body.subject) || {};
      return {
        subject: { type: subj.type, name: subj.name },
        reply: 'Scouting ' + (subj.name || 'them') + '… this is the local preview — the live agent reads the real stats and your stored memory, then makes a call. Spin up the backend to hear the real verdict.',
        stats: null, memories_used: [],
      };
    }
    return {};
  }

  // Local-preview group tables: matchday-1 results tallied the way the server does.
  var SCOUT_GROUPS_OF = {
    A: ['Mexico', 'South Africa', 'South Korea', 'Czechia'],
    B: ['Canada', 'Bosnia-Herzegovina', 'Qatar', 'Switzerland'],
    C: ['Brazil', 'Morocco', 'Haiti', 'Scotland'],
    D: ['United States', 'Paraguay', 'Australia', 'Turkey'],
    E: ['Germany', 'Curaçao', 'Ivory Coast', 'Ecuador'],
    F: ['Netherlands', 'Japan', 'Sweden', 'Tunisia'],
    G: ['Belgium', 'Egypt', 'Iran', 'New Zealand'],
    H: ['Spain', 'Cape Verde Islands', 'Saudi Arabia', 'Uruguay'],
    I: ['France', 'Senegal', 'Iraq', 'Norway'],
    J: ['Argentina', 'Algeria', 'Austria', 'Jordan'],
    K: ['Portugal', 'Congo DR', 'Uzbekistan', 'Colombia'],
    L: ['England', 'Croatia', 'Ghana', 'Panama'],
  };
  var SCOUT_RESULTS = [
    ['A', 'Mexico', 2, 'South Africa', 0], ['A', 'South Korea', 2, 'Czechia', 1],
    ['B', 'Canada', 1, 'Bosnia-Herzegovina', 1], ['B', 'Qatar', 1, 'Switzerland', 1],
    ['C', 'Brazil', 1, 'Morocco', 1], ['C', 'Haiti', 0, 'Scotland', 1],
    ['D', 'United States', 4, 'Paraguay', 1], ['D', 'Australia', 2, 'Turkey', 0],
    ['E', 'Germany', 7, 'Curaçao', 1], ['E', 'Ivory Coast', 1, 'Ecuador', 0],
    ['F', 'Netherlands', 2, 'Japan', 2], ['F', 'Sweden', 5, 'Tunisia', 1],
    ['G', 'Belgium', 1, 'Egypt', 1], ['G', 'Iran', 2, 'New Zealand', 2],
    ['H', 'Spain', 0, 'Cape Verde Islands', 0], ['H', 'Saudi Arabia', 1, 'Uruguay', 1],
    ['I', 'France', 3, 'Senegal', 1], ['I', 'Iraq', 1, 'Norway', 4],
    ['J', 'Argentina', 3, 'Algeria', 0], ['J', 'Austria', 3, 'Jordan', 1],
    ['K', 'Portugal', 1, 'Congo DR', 1],
    ['L', 'England', 4, 'Croatia', 2],
  ];
  function demoGroupTables() {
    var byG = {};
    function team(g, n) {
      (byG[g] = byG[g] || {});
      if (!byG[g][n]) byG[g][n] = { name: n, played: 0, won: 0, drawn: 0, lost: 0, gf: 0, ga: 0, gd: 0, points: 0, winRate: 0, matches: [], lastMatch: null, position: 0 };
      return byG[g][n];
    }
    Object.keys(SCOUT_GROUPS_OF).forEach(function (g) { SCOUT_GROUPS_OF[g].forEach(function (n) { team(g, n); }); });
    SCOUT_RESULTS.forEach(function (r) {
      var g = r[0], hs = r[2], as = r[4];
      function rec(t, gf, ga, opp, home) {
        t.played++; t.gf += gf; t.ga += ga;
        var res = gf > ga ? 'W' : (gf === ga ? 'D' : 'L');
        if (res === 'W') { t.won++; t.points += 3; } else if (res === 'D') { t.drawn++; t.points += 1; } else { t.lost++; }
        t.matches.push({ opponent: opp, home: home, gf: gf, ga: ga, result: res, finished: true });
        t.lastMatch = { opponent: opp, home: home, gf: gf, ga: ga, result: res };
      }
      rec(team(g, r[1]), hs, as, r[3], true);
      rec(team(g, r[3]), as, hs, r[1], false);
    });
    var groups = Object.keys(byG).sort().map(function (g) {
      var teams = Object.keys(byG[g]).map(function (n) { var t = byG[g][n]; t.gd = t.gf - t.ga; t.winRate = t.played ? Math.round(t.won / t.played * 100) : 0; return t; });
      teams.sort(function (a, b) { return b.points - a.points || b.gd - a.gd || b.gf - a.gf || a.name.localeCompare(b.name); });
      teams.forEach(function (t, i) { t.position = i + 1; });
      return { group: g, teams: teams };
    });
    return { updated: new Date().toISOString(), groups: groups };
  }

  function demoToday() {
    return [
      { home: 'Mexico', away: 'South Africa', stage: 'group stage, round 1', kickoff: new Date(Date.now() + 36e5).toISOString(), finished: false },
      { home: 'Canada', away: 'Qatar', stage: 'group stage, round 1', kickoff: new Date(Date.now() + 3 * 36e5).toISOString(), finished: false },
    ];
  }

  async function api(path, body) {
    try {
      const res = await fetch(API + path, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}),
      });
      const text = await res.text();
      let data = null; try { data = text ? JSON.parse(text) : {}; } catch (e) { data = null; }
      if (!res.ok) throw new Error((data && data.error) || ('Memory service unavailable (HTTP ' + res.status + ')'));
      if (data === null) throw new Error('Unexpected response from memory service');
      return data;
    } catch (e) {
      if (DEMO) return demoApi(path, body);
      throw e;
    }
  }

  function showApp() {
    if (!document.getElementById('il-transition-style')) {
      const st = document.createElement('style');
      st.id = 'il-transition-style';
      st.textContent = '.inlet__connect,.inlet__app{transition:opacity .34s ease,transform .34s cubic-bezier(.2,.8,.2,1),filter .34s ease}.inlet__connect.exit{opacity:0;transform:translateY(-16px) scale(.98);filter:blur(3px)}.inlet__app.enter{opacity:0;transform:translateY(22px) scale(.985);filter:blur(4px)}.inlet__app.enter.on{display:flex}.inlet__app.ready{opacity:1;transform:none;filter:none}@media (prefers-reduced-motion:reduce){.inlet__connect,.inlet__app{transition:none!important}}';
      document.head.appendChild(st);
    }
    const connect = $('il-connect');
    const app = $('il-app');
    INTERACTIVE = false;
    connect.classList.add('exit');
    setTimeout(() => {
      connect.style.display = 'none';
      connect.classList.remove('exit');
      app.classList.add('enter', 'on');
      app.classList.remove('ready');
      $('il-who').textContent = displayHandle(S.handle);
      $('il-who-ini').textContent = (S.handle[0] || '?').toUpperCase();
      $('il-whorow').hidden = false;
      loadSharing();
      renderEmpty();
      buildDots();
      requestAnimationFrame(() => {
        app.classList.add('ready');
        app.classList.remove('enter');
        setActive(0, true);
        // Hold off swipe/wheel while the entrance animation plays, so a stray
        // trackpad gesture during load can't bump us off the chat card.
        setTimeout(function () { INTERACTIVE = true; setActive(0); }, 520);
      });
    }, 260);
  }

  async function start() {
    S.handle = $('il-handle').value.trim();
    if (!S.handle) { $('il-status').textContent = 'Enter a name.'; return; }
    localStorage.setItem('inlet_handle', S.handle);
    showApp();
    refreshMemory();
    loadGroups();
    loadDigest();
  }

  // Wallet identity: connect any Sui wallet (wallet-standard) and use its address as the
  // namespace, so the memory is owned by an address, not just a name. Degrades gracefully
  // to name entry if no Sui wallet is installed.
  function displayHandle(h) {
    return /^0x[0-9a-fA-F]{8,}$/.test(h) ? h.slice(0, 6) + '…' + h.slice(-4) : h;
  }
  // Every Sui browser wallet (Slush, Suiet, Leap, …) registers through the wallet-standard,
  // so we list them all and let the user pick — no per-wallet SDK needed.
  async function loadSuiWallets() {
    var mod = await import('https://esm.sh/@wallet-standard/app@1');
    return mod.getWallets().get().filter(function (w) {
      return (w.chains || []).some(function (c) { return String(c).indexOf('sui:') === 0; })
        && w.features && w.features['standard:connect'];
    });
  }
  function closeWalletPicker() { var m = $('il-wpick'); if (m) m.hidden = true; }
  async function connectWallet() {
    var modal = $('il-wpick'), list = $('il-wpick-list'), st = $('il-status');
    st.textContent = '';
    modal.hidden = false;
    list.innerHTML = '<div class="wpick__empty">Looking for Sui wallets…</div>';
    try {
      var wallets = await loadSuiWallets();
      if (!wallets.length) {
        list.innerHTML = '<div class="wpick__empty">No Sui wallet found on this device.<br>Install '
          + '<a href="https://slush.app" target="_blank" rel="noopener">Slush</a>, '
          + '<a href="https://suiet.app" target="_blank" rel="noopener">Suiet</a>, or '
          + '<a href="https://www.leapwallet.io" target="_blank" rel="noopener">Leap</a> — '
          + 'or close this and use a name.</div>';
        return;
      }
      list.innerHTML = '';
      wallets.forEach(function (w) {
        var b = document.createElement('button');
        b.type = 'button'; b.className = 'wpick__w';
        b.innerHTML = (w.icon ? '<img src="' + w.icon + '" alt="" />' : '') + '<span class="wpick__wname">' + esc(w.name) + '</span>';
        b.addEventListener('click', function () { pickWallet(w); });
        list.appendChild(b);
      });
    } catch (e) {
      list.innerHTML = '<div class="wpick__empty">Could not load wallets: ' + esc(e && e.message ? e.message : String(e)) + '</div>';
    }
  }
  async function pickWallet(w) {
    var st = $('il-status');
    closeWalletPicker();
    st.textContent = 'Connecting to ' + w.name + '…';
    try {
      var out = await w.features['standard:connect'].connect();
      var acct = ((out && out.accounts) || w.accounts || [])[0];
      if (!acct || !acct.address) { st.textContent = w.name + ' connected, but shared no account.'; return; }
      S.handle = acct.address;
      S.wallet = { name: w.name, address: acct.address };
      localStorage.setItem('inlet_handle', S.handle);
      showApp(); refreshMemory(); loadGroups(); loadDigest();
    } catch (e) {
      st.textContent = 'Connect failed: ' + (e && e.message ? e.message : String(e));
    }
  }

  const EXAMPLES = [
    'I am 10/10 confident Argentina will win the 2026 World Cup.',
    'Kylian Mbappé will finish as the top scorer.',
    'England are overrated this year.',
  ];

  function renderEmpty() {
    const m = $('il-msgs');
    if (m.querySelector('.inlet__msg')) return;
    const wrap = document.createElement('div');
    wrap.className = 'inlet__empty'; wrap.id = 'il-empty';
    wrap.innerHTML = '<div class="inlet__emptytext">Tell Inlet a World Cup prediction or an opinion. It saves each one to Walrus, brings the relevant ones back next time, and judges your calls automatically when the real matches finish. Try one:</div><div class="inlet__examples"></div>';
    const ex = wrap.querySelector('.inlet__examples');
    let examples = EXAMPLES.slice();
    const next = (S.today || []).filter(function (m) { return !m.finished; })[0];
    if (next) examples.unshift(next.home + ' beat ' + next.away + ' today — I would put money on it.');
    examples.slice(0, 3).forEach((t) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'inlet__ex'; b.textContent = t;
      b.addEventListener('click', () => { $('il-input').value = t; send(); });
      ex.appendChild(b);
    });
    m.appendChild(wrap);
  }

  function setBubbleContent(bubble, text, isAgent) {
    if (!text) {
      bubble.textContent = '';
    } else if (isAgent && window.marked && window.DOMPurify) {
      bubble.innerHTML = DOMPurify.sanitize(marked.parse(text));
    } else {
      bubble.textContent = text;
    }
  }

  // Land an agent reply with motion instead of a hard swap: the rendered answer reveals
  // block-by-block (paragraphs, tables, images stagger in) so it reads as "arriving"
  // rather than snapping over the thinking dots. Falls back to a single fade for plain text.
  function revealBubble(bubble, text) {
    setBubbleContent(bubble, text, true);
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const blocks = Array.from(bubble.children);
    if (blocks.length) {
      blocks.forEach((el, i) => {
        el.classList.add('il-reveal');
        el.style.animationDelay = Math.min(i * 85, 600) + 'ms';
      });
    } else {
      bubble.classList.add('il-reveal');
    }
    $('il-msgs').scrollTop = $('il-msgs').scrollHeight;
  }

  function addMsg(role, text) {
    const e = $('il-empty'); if (e) e.remove();
    const w = document.createElement('div');
    w.className = 'inlet__msg ' + role;
    const b = document.createElement('div');
    b.className = 'inlet__bubble';
    setBubbleContent(b, text, role === 'agent');
    w.appendChild(b);
    $('il-msgs').appendChild(w);
    $('il-msgs').scrollTop = $('il-msgs').scrollHeight;
    return w;
  }

  function addSaved(node, txt) {
    const s = document.createElement('div'); s.className = 'inlet__saved'; s.textContent = txt; node.appendChild(s);
    $('il-msgs').scrollTop = $('il-msgs').scrollHeight;
    return s;
  }

  function addPundit(name, cls) {
    const e = $('il-empty'); if (e) e.remove();
    const w = document.createElement('div');
    w.className = 'inlet__msg agent pundit ' + cls;
    const label = document.createElement('div'); label.className = 'inlet__who2'; label.textContent = name;
    const b = document.createElement('div'); b.className = 'inlet__bubble';
    w.appendChild(label); w.appendChild(b);
    $('il-msgs').appendChild(w);
    $('il-msgs').scrollTop = $('il-msgs').scrollHeight;
    return w;
  }

  // Two separate agents, shown progressively: The Believer first, then The Hater rebutting it.
  async function panel() {
    if (!S.handle) return;
    $('il-panel').disabled = true; $('il-send').disabled = true;
    const bNode = addPundit('The Believer', 'believer');
    bNode.querySelector('.inlet__bubble').innerHTML = '<span class="inlet__spin">…</span>';
    try {
      const b = await api('/panel', { handle: S.handle, agent: 'believer' });
      revealBubble(bNode.querySelector('.inlet__bubble'), b.take.text);
      const hNode = addPundit('The Hater', 'hater');
      hNode.querySelector('.inlet__bubble').innerHTML = '<span class="inlet__spin">…</span>';
      try {
        const h = await api('/panel', { handle: S.handle, agent: 'hater', believer: b.take.text });
        revealBubble(hNode.querySelector('.inlet__bubble'), h.take.text);
      } catch (err2) {
        hNode.classList.add('error'); hNode.querySelector('.inlet__bubble').textContent = err2.message;
      }
      refreshMemory(); renderProfile();
    } catch (err) {
      bNode.classList.add('error'); bNode.querySelector('.inlet__bubble').textContent = err.message;
    } finally {
      $('il-panel').disabled = false; $('il-send').disabled = false; $('il-input').focus();
    }
  }

  async function send() {
    const input = $('il-input'); const text = input.value.trim();
    if (!text) return;
    input.value = ''; $('il-send').disabled = true;
    const userNode = addMsg('user', text); S.history.push({ role: 'user', content: text });
    const pend = addMsg('agent', ''); pend.querySelector('.inlet__bubble').innerHTML = '<span class="inlet__spin">thinking…</span>';
    try {
      const out = await api('/chat', { handle: S.handle, message: text, history: S.history.slice(-12) });
      revealBubble(pend.querySelector('.inlet__bubble'), out.reply);
      S.history.push({ role: 'assistant', content: out.reply });
      // Relayed model pick ("ask opus to predict"): show the model + its blob receipt under the reply.
      if (out.agent_pick_used) {
        const a = out.agent_pick_used;
        const sv = addSaved(pend, '');
        sv.innerHTML = '📌 ' + esc(a.label) + (a.blob_id ? ' · on Walrus · ' + blobChip(a.blob_id) : ' · saving to Walrus…');
      }
      if (out.stored && out.stored.blob_id) { const sv = addSaved(userNode, ''); sv.innerHTML = 'Saved to Walrus · ' + blobChip(out.stored.blob_id); }
      else if (out.store_pending || out.store_extracting) {
        // Two cases:
        //  - store_pending (DEFINITE): the model tagged a concrete memory; an optimistic mirror row
        //    already exists, so we show "Queued for Walrus…" and track it to "Saved".
        //  - store_extracting (SPECULATIVE): a background pass is deciding whether this casual turn holds
        //    anything worth keeping. It often stores NOTHING ("gm", "i'm ready to win"), so we stay silent
        //    until a row actually appears — and if none does, we drop the note instead of hanging on
        //    "Queued for Walrus…" forever (the old bug).
        const speculative = !out.store_pending && out.store_extracting;
        const savedNote = addSaved(userNode, '');
        const statusText = document.createElement('span');
        const reBtn = document.createElement('button');
        reBtn.type = 'button'; reBtn.className = 'inlet__recheck'; reBtn.title = 'Refresh Walrus status'; reBtn.textContent = '↻';
        savedNote.textContent = ''; savedNote.appendChild(statusText); savedNote.appendChild(reBtn);
        // A definite save ALWAYS lands: the relayer write is backed by a write-behind sweep that
        // retries until the blob exists (verified — every memory ends up on Walrus). So a 'pending'/
        // 'failed' relayer blip is NOT a dead end. Show an honest "Saving…" — never the old
        // "retrying in the background", which froze here when the blob landed after we stopped polling.
        const SAVING = 'Saving to Walrus… ';
        const LABEL = {
          queued: 'Queued for Walrus… ', writing: 'Writing to Walrus… ', running: 'Writing to Walrus… ',
          uploaded: 'Finalizing on Walrus… ', pending: SAVING, failed: SAVING, stored: SAVING,
        };
        statusText.textContent = speculative ? '' : LABEL.queued;
        if (speculative) reBtn.style.display = 'none';
        let done = false, everSaw = false;
        // Find THIS turn's row by the exact timestamp the write carries; update the label from its
        // live status, and swap in the receipt once the blob id appears.
        const poll = async () => {
          try {
            const mm = await api('/memories', { handle: S.handle });
            const mine = out.stored_at
              ? (mm.memories || []).find(function (m) { return m.at === out.stored_at; })
              : (mm.memories || [])[0];
            if (mine) {
              everSaw = true;
              if (speculative) reBtn.style.display = '';
              if (mine.blob_id) { savedNote.innerHTML = 'Saved to Walrus · ' + blobChip(mine.blob_id); refreshMemory(); renderProfile(); return true; }
              statusText.textContent = LABEL[mine.status] || SAVING;
            }
          } catch (e) { /* keep the note as is */ }
          return false;
        };
        // Poll fast at first to catch the common quick landing, then back off to a relaxed cadence and
        // keep watching for several minutes, so a slow/retried write still resolves to its receipt
        // instead of freezing. A speculative turn that produced no row after the fast window is dropped.
        const FAST_TRIES = 8, FAST_MS = 4000, SLOW_MS = 15000, DEADLINE_MS = 12 * 60 * 1000;
        const startedAt = Date.now();
        let tries = 0;
        const tick = async () => {
          if (done) return;
          tries += 1;
          if (tries <= FAST_TRIES) { refreshMemory(); renderProfile(); }
          if (await poll()) { done = true; return; }
          if (speculative && !everSaw && tries >= FAST_TRIES) { savedNote.remove(); done = true; return; } // nothing was saved
          if (Date.now() - startedAt >= DEADLINE_MS) {
            // The sweep makes this essentially unreachable, but never leave a bare spinner: settle on
            // an honest note with the manual ↻ re-check still live.
            if (!everSaw) savedNote.remove(); else statusText.textContent = 'Saving to Walrus — taking longer than usual. ';
            done = true; return;
          }
          setTimeout(tick, tries < FAST_TRIES ? FAST_MS : SLOW_MS);
        };
        reBtn.addEventListener('click', async () => {
          if (done || reBtn.disabled) return;
          reBtn.disabled = true;
          const prev = statusText.textContent;
          statusText.textContent = 'Retrying… ';
          try {
            // Force THIS user's stuck write to land now (the sweep otherwise waits up to ~2 min), and
            // resolve on the spot if it has already landed since the last poll. The auto-poll picks up
            // the landing the forced retry triggers, so the note resolves without further clicks.
            const mm = await api('/retry-now', { handle: S.handle });
            const mine = out.stored_at
              ? (mm.memories || []).find(function (m) { return m.at === out.stored_at; })
              : (mm.memories || [])[0];
            if (mine && mine.blob_id) { savedNote.innerHTML = 'Saved to Walrus · ' + blobChip(mine.blob_id); refreshMemory(); renderProfile(); done = true; return; }
          } catch (e) { /* leave the note for the auto-poll */ }
          if (statusText.textContent === 'Retrying… ') statusText.textContent = prev;
          reBtn.disabled = false;
        });
        setTimeout(tick, speculative ? 4000 : 1500);
      }
      refreshMemory(); renderProfile();
    } catch (e) {
      pend.className = 'inlet__msg error';
      pend.querySelector('.inlet__bubble').textContent = e.message;
    } finally { $('il-send').disabled = false; input.focus(); }
  }

  window.pullReceipt = async function(blobId) {
    const input = $('il-input');
    const text = 'I am pulling the Walrus Receipt (Blob ID: ' + blobId + '). Explain yourself.';
    $('il-send').disabled = true;
    const userNode = addMsg('user', text); S.history.push({ role: 'user', content: text });
    const pend = addMsg('agent', ''); pend.querySelector('.inlet__bubble').innerHTML = '<span class="inlet__spin">panicking…</span>';
    try {
      const out = await api('/chat', { handle: S.handle, message: text, history: S.history.slice(-12), pullReceiptBlobId: blobId });
      revealBubble(pend.querySelector('.inlet__bubble'), out.reply);
      S.history.push({ role: 'assistant', content: out.reply });
    } catch (e) {
      pend.className = 'inlet__msg error';
      pend.querySelector('.inlet__bubble').textContent = e.message;
    } finally { $('il-send').disabled = false; input.focus(); }
  };

  // Tap a stored memory and inlet reacts to THAT line in character (recalls it by date, credits a
  // settled hit / roasts a settled miss, needles an open call). Read-only — no new memory is written.
  window.recallMemory = async function (i) {
    const m = (MEM_LAST || [])[i];
    const box = $('il-memreact-' + i);
    if (!m || !box) return;
    box.classList.add('on');
    box.innerHTML = '<span class="inlet__spin">inlet\'s remembering…</span>';
    try {
      const out = await api('/recall-memory', { handle: S.handle, blob_id: m.blob_id || null, text: m.blob_id ? null : m.text });
      box.innerHTML = '<span class="inlet__memreactwho">inlet</span><span class="inlet__memreacttxt">' + esc(out.reply) + '</span>';
    } catch (e) {
      box.innerHTML = '<span class="inlet__muted">Could not recall: ' + esc(e.message) + '</span>';
    }
  };

  // Short label for a memory still being written to Walrus (no blob id yet). The backend updates
  // the row's status live (queued -> writing/running -> uploaded -> stored), so this self-refreshes.
  function walLabel(m) {
    if (!m || m.blob_id) return '';
    switch (m.status) {
      case 'queued': return 'QUEUED';
      case 'writing': case 'running': return 'WRITING…';
      case 'uploaded': return 'FINALIZING…';
      case 'pending': case 'failed': return 'RETRYING…';
      default: return m.pending || m.inflight ? 'SAVING…' : '';
    }
  }
  // Why an open prediction isn't graded yet — so it never looks mysteriously stuck at zero.
  function predStatusLabel(s) {
    switch (s) {
      case 'upcoming': return '⏳ awaiting kickoff';
      case 'live': return '🔴 in play';
      case 'after_kickoff': return '⚠ predicted after kickoff · not graded';
      case 'grading': return '⏳ grading…';
      default: return '';
    }
  }

  async function refreshMemory() {
    try {
      const out = await api('/memories', { handle: S.handle });
      if (out.record) updateRecord(out.record);
      MEM_LAST = out.memories || [];
      if (MEMFLIP_ON) buildMemMap();
      const el = $('il-mems');
      if (!out.memories || !out.memories.length) { el.innerHTML = '<span class="inlet__muted">Nothing remembered yet. Tell it a prediction.</span>'; return; }
      el.innerHTML = '';
      out.memories.forEach(function (m, i) {
        const d = document.createElement('div'); d.className = 'inlet__mem';
        let h = '<div class="inlet__memtext">';
        if (m.source === 'settlement') h += '<span class="inlet__chip ' + (m.verdict === 'hit' ? 'hit' : 'miss') + '">' + (m.verdict === 'hit' ? 'HIT' : 'MISS') + '</span>';
        else if (m.source === 'panel') h += '<span class="inlet__chip panel">PANEL</span>';
        h += esc(m.text) + '</div><div class="inlet__memmeta">';
        if (m.blob_id) h += blobChip(m.blob_id);
        else { var wl = walLabel(m); if (wl) h += '<span class="inlet__chip open" title="Walrus write status">' + wl + '</span>'; }
        if (m.pred_status) { var ps = predStatusLabel(m.pred_status); if (ps) h += (m.blob_id ? ' · ' : '') + '<span class="inlet__chip open" title="Why this pick isn\'t graded yet">' + ps + '</span>'; }
        if (m.at) h += ((m.blob_id || walLabel(m) || m.pred_status) ? ' · ' : '') + esc(new Date(m.at).toLocaleString());
        h += '<button class="inlet__recall" onclick="recallMemory(' + i + ')" title="Make inlet react to this memory">Recall</button>';
        if (m.text.includes('SETTLED MISS') && m.text.includes('AGENT') && m.blob_id) {
          h += '<button class="ghost tiny" style="margin-left:8px; border:1px solid var(--danger); color:var(--danger); font-weight:bold;" onclick="pullReceipt(\'' + esc(m.blob_id) + '\')">🧾 Pull Walrus Receipt</button>';
        }
        h += '</div><div class="inlet__memreact" id="il-memreact-' + i + '"></div>';
        d.innerHTML = h; el.appendChild(d);
      });
    } catch (e) { $('il-mems').innerHTML = '<span class="inlet__muted">Could not load memory: ' + esc(e.message) + '</span>'; }
  }

  // Settled record chip in the chat-card head — only shown once reality has judged something.
  function updateRecord(r) {
    const el = $('il-record');
    if (r && r.settled > 0) {
      el.innerHTML = 'record <b>' + r.hits + 'W–' + r.misses + 'L</b>';
      el.hidden = false;
    } else {
      el.hidden = true;
    }
  }

  function fmtKick(iso) {
    if (!iso) return '';
    try { return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); } catch (e) { return ''; }
  }

  function renderToday(today) {
    S.today = today || [];
    const el = $('il-today');
    if (!S.today.length) { el.hidden = true; return; }
    const parts = S.today.slice(0, 4).map(function (m) {
      const tail = m.finished ? ' ' + m.hs + '–' + m.as : (fmtKick(m.kickoff) ? ' · ' + fmtKick(m.kickoff) : '');
      return '<b>' + esc(m.home) + '</b> vs <b>' + esc(m.away) + '</b>' + tail;
    });
    el.innerHTML = 'Today: ' + parts.join(' &nbsp;·&nbsp; ') + (S.today.some(function (m) { return !m.finished; }) ? ' — call one before kickoff.' : '');
    el.hidden = false;
  }

  async function loadToday() {
    try { const out = await api('/today', {}); renderToday(out.today); } catch (e) { /* the strip is optional */ }
  }

  // "While you were away": settlements and panel ambushes that landed between visits.
  async function loadDigest() {
    if (!S.handle) return;
    try {
      const out = await api('/digest', { handle: S.handle });
      if (out.record) updateRecord(out.record);
      if (out.today && out.today.length) renderToday(out.today);
      if (!out.items || !out.items.length) return;
      const w = addPundit('While you were away', 'digest');
      const lines = [];
      if (out.summary) lines.push(out.summary);
      out.items.forEach(function (i) {
        const mark = i.source === 'settlement' ? (i.verdict === 'hit' ? '✅ ' : '❌ ') : (i.source === 'panel' ? '🎙 ' : '· ');
        lines.push(mark + i.text);
      });
      revealBubble(w.querySelector('.inlet__bubble'), lines.join('\n\n'));
    } catch (e) { /* digest is additive; never block the chat on it */ }
  }

  async function loadLeaderboard() {
    const el = $('il-lb');
    try {
      const out = await api('/leaderboard', {});
      if (!out.rows || !out.rows.length) { el.innerHTML = '<span class="inlet__muted">Nothing settled yet. Records appear as real matches end.</span>'; return; }
      el.innerHTML = '';
      const me = jsNs(S.handle);
      out.rows.forEach(function (r, i) {
        const d = document.createElement('div');
        d.className = 'inlet__lbrow' + (r.name === me ? ' me' : '');
        d.innerHTML = '<span class="rk">' + (i + 1) + '</span>'
          + '<span class="nm">' + esc(r.name) + '</span>'
          + '<span class="wl">' + r.hits + 'W–' + r.misses + 'L</span>'
          + '<span class="mm">' + r.memories + ' mem</span>';
        el.appendChild(d);
      });
    } catch (e) {
      el.innerHTML = '<span class="inlet__muted">Could not load standings: ' + esc(e.message) + '</span>';
    }
  }

  // A model's trust grade as a coloured pill (A+/A/B/C/D), and the verdict chip for one settled
  // pick keyed to its score grade (exact +1, right winner +0.5, wrong −1).
  function gradeCls(g) { return 'agr--' + String(g || '').replace('+', 'p'); }
  function gradePill(g) { return '<span class="agr ' + gradeCls(g) + '">' + esc(g || '—') + '</span>'; }
  function pickChip(e) {
    if (e.source !== 'settlement') return '<span class="inlet__chip open">OPEN</span>';
    var g = e.grade || (e.verdict === 'hit' ? 'winner' : 'wrong');
    if (g === 'exact') return '<span class="inlet__chip exact">EXACT +1</span>';
    if (g === 'winner') return '<span class="inlet__chip hit">WINNER +0.5</span>';
    return '<span class="inlet__chip miss">WRONG −1</span>';
  }
  // The Agent board: four named AI models scored on points + trust grade. Tap a row to open that
  // model's full card (points, grade, W–L, who made it, and its pick history with blob ids). Users
  // can read these but never write an agent namespace. Re-fetched on each view so scores stay current.
  async function loadAgents() {
    var el = $('il-agents'); if (!el) return;
    try {
      var out = await api('/agents', {});
      var rows = (out && out.agents) || [];
      if (!rows.length) { el.innerHTML = '<span class="inlet__muted">No model picks yet.</span>'; return; }
      el.innerHTML = '';
      rows.forEach(function (a) {
        var row = document.createElement('button'); row.type = 'button'; row.className = 'inlet__agentrow';
        var pts = a.points == null ? '—' : a.points + '<span class="u">/10</span>';
        var nx = a.nextPick
          ? '<span class="np">📌 ' + esc(a.nextPick) + '</span>'
          : '<span class="np np--none">no pick on the next match yet</span>';
        row.innerHTML = '<span class="nm">' + esc(a.label) + '</span>'
          + gradePill(a.grade)
          + '<span class="wr">' + pts + '</span>'
          + '<span class="go" aria-hidden="true">›</span>'
          + nx;
        row.addEventListener('click', function () { showAgentDetail(a.slug); });
        el.appendChild(row);
      });
    } catch (e) {
      el.innerHTML = '<span class="inlet__muted">Could not load models: ' + esc(e.message) + '</span>';
    }
  }
  // The highlighted model card opens as a full-screen modal over a blurred backdrop, anchored
  // outside the coverflow (like the persona detail) so it is never clipped by a card's overflow.
  var AGENT_MODAL_T = null;
  async function showAgentDetail(slug) {
    var modal = $('il-agentmodal'), panel = $('il-agentmodal-panel'); if (!modal || !panel) return;
    clearTimeout(AGENT_MODAL_T);
    panel.innerHTML = '<span class="inlet__spin">Loading model…</span>';
    panel.scrollTop = 0;
    modal.hidden = false;
    requestAnimationFrame(function () { requestAnimationFrame(function () { modal.classList.add('open'); }); });
    try {
      var out = await api('/agent-picks', { slug: slug });
      var pts = out.points == null ? '—' : out.points;
      var entries = (out.entries || []);
      var streakNote = out.streak >= 2 ? ' · ' + out.streak + ' in a row' : '';
      var h = '<div class="inlet__agentcard">'
        + '<div class="inlet__agentname">' + esc(out.label) + '</div>'
        + '<div class="inlet__agentmaker">' + esc(out.maker || '') + (out.model ? ' · ' + esc(out.model) : '') + '</div>'
        + '<div class="inlet__agentstats">'
        + '<div class="st"><span class="v">' + pts + '<span class="u">/10</span></span><span class="k">points</span></div>'
        + '<div class="st"><span class="v">' + gradePill(out.grade) + '</span><span class="k">trust grade</span></div>'
        + '<div class="st"><span class="v">' + (out.hits || 0) + '–' + (out.misses || 0) + '</span><span class="k">W–L' + streakNote + '</span></div>'
        + '</div>'
        + '<div class="inlet__agentscoring">Starts at 5 · exact score <b>+1</b> · right winner <b>+0.5</b> · wrong <b>−1</b> · capped 0–10. Grades: ≤3 D · ≤6 C · ≤8 B · &gt;8 A · A+ at 10 on a 5-streak.</div>'
        + (out.blurb ? '<div class="inlet__agentblurb">' + esc(out.blurb) + '</div>' : '')
        + '<div class="inlet__agenthistlabel">Picks on record</div>'
        + '<div class="inlet__agenthist" id="il-agenthist2"></div>'
        + '</div>';
      panel.innerHTML = h;
      var host = $('il-agenthist2');
      if (!entries.length) { host.innerHTML = '<span class="inlet__muted">No picks on record yet.</span>'; }
      else entries.forEach(function (e) {
        var d = document.createElement('div'); d.className = 'h';
        var chip = pickChip(e);
        var clean = String(e.text || '')
          .replace(/^SETTLED (HIT|MISS):\s*/i, '')
          .replace(/^(AGENT|USER) PREDICTED:?\s*/i, '');
        var meta = e.blob_id ? blobChip(e.blob_id) : '';
        if (e.at) meta += (meta ? ' · ' : '') + esc(new Date(e.at).toLocaleDateString());
        d.innerHTML = '<div>' + chip + esc(clean) + '</div>' + (meta ? '<div class="inlet__memmeta">' + meta + '</div>' : '');
        host.appendChild(d);
      });
    } catch (e) {
      panel.innerHTML = '<span class="inlet__muted">Could not load model: ' + esc(e.message) + '</span>';
    }
  }
  function hideAgentDetail(immediate) {
    var modal = $('il-agentmodal'); if (!modal) return;
    modal.classList.remove('open');
    clearTimeout(AGENT_MODAL_T);
    if (immediate) { modal.hidden = true; return; }
    AGENT_MODAL_T = setTimeout(function () { modal.hidden = true; }, 320);
  }
  // Players ⇄ AI Models segmented toggle inside the Record card — one board at a time.
  function lbTab(which) {
    var isAgents = which === 'agents';
    var pp = $('il-lbpanel-players'), pa = $('il-lbpanel-agents');
    var tp = $('il-lbtab-players'), ta = $('il-lbtab-agents');
    if (!pp || !pa) return;
    pp.hidden = isAgents; pp.classList.toggle('is-on', !isAgents);
    pa.hidden = !isAgents; pa.classList.toggle('is-on', isAgents);
    if (tp) { tp.classList.toggle('is-on', !isAgents); tp.setAttribute('aria-selected', String(!isAgents)); }
    if (ta) { ta.classList.toggle('is-on', isAgents); ta.setAttribute('aria-selected', String(isAgents)); }
    if (isAgents) { hideAgentDetail(); loadAgents(); }
    else if (!LOADED.lb) { LOADED.lb = true; loadLeaderboard(); }
  }

  // Shared-memories preference. The choice lives server-side (per namespace), so it survives a
  // refresh: we read it whenever the identity is shown and reflect it in the toggle.
  async function loadSharing() {
    var t = $('il-share-toggle'); if (!t || !S.handle) return;
    try {
      var out = await api('/sharing', { handle: S.handle });
      t.checked = !!(out && out.share);
    } catch (e) { /* leave the toggle as-is on error */ }
  }
  async function setSharingPref(on) {
    if (!S.handle) return;
    var t = $('il-share-toggle');
    try {
      var out = await api('/sharing', { handle: S.handle, share: !!on });
      if (t && out) t.checked = !!out.share; // confirm against what the server stored
    } catch (e) {
      if (t) t.checked = !on; // revert the UI if the write failed
    }
  }

  // The evolving model of the user: the current dossier, and where it started.
  async function renderProfile() {
    const el = $('il-profile');
    if (!el) return; // only present while the "How Inlet sees you" detail is open
    if (!S.handle) { el.innerHTML = '<span class="inlet__muted">No profile yet.</span>'; return; }
    try {
      const out = await api('/profile', { handle: S.handle });
      if (!out.latest || !out.latest.text) {
        el.innerHTML = '<span class="inlet__muted">No profile yet. Make a few calls and Inlet starts building a model of you.</span>';
        return;
      }
      let h = '<div class="inlet__doshead">Inlet’s model of you, now</div>'
        + '<div class="inlet__dossier">' + esc(out.latest.text) + '</div>';
      if (out.latest.at) h += '<div class="inlet__dostime">updated ' + esc(new Date(out.latest.at).toLocaleString()) + (out.count > 1 ? ' · ' + out.count + ' versions' : '') + '</div>';
      if (out.first && out.first.text && out.first.text !== out.latest.text) {
        h += '<div class="inlet__beforeafter">'
          + '<div class="inlet__balabel">Where it started' + (out.first.at ? ' · ' + esc(new Date(out.first.at).toLocaleDateString()) : '') + '</div>'
          + '<div class="inlet__batext">' + esc(out.first.text) + '</div>'
          + '</div>';
      }
      el.innerHTML = h;
    } catch (e) {
      el.innerHTML = '<span class="inlet__muted">Could not load profile: ' + esc(e.message) + '</span>';
    }
  }

  function refreshAll() { refreshMemory(); renderProfile(); }

  // === Day one vs now: the proof that memory changed Inlet's behaviour — its earliest
  // dossier next to its current one, plus a few of the dated facts it was built on.
  // Derived client-side from /profile (first vs latest) + /memories. ===
  async function renderArc() {
    var el = $('il-arc'); if (!el || !S.handle) return;
    el.innerHTML = '<span class="inlet__spin">Reading your record…</span>';
    try {
      var mm = await api('/memories', { handle: S.handle });
      var pf = {}; try { pf = await api('/profile', { handle: S.handle }); } catch (e) {}
      var mems = mm.memories || [];
      var h = '';
      if (pf.latest && pf.latest.text) {
        h += '<div class="arc-moment"><div class="arc-cols">';
        if (pf.first && pf.first.text && pf.first.text !== pf.latest.text) {
          h += '<div class="arc-col"><div class="arc-collabel">Inlet on day one</div><div class="arc-coltext">' + esc(pf.first.text) + '</div>'
            + (pf.first.at ? '<div class="arc-colmeta">' + esc(new Date(pf.first.at).toLocaleDateString()) + '</div>' : '') + '</div>';
        } else {
          h += '<div class="arc-col"><div class="arc-collabel">Inlet on day one</div><div class="arc-coltext inlet__muted">Only one version so far — keep talking and a real before/after builds here.</div></div>';
        }
        h += '<div class="arc-col now"><div class="arc-collabel">Inlet now</div><div class="arc-coltext">' + esc(pf.latest.text) + '</div>'
          + (pf.latest.at ? '<div class="arc-colmeta">' + esc(new Date(pf.latest.at).toLocaleString()) + (pf.count > 1 ? ' · ' + pf.count + ' versions' : '') + '</div>' : '') + '</div>';
        h += '</div>';
        var built = mems
          .filter(function (m) { return m.source !== 'settlement' && m.source !== 'panel' && m.at; })
          .sort(function (a, b) { return Date.parse(a.at) - Date.parse(b.at); })
          .slice(0, 3);
        if (built.length) {
          h += '<div class="arc-built"><div class="arc-builtlabel">Some of what it was built on:</div>';
          built.forEach(function (m) { h += '<div class="arc-mem"><span class="arc-memdate">' + esc(new Date(m.at).toLocaleDateString()) + '</span>' + esc(m.text) + '</div>'; });
          h += '</div>';
        }
        h += '</div>';
      } else {
        h += '<div class="arc-moment inlet__muted" style="margin-top:1rem">Inlet hasn’t built a model of you yet. Make a few calls and its day-one read appears here.</div>';
      }
      el.innerHTML = h;
    } catch (e) {
      el.innerHTML = '<span class="inlet__muted">Could not load the arc: ' + esc(e.message) + '</span>';
    }
  }

  // === "How Inlet sees you": a sarcastic personality read derived from the user's
  // own memories under their name, shareable to X. Demo mode supplies sample data. ===
  var PERSONA = null;
  var PERSONA_CLOUDS = [
    'Pull up a chair. Let’s review your “predictions.”',
    'Oh good, you’re back. I kept the receipts.',
    'I remember everything you told me. Everything.',
    'Let’s see how those bold calls aged, shall we?',
  ];
  function renderPersonaIntro() {
    var c = $('il-persona-cloud');
    if (c) c.textContent = PERSONA_CLOUDS[Math.floor(Math.random() * PERSONA_CLOUDS.length)];
  }
  function sarcasmLabel(n) {
    if (n >= 85) return 'Withering'; if (n >= 70) return 'Heavy';
    if (n >= 50) return 'Pointed'; if (n >= 30) return 'Mild'; return 'Almost gentle';
  }
  function pick(a) { return a[Math.floor(Math.random() * a.length)]; }
  // Its "advice": a roast with a point. A brand-new user (no calls) gets a warm nudge,
  // never a roast — being mocked for having no record is a bad first impression.
  function roastLine(sarc, claim, w, l) {
    var c = claim ? '“' + claim + '”' : 'your picks';
    var total = w + l;
    if (!total && !claim) return pick([
      'Nothing on the board to roast — yet. Make a bold call and I promise to be merciless about it later.',
      'Blank record, clean conscience. Put a prediction on Walrus so I have something to hold over you.',
      'You just walked in, so you get a pass. Give me one real pick and the gloves come off.',
    ]);
    if (l > w) return pick([
      'Reality is ' + l + '–' + w + ' against you and you keep coming back. Respect the audacity, not the accuracy.',
      'Maybe sit the next one out, champ — ' + c + ' is on the permanent record and reality filed a complaint.',
      'You’re ' + w + '–' + l + '. The blockchain remembers every L so you never have to.',
      c + ' aged like milk in the sun. I kept the receipt on Walrus, framed it, hung it up.',
    ]);
    if (sarc >= 70) return pick([
      'You say ' + c + ' with your whole chest and zero evidence. Iconic. It’s timestamped forever now.',
      'Bold doesn’t mean right, but I’ll give you bold. ' + c + ' is on Walrus — we’ll laugh about it later.',
      'Confidence: 10. Calibration: pending. ' + c + ' better deliver or I’m screenshotting this one.',
    ]);
    return pick([
      'Not wrong often — yet. Keep ' + c + ' coming and I’ll keep the receipts handy.',
      'Decent so far. Don’t get cocky; ' + c + ' is on the record and I have a long memory.',
      'You’re quietly building a case for yourself. ' + c + ' helps. The chain is watching.',
    ]);
  }
  function feelingLine(sarc, n, w, l) {
    if (!n) return pick([
      'Genuinely nothing yet — you just walked in. Tell me a call and we’ll get acquainted.',
      'Fresh face, clean record. No read on you so far. Give me something to work with.',
      'Blank page. No picks, no patterns. Make a prediction and I’ll start the file on you.',
    ]);
    if (sarc >= 80) return pick([
      'Exhausted, fond, faintly amazed you keep going. ' + n + ' of these on the record now.',
      'You’re a lot — bold to the point of reckless, and I’ve got ' + n + ' receipts to prove it.',
    ]);
    if (w >= l) return pick([
      'Cautiously impressed. Don’t let it go to your head — ' + n + ' memories keep you honest.',
      'You actually know ball. Annoying. ' + n + ' calls on file and the record is holding up.',
    ]);
    return pick([
      'Patient. Watching. Writing every word to Walrus while you talk.',
      'Stubborn. Reality keeps voting against you and you keep showing up — ' + n + ' calls deep.',
    ]);
  }
  function computePersona(mems, record, lbRows) {
    mems = mems || [];
    var settleMiss = mems.filter(function (m) { return (m.source === 'settlement' && m.verdict === 'miss') || /SETTLED MISS/i.test(m.text || ''); });
    var settleHit = mems.filter(function (m) { return (m.source === 'settlement' && m.verdict === 'hit') || /SETTLED HIT/i.test(m.text || ''); });
    var bold = mems.filter(function (m) { return /\b(will win|win the|confident|10\/10|definitely|guarantee|lock|easily|no doubt)\b/i.test(m.text || ''); });
    var youW = record ? (record.hits || 0) : settleHit.length;
    var youL = record ? (record.misses || 0) : settleMiss.length;
    var inletRow = (lbRows || []).find(function (r) { return jsNs(r.name) === 'inlet'; });
    var inletW = inletRow ? inletRow.hits : Math.max(youW, 1) + 1;
    var inletL = inletRow ? inletRow.misses : Math.max(0, youL - 1);
    var n = mems.length;
    var sarc = Math.max(8, Math.min(98, 28 + bold.length * 11 + settleMiss.length * 16 + Math.min(n, 8) * 2));
    var breaker = settleMiss.find(function (m) { return m.blob_id; })
      || bold.find(function (m) { return m.blob_id; })
      || mems.find(function (m) { return m.blob_id && m.source !== 'settlement'; }) || mems[0] || null;
    var claim = ((bold[0] || mems.find(function (m) { return m.source !== 'settlement'; }) || {}).text) || '';
    return { youW: youW, youL: youL, inletW: inletW, inletL: inletL, sarc: sarc, sarcLabel: sarcasmLabel(sarc),
      breaker: breaker, roast: roastLine(sarc, claim, youW, youL), feeling: feelingLine(sarc, n, youW, youL) };
  }
  // The report is three small cards that only NAME themselves; clicking one opens its
  // full content over a blurred backdrop. Fronts never preview the content.
  function personaCard(n, which, label, what) {
    return '<button class="persona__card" type="button" data-detail="' + which + '">'
      + '<span class="persona__cardnum">' + n + '</span>'
      + '<span class="persona__cardlabel">' + label + '</span>'
      + '<span class="persona__cardwhat">' + what + '</span></button>';
  }
  function personaCardsHtml(p) {
    return personaCard('01', 'stats', 'Your record', 'Your win rate so far, and the sarcasm you trigger.')
      + personaCard('02', 'read', 'How Inlet sees you', 'Its honest read of you, and the model it keeps on Walrus.')
      + personaCard('03', 'advice', 'Its advice', 'A roast with a point. Open at your own risk.');
  }
  function personaDetailHtml(which, p) {
    if (which === 'stats') {
      var total = p.youW + p.youL;
      var rate = total ? Math.round(p.youW / total * 100) : 0;
      var h = '<div class="persona__dtitle">Your record</div>';
      if (total) {
        h += '<div class="persona__vs" style="margin-top:.8rem"><span class="n">' + rate + '%</span><span class="who">win rate</span></div>'
          + '<div class="persona__verdict">' + p.youW + '–' + p.youL + ' settled · ' + p.youW + ' right, ' + p.youL + ' wrong.</div>';
      } else {
        h += '<div class="persona__vs" style="margin-top:.8rem"><span class="n">0–0</span><span class="who">settled</span></div>'
          + '<div class="persona__verdict">No settled calls yet — make a few and Inlet judges them automatically as the matches end.</div>';
      }
      h += '<div class="persona__dlabel">Sarcasm you trigger</div>'
        + '<div class="persona__meter"><div class="persona__meterfill" style="width:0%" data-w="' + p.sarc + '"></div></div>'
        + '<div class="persona__verdict">' + p.sarc + '% · ' + esc(p.sarcLabel) + '</div>';
      if (p.breaker && p.breaker.text) {
        h += '<div class="persona__dlabel">The call that broke it · its sarcasm trigger</div>'
          + '<div class="persona__big">' + esc(p.breaker.text) + '</div>'
          + (p.breaker.blob_id ? '<div class="persona__blob">' + blobChip(p.breaker.blob_id) + '</div>' : '');
      }
      return h;
    }
    if (which === 'read') {
      return '<div class="persona__dtitle">How Inlet sees you</div>'
        + '<div class="persona__big" style="margin-top:.6rem">' + esc(p.feeling) + '</div>'
        + '<div class="inlet__railcap persona__doscap">Inlet’s model of you, rewritten on Walrus as you talk:</div>'
        + '<div class="inlet__profile" id="il-profile"><span class="inlet__muted">Loading…</span></div>';
    }
    // advice
    return '<div class="persona__dtitle">Its advice (such as it is)</div>'
      + '<div class="persona__big" style="margin-top:.6rem">' + esc(p.roast) + '</div>'
      + '<div class="persona__share">'
      +   '<button id="il-persona-x">Share to X</button>'
      +   '<button class="ghost" id="il-persona-again">Re-read me</button>'
      + '</div>';
  }
  function animateMeter(scope) {
    var fill = (scope || document).querySelector('.persona__meterfill');
    if (fill) requestAnimationFrame(function () { requestAnimationFrame(function () { fill.style.width = fill.getAttribute('data-w') + '%'; }); });
  }
  async function revealPersona() {
    if (!S.handle) return;
    var go = $('il-persona-go');
    if (go) { go.disabled = true; go.textContent = 'Reading your memories…'; }
    try {
      var mm = await api('/memories', { handle: S.handle });
      var lb = { rows: [] }; try { lb = await api('/leaderboard', {}); } catch (e) {}
      var p = computePersona(mm.memories, mm.record, lb.rows);
      PERSONA = p;
      $('il-persona-cards').innerHTML = personaCardsHtml(p);
      // The "proof it changed" (day one vs now) only appears once they ask to see the read.
      if ($('il-persona-arc')) $('il-persona-arc').hidden = false;
      closePersonaDetail(true);
      // mascot + bubble drift away first, then the report sheet rises up over them
      $('il-persona').classList.add('revealing');
      setTimeout(function () { $('il-persona-report').classList.add('open'); }, 180);
      if (go) { go.disabled = false; go.textContent = 'See how Inlet really sees you →'; }
    } catch (e) {
      if (go) { go.disabled = false; go.textContent = 'See how Inlet really sees you →'; }
    }
  }
  var PERSONA_DETAIL_T = null;
  function openPersonaDetail(which) {
    var p = PERSONA; if (!p) return;
    var detail = $('il-persona-detail'), panel = $('il-persona-detailpanel');
    if (!detail || !panel) return;
    clearTimeout(PERSONA_DETAIL_T);
    panel.innerHTML = personaDetailHtml(which, p);
    panel.scrollTop = 0;
    detail.hidden = false;
    requestAnimationFrame(function () { requestAnimationFrame(function () { detail.classList.add('open'); }); });
    if (which === 'stats') animateMeter(panel);
    if (which === 'read') renderProfile();
    if (which === 'advice') {
      var x = $('il-persona-x'), again = $('il-persona-again');
      if (x) x.addEventListener('click', sharePersonaToX);
      if (again) again.addEventListener('click', revealPersona);
    }
  }
  function closePersonaDetail(immediate) {
    var detail = $('il-persona-detail'); if (!detail) return;
    detail.classList.remove('open');
    clearTimeout(PERSONA_DETAIL_T);
    if (immediate) { detail.hidden = true; return; }
    PERSONA_DETAIL_T = setTimeout(function () { detail.hidden = true; }, 320);
  }
  function closePersona() {
    closePersonaDetail(true);
    $('il-persona-report').classList.remove('open');
    // hide the day-one-vs-now proof again until they re-open the read
    if ($('il-persona-arc')) $('il-persona-arc').hidden = true;
    if ($('il-arc')) { $('il-arc').hidden = true; $('il-arc').innerHTML = ''; }
    if ($('il-arc-toggle')) { $('il-arc-toggle').textContent = 'Show day one vs now →'; $('il-arc-toggle').setAttribute('aria-expanded', 'false'); }
    // let the sheet drop before the mascot fades back in, so the exit reverses cleanly
    setTimeout(function () { $('il-persona').classList.remove('revealing'); }, 180);
    renderPersonaIntro();
  }
  function sharePersonaToX() {
    var p = PERSONA; if (!p) return;
    var text = 'Inlet read all my World Cup 2026 predictions and judged me.\n\n'
      + 'Sarcasm I trigger: ' + p.sarc + '% (' + p.sarcLabel + ')\n'
      + 'Me vs the AI: ' + p.youW + '–' + p.youL + ' · it: ' + p.inletW + '–' + p.inletL + '\n\n'
      + '“' + p.roast + '”\n\nIt remembers everything — my memory lives on @WalrusProtocol.';
    var url = location.origin + '/work/inlet/tryinlet';
    window.open('https://twitter.com/intent/tweet?text=' + encodeURIComponent(text) + '&url=' + encodeURIComponent(url), '_blank', 'noopener');
  }

  // ===== MEMORIES MAP =======================================================
  // The Memory card flips to a force-directed graph of the user's memories
  // (Obsidian-style). Nodes are memories, sized by how connected they are;
  // links join memories that share significant words. Hover a node for its
  // 2-5 word title; click it to pin the blob id (linked to Walrus). Rendered
  // as a glowing additive canvas. All client-side, from the cached /memories.
  var MEM_LAST = [];
  var MEMFLIP_ON = false;
  var MAP_STOP = null;
  function stopMap() { if (MAP_STOP) { try { MAP_STOP(); } catch (e) {} MAP_STOP = null; } }
  var MMAP_STOP = (function () {
    var s = {}; ('the a an and or but if then else for to of in on at at by with from into over under as is are was were be been being it its this that these those they them their you your our we us not no do does did will would can could should may might must have has had user predicts prediction predicted think thinks said says claim claims about than more most very just like get got out off who what when where why how').split(/\s+/).forEach(function (w) { s[w] = 1; }); return s;
  })();
  function mmapTokens(t) {
    var out = {}, m = String(t || '').toLowerCase().match(/[a-z][a-z']{3,}/g) || [];
    m.forEach(function (w) { w = w.replace(/'/g, ''); if (w.length >= 4 && !MMAP_STOP[w]) out[w] = 1; });
    return out;
  }
  function mmapTitle(m) {
    var s = String(m.text || '');
    var q = s.match(/[“"']([^”"']{3,})[”"']/);
    var core = q ? q[1] : s.replace(/^SETTLED (HIT|MISS):?\s*/i, '').replace(/^the user\s+(?:[a-z']+\s+){0,2}/i, '');
    core = core.replace(/[—.,;:!?].*$/, '').trim();
    var words = core.split(/\s+/).filter(Boolean).slice(0, 5);
    var label = words.join(' ');
    if (m.source === 'settlement') label = (m.verdict === 'hit' ? 'HIT · ' : 'MISS · ') + label;
    return (label || 'memory').slice(0, 48);
  }
  function mmapColor(m) {
    if (m.source === 'settlement') return m.verdict === 'hit' ? '#39d98a' : '#ff5e57';
    if (m.source === 'panel') return '#b98bff';
    return '#4cc4ff';
  }
  function buildMemMap() {
    var host = $('il-mmap'); if (!host) return;
    var mems = (MEM_LAST || []).slice(0, 100);
    if (!mems.length) { stopMap(); host.innerHTML = '<div class="inlet__muted" style="margin:auto;text-align:center;padding:2rem 1rem">No memories to map yet. Make a few calls and they appear here as a constellation.</div>'; return; }
    stopMap();
    MAP_STOP = buildMemoryMap(host, mems);
  }
  function buildMemoryMap(host, mems) {
    host.innerHTML = '<div class="mmap-stage"><canvas class="mmap-canvas"></canvas><div class="mmap-hint">drag to spin · scroll to zoom · click a node</div></div>'
      + '<div class="mmap-foot" id="il-mmap-foot"><span class="inlet__muted">Hover a node for its memory · click to pin its blob id.</span></div>'
      + '<div class="mmap-legend"><span><i style="background:#4cc4ff"></i>prediction</span><span><i style="background:#39d98a"></i>settled hit</span><span><i style="background:#ff5e57"></i>settled miss</span><span><i style="background:#b98bff"></i>panel</span></div>';
    var stage = host.querySelector('.mmap-stage');
    var canvas = host.querySelector('.mmap-canvas');
    var foot = host.querySelector('#il-mmap-foot');
    var ctx = canvas.getContext('2d');
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var W = 0, H = 0, R = 1;
    function resize() {
      W = stage.clientWidth || 520; H = stage.clientHeight || 360;
      canvas.width = W * dpr; canvas.height = H * dpr;
      canvas.style.width = W + 'px'; canvas.style.height = H + 'px';
    }
    var nodes = mems.map(function (m, i) {
      return { i: i, m: m, title: mmapTitle(m), color: mmapColor(m), blob: m.blob_id || null, toks: mmapTokens(m.text), bx: 0, by: 0, bz: 0, sx: 0, sy: 0, depth: 0, deg: 0, r: 3 };
    });
    var links = [];
    for (var i = 0; i < nodes.length; i++) {
      for (var j = i + 1; j < nodes.length; j++) {
        var a = nodes[i].toks, b = nodes[j].toks, shared = 0;
        for (var k in a) if (b[k]) shared++;
        if (shared >= 2) { links.push({ a: i, b: j, w: shared }); nodes[i].deg++; nodes[j].deg++; }
      }
    }
    if (links.length > 900) { links.sort(function (p, q) { return q.w - p.w; }); links = links.slice(0, 900); }
    nodes.forEach(function (n) { n.r = 2.4 + Math.min(7, n.deg * 0.55); });
    // distribute the memories evenly over a sphere (Fibonacci sphere) — the globe
    var N = nodes.length, GA = Math.PI * (3 - Math.sqrt(5));
    nodes.forEach(function (n, idx) {
      var y = N > 1 ? 1 - (idx / (N - 1)) * 2 : 0;
      var rad = Math.sqrt(Math.max(0, 1 - y * y)), th = idx * GA;
      n.bx = Math.cos(th) * rad; n.by = y; n.bz = Math.sin(th) * rad;
    });
    var rotY = 0.4, rotX = -0.32, zoom = 1, spin = 0.0022, raf = null;
    var hover = null, selected = null, dragging = false, lastX = 0, lastY = 0, vY = spin, vX = 0;
    var cosY = 1, sinY = 0, cosX = 1, sinX = 0;
    function rot(x, y, z) {
      var x1 = x * cosY + z * sinY, z1 = -x * sinY + z * cosY, y1 = y;
      var y2 = y1 * cosX - z1 * sinX, z2 = y1 * sinX + z1 * cosX;
      return [W / 2 + x1 * R, H / 2 + y2 * R, z2];
    }
    function project() {
      R = Math.min(W, H) * 0.42 * zoom;
      cosY = Math.cos(rotY); sinY = Math.sin(rotY); cosX = Math.cos(rotX); sinX = Math.sin(rotX);
      nodes.forEach(function (n) { var p = rot(n.bx, n.by, n.bz); n.sx = p[0]; n.sy = p[1]; n.depth = p[2]; });
    }
    // square-grid texture behind the globe
    function gridBg() {
      ctx.fillStyle = '#0b0e14'; ctx.fillRect(0, 0, W, H);
      ctx.strokeStyle = 'rgba(255,255,255,0.045)'; ctx.lineWidth = 1;
      var s = 26; ctx.beginPath();
      for (var x = (W / 2) % s; x < W; x += s) { ctx.moveTo(x + 0.5, 0); ctx.lineTo(x + 0.5, H); }
      for (var y = (H / 2) % s; y < H; y += s) { ctx.moveTo(0, y + 0.5); ctx.lineTo(W, y + 0.5); }
      ctx.stroke();
    }
    // sphere body + lat/long graticule so it reads as a globe
    function globe() {
      var g = ctx.createRadialGradient(W / 2 - R * 0.25, H / 2 - R * 0.3, R * 0.1, W / 2, H / 2, R);
      g.addColorStop(0, 'rgba(40,80,95,0.22)'); g.addColorStop(1, 'rgba(10,16,24,0)');
      ctx.fillStyle = g; ctx.beginPath(); ctx.arc(W / 2, H / 2, R, 0, 7); ctx.fill();
      ctx.strokeStyle = 'rgba(125,205,215,0.10)'; ctx.lineWidth = 1;
      var la, lo, p, st;
      for (la = -60; la <= 60; la += 30) {
        var lr = la * Math.PI / 180; ctx.beginPath(); st = false;
        for (lo = 0; lo <= 360; lo += 12) { var rr1 = lo * Math.PI / 180; p = rot(Math.cos(lr) * Math.cos(rr1), Math.sin(lr), Math.cos(lr) * Math.sin(rr1)); if (!st) { ctx.moveTo(p[0], p[1]); st = true; } else ctx.lineTo(p[0], p[1]); }
        ctx.stroke();
      }
      for (lo = 0; lo < 180; lo += 30) {
        var rr2 = lo * Math.PI / 180; ctx.beginPath(); st = false;
        for (la = -90; la <= 90; la += 12) { var lr2 = la * Math.PI / 180; p = rot(Math.cos(lr2) * Math.cos(rr2), Math.sin(lr2), Math.cos(lr2) * Math.sin(rr2)); if (!st) { ctx.moveTo(p[0], p[1]); st = true; } else ctx.lineTo(p[0], p[1]); }
        ctx.stroke();
      }
      ctx.strokeStyle = 'rgba(130,210,220,0.16)'; ctx.lineWidth = 1.2; ctx.beginPath(); ctx.arc(W / 2, H / 2, R, 0, 7); ctx.stroke();
    }
    function roundRect(c, x, y, w, h, r) { c.beginPath(); c.moveTo(x + r, y); c.arcTo(x + w, y, x + w, y + h, r); c.arcTo(x + w, y + h, x, y + h, r); c.arcTo(x, y + h, x, y, r); c.arcTo(x, y, x + w, y, r); c.closePath(); }
    function draw() {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.globalCompositeOperation = 'source-over';
      gridBg(); globe();
      ctx.globalCompositeOperation = 'lighter';
      ctx.lineWidth = Math.max(0.4, 0.6 * zoom);
      links.forEach(function (l) {
        var A = nodes[l.a], B = nodes[l.b];
        var on = selected && (l.a === selected.i || l.b === selected.i);
        var dep = (A.depth + B.depth) / 2, fade = 0.18 + (dep + 1) / 2 * 0.24;
        ctx.strokeStyle = on ? 'rgba(140,240,220,0.75)' : 'rgba(95,215,200,' + fade.toFixed(3) + ')';
        ctx.beginPath(); ctx.moveTo(A.sx, A.sy); ctx.lineTo(B.sx, B.sy); ctx.stroke();
      });
      var order = nodes.slice().sort(function (p, q) { return p.depth - q.depth; });
      order.forEach(function (nd) {
        var dz = (nd.depth + 1) / 2, rr = nd.r * (0.5 + dz * 0.9) * zoom;
        var g = ctx.createRadialGradient(nd.sx, nd.sy, 0, nd.sx, nd.sy, rr * 3.2);
        g.addColorStop(0, nd.color); g.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.globalAlpha = 0.35 + dz * 0.6; ctx.fillStyle = g;
        ctx.beginPath(); ctx.arc(nd.sx, nd.sy, rr * 3.2, 0, 7); ctx.fill();
      });
      ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
      order.forEach(function (nd) {
        var dz = (nd.depth + 1) / 2, rr = nd.r * (0.5 + dz * 0.9) * zoom;
        ctx.fillStyle = 'rgba(255,255,255,' + (0.4 + dz * 0.55).toFixed(2) + ')';
        ctx.beginPath(); ctx.arc(nd.sx, nd.sy, Math.max(0.8, rr * 0.5), 0, 7); ctx.fill();
      });
      // selected node: a pulsing highlight ring (animates even while the globe is frozen)
      if (selected) {
        var srr = selected.r * (0.5 + (selected.depth + 1) / 2 * 0.9) * zoom;
        var pulse = (Math.sin(performance.now() * 0.005) + 1) / 2;
        ctx.globalCompositeOperation = 'lighter';
        ctx.strokeStyle = 'rgba(170,255,240,' + (0.3 + 0.5 * pulse).toFixed(2) + ')';
        ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(selected.sx, selected.sy, srr + 5 + pulse * 7, 0, 7); ctx.stroke();
        ctx.globalCompositeOperation = 'source-over';
      }
      var hl = hover || selected;
      if (hl) {
        var hrr = hl.r * (0.5 + (hl.depth + 1) / 2 * 0.9) * zoom;
        if (hl !== selected) { ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.arc(hl.sx, hl.sy, hrr + 4, 0, 7); ctx.stroke(); }
        var label = hl.title;
        ctx.font = '600 12px ' + (getComputedStyle(document.body).fontFamily || 'sans-serif');
        var tw = ctx.measureText(label).width + 12;
        var llx = Math.min(Math.max(hl.sx + 8, 4), W - tw - 4), lly = Math.max(hl.sy - 24, 2);
        ctx.fillStyle = 'rgba(8,10,16,0.9)'; ctx.strokeStyle = 'rgba(255,255,255,0.2)'; ctx.lineWidth = 1;
        roundRect(ctx, llx, lly, tw, 18, 5); ctx.fill(); ctx.stroke();
        ctx.fillStyle = '#eafffb'; ctx.fillText(label, llx + 6, lly + 13);
      }
    }
    function loop() {
      // Auto-spin only when idle: a selected node freezes the globe; dragging takes over.
      if (!dragging && !selected) { rotY += vY; rotX += vX; vY += (spin - vY) * 0.04; vX *= 0.92; }
      project(); draw(); raf = requestAnimationFrame(loop);
    }
    function nodeAt(sx, sy) {
      var best = null, bdist = Infinity;
      for (var i = 0; i < nodes.length; i++) {
        var nd = nodes[i], dx = nd.sx - sx, dy = nd.sy - sy, d = dx * dx + dy * dy;
        var rr = nd.r * (0.5 + (nd.depth + 1) / 2 * 0.9) * zoom + 7;
        if (d <= Math.max(180, rr * rr) && d < bdist) { best = nd; bdist = d; }
      }
      return best;
    }
    function showFoot(nd) {
      if (!nd) { foot.innerHTML = '<span class="inlet__muted">Hover a node for its memory · click to pin its blob id.</span>'; return; }
      var chip = nd.blob ? blobChip(nd.blob) : '<span class="inlet__muted">not yet on Walrus</span>';
      foot.innerHTML = '<span class="mmap-foottitle">' + esc(nd.title) + '</span> <span class="mmap-footblob">' + chip + '</span>';
    }
    function rel(e) { var r = canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; }
    function onMove(e) {
      var p = rel(e);
      if (dragging) {
        e.stopPropagation();
        var dx = p[0] - lastX, dy = p[1] - lastY;
        rotY += dx * 0.006; rotX += dy * 0.006;
        vY = dx * 0.006; vX = dy * 0.0006; lastX = p[0]; lastY = p[1];
        return;
      }
      var nd = nodeAt(p[0], p[1]); if (nd !== hover) { hover = nd; canvas.style.cursor = nd ? 'pointer' : 'grab'; }
    }
    function onDown(e) { e.stopPropagation(); var p = rel(e); var nd = nodeAt(p[0], p[1]); if (nd) { selected = nd; showFoot(nd); } else { selected = null; showFoot(null); } dragging = true; lastX = p[0]; lastY = p[1]; canvas.style.cursor = 'grabbing'; try { canvas.setPointerCapture(e.pointerId); } catch (x) {} }
    function onUp() { dragging = false; canvas.style.cursor = hover ? 'pointer' : 'grab'; }
    function onWheel(e) { e.preventDefault(); e.stopPropagation(); zoom = Math.min(3, Math.max(0.6, zoom * (e.deltaY < 0 ? 1.1 : 0.9))); }
    canvas.addEventListener('pointermove', onMove);
    canvas.addEventListener('pointerdown', onDown);
    window.addEventListener('pointerup', onUp);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    var ro = ('ResizeObserver' in window) ? new ResizeObserver(resize) : null;
    resize(); if (ro) ro.observe(stage);
    loop();
    return function stop() {
      if (raf) cancelAnimationFrame(raf);
      canvas.removeEventListener('pointermove', onMove);
      canvas.removeEventListener('pointerdown', onDown);
      window.removeEventListener('pointerup', onUp);
      canvas.removeEventListener('wheel', onWheel);
      if (ro) ro.disconnect();
    };
  }
  function setMemFlip(on) {
    var f = $('il-memflip'); if (!f) return;
    MEMFLIP_ON = on;
    f.classList.toggle('flipped', on);
    var b = $('il-memflip-btn'); if (b) b.setAttribute('aria-pressed', on ? 'true' : 'false');
    if (on) buildMemMap(); else stopMap();
  }
  function toggleMemMap() { setMemFlip(!MEMFLIP_ON); }
  function closeMemMap() { if (MEMFLIP_ON) setMemFlip(false); else stopMap(); }

  function switchUser() {
    S.handle = ''; S.history = []; demoMem = []; demoProfile = []; localStorage.removeItem('inlet_handle');
    $('il-msgs').innerHTML = '';
    $('il-mems').innerHTML = '<span class="inlet__muted">Nothing remembered yet.</span>';
    PERSONA = null;
    MEM_LAST = []; closeMemMap();
    if ($('il-persona-cards')) $('il-persona-cards').innerHTML = '';
    closePersonaDetail(true);
    if ($('il-persona')) $('il-persona').classList.remove('revealing');
    if ($('il-persona-report')) $('il-persona-report').classList.remove('open');
    if ($('il-persona-go')) { var g = $('il-persona-go'); g.disabled = false; g.textContent = 'See how Inlet really sees you →'; }
    $('il-lb').innerHTML = '<span class="inlet__muted">Nothing settled yet. Records appear as real matches end.</span>';
    if ($('il-persona-arc')) $('il-persona-arc').hidden = true;
    if ($('il-arc')) { $('il-arc').hidden = true; $('il-arc').innerHTML = ''; }
    if ($('il-arc-toggle')) { $('il-arc-toggle').textContent = 'Show day one vs now →'; $('il-arc-toggle').setAttribute('aria-expanded', 'false'); }
    $('il-record').hidden = true;
    LOADED.prof = false; LOADED.lb = false; LOADED.arc = false;
    ACTIVE = 0; updateDots(0); updateArrows(0);
    $('il-app').classList.remove('on'); $('il-connect').style.display = '';
    $('il-whorow').hidden = true;
    $('il-handle').value = ''; $('il-handle').focus(); $('il-status').textContent = '';
  }

  // --- The lineup: a coverflow carousel of soft cards --------------------------
  // The active card is centred and sharp; its neighbours sit behind it on both
  // sides, scaled down and dimmed, peeking out. Arrows, dots, swipe, a horizontal
  // wheel, or a tap on a side card bring the next one forward.
  var LOADED = { prof: false, lb: false, arc: false };
  var ACTIVE = 0;
  var INTERACTIVE = false;
  function stageCards() { return Array.prototype.slice.call(document.querySelectorAll('#il-stage .ilcard')); }

  // Nearest signed distance on a ring of n cards (… -2 -1 0 +1 +2 …), so the
  // shelf loops endlessly: 1-2-3-4-5-1-2-… with cards tiling the full width.
  function circDist(i, active, n) {
    var d = ((i - active) % n + n) % n;     // 0 .. n-1
    if (d > n / 2) d -= n;                   // fold to -n/2 .. n/2
    return d;
  }
  function layoutStage(active) {
    var cards = stageCards(), n = cards.length;
    cards.forEach(function (c, i) {
      // The active card is wide and sharp. Only the immediate prev/next peek out
      // (~28% of their width), dimmed and blurred; cards further round the loop
      // hide behind it. x is a % of the card's own width — at scale 0.84 an offset
      // of 32% leaves about 28% of the neighbour showing past the active edge.
      var d = circDist(i, active, n), ad = Math.abs(d), x, scale, opacity, z, blur;
      if (ad === 0) { x = 0; scale = 1; opacity = 1; z = 40; blur = 0; }
      else if (ad === 1) { x = d > 0 ? 32 : -32; scale = 0.84; opacity = 0.55; z = 30; blur = 2.4; }
      else { x = d > 0 ? 52 : -52; scale = 0.8; opacity = 0; z = 10; blur = 3; }
      // A card that jumps the seam (e.g. far-left wrapping to far-right) must not
      // glide across the whole shelf — snap it into place without a transition.
      var wrap = (c._d !== undefined && Math.abs(d - c._d) > 1);
      if (wrap) c.style.transition = 'none';
      c.style.transform = 'translateX(calc(-50% + ' + x + '%)) scale(' + scale + ')';
      c.style.opacity = String(opacity);
      c.style.zIndex = String(z);
      c.style.filter = blur ? ('blur(' + blur + 'px)') : 'none';
      if (wrap) { void c.offsetWidth; c.style.transition = ''; }
      c._d = d;
      c.setAttribute('aria-hidden', d === 0 ? 'false' : 'true');
      c.classList.toggle('is-active', d === 0);
    });
  }
  function setActive(i, focusChat) {
    var cards = stageCards(), n = cards.length;
    ACTIVE = ((i % n) + n) % n;   // wrap around — the shelf is a loop
    layoutStage(ACTIVE);
    updateDots(ACTIVE);
    updateArrows(ACTIVE);
    onActiveCard(ACTIVE);
    if (focusChat && cards[ACTIVE] && cards[ACTIVE].dataset.card === 'chat') {
      var inp = $('il-input'); if (inp) { try { inp.focus({ preventScroll: true }); } catch (e) { inp.focus(); } }
    }
  }

  function buildDots() {
    var dots = $('il-dots'); var cards = stageCards(); if (!dots) return;
    dots.innerHTML = '';
    cards.forEach(function (c, i) {
      var b = document.createElement('button');
      b.className = 'shelfdot' + (i === ACTIVE ? ' on' : '');
      b.type = 'button';
      b.setAttribute('aria-label', c.getAttribute('aria-label') || ('Card ' + (i + 1)));
      b.addEventListener('click', function () { setActive(i); });
      dots.appendChild(b);
    });
  }
  function updateDots(i) { var dots = $('il-dots'); if (!dots) return; var kids = dots.children; for (var k = 0; k < kids.length; k++) kids[k].classList.toggle('on', k === i); }
  function updateArrows(i) {
    // The shelf loops, so the arrows are always live.
    if ($('il-prev')) $('il-prev').disabled = false;
    if ($('il-next')) $('il-next').disabled = false;
  }
  function onActiveCard(i) {
    var cards = stageCards(); var key = cards[i] && cards[i].dataset.card;
    if (key === 'groups' && !S.groups) loadGroups();
    if (key === 'prof' && !LOADED.prof) { LOADED.prof = true; renderPersonaIntro(); }
    if (key === 'lb') {
      if (!LOADED.lb) { LOADED.lb = true; loadLeaderboard(); }
      // Refresh the agent board every time the card comes forward so a win rate that
      // settled while you were elsewhere shows up without a manual reload.
      var ta = $('il-lbtab-agents');
      if (ta && ta.classList.contains('is-on')) loadAgents();
    }
    if (key !== 'mem') closeMemMap();
  }

  (function wireStage() {
    var stage = $('il-stage'); if (!stage) return;
    var down = false, sx = 0, sy = 0, moved = false;
    // Tap a non-active card to bring it forward (capture phase, so the inner buttons
    // do not fire). A click that ended a drag is swallowed.
    stage.addEventListener('click', function (e) {
      if (moved) { moved = false; e.preventDefault(); e.stopPropagation(); return; }
      var card = e.target.closest && e.target.closest('.ilcard');
      if (!card) return;
      var idx = stageCards().indexOf(card);
      if (idx !== -1 && idx !== ACTIVE) { e.preventDefault(); e.stopPropagation(); setActive(idx); }
    }, true);
    // Swipe (touch) and drag (mouse) — horizontal only.
    stage.addEventListener('pointerdown', function (e) { down = true; moved = false; sx = e.clientX; sy = e.clientY; });
    stage.addEventListener('pointermove', function (e) { if (down && Math.abs(e.clientX - sx) > 8) moved = true; });
    window.addEventListener('pointerup', function (e) {
      if (!down) return; down = false;
      if (!INTERACTIVE) return;
      var dx = e.clientX - sx, dy = e.clientY - sy;
      if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy)) setActive(ACTIVE + (dx < 0 ? 1 : -1), true);
    });
    // Horizontal wheel (trackpad swipe) steps one card; vertical wheel is left to
    // scroll the active card's content.
    var wlock = false;
    stage.addEventListener('wheel', function (e) {
      if (Math.abs(e.deltaX) <= Math.abs(e.deltaY) || Math.abs(e.deltaX) < 18) return;
      if (!INTERACTIVE) return;
      e.preventDefault();
      if (wlock) return; wlock = true; setTimeout(function () { wlock = false; }, 420);
      setActive(ACTIVE + (e.deltaX > 0 ? 1 : -1));
    }, { passive: false });
    // Arrow keys when the carousel has focus.
    stage.addEventListener('keydown', function (e) {
      if (e.key === 'ArrowRight') { e.preventDefault(); setActive(ACTIVE + 1, true); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); setActive(ACTIVE - 1, true); }
    });
    if ($('il-prev')) $('il-prev').addEventListener('click', function () { setActive(ACTIVE - 1, true); });
    if ($('il-next')) $('il-next').addEventListener('click', function () { setActive(ACTIVE + 1, true); });
    window.addEventListener('resize', function () { layoutStage(ACTIVE); });
  })();

  function flagHtml(name) {
    var code = FLAG[String(name || '').toLowerCase()];
    return code ? '<span class="fi fi-' + code + '"></span>' : '<span class="scout__noflag"></span>';
  }
  var FLAG = {
    'mexico': 'mx', 'south africa': 'za', 'south korea': 'kr', 'czechia': 'cz',
    'canada': 'ca', 'bosnia-herzegovina': 'ba', 'qatar': 'qa', 'switzerland': 'ch',
    'brazil': 'br', 'morocco': 'ma', 'haiti': 'ht', 'scotland': 'gb-sct',
    'united states': 'us', 'paraguay': 'py', 'australia': 'au', 'turkey': 'tr',
    'germany': 'de', 'curaçao': 'cw', 'ivory coast': 'ci', 'ecuador': 'ec',
    'netherlands': 'nl', 'japan': 'jp', 'sweden': 'se', 'tunisia': 'tn',
    'belgium': 'be', 'egypt': 'eg', 'iran': 'ir', 'new zealand': 'nz',
    'spain': 'es', 'cape verde islands': 'cv', 'saudi arabia': 'sa', 'uruguay': 'uy',
    'france': 'fr', 'senegal': 'sn', 'iraq': 'iq', 'norway': 'no',
    'argentina': 'ar', 'algeria': 'dz', 'austria': 'at', 'jordan': 'jo',
    'portugal': 'pt', 'congo dr': 'cd', 'uzbekistan': 'uz', 'colombia': 'co',
    'england': 'gb-eng', 'croatia': 'hr', 'ghana': 'gh', 'panama': 'pa',
  };
  function ord(n) { var s = ['th', 'st', 'nd', 'rd'], v = n % 100; return n + (s[(v - 20) % 10] || s[v] || s[0]); }

  async function loadGroups() {
    try { var out = await api('/groups', {}); S.groups = out.groups || []; renderGroups(); }
    catch (e) { $('il-grp-list').innerHTML = '<div class="scout__soon">Could not load groups: ' + esc(e.message) + '</div>'; }
  }
  function renderGroups() {
    var list = $('il-grp-list'); list.innerHTML = '';
    (S.groups || []).forEach(function (g) { list.appendChild(groupCard(g)); });
  }
  function groupCard(g) {
    var el = document.createElement('div'); el.className = 'scout__gcard'; el.dataset.grp = g.group;
    var rows = g.teams.map(function (t) {
      return '<button class="scout__country" data-team="' + esc(t.name) + '" data-grp="' + esc(g.group) + '">'
        + '<span class="scout__rank">' + t.position + '</span>'
        + flagHtml(t.name)
        + '<span class="scout__cname">' + esc(t.name) + '</span>'
        + '<span class="scout__cpts">' + (t.played ? t.points + ' pts' : '—') + '</span>'
        + '<span class="scout__cchev">›</span>'
        + '</button>';
    }).join('');
    el.innerHTML = '<div class="scout__ghd">Group ' + esc(g.group) + '<button class="ask" type="button">Ask Inlet ›</button></div><div class="scout__glist">' + rows + '</div>';
    el.querySelector('.ask').addEventListener('click', function (e) { e.stopPropagation(); askSubject({ type: 'group', name: g.group }); });
    el.querySelectorAll('.scout__country').forEach(function (b) {
      b.addEventListener('click', function () { showTeam(b.dataset.team, b.dataset.grp); });
    });
    return el;
  }

  function findTeam(name, grp) {
    var g = (S.groups || []).find(function (x) { return x.group === grp; });
    return g ? (g.teams.find(function (t) { return t.name === name; }) || null) : null;
  }
  function statBox(n, l) { return '<div class="scout__stat"><div class="scout__statn">' + esc(String(n)) + '</div><div class="scout__statl">' + esc(l) + '</div></div>'; }
  function showTeam(name, grp) {
    var t = findTeam(name, grp); if (!t) return;
    var matches = (t.matches || []).filter(function (m) { return m.finished; });
    var mhtml = matches.length ? matches.map(function (m) {
      var verb = m.result === 'W' ? 'beat' : (m.result === 'D' ? 'drew' : 'lost to');
      return '<div class="scout__match"><span class="scout__rchip ' + m.result + '">' + m.result + '</span><span>' + esc(verb) + ' ' + esc(m.opponent) + ' ' + m.gf + '–' + m.ga + ' (' + (m.home ? 'H' : 'A') + ')</span></div>';
    }).join('') : '<div class="scout__match"><span>No matches played yet.</span></div>';
    var card = $('il-grp-team');
    card.innerHTML =
      '<button class="scout__tcback" id="il-tc-back">‹ Back to groups</button>'
      + '<div class="scout__tctop">' + flagHtml(t.name) + '<div><div class="scout__tcname">' + esc(t.name) + '</div><div class="scout__tcsub">Group ' + esc(grp) + ' · ' + ord(t.position) + ' place</div></div></div>'
      + '<div class="scout__stats">' + statBox(t.position + '/4', 'Position') + statBox(t.played ? t.winRate + '%' : '—', 'Win rate') + statBox(t.gf, 'Goals for') + statBox((t.gd >= 0 ? '+' : '') + t.gd, 'Goal diff') + '</div>'
      + '<div class="scout__tclabel">Record</div><div class="scout__match"><span>' + t.won + 'W · ' + t.drawn + 'D · ' + t.lost + 'L — ' + t.points + ' pts from ' + t.played + ' played</span></div>'
      + '<div class="scout__tclabel">Matches</div>' + mhtml
      + '<div class="scout__tcask"><button id="il-tc-askteam">Ask Inlet about ' + esc(t.name) + ' ›</button><button class="ghost" id="il-tc-askgrp">About Group ' + esc(grp) + '</button></div>';
    card.hidden = false;
    $('il-tc-back').addEventListener('click', hideTeam);
    $('il-tc-askteam').addEventListener('click', function () { askSubject({ type: 'team', name: t.name }); });
    $('il-tc-askgrp').addEventListener('click', function () { askSubject({ type: 'group', name: grp }); });
  }
  function hideTeam() { var c = $('il-grp-team'); if (c) { c.hidden = true; c.innerHTML = ''; } }

  // "Ask Inlet" from a group/team slides back to the chat card and sends the question.
  function askSubject(subj) {
    hideTeam();
    setActive(0, true);
    var q = subj.type === 'group'
      ? ('How do you see Group ' + subj.name + ' shaking out?')
      : ('What\'s your read on ' + subj.name + '\'s chances?');
    var input = $('il-input');
    if (input) input.value = q;
    if (typeof send === 'function') send();
  }

  $('il-start').addEventListener('click', start);
  $('il-wallet').addEventListener('click', connectWallet);
  $('il-wpick-close').addEventListener('click', closeWalletPicker);
  $('il-wpick').addEventListener('click', function (e) { if (e.target === this) closeWalletPicker(); });
  $('il-send').addEventListener('click', send);
  $('il-panel').addEventListener('click', panel);
  $('il-refresh').addEventListener('click', refreshAll);
  $('il-arc-toggle').addEventListener('click', function () {
    var el = $('il-arc'), btn = $('il-arc-toggle'); if (!el) return;
    var show = el.hidden;
    el.hidden = !show;
    btn.textContent = show ? 'Hide day one vs now' : 'Show day one vs now →';
    btn.setAttribute('aria-expanded', show ? 'true' : 'false');
    if (show) renderArc();
  });
  $('il-memflip-btn').addEventListener('click', function () { setMemFlip(true); });
  $('il-memflip-back').addEventListener('click', function () { setMemFlip(false); });
  $('il-switch').addEventListener('click', switchUser);
  // Record card: Players ⇄ AI Models toggle.
  if ($('il-lbtab-players')) $('il-lbtab-players').addEventListener('click', function () { lbTab('players'); });
  if ($('il-lbtab-agents')) $('il-lbtab-agents').addEventListener('click', function () { lbTab('agents'); });
  // Identity: tap the name to reveal the shared-memories toggle (sits beside Switch).
  if ($('il-who-btn')) $('il-who-btn').addEventListener('click', function () {
    var pop = $('il-sharepop'); if (pop) pop.hidden = !pop.hidden;
  });
  if ($('il-share-toggle')) $('il-share-toggle').addEventListener('change', function () { setSharingPref(this.checked); });
  $('il-persona-go').addEventListener('click', revealPersona);
  $('il-persona-back').addEventListener('click', closePersona);
  // 3-card series: click a card to open its full text over a blurred backdrop
  $('il-persona-cards').addEventListener('click', function (e) {
    var card = e.target.closest('.persona__card');
    if (card && card.dataset.detail) openPersonaDetail(card.dataset.detail);
  });
  $('il-persona-detailclose').addEventListener('click', function () { closePersonaDetail(); });
  $('il-persona-detail').addEventListener('click', function (e) {
    if (e.target === this) closePersonaDetail(); // click the blurred backdrop, not the panel
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && $('il-persona-detail') && !$('il-persona-detail').hidden) closePersonaDetail();
  });
  // AI-model detail modal: close button, backdrop click, and Escape.
  if ($('il-agentmodal-close')) $('il-agentmodal-close').addEventListener('click', function () { hideAgentDetail(); });
  if ($('il-agentmodal')) $('il-agentmodal').addEventListener('click', function (e) {
    if (e.target === this) hideAgentDetail(); // backdrop, not the panel
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && $('il-agentmodal') && !$('il-agentmodal').hidden) hideAgentDetail();
  });
  $('il-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') send(); });
  $('il-handle').addEventListener('keydown', (e) => { if (e.key === 'Enter') start(); });

  loadToday();
  if (S.handle) { $('il-handle').value = S.handle; showApp(); refreshMemory(); loadGroups(); loadDigest(); }
})();
