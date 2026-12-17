// Phone remote: a small HTTP server on the local network that serves a web
// remote (remote.html) and lets it control the player in the main window.
// Every API call needs the pairing token, which only reaches a phone through
// the QR code in the pairing window.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const createCatalog = require('./catalog');
const createLibrary = require('./library');

const DEFAULT_PORT = 47820;
const TICK_MS = 1000;

const newToken = () => crypto.randomBytes(16).toString('hex');

// Private-network IPv4 addresses, likeliest home Wi-Fi/Ethernet first
function lanAddresses() {
  const VIRTUAL = /vEthernet|VirtualBox|VMware|WSL|Hyper-V|Loopback|Bluetooth|docker|Npcap|VPN|NordLynx|Hamachi|TAP-/i;
  const out = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      if (a.internal || a.address.startsWith('169.254.')) continue;
      let rank = /^192\.168\./.test(a.address) ? 0
        : /^10\./.test(a.address) ? 1
        : /^172\.(1[6-9]|2\d|3[01])\./.test(a.address) ? 2
        : 3;
      if (VIRTUAL.test(name)) rank += 10;
      out.push({ ip: a.address, name, rank });
    }
  }
  out.sort((x, y) => x.rank - y.rank);
  // Hide VPN/VM adapters unless there's nothing else
  const real = out.filter((a) => a.rank < 10);
  return real.length ? real : out;
}

// The PC's name on the local network (e.g. desktop-abdi.local), which stays the
// same when the router hands out a new IP. Windows answers for it over mDNS.
function localName() {
  const name = os.hostname().toLowerCase();
  return /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(name) ? `${name}.local` : null;
}

