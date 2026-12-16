// "Continue watching" and "Watchlist" for the phone remote, read the same way
// tinywatch.co.uk reads them:
//  - signed in: from the site's Supabase tables, using the login the site keeps
//    in its cookies inside the app (row-level security limits it to this user)
//  - guest (or if sync can't be reached): from the site's localStorage
// Nothing is written; the site stays the only thing that changes these lists.
const SITE = 'https://www.tinywatch.co.uk';
const SUPABASE_URL = 'https://riqxrsaltnoyrgdcqgbg.supabase.co';
// Publishable key, the same one the site ships to every browser
const SUPABASE_KEY = 'sb_publishable_Q_IiZHadT5mdNTii4S2hrg_MDAF7N71';
const AUTH_COOKIE = `sb-${new URL(SUPABASE_URL).hostname.split('.')[0]}-auth-token`;

const CONTINUE_MAX = 20;
const WATCHLIST_MAX = 60;
const DONE_RATIO = 0.9; // the site drops items watched past 90%
const IMG = 'https://image.tmdb.org/t/p/w342';

// The login cookie may be split into .0, .1, ... chunks and is "base64-" + base64url JSON
async function readSession(session) {
  const cookies = await session.cookies.get({ url: SITE });
  const parts = cookies
    .filter((c) => c.name === AUTH_COOKIE || c.name.startsWith(AUTH_COOKIE + '.'))
    .map((c) => ({ i: c.name === AUTH_COOKIE ? -1 : Number(c.name.slice(AUTH_COOKIE.length + 1)), v: c.value }))
    .filter((p) => Number.isInteger(p.i))
    .sort((a, b) => a.i - b.i);
  if (!parts.length) return null;
  let raw = parts.map((p) => p.v).join('');
  try { raw = decodeURIComponent(raw); } catch {}
  if (raw.startsWith('base64-')) raw = Buffer.from(raw.slice(7), 'base64url').toString('utf8');
  try {
    const s = JSON.parse(raw);
    if (!s?.access_token || !s.user?.id) return null;
    if (s.expires_at && s.expires_at * 1000 < Date.now() + 10_000) return null;
    return { token: s.access_token, userId: s.user.id };
  } catch {
    return null;
  }
}

async function rest(table, query, token) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}?${query}`, {
    headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`Supabase ${res.status}`);
  return res.json();
}

async function readLocal(wc) {
  const raw = await wc.mainFrame.executeJavaScript(`(() => ({
    watchlist: localStorage.getItem('tinywatch_watchlist_v1'),
    progress: localStorage.getItem('tinywatch_watch_progress_v1'),
  }))()`);
  const parse = (s, fallback) => { try { return JSON.parse(s) ?? fallback; } catch { return fallback; } };
  const list = parse(raw.watchlist, []);
  const prog = parse(raw.progress, {});
  return {
    watchlist: (Array.isArray(list) ? list : []).map((e) => ({
      tmdb_id: e.id, media_type: e.media_type, title: e.title, name: e.name, poster_path: e.poster_path,
    })),
    progress: Array.isArray(prog.records) ? prog.records : [],
  };
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
const type = (v) => (v === 'movie' || v === 'tv' ? v : null);

module.exports = function createLibrary({ getWebContents, catalog }) {
  async function source() {
    const wc = getWebContents();
    if (!wc || wc.isDestroyed()) throw new Error('No page');
    const session = await readSession(wc.session).catch(() => null);
    if (session) {
      try {
        const [progress, watchlist] = await Promise.all([
          rest('watch_progress', 'select=tmdb_id,media_type,season,episode,position_seconds,duration_seconds,updated_at&order=updated_at.desc&limit=300', session.token),
          rest('watchlist', `select=tmdb_id,media_type,title,name,poster_path&order=added_at.desc&limit=${WATCHLIST_MAX}`, session.token),
        ]);
        return { signedIn: true, progress, watchlist };
      } catch {} // fall back to what's on this device
    }
    const local = await readLocal(wc);
    // Guests' records have no user; if signed in, the device copy also holds theirs
    local.progress = local.progress.filter((r) => r.user_id == null || r.user_id === session?.userId);
    return { signedIn: !!session, ...local };
  }

  // Same rules as the site's row: newest first, one per title, not finished
  function pickContinue(records) {
    const seen = new Set();
    return records
      .slice()
      .sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')))
      .filter((r) => {
        if (!type(r.media_type) || !num(r.tmdb_id)) return false;
        const key = `${r.media_type}:${r.tmdb_id}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .filter((r) => num(r.duration_seconds) > 0 && r.position_seconds / r.duration_seconds <= DONE_RATIO)
      .slice(0, CONTINUE_MAX);
  }

  async function lists() {
    const src = await source();
    const cont = await Promise.all(pickContinue(src.progress).map(async (r) => {
      const t = await catalog.title(r.media_type, Number(r.tmdb_id)).catch(() => null);
      const tv = r.media_type === 'tv';
      return {
        type: r.media_type,
        id: Number(r.tmdb_id),
        title: t?.title || '',
        poster: t?.poster || null,
        anime: !!t?.anime,
        season: tv ? num(r.season) || 1 : undefined,
        episode: tv ? num(r.episode) || 1 : undefined,
        progress: Math.min(1, Math.max(0, r.position_seconds / r.duration_seconds)),
        // the site queues the next episode with no progress yet
        upNext: tv && num(r.position_seconds) <= 1,
      };
    }));
    const watchlist = src.watchlist
      .filter((r) => type(r.media_type) && num(r.tmdb_id))
      .slice(0, WATCHLIST_MAX)
      .map((r) => ({
        type: r.media_type,
        id: Number(r.tmdb_id),
        title: r.title || r.name || '',
        poster: r.poster_path ? IMG + r.poster_path : null,
      }));
    return { signedIn: src.signedIn, continue: cont.filter((c) => c.title), watchlist };
  }

  return { lists };
};
