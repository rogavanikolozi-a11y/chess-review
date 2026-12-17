// Chess.com public API: archives and monthly game lists.
import * as db from './db.js';

const API = 'https://api.chess.com/pub/player/';

export class ApiError extends Error {
  constructor(message, kind) { super(message); this.kind = kind; } // 'user' | 'network'
}

async function getJson(url) {
  let res;
  try {
    res = await fetch(url, { headers: { Accept: 'application/json' } });
  } catch (e) {
    throw new ApiError('Network error while loading ' + url + '. Check your connection.', 'network');
  }
  if (res.status === 404) throw new ApiError('Not found', 'notfound');
  if (res.status === 429) throw new ApiError('Chess.com is rate-limiting requests. Wait a minute and try again.', 'network');
  if (!res.ok) throw new ApiError('Chess.com answered ' + res.status + ' for ' + url, 'network');
  try { return await res.json(); } catch (_) { throw new ApiError('Chess.com sent data that could not be read.', 'network'); }
}

export async function getArchives(username) {
  try {
    const data = await getJson(API + encodeURIComponent(username.toLowerCase()) + '/games/archives');
    return data.archives || [];
  } catch (e) {
    if (e.kind === 'notfound') throw new ApiError('No Chess.com player called "' + username + '". Check the spelling.', 'user');
    throw e;
  }
}

function monthEnd(url) {
  const m = /(\d{4})\/(\d{2})$/.exec(url);
  if (!m) return Infinity;
  return Date.UTC(+m[1], +m[2], 1); // first moment of the next month
}

/** Games of one month. Finished months are cached in IndexedDB. */
export async function getMonth(url) {
  const cached = await db.get('months', url);
  if (cached && cached.fetchedAt > monthEnd(url) + 3600e3) return cached.games;
  const data = await getJson(url);
  const games = data.games || [];
  await db.put('months', url, { fetchedAt: Date.now(), games });
  return games;
}

/**
 * Collect up to `count` games of a time class from the last `months` months.
 * filterFn(game) decides if a game counts. Returns {games, failedMonths}.
 */
export async function collectGames({ username, timeClass, count, months, filterFn, onStatus = () => {} }) {
  const archives = await getArchives(username);
  if (!archives.length) return { games: [], failedMonths: [], noGames: true };
  const now = new Date();
  const cutoff = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - months, now.getUTCDate()) / 1000;
  const recent = archives.filter((u) => monthEnd(u) / 1000 > cutoff).reverse(); // newest first
  const games = [];
  const failedMonths = [];
  for (const url of recent) {
    const label = url.slice(-7);
    onStatus('Loading games from ' + label + '\u2026');
    try {
      const list = await getMonth(url);
      for (const g of list) {
        if (g.end_time < cutoff) continue;
        if (timeClass !== 'all' && g.time_class !== timeClass) continue;
        if (filterFn && !filterFn(g)) continue;
        games.push(g);
      }
    } catch (e) {
      failedMonths.push(label);
    }
    if (games.length >= count) break;
  }
  games.sort((a, b) => b.end_time - a.end_time);
  return { games: games.slice(0, count), failedMonths };
}