function tokenMatches(given, token) {
  if (typeof given !== 'string' || given.length !== token.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(token));
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const posInt = (v) => { const n = Number(v); return Number.isInteger(n) && n >= 0 && n < 1e8 ? n : null; };

// What the main window is on, from its address: /watch/movie/ID or /watch/tv/ID?season=S&episode=E
function parseNow(pageUrl) {
  try {
    const u = new URL(pageUrl);
    const m = /^\/watch\/(movie|tv)\/(\d+)/.exec(u.pathname);
    if (!m) return null;
    const now = { type: m[1], id: +m[2] };
    if (now.type === 'tv') {
      now.season = posInt(u.searchParams.get('season')) || 1;
      now.episode = posInt(u.searchParams.get('episode')) || 1;
    }
    return now;
  } catch {
    return null;
  }
}

module.exports = function createRemote({ home, configPath, assetsDir, getWebContents, readPlayback, getMeta, getColors, onClientsChanged, onInput }) {
  let config = { enabled: false, token: newToken(), port: DEFAULT_PORT };
  let portIsSaved = false;
  try {
    const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    config = { ...config, ...saved };
    portIsSaved = !!saved.port && !!saved.enabled;
  } catch {}
  const save = () => {
    try {
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
    } catch (err) { console.error('Remote: could not save config', err); }
  };

  let server = null;
  const clients = new Set();
  let timer = null;
  let ticking = false;
  let tickCount = 0;
  let colors = null;

  const notifyClients = () => onClientsChanged?.(clients.size);
  const getKey = () => config.tmdbKey || process.env.TINYWATCH_TMDB_KEY || createCatalog.DEFAULT_KEY;
  const catalog = createCatalog(getKey);
  const library = createLibrary({ getWebContents, catalog });

  function watchUrl({ type, id, season, episode }) {
    if (type === 'movie') return `${home}/watch/movie/${id}`;
    return `${home}/watch/tv/${id}?season=${season}&episode=${episode}`;
  }

  // ---- State pushed to phones ----

  // The player is opened with ?time=<seconds> when there's a saved position
  function resumeTime(frameUrl) {
    try {
      const t = Number(new URL(frameUrl).searchParams.get('time'));
      return Number.isFinite(t) && t > 0 ? Math.floor(t) : null;
    } catch {
      return null;
    }
  }

  async function snapshot() {
    const pb = await readPlayback();
    const meta = getMeta(pb);
    const wc = getWebContents();
    const now = wc && !wc.isDestroyed() ? parseNow(wc.getURL()) : null;
    const state = { ...meta, hasVideo: !!pb, now, catalog: !!getKey(), host: localName(), colors };
    if (pb) Object.assign(state, { t: pb.t, d: pb.d, paused: pb.paused, volume: pb.volume, muted: pb.muted });
    if (pb?.resume) state.resume = { at: resumeTime(pb.url) };
    return state;
  }

  function send(res, state) {
    res.write(`data: ${JSON.stringify(state)}\n\n`);
  }

  async function broadcast() {
    if (ticking || !clients.size) return;
    ticking = true;
    try {
      // Theme colours rarely change; re-read them every few seconds
      if (tickCount++ % 5 === 0) colors = (await getColors()) || colors;
      const state = await snapshot();
      for (const res of clients) send(res, state);
    } catch {} finally {
      ticking = false;
    }
  }

  function startTicking() {
    if (!timer) timer = setInterval(broadcast, TICK_MS);
  }
  function stopTicking() {
    if (timer && !clients.size) { clearInterval(timer); timer = null; }
  }

  // ---- Commands ----

  async function run(cmd, value) {
    const wc = getWebContents();
    if (!wc || wc.isDestroyed()) return;
    onInput?.();

    if (cmd === 'back') {
      if (wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
      return;
    }
    if (cmd === 'home') {
      wc.loadURL(home);
      return;
    }
    if (cmd === 'open') {
      // value: { type: 'movie' | 'tv', id, season?, episode? }
      const v = value && typeof value === 'object' ? value : {};
      const id = posInt(v.id);
      if (!id || (v.type !== 'movie' && v.type !== 'tv')) return;
      const target = { type: v.type, id, season: posInt(v.season) ?? 1, episode: posInt(v.episode) || 1 };
      wc.loadURL(watchUrl(target));
      return;
    }
    if (cmd === 'nextEp' || cmd === 'prevEp') {
      const now = parseNow(wc.getURL());
      if (now?.type !== 'tv') return;
      const to = await catalog.neighbour(now.id, now.season, now.episode, cmd === 'nextEp' ? 1 : -1).catch(() => null);
      if (to) wc.loadURL(watchUrl({ type: 'tv', id: now.id, ...to }));
      return;
    }

    const pb = await readPlayback();
    if (!pb) return;

    // Answer the player's "Resume watching?" panel; play while it's up means Continue
    if (cmd === 'resume' || cmd === 'startOver' || (pb.resume && (cmd === 'toggle' || cmd === 'play'))) {
      const label = cmd === 'startOver' ? 'Start over' : 'Continue';
      await pb.frame.executeJavaScript(`(() => {
        const b = [...document.querySelectorAll('button')].find((b) => b.offsetParent !== null && b.innerText.trim() === ${JSON.stringify(label)});
        if (b) b.click();
      })()`, true).catch(() => {});
      return;
    }

    const n = num(value);
    let js;
    switch (cmd) {
      case 'toggle': js = 'v.paused ? v.play() : v.pause()'; break;
      case 'play': js = 'v.play()'; break;
      case 'pause': js = 'v.pause()'; break;
      case 'seek': if (n === null) return; js = `v.currentTime = Math.max(0, Math.min(v.duration - 1, v.currentTime + ${n}))`; break;
      case 'seekTo': if (n === null) return; js = `v.currentTime = Math.max(0, Math.min(v.duration - 1, ${n}))`; break;
      case 'volume': if (n === null) return; js = `(v.volume = ${Math.max(0, Math.min(1, n))}, v.volume > 0 && (v.muted = false))`; break;
      case 'mute': js = 'v.muted = !v.muted'; break;
      case 'fullscreen': {
        // Leaving: exit from the top page, which also covers a fullscreen iframe
        const isFull = await wc.mainFrame.executeJavaScript('!!document.fullscreenElement').catch(() => false);
        if (isFull) { await wc.mainFrame.executeJavaScript('document.exitFullscreen()', true).catch(() => {}); return; }
        js = 'v.requestFullscreen()';
        break;
      }
      default: return;
    }
    // userGesture lets play() and requestFullscreen() through autoplay/gesture checks
    await pb.frame.executeJavaScript(`(() => {
      const v = document.querySelector('video');
      if (v) { const r = (${js}); if (r && r.catch) r.catch(() => {}); }
    })()`, true).catch(() => {});
  }

  // ---- Catalogue (TMDB through catalog.js) ----

  const type = (v) => (v === 'movie' || v === 'tv' ? v : null);
  const CATALOG_ROUTES = {
    '/api/home': () => catalog.home(),
    '/api/lists': () => library.lists(),
    '/api/search': (q) => catalog.search(q.get('q'), q.get('kind')),
    '/api/title': (q) => (type(q.get('type')) && posInt(q.get('id')) ? catalog.title(q.get('type'), posInt(q.get('id'))) : null),
    '/api/season': (q) => (posInt(q.get('id')) && posInt(q.get('s')) !== null ? catalog.season(posInt(q.get('id')), posInt(q.get('s'))) : null),
  };

  // ---- HTTP ----

  const remotePage = () => fs.readFileSync(path.join(__dirname, 'remote.html'));
  // Read whole into memory: streaming a file out of the packaged app.asar makes
  // Electron unpack it to %TEMP%, which breaks if Temp is cleared while running
  let icon = null;
  const iconPng = () => {
    if (!icon) { try { icon = fs.readFileSync(path.join(assetsDir, 'icon.png')); } catch { return null; } }
    return icon;
  };

  function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const authed = tokenMatches(url.searchParams.get('t'), config.token);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');

    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(remotePage());
    }
    if (req.method === 'GET' && url.pathname === '/icon.png') {
      const icon = iconPng();
      if (!icon) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'image/png' });
      return res.end(icon);
    }
    if (req.method === 'GET' && url.pathname === '/manifest.webmanifest') {
      // start_url carries the token so the home-screen icon stays paired
      const q = authed ? `?t=${config.token}` : '';
      res.writeHead(200, { 'Content-Type': 'application/manifest+json' });
      return res.end(JSON.stringify({
        name: 'Tinywatch Remote',
        short_name: 'Remote',
        start_url: `/${q}`,
        display: 'standalone',
        background_color: '#0a0a0a',
        theme_color: '#0a0a0a',
        icons: [{ src: '/icon.png', sizes: '512x512', type: 'image/png' }],
      }));
    }

    if (!url.pathname.startsWith('/api/')) { res.writeHead(404); return res.end(); }
    if (!authed) { res.writeHead(401); return res.end(); }

    if (req.method === 'GET' && url.pathname === '/api/ping') {
      // Readable cross-origin so a page opened by IP can check the name address reaches this same PC
      res.writeHead(204, { 'Access-Control-Allow-Origin': '*' });
      return res.end();
    }

    if (req.method === 'GET' && url.pathname === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
      res.write('retry: 2000\n\n');
      clients.add(res);
      notifyClients();
      startTicking();
      snapshot().then((s) => send(res, s)).catch(() => {});
      req.on('close', () => { clients.delete(res); notifyClients(); stopTicking(); });
      return;
    }

    if (req.method === 'GET' && CATALOG_ROUTES[url.pathname]) {
      const q = url.searchParams;
      let job;
      try { job = CATALOG_ROUTES[url.pathname](q); } catch { job = null; }
      if (!job) { res.writeHead(400); return res.end(); }
      job.then(
        (data) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); },
        (err) => {
          const code = err.code === 'NO_KEY' || err.code === 'BAD_KEY' ? err.code : 'FAILED';
          res.writeHead(code === 'FAILED' ? 502 : 503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: code }));
        },
      );
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/cmd') {
      let body = '';
      req.on('data', (c) => { body += c; if (body.length > 1024) req.destroy(); });
      req.on('end', async () => {
        let msg;
        try { msg = JSON.parse(body); } catch { res.writeHead(400); return res.end(); }
        await run(String(msg.cmd), msg.value);
        res.writeHead(204);
        res.end();
        // Show the result straight away instead of on the next tick
        setTimeout(broadcast, 150);
      });
      return;
    }

    res.writeHead(404);
    res.end();
  }

  function listen(port) {
    return new Promise((resolve, reject) => {
      const s = http.createServer(handle);
      s.once('error', reject);
      s.listen(port, '0.0.0.0', () => { s.removeListener('error', reject); resolve(s); });
    });
  }

  async function start() {
    if (server) return;
    try {
      server = await listen(config.port);
    } catch (err) {
      if (err.code !== 'EADDRINUSE' && err.code !== 'EACCES') throw err;
      // Port taken: use any free one. If phones were already paired, keep the
      // saved port so their home-screen links work again once it's free;
      // on first setup there's nothing to protect, so remember this one
      server = await listen(0);
      if (!portIsSaved) config.port = server.address().port;
    }
    server.on('error', (err) => console.error('Remote server error:', err));
  }

  function dropClients() {
    for (const res of clients) res.end();
    clients.clear();
    notifyClients();
    stopTicking();
  }

  function stop() {
    dropClients();
    if (server) { server.close(); server.closeAllConnections?.(); server = null; }
  }

  return {
    get enabled() { return config.enabled; },
    get clientCount() { return clients.size; },

    async enable() {
      await start();
      config.enabled = true;
      portIsSaved = true;
      save();
    },

    disable() {
      stop();
      config.enabled = false;
      save();
    },

    // Invalidates every paired phone
    resetToken() {
      config.token = newToken();
      save();
      dropClients();
    },

    links() {
      const port = server ? server.address().port : config.port;
      return lanAddresses().map((a) => ({ ...a, url: `http://${a.ip}:${port}/?t=${config.token}` }));
    },

    // 'saved' (set in the pairing window), 'env' (TINYWATCH_TMDB_KEY) or '' (built-in key)
    get keySource() { return config.tmdbKey ? 'saved' : process.env.TINYWATCH_TMDB_KEY ? 'env' : ''; },

    // Checks the key against TMDB before saving it; '' goes back to the built-in key
    async setKey(key) {
      key = String(key || '').trim();
      const previous = config.tmdbKey;
      config.tmdbKey = key;
      catalog.clear();
      if (key) {
        try { await catalog.check(); } catch (err) {
          config.tmdbKey = previous;
          catalog.clear();
          return { ok: false, error: err.code === 'BAD_KEY' ? 'TMDB didn\'t accept that key.' : 'Couldn\'t reach TMDB. Check your connection.' };
        }
      }
      save();
      return { ok: true };
    },

    async startIfEnabled() {
      if (config.enabled) {
        try { await start(); } catch (err) { console.error('Remote: could not start', err); }
      }
    },

    stop,
  };
};
