// Catalogue lookups for the phone remote (search, home rows, title details,
// episode lists), straight from TMDB, the same source tinywatch.co.uk uses.
// Calls go through the desktop app so the phone never sees the API key.
// Uses Tinywatch's own key (the one tinywatch.co.uk already sends from the
// browser) unless one is set in the pairing window (saved in remote.json)
// or the TINYWATCH_TMDB_KEY environment variable.
const DEFAULT_KEY = 'f6c54c7447eb5cc25ed10c93131f1d73';
const API = 'https://api.themoviedb.org/3';
const IMG = 'https://image.tmdb.org/t/p/';
const CACHE_MS = 10 * 60 * 1000;

const img = (path, size) => (path ? IMG + size + path : null);
const year = (d) => (d ? d.slice(0, 4) : '');
const isAnime = (r) => (r.genre_ids || r.genres?.map((g) => g.id) || []).includes(16) && r.original_language === 'ja';

class NoKeyError extends Error {
  constructor() { super('No TMDB key set'); this.code = 'NO_KEY'; }
}

function createCatalog(getKey) {
  const cache = new Map();

  async function tmdb(path, params = {}) {
    const apiKey = getKey();
    if (!apiKey) throw new NoKeyError();
    const url = new URL(API + path);
    url.searchParams.set('language', 'en-US');
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
    const cacheKey = url.toString();
    const hit = cache.get(cacheKey);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.data;
    // v4 read tokens are long JWTs sent as a bearer header; v3 keys go in the query
    const headers = {};
    if (apiKey.length > 40) headers.Authorization = `Bearer ${apiKey}`;
    else url.searchParams.set('api_key', apiKey);
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
    if (res.status === 401) throw Object.assign(new Error('TMDB rejected the key'), { code: 'BAD_KEY' });
    if (!res.ok) throw new Error(`TMDB ${res.status}`);
    const data = await res.json();
    if (cache.size > 300) cache.clear();
    cache.set(cacheKey, { at: Date.now(), data });
    return data;
  }

  function item(r, fallbackType) {
    const type = r.media_type || fallbackType;
    if (type !== 'movie' && type !== 'tv') return null;
    return {
      type,
      id: r.id,
      title: r.title || r.name || '',
      year: year(r.release_date || r.first_air_date),
      poster: img(r.poster_path, 'w342'),
      rating: r.vote_average ? Math.round(r.vote_average * 10) / 10 : null,
      anime: isAnime(r),
    };
  }

  const items = (results, type) => (results || []).map((r) => item(r, type)).filter((x) => x && x.poster);

  async function home() {
    const [trending, movies, shows, anime] = await Promise.all([
      tmdb('/trending/all/week'),
      tmdb('/movie/popular'),
      tmdb('/tv/popular'),
      tmdb('/discover/tv', {
        with_genres: 16, with_original_language: 'ja', sort_by: 'popularity.desc', 'vote_count.gte': 20, include_adult: false,
      }),
    ]);
    return {
      rows: [
        { title: 'Trending this week', items: items(trending.results) },
        { title: 'Popular movies', items: items(movies.results, 'movie') },
        { title: 'Popular shows', items: items(shows.results, 'tv') },
        { title: 'Popular anime', items: items(anime.results, 'tv') },
      ],
    };
  }

  async function search(q, kind) {
    q = String(q || '').trim().slice(0, 100);
    if (!q) return { results: [] };
    const opts = { query: q, include_adult: false };
    let results;
    if (kind === 'movie') results = items((await tmdb('/search/movie', opts)).results, 'movie');
    else if (kind === 'tv') results = items((await tmdb('/search/tv', opts)).results, 'tv');
    else if (kind === 'anime') results = items((await tmdb('/search/tv', opts)).results, 'tv').filter((x) => x.anime);
    else results = items((await tmdb('/search/multi', opts)).results);
    return { results };
  }

  async function title(type, id) {
    const d = await tmdb(`/${type}/${id}`);
    const out = {
      ...item({ ...d, media_type: type }),
      backdrop: img(d.backdrop_path, 'w780'),
      overview: d.overview || '',
      genres: (d.genres || []).map((g) => g.name).slice(0, 3),
      runtime: type === 'movie' ? d.runtime || null : (d.episode_run_time || [])[0] || null,
    };
    if (type === 'tv') {
      // Specials (season 0) go last, and only if there's something in them
      const seasons = (d.seasons || []).filter((s) => s.episode_count > 0);
      out.seasons = [...seasons.filter((s) => s.season_number > 0), ...seasons.filter((s) => s.season_number === 0)]
        .map((s) => ({ n: s.season_number, name: s.name || `Season ${s.season_number}`, count: s.episode_count }));
    }
    return out;
  }

  async function season(id, n) {
    const d = await tmdb(`/tv/${id}/season/${n}`);
    const today = new Date().toISOString().slice(0, 10);
    return {
      n,
      episodes: (d.episodes || []).map((e) => ({
        n: e.episode_number,
        name: e.name || `Episode ${e.episode_number}`,
        overview: e.overview || '',
        still: img(e.still_path, 'w300'),
        runtime: e.runtime || null,
        airDate: e.air_date || '',
        upcoming: !e.air_date || e.air_date > today,
      })),
    };
  }

  // The episode before/after season s, episode e, crossing season boundaries.
  // Without a key it still steps within a season, or to the next season's first episode.
  async function neighbour(id, s, e, dir) {
    let order = null;
    try { order = (await title('tv', id)).seasons.filter((x) => x.n > 0); } catch {}
    if (!order) {
      if (dir < 0) return e > 1 ? { season: s, episode: e - 1 } : null;
      return { season: s, episode: e + 1 };
    }
    const i = order.findIndex((x) => x.n === s);
    if (i < 0) return null;
    if (dir > 0) {
      let to = null;
      if (e < order[i].count) to = { season: s, episode: e + 1 };
      else if (order[i + 1]) to = { season: order[i + 1].n, episode: 1 };
      if (!to) return null;
      // Don't jump to an episode that hasn't aired yet
      try {
        const ep = (await season(id, to.season)).episodes.find((x) => x.n === to.episode);
        if (!ep || ep.upcoming) return null;
      } catch {}
      return to;
    }
    if (e > 1) return { season: s, episode: e - 1 };
    return order[i - 1] ? { season: order[i - 1].n, episode: order[i - 1].count } : null;
  }

  // Cheap call to check a key works before saving it
  async function check() {
    await tmdb('/configuration');
  }

  return { home, search, title, season, neighbour, check, clear: () => cache.clear() };
}

module.exports = createCatalog;
module.exports.DEFAULT_KEY = DEFAULT_KEY;
