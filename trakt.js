// Toute la logique Trakt, partagée par l'app Mac et l'app iPhone : elle tourne
// dans la page, sans serveur. Connexion et caches restent sur l'appareil.

import { tr } from './i18n.js';

const API = 'https://api.trakt.tv';
const HOME = new URL('./', import.meta.url); // racine de l'app : « / », ou un sous-dossier sur GitHub Pages
// À la racine d'un site, le serveur renvoie /auth/callback vers l'accueil ; GitHub
// Pages ne sait pas le faire, Trakt y revient donc directement sur l'accueil.
const REDIRECT_URI = HOME.pathname === '/' ? `${HOME.origin}/auth/callback` : HOME.href;

// ---------- stockage local ----------

const local = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
  set(k, v) { localStorage.setItem(k, JSON.stringify(v)); },
  del(k) { localStorage.removeItem(k); },
};

// Gros caches (historique, images) : IndexedDB. Un échec n'est pas bloquant.
const kv = {
  db: null,
  open() {
    return (this.db ??= new Promise((resolve, reject) => {
      const r = indexedDB.open('trakt-dashboard', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    }));
  },
  async run(mode, fn) {
    try {
      const store = (await this.open()).transaction('kv', mode).objectStore('kv');
      return await new Promise((resolve, reject) => {
        const r = fn(store);
        r.onsuccess = () => resolve(r.result ?? null);
        r.onerror = () => reject(r.error);
      });
    } catch { return null; }
  },
  get(k) { return this.run('readonly', (s) => s.get(k)); },
  set(k, v) { return this.run('readwrite', (s) => s.put(v, k)); },
  del(k) { return this.run('readwrite', (s) => s.delete(k)); },
  clear() { return this.run('readwrite', (s) => s.clear()); },
};

// ---------- config & jeton ----------

function loadConfig() {
  return { client_id: '', username: '', ...local.get('config') };
}

let token = local.get('token');

function saveToken(t) {
  token = t;
  if (t) local.set('token', t); else local.del('token');
}

let refreshing = null; // un seul rafraîchissement à la fois : le refresh_token ne sert qu'une fois

async function validToken(cfg) {
  if (!token) return null;
  const expiresAt = (token.created_at + token.expires_in) * 1000;
  if (Date.now() < expiresAt - 60_000) return token.access_token;
  refreshing ??= refreshToken(cfg).finally(() => (refreshing = null));
  return refreshing;
}

async function refreshToken(cfg) {
  const redirect_uri = token.redirect_uri || REDIRECT_URI;
  const res = await fetch(`${API}/oauth/token`, {
    method: 'POST',
    headers: baseHeaders(cfg),
    body: JSON.stringify({
      refresh_token: token.refresh_token, client_id: cfg.client_id, redirect_uri, grant_type: 'refresh_token',
    }),
  });
  // Seul un refus de Trakt déconnecte ; une panne passagère garde la connexion.
  if (res.status === 400 || res.status === 401) { saveToken(null); return null; }
  if (!res.ok) throw new TraktError(res.status, `${tr('Trakt error', 'Erreur Trakt')} ${res.status}`);
  saveToken({ ...(await res.json()), redirect_uri });
  return token.access_token;
}

function baseHeaders(cfg) {
  return { 'Content-Type': 'application/json', 'trakt-api-version': '2', 'trakt-api-key': cfg.client_id };
}

class TraktError extends Error {
  constructor(status, message, retryAfter) { super(message); this.status = status; this.retryAfter = retryAfter; }
}

// Lectures : 4 à la fois, et un nouvel essai sur une coupure ou une panne passagère.
const LIMITED = tr('Trakt is not responding (too many requests or no network).', 'Trakt ne répond pas (trop de requêtes ou réseau coupé).');
const MAX_READS = 4;
let reads = 0;
let blockedUntil = 0; // Trakt limite : inutile d'insister avant cette heure
const queue = [];

async function get(url, headers, fresh = false) {
  if (reads >= MAX_READS) await new Promise((r) => queue.push(r));
  else reads++;
  try {
    for (let i = 0; ; i++) {
      const wait = Math.ceil((blockedUntil - Date.now()) / 1000);
      if (wait > 0) throw new TraktError(429, LIMITED, wait);
      const res = await fetch(url, { headers, cache: fresh ? 'no-cache' : 'default' }).catch(() => null);
      if (res?.status === 429) blockedUntil = Date.now() + (Number(res.headers.get('retry-after')) || 60) * 1000;
      if (res && (res.status < 500 || i >= 1)) return res;
      if (i >= 1) {
        // Quand Trakt bloque trop de requêtes, le navigateur ne voit qu'une coupure.
        blockedUntil = Date.now() + 60_000;
        throw new TraktError(429, LIMITED, 60);
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
  } finally {
    const next = queue.shift(); // la place passe directement au suivant
    if (next) next(); else reads--;
  }
}

async function trakt(cfg, pathname, { auth = false, fresh = false } = {}) {
  const headers = baseHeaders(cfg);
  if (auth) {
    const access = await validToken(cfg);
    if (access) headers.Authorization = `Bearer ${access}`;
  }
  const res = await get(API + pathname, headers, fresh);
  if (!res.ok) {
    const msg = {
      401: tr('Not authorized: sign in to Trakt again or check the Client ID.', 'Non autorisé : reconnecte-toi à Trakt ou vérifie le Client ID.'),
      403: tr('Access denied: invalid Client ID.', 'Accès refusé : Client ID invalide.'),
      404: tr('User not found.', 'Utilisateur introuvable.'),
      423: tr('Trakt account locked.', 'Compte Trakt verrouillé.'),
      429: tr('Too many requests to Trakt, try again in a moment.', 'Trop de requêtes vers Trakt, réessaie dans un instant.'),
    }[res.status] || `${tr('Trakt error', 'Erreur Trakt')} ${res.status}`;
    throw new TraktError(res.status, msg, res.status === 429 ? Number(res.headers.get('retry-after')) || 60 : undefined);
  }
  return { data: await res.json(), headers: res.headers };
}

// ---------- agrégation des séries ----------

const img = (arr) => (Array.isArray(arr) && arr[0] ? `https://${arr[0]}` : null);
const ENDED = new Set(['ended', 'canceled']);

function slimShow(s) {
  return {
    trakt: s.ids?.trakt,
    slug: s.ids?.slug,
    imdb: s.ids?.imdb,
    title: s.title,
    year: s.year,
    overview: s.overview,
    status: s.status,
    network: s.network,
    country: s.country,
    genres: s.genres || [],
    runtime: s.runtime,
    aired: s.aired_episodes || 0,
    firstAired: s.first_aired || null,
    rating: s.rating,
    poster: img(s.images?.poster),
    fanart: img(s.images?.fanart),
  };
}

// Tout vient de Trakt, sans choix local : l'état est le même sur tous les appareils.
function computeState(s) {
  const done = s.aired > 0 && s.watched >= s.aired;
  if (s.inWatchlist && !done) return 'watchlist'; // même commencée
  if (s.dropped) return 'dropped';
  if (done) return ENDED.has(s.status) ? 'completed' : 'uptodate';
  return 'watching';
}

async function traktPost(cfg, pathname, body) {
  const access = await validToken(cfg);
  if (!access) throw new TraktError(401, tr('Sign in to Trakt (Settings) to edit your shows.', 'Connecte-toi à Trakt (Réglages) pour modifier tes séries.'));
  const res = await fetch(API + pathname, {
    method: 'POST',
    headers: { ...baseHeaders(cfg), Authorization: `Bearer ${access}` },
    body: JSON.stringify(body),
  }).catch(() => { throw new TraktError(0, `${LIMITED} ${tr('Nothing was changed, try again in a minute.', 'Rien n’a été modifié, réessaie dans une minute.')}`); });
  if (!res.ok) throw new TraktError(res.status, `${tr('Trakt refused the change', 'Trakt a refusé la modification')} (${res.status}).`);
  return res.json();
}

// Liste des épisodes d'une série avec leur état « vu ».
async function showEpisodes(cfg, id) {
  const authed = Boolean(await validToken(cfg));
  const [{ data: seasons }, progress] = await Promise.all([
    // Trakt autorise 24 h de cache : sans revalidation, l'image d'un épisode
    // ajoutée après sa sortie n'apparaîtrait pas.
    trakt(cfg, `/shows/${id}/seasons?extended=full,episodes`, { fresh: true }),
    authed
      ? trakt(cfg, `/shows/${id}/progress/watched?hidden=false&specials=false`, { auth: true }).then((r) => r.data)
      : Promise.resolve(null),
  ]);
  const done = new Map(); // "s:e" -> date
  if (progress) {
    for (const se of progress.seasons || []) for (const ep of se.episodes || []) {
      if (ep.completed) done.set(`${se.number}:${ep.number}`, ep.last_watched_at || true);
    }
  } else {
    for (const [sn, set] of episodeSets.get(id) || []) for (const en of set) done.set(`${sn}:${en}`, true);
  }
  const now = Date.now();
  const result = {
    canEdit: authed,
    next: progress?.next_episode || null,
    progress,
    seasons: seasons.filter((se) => se.number > 0).map((se) => ({
      number: se.number,
      title: se.title,
      episodes: (se.episodes || []).map((ep) => ({
        trakt: ep.ids.trakt,
        number: ep.number,
        title: ep.title,
        image: img(ep.images?.screenshot),
        overview: ep.overview,
        runtime: ep.runtime,
        rating: ep.rating,
        votes: ep.votes,
        firstAired: ep.first_aired,
        aired: Boolean(ep.first_aired && Date.parse(ep.first_aired) <= now),
        watched: done.has(`${se.number}:${ep.number}`),
      })),
    })),
  };
  fixAired(id, result.seasons);
  return result;
}

// Trakt compte parfois comme diffusé un épisode qui ne sort que dans quelques jours
// (15/16 alors que 15 seulement sont sortis) : on recompte d'après les dates.
function fixAired(id, seasons) {
  const aired = seasons.reduce((n, se) => n + se.episodes.filter((e) => e.aired).length, 0);
  if (!aired) return;
  airedCounts.set(id, { at: Date.now(), aired });
  const entry = cache?.data.shows.find((s) => s.trakt === id);
  if (entry) applyAired(entry);
}

const airedCounts = new Map(); // id -> dernier compte fait d'après les dates

function applyAired(entry) {
  const c = airedCounts.get(entry.trakt);
  if (!c || Date.now() - c.at > CACHE_MS || entry.aired === c.aired) return;
  entry.aired = c.aired;
  entry.watched = Math.min(entry.watched, c.aired);
  entry.state = computeState(entry);
}

// Modification faite dans l'app : gardée sur l'appareil, et reportée dans la
// bibliothèque si celle-ci est justement en train d'être rechargée.
const edited = new Map();
function commit(entry) {
  if (!cache) return;
  edited.set(entry.trakt, entry);
  mergeShow(cache.data.shows, entry);
  if (token) kv.set('library', cache);
}
function mergeShow(shows, entry) {
  const i = shows.findIndex((s) => s.trakt === entry.trakt);
  if (i < 0) shows.push(entry); else shows[i] = entry;
}

let building = null; // { key, promise } : jamais deux rechargements à la fois
function rebuild(cfg, key, activity, authed) {
  if (building?.key === key) return building.promise;
  edited.clear();
  const promise = (async () => {
    const data = await buildLibrary(cfg);
    for (const entry of edited.values()) mergeShow(data.shows, entry);
    data.shows.forEach(applyAired);
    cache = { key, at: Date.now(), activity, data };
    if (authed) await kv.set('library', cache);
  })().finally(() => { if (building?.promise === promise) building = null; });
  building = { key, promise };
  return promise;
}

// Tous les épisodes, et position du prochain à voir (-1 s'il n'y en a plus).
async function episodesToWatch(cfg, id) {
  const { seasons, next, canEdit } = await showEpisodes(cfg, id);
  const episodes = seasons.flatMap((se) => se.episodes.map((e) => ({ ...e, season: se.number })));
  const toWatch = (e) => e.aired && !e.watched;
  const i = episodes.findIndex((e) => toWatch(e) && e.trakt === next?.ids?.trakt);
  return { canEdit, episodes, index: i >= 0 ? i : episodes.findIndex(toWatch) };
}

async function fetchAllPages(cfg, base, opts) {
  const out = [];
  for (let page = 1; page <= 50; page++) {
    const sep = base.includes('?') ? '&' : '?';
    const { data, headers } = await trakt(cfg, `${base}${sep}page=${page}&limit=100`, opts);
    out.push(...data);
    const total = Number(headers.get('x-pagination-page-count') || 1);
    if (page >= total) break;
  }
  return out;
}

async function buildLibrary(cfg) {
  const authed = Boolean(await validToken(cfg));
  const user = authed ? 'me' : encodeURIComponent(cfg.username);
  if (!authed && !cfg.username) throw new TraktError(401, tr('Sign in to Trakt or enter a public username.', 'Connecte-toi à Trakt ou indique un nom d’utilisateur public.'));
  const opt = { auth: authed };
  const ext = 'extended=full,images';

  const [watched, watchlist, ratings, dropped, profile] = await Promise.all([
    trakt(cfg, `/users/${user}/watched/shows?${ext}`, opt).then((r) => r.data),
    // Les catégories en dépendent : connecté, un échec ne doit pas passer pour une liste vide.
    trakt(cfg, `/users/${user}/watchlist/shows?${ext}`, opt).then((r) => r.data)
      .catch((err) => { if (authed) throw err; return []; }),
    trakt(cfg, `/users/${user}/ratings/shows`, opt).then((r) => r.data).catch(() => []),
    authed ? fetchAllPages(cfg, '/users/hidden/dropped?type=show', opt) : Promise.resolve([]),
    trakt(cfg, `/users/${user}`, opt).then((r) => r.data).catch(() => null),
  ]);

  let historySeasons = null;
  if (watched.some((w) => !w.seasons)) {
    const resetAt = new Map(watched.filter((w) => w.reset_at).map((w) => [w.show.ids.trakt, w.reset_at]));
    historySeasons = seasonsFromHistory(await fetchEpisodeHistory(cfg, user, opt), resetAt);
  }

  const myRating = new Map(ratings.map((r) => [r.show.ids.trakt, r.rating]));
  const listedAt = new Map(watchlist.map((w) => [w.show.ids.trakt, w.listed_at]));
  const droppedIds = new Set(dropped.map((d) => d.show?.ids?.trakt));
  const shows = new Map();

  for (const w of watched) {
    const s = slimShow(w.show);
    const seasons = w.seasons
      ? w.seasons.filter((se) => se.number > 0).map((se) => ({ number: se.number, watched: se.episodes.length }))
      : historySeasons?.get(s.trakt) || [];
    const watchedEps = seasons.reduce((n, se) => n + se.watched, 0);
    const entry = {
      ...s,
      dropped: droppedIds.has(s.trakt),
      inWatchlist: listedAt.has(s.trakt),
      listedAt: listedAt.get(s.trakt) ?? null,
      watched: Math.min(watchedEps, s.aired || watchedEps),
      plays: w.plays,
      lastWatched: w.last_watched_at,
      seasons,
      myRating: myRating.get(s.trakt) ?? null,
    };
    entry.state = computeState(entry);
    shows.set(s.trakt, entry);
  }

  for (const w of watchlist) {
    const s = slimShow(w.show);
    if (shows.has(s.trakt)) continue;
    shows.set(s.trakt, {
      ...s, state: 'watchlist', inWatchlist: true, dropped: droppedIds.has(s.trakt), watched: 0, plays: 0,
      lastWatched: null, listedAt: w.listed_at, seasons: [],
      myRating: myRating.get(s.trakt) ?? null,
    });
  }

  await fillImages([...shows.values()]);

  return {
    authed,
    user: profile ? { username: profile.username, name: profile.name } : { username: cfg.username },
    fetchedAt: new Date().toISOString(),
    shows: [...shows.values()],
  };
}

// L'endpoint /users/:id/watched/shows ignore extended=images : on complète
// les images manquantes via /shows/:id?extended=images, avec un cache local.
let imageCache = null;

async function fillImages(shows) {
  imageCache ??= (await kv.get('images')) || {};
  for (const s of shows) {
    const c = imageCache[s.trakt];
    if (c) { s.poster ||= c.poster; s.fanart ||= c.fanart; }
  }
}

// Demandé seulement pour les séries affichées à l'écran.
async function showImages(cfg, id) {
  imageCache ??= (await kv.get('images')) || {};
  if (!imageCache[id]) {
    const { data } = await trakt(cfg, `/shows/${id}?extended=images`);
    imageCache[id] = { poster: img(data.images?.poster), fanart: img(data.images?.fanart) };
    await kv.set('images', imageCache);
  }
  return imageCache[id];
}

// L'endpoint watched/shows ne renvoie plus le détail des saisons : on le
// reconstitue à partir de l'historique (épisodes distincts par série).
// L'historique complet fait ~50 requêtes : on le garde sur l'appareil et on n'y
// ajoute ensuite que les nouvelles entrées.
let historyCache = null;

async function fetchEpisodeHistory(cfg, user, opt) {
  historyCache ??= await kv.get('history');
  const base = `/users/${user}/history/episodes?limit=250`;
  const first = await trakt(cfg, `${base}&page=1`, opt);
  const owner = `${cfg.client_id}|${user}`;
  const count = Number(first.headers.get('x-pagination-item-count')) || 0;
  const slim = (list) => list.filter((h) => h.show && h.episode).map((h) => ({
    id: h.id, watched_at: h.watched_at, show: { ids: { trakt: h.show.ids.trakt } },
    episode: { season: h.episode.season, number: h.episode.number },
  }));
  if (count && historyCache?.owner === owner) {
    // Seules les nouvelles entrées manquent ? La première page suffit.
    const known = new Set(historyCache.items.map((h) => h.id));
    const fresh = slim(first.data).filter((h) => !known.has(h.id));
    // Une série entière vient d'être ajoutée : ses épisodes peuvent occuper plusieurs pages.
    for (let p = 2; p <= 5 && fresh.length >= 250 * (p - 1) && historyCache.count + fresh.length < count; p++) {
      const { data } = await trakt(cfg, `${base}&page=${p}`, opt);
      fresh.push(...slim(data).filter((h) => !known.has(h.id)));
    }
    if (historyCache.count + fresh.length === count) {
      if (fresh.length) {
        historyCache = { owner, count, items: [...fresh, ...historyCache.items] };
        await kv.set('history', historyCache);
      }
      return historyCache.items;
    }
  }
  const pages = Math.min(Number(first.headers.get('x-pagination-page-count') || 1), 400);
  const items = slim(first.data);
  let next = 2;
  // Chaque page reçue est gardée : si Trakt bloque en route, l'essai suivant
  // reprend là où on s'était arrêté au lieu de tout redemander.
  const worker = async () => {
    while (next <= pages) {
      const p = next++;
      const kept = count ? await kv.get(`history-${p}`) : null;
      if (kept && kept.owner === owner && kept.count === count) { items.push(...kept.items); continue; }
      const { data } = await trakt(cfg, `${base}&page=${p}`, opt);
      const got = slim(data);
      if (count) await kv.set(`history-${p}`, { owner, count, items: got });
      items.push(...got);
    }
  };
  await Promise.all(Array.from({ length: 2 }, worker));
  // Le total annoncé par Trakt dépasse un peu le nombre d'entrées réellement livrées :
  // il sert seulement à repérer un changement.
  if (count) {
    historyCache = { owner, count, items };
    await kv.set('history', historyCache);
    for (let p = 2; p <= pages; p++) await kv.del(`history-${p}`);
  }
  return items;
}

// trakt id de la série -> Map(saison -> Set(numéros d'épisodes vus)),
// rempli depuis l'historique (mode profil public).
let episodeSets = new Map();

function seasonsFromHistory(history, resetAt) {
  const byShow = new Map(); // trakt id -> Map(season -> Set(number))
  for (const h of history) {
    const id = h.show?.ids?.trakt;
    const ep = h.episode;
    if (!id || !ep || ep.season < 1) continue;
    const reset = resetAt.get(id);
    if (reset && Date.parse(h.watched_at) < Date.parse(reset)) continue;
    if (!byShow.has(id)) byShow.set(id, new Map());
    const seasons = byShow.get(id);
    if (!seasons.has(ep.season)) seasons.set(ep.season, new Set());
    seasons.get(ep.season).add(ep.number);
  }
  episodeSets = byShow;
  const result = new Map();
  for (const [id, seasons] of byShow) {
    result.set(id, [...seasons].sort((a, b) => a[0] - b[0]).map(([number, set]) => ({ number, watched: set.size })));
  }
  return result;
}

let cache = null; // { key, at, data }
const found = new Map(); // séries trouvées par la recherche ou « Similaires », hors bibliothèque

// Séries venues de Trakt hors bibliothèque, gardées pour pouvoir les y ajouter.
function remember(list) {
  const shows = list.filter((s) => s?.ids?.trakt).map((s) => ({
    ...slimShow(s), state: 'none', inWatchlist: false, dropped: false, watched: 0, plays: 0,
    lastWatched: null, listedAt: null, seasons: [], myRating: null,
  }));
  for (const s of shows) found.set(s.trakt, s);
  return shows;
}
const CACHE_MS = 10 * 60_000;
const CACHE_MAX_MS = 6 * 3_600_000; // de nouveaux épisodes sont diffusés sans activité de notre part

// ---------- connexion OAuth « authorization code + PKCE » (sans secret) ----------

const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const random = (n) => b64url(crypto.getRandomValues(new Uint8Array(n)));

export async function login() {
  const cfg = loadConfig();
  const verifier = random(48);
  const state = random(16);
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  local.set('pkce', { state, verifier, at: Date.now() });
  const q = new URLSearchParams({
    response_type: 'code', client_id: cfg.client_id, redirect_uri: REDIRECT_URI,
    state, code_challenge: challenge, code_challenge_method: 'S256',
  });
  location.href = `https://trakt.tv/oauth/authorize?${q}`;
}

// Retour de Trakt (?code=… ou ?error=…). Renvoie un message d'erreur, ou null.
export async function finishLogin(onWait) {
  const params = new URLSearchParams(location.search);
  if (!params.has('code') && !params.has('error')) return null;
  const pkce = local.get('pkce');
  local.del('pkce');
  history.replaceState(null, '', HOME.pathname);
  if (params.get('error')) return tr('Authorization denied on Trakt.', 'Autorisation refusée sur Trakt.');
  const code = params.get('code');
  if (!code || !pkce || pkce.state !== params.get('state') || Date.now() - pkce.at > 10 * 60_000) return tr('Sign-in expired, please start again.', 'Connexion expirée, recommence.');
  const cfg = loadConfig();
  // Trakt peut bloquer l'échange quelques minutes : on insiste tant que le code est valable.
  const until = Date.now() + 8 * 60_000;
  for (;;) {
    const r = await fetch(`${API}/oauth/token`, {
      method: 'POST', headers: baseHeaders(cfg),
      body: JSON.stringify({
        code, client_id: cfg.client_id, code_verifier: pkce.verifier,
        redirect_uri: REDIRECT_URI, grant_type: 'authorization_code',
      }),
    }).catch(() => null);
    if (r?.ok) {
      saveToken({ ...(await r.json()), redirect_uri: REDIRECT_URI });
      cache = null;
      await kv.clear();
      return null;
    }
    if (r && r.status !== 429 && r.status < 500) return `${tr('Trakt refused the code exchange', 'Trakt a refusé l’échange du code')} (${r.status}).`;
    if (Date.now() > until) return tr('Trakt did not respond in time, sign in again in a few minutes.', 'Trakt n’a pas répondu à temps, recommence la connexion dans quelques minutes.');
    onWait?.();
    await new Promise((res) => setTimeout(res, 20_000));
  }
}

// ---------- appels de l'interface ----------

export async function handle(method, url, body = {}) {
  const cfg = loadConfig();
  const route = `${method} ${url.pathname}`;

  if (route === 'GET /api/status') {
    return {
      configured: Boolean(cfg.client_id),
      canLogin: Boolean(cfg.client_id),
      redirectUri: REDIRECT_URI,
      authenticated: Boolean(cfg.client_id && (await validToken(cfg))),
      username: cfg.username,
    };
  }

  if (route === 'POST /api/config') {
    const client_id = (body.client_id ?? cfg.client_id).trim();
    if (client_id !== cfg.client_id) saveToken(null); // une connexion n'est valable que pour son Client ID
    local.set('config', {
      client_id,
      username: (body.username ?? cfg.username).trim(),
    });
    cache = null;
    return { ok: true };
  }

  if (!cfg.client_id) throw new TraktError(400, tr('Missing Trakt Client ID.', 'Client ID Trakt manquant.'));

  if (route === 'POST /api/logout') {
    if (token) {
      fetch(`${API}/oauth/revoke`, {
        method: 'POST', headers: baseHeaders(cfg),
        body: JSON.stringify({ token: token.access_token, client_id: cfg.client_id }),
      }).catch(() => {});
    }
    saveToken(null);
    cache = historyCache = null;
    await kv.clear();
    return { ok: true };
  }

  // Dernière bibliothèque connue, sans rien demander à Trakt (null s'il n'y en a pas).
  if (route === 'GET /api/shows' && url.searchParams.get('saved')) {
    if (!cache && token) cache = await kv.get('library');
    return cache?.key === `${cfg.client_id}|${cfg.username}|${Boolean(token)}` ? cache.data : null;
  }

  if (route === 'GET /api/shows') {
    const authed = Boolean(await validToken(cfg));
    const key = `${cfg.client_id}|${cfg.username}|${authed}`;
    // Dernière bibliothèque gardée sur l'appareil : affichage immédiat, peu de requêtes.
    if (!cache && authed) cache = await kv.get('library');
    // Connecté : on recharge dès que Trakt signale une activité plus récente
    // (épisode coché sur trakt.tv, une autre app, etc.). Sinon : cache de 10 min.
    let activity = null;
    if (authed) {
      activity = await trakt(cfg, '/sync/last_activities', { auth: true })
        .then((r) => r.data.all).catch(() => null);
    }
    const stale = !cache || cache.key !== key || url.searchParams.get('refresh')
      || Date.now() - cache.at > (activity ? CACHE_MAX_MS : CACHE_MS)
      || (activity && activity !== cache.activity)
      // Copie d'une version précédente de l'app, sans les dates de première diffusion.
      || cache.data.shows.some((s) => s.inWatchlist && s.firstAired === undefined);
    if (stale) {
      try {
        await rebuild(cfg, key, activity, authed);
      } catch (err) {
        // Trakt bloqué : on montre la dernière version connue plutôt qu'une erreur.
        if (cache?.key !== key || url.searchParams.get('refresh')) throw err;
      }
    }
    return cache.data;
  }

  if (route === 'GET /api/search') {
    const q = encodeURIComponent(url.searchParams.get('q') || '');
    const { data } = await trakt(cfg, `/search/show?query=${q}&fields=title&limit=20&extended=full,images`);
    return { shows: remember(data.map((r) => r.show)) };
  }

  const mr = url.pathname.match(/^\/api\/shows\/(\d+)\/related$/);
  if (mr && method === 'GET') {
    const { data } = await trakt(cfg, `/shows/${mr[1]}/related?extended=full,images&limit=20`);
    return { shows: remember(data) };
  }

  const m = url.pathname.match(/^\/api\/shows\/(\d+)\/episodes$/);
  if (m && method === 'GET') return await showEpisodes(cfg, Number(m[1]));

  const mn = url.pathname.match(/^\/api\/shows\/(\d+)\/next$/);
  if (mn && method === 'GET') return await episodesToWatch(cfg, Number(mn[1]));

  const mi = url.pathname.match(/^\/api\/shows\/(\d+)\/images$/);
  if (mi && method === 'GET') return await showImages(cfg, Number(mi[1]));

  const mc = url.pathname.match(/^\/api\/shows\/(\d+)\/seasons\/(\d+)\/episodes\/(\d+)\/comments$/);
  if (mc && method === 'GET') {
    const page = Math.max(1, Number(url.searchParams.get('page')) || 1);
    const sort = url.searchParams.get('sort') === 'newest' ? 'newest' : 'oldest';
    const { data, headers } = await trakt(cfg,
      `/shows/${mc[1]}/seasons/${mc[2]}/episodes/${mc[3]}/comments/${sort}?extended=images&limit=20&page=${page}`);
    return {
      total: Number(headers.get('x-pagination-item-count')) || data.length,
      pages: Number(headers.get('x-pagination-page-count')) || 1,
      comments: data.map((c) => ({
        id: c.id,
        text: c.comment,
        spoiler: Boolean(c.spoiler),
        review: Boolean(c.review),
        date: c.created_at,
        likes: c.likes || 0,
        replies: c.replies || 0,
        rating: c.user_stats?.rating || c.user_rating || null,
        user: c.user?.name || c.user?.username || tr('Trakt user', 'Utilisateur Trakt'),
        avatar: c.user?.images?.avatar?.full || null,
      })),
    };
  }

  // Changer une série de catégorie, directement chez Trakt (watchlist et
  // marque « abandonnée » ; les séries ni dans l'une ni dans l'autre sont en cours).
  const ms = url.pathname.match(/^\/api\/shows\/(\d+)\/state$/);
  if (ms && method === 'POST') {
    const id = Number(ms[1]);
    const { state } = body;
    if (!['watching', 'watchlist', 'dropped'].includes(state)) throw new TraktError(400, tr('Invalid state.', 'État invalide.'));
    let entry = cache?.data.shows.find((s) => s.trakt === id);
    // Série trouvée par la recherche : elle entre dans la bibliothèque (via commit).
    if (!entry && cache && state === 'watchlist' && found.has(id)) entry = { ...found.get(id) };
    if (!entry) throw new TraktError(404, tr('Show not found: refresh the list.', 'Série introuvable : actualise la liste.'));
    const post = async (pathname) => {
      const r = await traktPost(cfg, pathname, { shows: [{ ids: { trakt: id } }] });
      if (r.not_found?.shows?.length && !pathname.endsWith('/remove')) throw new TraktError(404, tr('Trakt could not find this show.', 'Trakt n’a pas trouvé cette série.'));
    };
    // On ajoute avant de retirer ; l'entrée suit chaque étape réussie.
    if (state === 'watchlist') { await post('/sync/watchlist'); entry.inWatchlist = true; entry.listedAt = new Date().toISOString(); }
    if (state === 'dropped') { await post('/users/hidden/dropped'); entry.dropped = true; }
    if (state !== 'watchlist' && entry.inWatchlist) { await post('/sync/watchlist/remove'); entry.inWatchlist = false; }
    if (state !== 'dropped' && entry.dropped) { await post('/users/hidden/dropped/remove'); entry.dropped = false; }
    entry.state = computeState(entry);
    commit(entry);
    return { show: entry };
  }

  if (m && method === 'POST') {
    const id = Number(m[1]);
    const { add = [], remove = [] } = body;
    const ids = (list) => list.filter(Number.isInteger).map((trakt) => ({ ids: { trakt } }));
    if (add.length) await traktPost(cfg, '/sync/history', { episodes: ids(add) });
    if (remove.length) await traktPost(cfg, '/sync/history/remove', { episodes: ids(remove) });

    const episodes = await showEpisodes(cfg, id);
    // Mise à jour de l'entrée en cache, sans tout recharger.
    let entry = cache?.data.shows.find((s) => s.trakt === id);
    // Série trouvée par la recherche : elle entre dans la bibliothèque.
    if (!entry && add.length && cache && found.has(id)) {
      entry = { ...found.get(id) };
      cache.data.shows.push(entry);
      fixAired(id, episodes.seasons);
    }
    // Regarder un épisode sort la série de « À voir ».
    if (add.length && entry?.inWatchlist) {
      await traktPost(cfg, '/sync/watchlist/remove', { shows: [{ ids: { trakt: id } }] });
      entry.inWatchlist = false;
    }
    if (entry && episodes.progress) {
      const p = episodes.progress;
      entry.watched = p.completed;
      entry.lastWatched = p.last_watched_at;
      entry.seasons = (p.seasons || []).filter((se) => se.number > 0)
        .map((se) => ({ number: se.number, watched: se.completed }));
      entry.state = computeState(entry);
      commit(entry);
    }
    return { show: entry || null, episodes };
  }

  throw new TraktError(404, tr('Unknown route', 'Route inconnue'));
}
