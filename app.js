import { handle, login, finishLogin } from './trakt.js';
import { lang, locale, setLang, tr } from './i18n.js';

const $ = (s) => document.querySelector(s);

// Dans l'app Mac (Electron), la barre du haut sert de barre de titre.
if (navigator.userAgent.includes('Electron')) document.documentElement.classList.add('mac-app');

const STATES = {
  all:       { label: tr('All', 'Toutes') },
  watching:  { label: tr('Watching', 'En cours'), color: 'var(--st-watching)' },
  uptodate:  { label: tr('Up to date', 'À jour'), color: 'var(--st-uptodate)' },
  watchlist: { label: tr('Watchlist', 'À voir'), color: 'var(--st-watchlist)' },
  completed: { label: tr('Completed', 'Terminées'), color: 'var(--st-completed)' },
  dropped:   { label: tr('Archived', 'Abandonnées'), color: 'var(--st-dropped)' },
  none:      { label: '', color: 'var(--st-dropped)' }, // hors bibliothèque : résultats de recherche
};
const BADGE = {
  watching: tr('Watching', 'En cours'), uptodate: tr('Up to date', 'À jour'), completed: tr('Completed', 'Terminée'),
  dropped: tr('Archived', 'Abandonnée'), watchlist: tr('Watchlist', 'À voir'), none: tr('Not watched', 'Pas vue'),
};
const SHOW_STATUS = {
  'returning series': tr('Returning', 'En production'), continuing: tr('Returning', 'En production'),
  'in production': tr('In production', 'En tournage'), planned: tr('Planned', 'Prévue'), upcoming: tr('Upcoming', 'À venir'),
  pilot: tr('Pilot', 'Pilote'), canceled: tr('Canceled', 'Annulée'), ended: tr('Ended', 'Terminée'),
};

const store = {
  get(k, d) { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
};

let lib = null;
let status = null;
let filter = 'watching'; // on démarre toujours sur « En cours »
let sortKey = store.get('sort', 'last');
let query = '';
let others = { q: '', shows: [], busy: false, error: '' }; // séries de Trakt qui répondent à la recherche

let similar = null; // { id, title, shows, busy, error } : séries proches d'une série

const findShow = (id) => lib?.shows.find((s) => s.trakt === id) || others.shows.find((s) => s.trakt === id)
  || similar?.shows.find((s) => s.trakt === id);

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtDate = (d) => d ? new Date(d).toLocaleDateString(locale, { day: 'numeric', month: 'short', year: 'numeric' }) : '—';
const nf = new Intl.NumberFormat(locale);
const pct = (s) => (s.aired ? Math.min(100, Math.round((s.watched / s.aired) * 100)) : 0);

const api = (path, { method = 'GET', body } = {}) => handle(method, new URL(path, location.origin), body);

function show(id, on = true) { $(id).hidden = !on; }

// ---------- configuration / connexion ----------

async function init() {
  status = await api('/api/status');
  $('#redirectUri').textContent = status.redirectUri;
  const form = $('#configForm');
  form.client_id.value = '';
  form.username.value = status.username || '';
  show('#logoutBtn', status.authenticated);
  show('#loginBox', status.canLogin && !status.authenticated);

  const ready = status.configured && (status.authenticated || status.username);
  if (!ready || !$('#authError').hidden) return openSetup();
  show('#setup', false);
  await loadLibrary();
}

function openSetup() {
  show('#setup', true);
  show('#dashboard', false);
  show('#refreshBtn', false);
  show('#search', false);
  show('#error', false);
  $('#configForm').client_id.placeholder = status.configured ? tr('already saved — leave empty to keep it', 'déjà enregistré — laisser vide pour garder') : '';
  $('#configForm').client_id.required = !status.configured;
}

$('#lang').value = lang;
$('#lang').onchange = (e) => setLang(e.target.value);
$('#settingsBtn').onclick = () => ($('#setup').hidden ? openSetup() : init());

$('#configForm').onsubmit = async (e) => {
  e.preventDefault();
  const f = e.target;
  const body = { username: f.username.value };
  if (f.client_id.value.trim()) body.client_id = f.client_id.value;
  await api('/api/config', { method: 'POST', body });
  status = await api('/api/status');
  show('#loginBox', status.canLogin && !status.authenticated);
  if (status.authenticated || (status.configured && status.username)) init();
};

$('#logoutBtn').onclick = async () => {
  await api('/api/logout', { method: 'POST' });
  lib = null;
  init();
};

$('#loginBtn').onclick = $('#noteLogin').onclick = () => login();

// ---------- bibliothèque ----------

let retryTimer;
let loadId = 0;
let loading = false;

// Le bouton Actualiser montre le chargement en cours et reste inactif jusqu'au bout.
function setLoading(on) {
  loading = on;
  const btn = $('#refreshBtn');
  btn.disabled = on;
  btn.setAttribute('aria-busy', on);
  btn.querySelector('.label').textContent = on ? tr('Loading', 'Chargement') : tr('Refresh', 'Actualiser');
}

function showLibrary() {
  if (!$('#setup').hidden) return; // réglages ouverts entre-temps
  show('#dashboard', true);
  show('#publicNote', !lib.authed);
  show('#refreshBtn', true);
  show('#search', true);
  render();
}

async function loadLibrary(refresh = false) {
  clearTimeout(retryTimer);
  const id = ++loadId;
  show('#error', false);
  setLoading(true);
  try {
    if (!refresh) {
      // On affiche tout de suite la dernière version connue ; la suite se passe en arrière-plan.
      const saved = await api('/api/shows?saved=1');
      if (id !== loadId) return;
      lib = saved;
      show('#dashboard', Boolean(lib));
      if (lib) showLibrary();
    }
    show('#loading', !lib);
    const fresh = await api(`/api/shows${refresh ? '?refresh=1' : ''}`);
    if (id !== loadId) return;
    if (fresh !== lib) {
      lib = fresh;
      // À l'ouverture, les vignettes viennent d'être demandées à Trakt : on les garde.
      if (refresh) nextEps.clear();
      showLibrary();
    }
    show('#loading', false);
    await Promise.all(nextEps.values());
  } catch (err) {
    if (id !== loadId) return;
    $('#error').textContent = err.retryAfter
      ? `${err.message} ${tr(`Retrying automatically in ${err.retryAfter} s.`, `Nouvel essai automatique dans ${err.retryAfter} s.`)}`
      : err.message;
    if (err.retryAfter) retryTimer = setTimeout(() => loadLibrary(refresh), (err.retryAfter + 1) * 1000);
    show('#error', true);
  } finally {
    if (id === loadId) { show('#loading', false); setLoading(false); }
  }
}

$('#refreshBtn').onclick = () => loadLibrary(true);

// Au retour sur l'onglet, on resynchronise discrètement (le serveur ne
// recharge depuis Trakt que si quelque chose a changé).
document.addEventListener('visibilitychange', async () => {
  if (document.hidden || !lib || loading || $('#detail').open || $('#epDetail').open) return;
  try {
    const fresh = await api('/api/shows');
    if (fresh.fetchedAt !== lib.fetchedAt) { lib = fresh; nextEps.clear(); render(); }
  } catch { /* on garde l'affichage actuel */ }
});
let searchTimer;
function setQuery(text) {
  similar = null;
  query = text.trim().toLowerCase();
  clearTimeout(searchTimer);
  // Les anciens résultats restent affichés pendant la frappe.
  others = query.length < 2 ? { q: '', shows: [], busy: false, error: '' } : { ...others, q: query, busy: true, error: '' };
  // Petit délai : une seule requête à la fin de la frappe.
  if (others.busy) searchTimer = setTimeout(() => searchTrakt(query), 400);
  renderChips();
  renderGrid();
  window.scrollTo(0, 0);
}
async function searchTrakt(q) {
  let result;
  try {
    result = { shows: (await api(`/api/search?q=${encodeURIComponent(q)}`)).shows, error: '' };
  } catch (err) {
    result = { shows: [], error: err.message };
  }
  if (others.q !== q) return; // la recherche a changé entre-temps
  others = { q, busy: false, ...result };
  renderGrid();
}
$('#search').oninput = (e) => setQuery(e.target.value);
$('#sort').value = sortKey;
$('#sort').onchange = (e) => { sortKey = e.target.value; store.set('sort', sortKey); renderGrid(); };

function render() {
  renderStats();
  renderChips();
  renderGrid();
}

// Série de « À voir » pas commencée, dont la diffusion a débuté après son ajout ou
// depuis moins de 30 jours : elle reste dans « À voir » et apparaît aussi dans « En cours ».
const justStarted = (s) => {
  const first = Date.parse(s.firstAired);
  return s.state === 'watchlist' && !s.watched && !s.dropped && first <= Date.now()
    && (first > Date.parse(s.listedAt) || first > Date.now() - 30 * 86_400_000);
};
const inWatching = (s) => s.state === 'watching' || justStarted(s);
const unstarted = (s) => s.state === 'watchlist' && !s.watched && !justStarted(s);

function renderStats() {
  const s = lib.shows;
  const u = lib.user || {};
  // Même compte que le total : les séries pas encore commencées de « À voir » n'y sont pas.
  const followed = s.filter((x) => x.state !== 'watchlist' || x.watched);
  $('#who').textContent = `${u.name || u.username || ''}${u.username ? ` · @${u.username}` : ''} · ${nf.format(followed.length)} ${tr('shows', 'séries')}`;
  const eps = followed.reduce((n, x) => n + x.watched, 0);
  const minutes = followed.reduce((n, x) => n + x.watched * (x.runtime || 0), 0);
  const remaining = s.filter(inWatching).reduce((n, x) => n + Math.max(0, x.aired - x.watched), 0);
  const days = minutes / 1440;
  const hours = nf.format(Math.round(minutes / 60));
  const items = [
    [nf.format(followed.length), tr('shows', 'séries'), tr('Shows followed', 'Séries suivies')],
    [nf.format(eps), tr('ep. seen', 'ép. vus'), tr('Episodes watched', 'Épisodes vus')],
    [days >= 1 ? `${nf.format(Math.round(days))} ${tr('d', 'j')}` : `${hours} h`, tr('on screen', 'à l’écran'), tr(`About ${hours} h of viewing`, `Environ ${hours} h devant l’écran`)],
    [nf.format(s.filter((x) => x.state === 'completed').length), tr('completed', 'terminées'), tr('Shows completed', 'Séries terminées')],
    [nf.format(remaining), tr('behind', 'en retard'), tr('Episodes left to watch (shows in progress)', 'Épisodes en retard (séries en cours)')],
  ];
  $('#stats').innerHTML = items.map(([b, l, title]) => `<div class="stat" title="${title}"><b>${b}</b><span>${l}</span></div>`).join('');
}

function renderChips() {
  const counts = { all: lib.shows.length };
  for (const s of lib.shows) counts[s.state] = (counts[s.state] || 0) + 1;
  counts.watching = lib.shows.filter(inWatching).length;
  if (!counts[filter]) filter = 'all';
  $('#chips').innerHTML = Object.entries(STATES)
    .filter(([k]) => k === 'all' || counts[k])
    .map(([k, v]) => `<button class="chip" role="tab" data-k="${k}" aria-selected="${k === filter && !query && !similar}" style="--c:${v.color || 'var(--muted)'}">
        ${v.color ? '<span class="dot"></span>' : ''}${v.label}<span class="n">${counts[k] || 0}</span></button>`)
    .join('');
  $('#chips').querySelectorAll('.chip').forEach((b) => (b.onclick = () => {
    filter = b.dataset.k;
    // La recherche porte sur toutes les séries : choisir une catégorie la referme.
    $('#search').value = '';
    setQuery('');
  }));
}

const lastDate = (s) => Date.parse(s.lastWatched || (justStarted(s) ? s.firstAired : s.listedAt) || 0) || 0;
const SORTERS = {
  last: (a, b) => lastDate(b) - lastDate(a),
  title: (a, b) => a.title.localeCompare(b.title, locale, { sensitivity: 'base' }),
  year: (a, b) => (b.year || 0) - (a.year || 0),
  progress: (a, b) => pct(b) - pct(a),
  remaining: (a, b) => (b.aired - b.watched) - (a.aired - a.watched),
  rating: (a, b) => (b.myRating || 0) - (a.myRating || 0),
};

// Séries proches d'une série, à la place de la grille.
async function openSimilar(s) {
  $('#search').value = '';
  setQuery('');
  const view = { id: s.trakt, title: s.title, shows: [], busy: true, error: '' };
  similar = view;
  renderChips();
  renderGrid();
  try {
    view.shows = (await api(`/api/shows/${s.trakt}/related`)).shows;
  } catch (err) {
    view.error = err.message;
  }
  view.busy = false;
  if (similar === view) renderGrid();
}
$('#similarClose').onclick = () => setQuery($('#search').value);

function renderGrid() {
  show('#similarHead', Boolean(similar));
  show('#similarError', Boolean(similar?.error));
  if (similar) {
    $('#similarTitle').innerHTML = `${esc(tr(`Similar to ${similar.title}`, `Séries proches de ${similar.title}`))}${similar.busy ? ' <span class="spinner"></span>' : ''}`;
    $('#similarError').textContent = similar.error;
  }
  // Trakt reconnaît aussi les titres sans accents ou dans une autre langue.
  const hits = new Set(others.busy ? [] : others.shows.map((s) => s.trakt));
  // Les séries déjà dans la bibliothèque y gardent leur état.
  const list = similar ? similar.shows.map((s) => lib.shows.find((x) => x.trakt === s.trakt) || s) : lib.shows
    .filter((s) => query || filter === 'all' || (filter === 'watching' ? inWatching(s) : s.state === filter))
    .filter((s) => !query || s.title.toLowerCase().includes(query) || (s.network || '').toLowerCase().includes(query) || hits.has(s.trakt))
    // En cherchant, les séries déjà regardées passent devant « À voir ».
    .sort((a, b) => (query ? (b.watched > 0) - (a.watched > 0) : 0) || SORTERS[sortKey](a, b) || a.title.localeCompare(b.title, locale));

  const known = new Set(lib.shows.map((s) => s.trakt));
  const more = others.shows.filter((s) => !known.has(s.trakt));
  show('#others', Boolean(others.busy || others.error || more.length));
  show('#othersBusy', others.busy);
  show('#othersError', Boolean(others.error));
  $('#othersError').textContent = others.error;
  $('#othersGrid').innerHTML = more.map(cardHtml).join('');
  show('#empty', list.length === 0 && $('#others').hidden && !similar?.busy && !similar?.error);
  $('#grid').innerHTML = list.map(cardHtml).join('');
  document.querySelectorAll('.grid .card').forEach((el) => {
    el.querySelector('.cardmain').onclick = () => openDetail(Number(el.dataset.id));
    el.oncontextmenu = (e) => { e.preventDefault(); openMenu(Number(el.dataset.id), e.clientX, e.clientY, Boolean(nextTarget(e))); };
  });
  list.filter(inWatching).forEach((s) => loadNext(s.trakt));
  posterObserver.disconnect();
  list.filter((s) => !s.poster).forEach((s) => posterObserver.observe($(`.card[data-id="${s.trakt}"]`)));
}

function cardHtml(s) {
  const c = STATES[s.state].color;
  const p = pct(s);
  const right = s.state === 'none' ? (s.aired ? `${s.aired} ${tr('ep.', 'ép.')}` : '')
    : unstarted(s) ? fmtDate(s.listedAt) : `${s.watched}/${s.aired || '?'} ${tr('ep.', 'ép.')}`;
  return `<div class="card${completing.has(s.trakt) ? ' busy' : ''}" data-id="${s.trakt}" style="--c:${c}">
    <button class="cardmain">
    <div class="poster">
      ${s.poster ? `<img loading="lazy" src="${esc(s.poster)}" alt="" onerror="this.remove()">` : ''}
      <div class="ph">${esc(s.title)}</div>
      ${s.state === 'none' ? '' : `<span class="badge">${BADGE[s.state]}</span>`}
      ${s.myRating ? `<span class="rate">★ ${s.myRating}</span>` : ''}
    </div>
    <div class="meta">
      <h3>${esc(s.title)}</h3>
      ${s.state === 'none' || unstarted(s) ? '' : `<div class="bar"><i style="width:${p}%"></i></div>`}
      <div class="line"><span>${s.year || ''}</span><span>${right}</span></div>
    </div>
    </button>
    ${inWatching(s) ? `<div class="nextep" data-next="${s.trakt}" role="button" tabindex="0">${nextHtml(nextEps.get(s.trakt))}</div>` : ''}
  </div>`;
}

// Affiches manquantes : chargées quand la carte approche de l'écran.
const posterObserver = new IntersectionObserver((entries) => {
  for (const e of entries) if (e.isIntersecting) { posterObserver.unobserve(e.target); loadPoster(Number(e.target.dataset.id)); }
}, { rootMargin: '300px' });
const posterLoads = new Map(); // id -> promesse en cours

function loadPoster(id) {
  if (posterLoads.has(id)) return posterLoads.get(id);
  const p = api(`/api/shows/${id}/images`).then((im) => {
    const s = findShow(id);
    if (!s || !im.poster) return;
    s.poster = im.poster;
    s.fanart ||= im.fanart;
    const box = $(`.card[data-id="${id}"] .poster`);
    if (box && !box.querySelector('img')) box.insertAdjacentHTML('afterbegin', `<img src="${esc(s.poster)}" alt="" onerror="this.remove()">`);
  }).catch((err) => {
    setTimeout(() => {
      const card = $(`.card[data-id="${id}"]`);
      if (card && !findShow(id)?.poster) posterObserver.observe(card);
    }, ((err.retryAfter || 30) + 1) * 1000);
  }).finally(() => posterLoads.delete(id));
  posterLoads.set(id, p);
  return p;
}

// ---------- épisodes à voir (séries en cours) ----------

// id -> { episodes, index }, { error }, ou une promesse pendant le chargement.
const nextEps = new Map();

function nextHtml(n) {
  if (n?.error) return `<div class="still"></div><div class="nextmeta" title="${esc(n.error)}">${esc(n.error)}</div>`;
  if (!n || n instanceof Promise) return `<div class="still"></div><div class="nextmeta">${tr('Loading…', 'Chargement…')}</div>`;
  const ep = n.episodes[n.index];
  if (!ep) return '';
  const label = code(ep.season, ep.number);
  const left = n.episodes.filter(toWatch);
  return `<div class="still">
      ${ep.image ? `<img draggable="false" src="${esc(ep.image)}" alt="" onerror="this.remove()">` : ''}
      <span class="ph">${label}</span>
      <span class="count">${left.indexOf(ep) + 1}/${left.length}</span>
    </div>
    <div class="nextmeta" title="${esc(ep.title || '')}"><b>${label}</b> ${esc(ep.title || epName(ep))}</div>`;
}

async function loadNext(id) {
  if (nextEps.has(id)) return;
  const pending = api(`/api/shows/${id}/next`).catch((err) => {
    // Refus de Trakt (Client ID, connexion…) : insister ne sert à rien et finit par nous faire bloquer.
    if (err.status === 401 || err.status === 403) return { error: err.message };
    // Nouvel essai automatique quand Trakt limite les requêtes ou est injoignable.
    const failed = { error: tr('Waiting for Trakt…', 'En attente de Trakt…') };
    setTimeout(() => {
      if (nextEps.get(id) === failed) { nextEps.delete(id); loadNext(id); }
    }, ((err.retryAfter || 30) + 1) * 1000);
    return failed;
  });
  nextEps.set(id, pending);
  const n = await pending;
  if (nextEps.get(id) !== pending) return; // bibliothèque rechargée entre-temps
  nextEps.set(id, n);
  const el = $(`[data-next="${id}"]`);
  if (el) el.innerHTML = nextHtml(n);
  refreshCount(id);
}

// Le total d'épisodes a pu être recompté d'après les dates de diffusion.
function refreshCount(id) {
  const s = lib?.shows.find((x) => x.trakt === id);
  const card = $(`.card[data-id="${id}"]`);
  if (!s || !card || unstarted(s)) return;
  card.querySelector('.line span:last-child').textContent = `${s.watched}/${s.aired || '?'} ${tr('ep.', 'ép.')}`;
  const bar = card.querySelector('.bar i');
  if (bar) bar.style.width = `${pct(s)}%`;
}

const toWatch = (ep) => ep.aired && !ep.watched;

// Position suivante dans ce sens, ou -1. Les vignettes (onlyToWatch) sautent
// les épisodes déjà vus ou pas encore diffusés ; la fiche les parcourt tous.
function stepIndex(n, step, onlyToWatch) {
  for (let i = n.index + step; i >= 0 && i < n.episodes.length; i += step) {
    if (!onlyToWatch || toWatch(n.episodes[i])) return i;
  }
  return -1;
}

// step : +1 = épisode suivant, -1 = précédent.
function moveNext(id, step) {
  const inDialog = epDlg.open;
  const card = nextEps.get(id);
  const n = inDialog ? epView : card;
  if (!n?.episodes) return;
  const to = stepIndex(n, step, !inDialog);
  if (to < 0) return;
  n.index = to;
  const slide = (el) => {
    el.classList.remove('from-left', 'from-right');
    void el.offsetWidth; // relance l'animation
    el.classList.add(step > 0 ? 'from-right' : 'from-left');
  };
  const el = $(`[data-next="${id}"]`);
  // La vignette d'où vient la fiche la suit, mais seulement sur les épisodes à voir.
  const follow = inDialog && n.fromCard && card?.episodes && toWatch(n.episodes[to]);
  if (follow) card.index = to;
  if (el && (follow || !inDialog)) { el.innerHTML = nextHtml(card); slide(el); }
  if (inDialog) { fillEpisode(id); slide($('#epContent')); }
  const ahead = n.episodes[stepIndex(n, step, !inDialog)]?.image;
  if (ahead) new Image().src = ahead;
}

// Écouteurs posés une fois sur la grille et la fiche : ils survivent aux re-rendus.
const grid = $('#grid');
const epDlg = $('#epDetail');
const nextTarget = (e) => e.target.closest?.('.nextep');
// Série visée par un geste : celle de la vignette, ou celle de la fiche ouverte.
const swipeId = (e) => e.target.closest?.('.comments') ? null : Number((epDlg.contains(e.target) ? epDlg : nextTarget(e))?.dataset.next) || null;
const SWIPE = 35; // px
let drag = null;
let swiped = false;

document.addEventListener('pointerdown', (e) => {
  swiped = false;
  const id = swipeId(e);
  // Le résumé reste sélectionnable : pas de glisser depuis le texte.
  drag = id && e.button === 0 && e.target !== epDlg && !e.target.closest('.overview, .seen')
    ? { id, x: e.clientX, y: e.clientY } : null;
});
window.addEventListener('pointerup', (e) => {
  if (!drag) return;
  const { id, x, y } = drag;
  drag = null;
  const dx = e.clientX - x;
  if (Math.abs(dx) < SWIPE || Math.abs(dx) < Math.abs(e.clientY - y)) return;
  swiped = true; // ce geste n'est pas un clic
  moveNext(id, dx < 0 ? 1 : -1);
});
window.addEventListener('pointercancel', () => (drag = null));

// Trackpad : un balayage à deux doigts = un épisode. Les événements d'inertie
// qui suivent sont ignorés, sauf si la vitesse remonte (nouveau balayage).
const wheel = { id: null, acc: 0, at: 0, last: 0, movedAt: 0, locked: false };
function onWheel(e) {
  const id = swipeId(e);
  if (!id || Math.abs(e.deltaX) <= Math.abs(e.deltaY)) return;
  e.preventDefault();
  const speed = Math.abs(e.deltaX);
  const fresh = e.timeStamp - wheel.at > 150 || id !== wheel.id;
  const again = wheel.locked && e.timeStamp - wheel.movedAt > 350 && speed > 15 && speed > wheel.last * 1.5;
  if (fresh || again) { wheel.acc = 0; wheel.locked = false; }
  Object.assign(wheel, { id, at: e.timeStamp, last: speed });
  if (wheel.locked) return;
  wheel.acc += e.deltaX;
  if (Math.abs(wheel.acc) < SWIPE) return;
  wheel.locked = true;
  wheel.movedAt = e.timeStamp;
  moveNext(id, wheel.acc > 0 ? 1 : -1);
}
grid.addEventListener('wheel', onWheel, { passive: false });
epDlg.addEventListener('wheel', onWheel, { passive: false });

grid.addEventListener('click', (e) => {
  const el = nextTarget(e);
  if (el && !swiped) openEpisode(Number(el.dataset.next));
});
grid.addEventListener('keydown', (e) => {
  const el = nextTarget(e);
  if (!el) return;
  const id = Number(el.dataset.next);
  if (e.key === 'ArrowRight') moveNext(id, 1);
  else if (e.key === 'ArrowLeft') moveNext(id, -1);
  else if (e.key === 'Enter' || e.key === ' ') openEpisode(id);
  else return;
  e.preventDefault();
});

epDlg.addEventListener('click', (e) => {
  if (e.target.closest('.seen')) toggleSeen();
  else if (e.target.closest('.close') || (e.target === epDlg && !swiped)) epDlg.close();
});
document.addEventListener('keydown', (e) => {
  if (!epDlg.open || (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft')) return;
  e.preventDefault();
  moveNext(Number(epDlg.dataset.next), e.key === 'ArrowRight' ? 1 : -1);
});

// Épisodes parcourus par la fiche, avec sa propre position.
let epView = null;

function openEpisode(id, list = { ...nextEps.get(id), fromCard: true }) {
  epView = list;
  commentsOpen = false;
  if (fillEpisode(id)) epDlg.showModal();
}

const TRAKT_LOGO = '<img class="trakt-logo" src="trakt.svg" alt="" draggable="false">';
const traktBtn = (link, title) =>
  `<a class="btn trakt" href="${esc(link)}" target="_blank" rel="noopener" title="${title}">${TRAKT_LOGO}trakt</a>`;

function fillEpisode(id) {
  const s = findShow(id);
  const n = epView;
  const ep = n?.episodes?.[n.index];
  if (!s || !ep) return false;
  epDlg.dataset.next = id;
  const link = `https://trakt.tv/shows/${s.slug}/seasons/${ep.season}/episodes/${ep.number}`;
  epDlg.innerHTML = `
    <button class="close" aria-label="${tr('Close', 'Fermer')}">✕</button>
    <div class="ep-main">
    <div id="epContent">
    <div class="still">
      ${ep.aired || ep.watched ? `<button class="seen" role="switch" aria-label="${tr('Seen', 'Vu')}"><i></i><span></span></button>` : ''}
      <span class="count">${n.index + 1}/${n.episodes.length}</span>
      ${ep.image || s.fanart ? `<img draggable="false" src="${esc(ep.image || s.fanart)}" alt="" onerror="this.remove()">` : ''}
    </div>
    <div class="ep-body">
      <div class="ep-head">
        <div>
          <p class="muted ep-show">${esc(s.title)} · ${tr('Season', 'Saison')} ${ep.season}, ${tr('episode', 'épisode')} ${ep.number}</p>
          <h2>${esc(ep.title || epName(ep))}</h2>
        </div>
        <div class="ep-actions">
          <button class="btn" id="commentsBtn" aria-expanded="${commentsOpen}">${tr('Comments', 'Commentaires')}</button>
          ${traktBtn(link, tr('View episode on Trakt', 'Voir l’épisode sur Trakt'))}
        </div>
      </div>
      <div class="facts">
        <div><b>${code(ep.season, ep.number)}</b>${tr('episode', 'épisode')}</div>
        <div><b>${fmtDate(ep.firstAired)}</b>${tr('aired', 'diffusion')}</div>
        <div><b>${ep.runtime ? `${ep.runtime} min` : '—'}</b>${tr('runtime', 'durée')}</div>
        <div><b>${ep.rating ? ep.rating.toFixed(1) : '—'}</b>${tr('Trakt rating', 'note Trakt')}${ep.votes ? ` (${nf.format(ep.votes)} votes)` : ''}</div>
      </div>
      <p class="overview">${esc(ep.overview || tr('No summary available.', 'Pas de résumé disponible.'))}</p>
    </div>
    </div>
    </div>
    ${commentsOpen ? `<aside class="comments" tabindex="0" aria-label="${tr('Comments', 'Commentaires')}"></aside>` : ''}`;
  paintSeen();
  epDlg.classList.toggle('with-comments', commentsOpen);
  epDlg.scrollTop = 0;
  clearTimeout(commentsTimer);
  // Petit délai : en balayant vite, on ne charge que l'épisode où l'on s'arrête.
  if (commentsOpen) {
    const panel = epDlg.querySelector('.comments');
    panel.innerHTML = `${commentsHead()}<p class="muted"><span class="spinner"></span> ${tr('Loading…', 'Chargement…')}</p>`;
    commentsTimer = setTimeout(() => loadComments(panel, id, ep), 250);
  }
  return true;
}

// Interrupteur « vu » de la fiche : mis à jour sur place pour que le bouton glisse.
function paintSeen() {
  const btn = epDlg.querySelector('.seen');
  if (!btn) return;
  const { watched } = epView.episodes[epView.index];
  btn.setAttribute('aria-checked', watched);
  btn.querySelector('span').textContent = watched ? tr('Seen', 'Vu') : tr('Not seen', 'Non vu');
  // aria-disabled plutôt que disabled : le bouton garde le focus pendant l'envoi.
  btn.setAttribute('aria-disabled', !epView.canEdit || marking.has(Number(epDlg.dataset.next)));
  btn.title = epView.canEdit ? '' : tr('Sign in to Trakt (Settings) to edit your shows.', 'Connecte-toi à Trakt (Réglages) pour modifier tes séries.');
}

async function toggleSeen() {
  const id = Number(epDlg.dataset.next);
  const s = findShow(id);
  const ep = epView.episodes[epView.index];
  if (!s || !epView.canEdit || marking.has(id)) return;
  const was = ep.watched;
  marking.add(id);
  ep.watched = !was; // glisse tout de suite, revient en arrière si Trakt refuse
  paintSeen();
  let eps = null;
  try {
    const r = await api(`/api/shows/${id}/episodes`, { method: 'POST', body: was ? { remove: [ep.trakt] } : { add: [ep.trakt] } });
    if (r.show) Object.assign(s, r.show);
    eps = r.episodes;
  } catch (err) {
    alert(err.message);
    // Trakt a pu enregistrer le changement malgré l'erreur : on relit son état.
    eps = await api(`/api/shows/${id}/episodes`).catch(() => null);
    const now = eps?.seasons.flatMap((se) => se.episodes).find((e) => e.trakt === ep.trakt);
    ep.watched = now ? now.watched : was;
  }
  marking.delete(id);
  nextEps.delete(id);
  if (epDlg.open) paintSeen();
  const dlg = $('#detail');
  if (eps && dlg.open && dlg.dataset.id === String(id)) refreshDetail(s, eps);
  render();
}

// ---------- commentaires Trakt d'un épisode ----------

let commentsOpen = false;
let commentsTimer;
let commentsSort = store.get('commentsSort', 'oldest') === 'newest' ? 'newest' : 'oldest';

const commentsHead = (total = '') => `<div class="comments-head">
    <h3>${tr('Comments', 'Commentaires')} <span class="muted">${total}</span></h3>
    <button class="btn mini" id="commentsSort" title="${tr('Reverse order', 'Inverser le tri')}">${commentsSort === 'oldest' ? tr('↑ Oldest first', '↑ Plus anciens d’abord') : tr('↓ Newest first', '↓ Plus récents d’abord')}</button>
  </div>`;

epDlg.addEventListener('click', (e) => {
  const hidden = e.target.closest('.spoiler:not(.shown)');
  if (hidden) { hidden.classList.add('shown'); hidden.removeAttribute('role'); hidden.removeAttribute('tabindex'); return; }
  if (e.target.closest('#commentsSort')) {
    commentsSort = commentsSort === 'oldest' ? 'newest' : 'oldest';
    store.set('commentsSort', commentsSort);
    fillEpisode(Number(epDlg.dataset.next));
    $('#commentsSort').focus();
    return;
  }
  if (!e.target.closest('#commentsBtn')) return;
  commentsOpen = !commentsOpen;
  fillEpisode(Number(epDlg.dataset.next));
  $('#commentsBtn').focus();
});
epDlg.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.matches('.spoiler')) e.target.click();
});

const spoilerHtml = (html) => `<span class="spoiler" role="button" tabindex="0" title="${tr('Spoiler: click to show', 'Spoiler : cliquer pour afficher')}">${html}</span>`;

function commentHtml(c) {
  // Passages [spoiler]…[/spoiler], ou commentaire entier signalé comme spoiler.
  const text = c.spoiler
    ? spoilerHtml(esc(c.text.replace(/\[\/?spoiler\]/gi, '')))
    : esc(c.text).replace(/\[spoiler\]([\s\S]*?)\[\/spoiler\]/gi, (_, t) => spoilerHtml(t));
  const info = [
    c.likes && `♥ ${nf.format(c.likes)}`,
    c.replies && `${c.replies} ${c.replies > 1 ? tr('replies', 'réponses') : tr('reply', 'réponse')}`,
  ].filter(Boolean).join(' · ');
  return `<article class="comment">
      <header>
        <span class="avatar">${esc([...c.user][0].toUpperCase())}${c.avatar ? `<img loading="lazy" src="${esc(c.avatar)}" alt="" onerror="this.remove()">` : ''}</span>
        <div><b>${esc(c.user)}</b><span class="muted">${fmtDate(c.date)}${c.review ? ` · ${tr('Review', 'Critique')}` : ''}</span></div>
        ${c.rating ? `<span class="tag">★ ${c.rating}</span>` : ''}
      </header>
      <p>${text}</p>
      ${info ? `<footer class="muted">${info}</footer>` : ''}
    </article>`;
}

async function loadComments(panel, id, ep) {
  let page = 1;
  let pages = 1;
  let busy = false;
  const more = async () => {
    if (busy || page > pages || !panel.isConnected) return;
    busy = true;
    try {
      const r = await api(`/api/shows/${id}/seasons/${ep.season}/episodes/${ep.number}/comments?sort=${commentsSort}&page=${page}`);
      pages = r.pages;
      if (page === 1) {
        panel.innerHTML = commentsHead(nf.format(r.total))
          + (r.comments.length ? '' : `<p class="muted">${tr('No comments on this episode.', 'Aucun commentaire sur cet épisode.')}</p>`);
      }
      panel.insertAdjacentHTML('beforeend', r.comments.map(commentHtml).join(''));
      page++;
    } catch (err) {
      panel.querySelector('.error')?.remove();
      if (page === 1) panel.innerHTML = commentsHead();
      panel.insertAdjacentHTML('beforeend', `<p class="error">${esc(err.message)}</p>`);
      pages = 0; // pas de nouvel essai en boucle
    } finally {
      busy = false;
    }
  };
  // La suite se charge en approchant du bas.
  panel.addEventListener('scroll', () => {
    if (panel.scrollHeight - panel.scrollTop - panel.clientHeight < 400) more();
  });
  await more();
}

// ---------- menu clic droit ----------

const menu = document.createElement('div');
menu.className = 'ctx';
menu.setAttribute('role', 'menu');
menu.hidden = true;
document.body.append(menu);
const closeMenu = () => (menu.hidden = true);
document.addEventListener('click', (e) => { if (!menu.contains(e.target)) closeMenu(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenu(); });
window.addEventListener('scroll', closeMenu, { passive: true });
window.addEventListener('resize', closeMenu);

// Écran tactile : un appui long ouvre le même menu que le clic droit.
let press = null;
let pressed = false; // l'appui long n'est pas un clic
document.addEventListener('pointerdown', () => (pressed = false), true);
$('#dashboard').addEventListener('pointerdown', (e) => {
  const card = e.pointerType === 'touch' && e.target.closest('.card');
  if (!card) return;
  press = { x: e.clientX, y: e.clientY, timer: setTimeout(() => {
    pressed = true;
    drag = null;
    openMenu(Number(card.dataset.id), press.x, press.y, Boolean(nextTarget(e)));
  }, 500) };
});
const endPress = () => clearTimeout(press?.timer);
window.addEventListener('pointermove', (e) => {
  if (press && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 10) endPress();
});
window.addEventListener('pointerup', endPress);
window.addEventListener('pointercancel', endPress);
window.addEventListener('click', (e) => {
  if (!pressed || menu.contains(e.target)) return;
  pressed = false;
  e.stopPropagation();
  e.preventDefault();
}, true);

// onThumb : le menu est ouvert sur la vignette d'épisode, pas sur l'affiche.
function openMenu(id, x, y, onThumb) {
  const s = findShow(id);
  const items = [];
  const n = onThumb && nextEps.get(id);
  const ep = n?.episodes?.[n.index];
  if (ep && toWatch(ep) && !marking.has(id)) items.push([tr('Mark as watched', 'Marquer comme vu'), () => markWatched(s, ep)], null);
  const started = s.watched > 0;
  const left = !(s.aired > 0 && s.watched >= s.aired);
  if (lib.authed && left && s.aired > 0 && (s.state === 'none' || s.state === 'watchlist') && !marking.has(id)) {
    // Une série encore en production passe dans « À jour », pas dans « Terminées ».
    const ended = s.status === 'ended' || s.status === 'canceled';
    items.push([ended ? tr('Add to Completed', 'Ajouter aux Terminées') : tr('Add to Up to date', 'Ajouter aux séries À jour'), () => markAllWatched(s)], null);
  }
  if (s.state === 'dropped' || (s.state === 'watchlist' && started)) items.push([tr('Resume', 'Reprendre'), () => setState(s, 'watching')]);
  if (lib.authed && s.state === 'none') items.push([tr('Add to Watchlist', 'Ajouter à À voir'), () => setState(s, 'watchlist')]);
  if (left && (s.state === 'watching' || s.state === 'dropped')) items.push([tr('Move to Watchlist', 'Mettre dans À voir'), () => setState(s, 'watchlist')]);
  if (s.state === 'watching' || s.state === 'uptodate' || (s.state === 'watchlist' && started)) items.push([tr('Archive', 'Abandonner'), () => setState(s, 'dropped')]);
  if (items.length && items.at(-1)) items.push(null);
  items.push([tr('View details', 'Voir la fiche'), () => openDetail(id)]);
  items.push([tr('Similar', 'Séries proches'), () => openSimilar(s)]);
  items.push([tr('Open on Trakt', 'Ouvrir sur Trakt'), () => window.open(`https://trakt.tv/shows/${s.slug}`, '_blank', 'noopener'), TRAKT_LOGO]);

  menu.innerHTML = `<div class="ctx-title">${esc(s.title)}${ep ? ` · ${code(ep.season, ep.number)}` : ''}</div>` + items.map((it, i) =>
    it ? `<button role="menuitem" data-i="${i}">${it[2] || ''}${esc(it[0])}</button>` : '<hr>').join('');
  menu.querySelectorAll('button').forEach((b) => (b.onclick = () => { closeMenu(); items[b.dataset.i][1](); }));
  menu.hidden = false;
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(x, innerWidth - r.width - 8)}px`;
  menu.style.top = `${Math.min(y, innerHeight - r.height - 8)}px`;
  menu.querySelector('button')?.focus();
}

const marking = new Set(); // séries dont un épisode est en cours d'envoi : évite un double visionnage

async function markWatched(s, ep) {
  marking.add(s.trakt);
  $(`[data-next="${s.trakt}"]`)?.classList.add('busy');
  try {
    const r = await api(`/api/shows/${s.trakt}/episodes`, { method: 'POST', body: { add: [ep.trakt] } });
    if (r.show) Object.assign(s, r.show);
  } catch (err) {
    alert(err.message);
  } finally {
    // Même après une erreur : Trakt a pu enregistrer l'épisode, on relit son état.
    marking.delete(s.trakt);
    nextEps.delete(s.trakt);
    render();
  }
}

const completing = new Set(); // séries dont tous les épisodes sont en cours d'envoi

// Marque comme vus tous les épisodes déjà diffusés.
async function markAllWatched(s) {
  const id = s.trakt;
  marking.add(id);
  completing.add(id);
  renderGrid();
  try {
    const { seasons } = await api(`/api/shows/${id}/episodes`);
    const add = seasons.flatMap((se) => se.episodes).filter(toWatch).map((ep) => ep.trakt);
    if (!add.length) throw new Error(tr('No episodes left to mark.', 'Aucun épisode à marquer.'));
    const r = await api(`/api/shows/${id}/episodes`, { method: 'POST', body: { add } });
    if (r.show) Object.assign(s, r.show);
  } catch (err) {
    alert(err.message);
  } finally {
    marking.delete(id);
    completing.delete(id);
    nextEps.delete(id);
    render();
  }
}

// « À voir » et « Abandonnée » sont enregistrés chez Trakt.
async function setState(s, state) {
  try {
    const r = await api(`/api/shows/${s.trakt}/state`, { method: 'POST', body: { state } });
    if (r.show) Object.assign(s, r.show);
    render();
  } catch (err) {
    alert(err.message);
  }
}

// ---------- détail ----------

async function openDetail(id) {
  const s = findShow(id);
  if (!s.poster) await loadPoster(id);
  const dlg = $('#detail');
  const c = STATES[s.state].color;
  const link = `https://trakt.tv/shows/${s.slug}`;
  dlg.dataset.id = id;
  dlg.innerHTML = `
    <div class="hero" style="background-image:${s.fanart ? `url('${esc(s.fanart)}')` : 'none'}">
      <button class="close" aria-label="${tr('Close', 'Fermer')}">✕</button>
    </div>
    <div class="dbody" style="--c:${c}">
      <div class="dside">
        <div class="poster">${s.poster ? `<img src="${esc(s.poster)}" alt="">` : `<div class="ph">${esc(s.title)}</div>`}</div>
        ${traktBtn(link, tr('View show on Trakt', 'Voir la série sur Trakt'))}
      </div>
      <div>
        <h2>${esc(s.title)}</h2>
        <div class="tags">
          <span class="badge" style="position:static">${BADGE[s.state]}</span>
          ${s.year ? `<span class="tag">${s.year}</span>` : ''}
          ${s.network ? `<span class="tag">${esc(s.network)}</span>` : ''}
          ${s.status ? `<span class="tag">${SHOW_STATUS[s.status] || esc(s.status)}</span>` : ''}
          ${s.genres.slice(0, 4).map((g) => `<span class="tag">${esc(g)}</span>`).join('')}
        </div>
        <p class="overview">${esc(s.overview || '')}</p>
        <div class="facts" id="facts">${factsHtml(s)}</div>
      </div>
      <div class="next" id="nextEp" hidden></div>
      <div class="note" id="epNote" hidden></div>
      <div class="seasons" id="seasons"><p class="muted"><span class="spinner"></span> ${tr('Loading episodes…', 'Chargement des épisodes…')}</p></div>
    </div>`;
  dlg.querySelector('.close').onclick = () => dlg.close();
  dlg.onclick = (e) => { if (e.target === dlg) dlg.close(); };
  dlg.showModal();

  try {
    const eps = await api(`/api/shows/${id}/episodes`);
    if (dlg.open && dlg.dataset.id === String(id)) renderEpisodes(s, eps);
  } catch (err) {
    $('#seasons').innerHTML = `<p class="error">${esc(err.message)}</p>`;
  }
}

function factsHtml(s) {
  return `
    <div><b>${s.watched}/${s.aired || '?'}</b>${tr('episodes watched', 'épisodes vus')}</div>
    <div><b>${pct(s)}${tr('%', ' %')}</b>${tr('progress', 'progression')}</div>
    <div><b>${s.lastWatched ? fmtDate(s.lastWatched) : '—'}</b>${tr('last watched', 'dernier visionnage')}</div>
    <div><b>${s.myRating ? `★ ${s.myRating}/10` : '—'}</b>${tr('my rating', 'ma note')}</div>
    <div><b>${s.rating ? s.rating.toFixed(1) : '—'}</b>${tr('Trakt rating', 'note Trakt')}</div>`;
}

const epName = (e) => `${tr('Episode', 'Épisode')} ${e.number}`;
const code = (s, e) => `S${String(s).padStart(2, '0')}E${String(e).padStart(2, '0')}`;
const openSeasons = new Set(); // saisons dépliées, conservées entre deux rendus

function renderEpisodes(s, data) {
  const note = $('#epNote');
  if (!data.canEdit) {
    note.innerHTML = tr('<a href="#" id="epLogin">Sign in to Trakt</a> to tick episodes.', '<a href="#" id="epLogin">Connecte-toi à Trakt</a> pour cocher des épisodes.');
    $('#epLogin').onclick = (e) => { e.preventDefault(); login(); };
    show('#epNote', true);
  } else show('#epNote', false);

  if (data.next) {
    $('#nextEp').innerHTML = `<b>${tr('Next episode:', 'Prochain épisode :')}</b> ${code(data.next.season, data.next.number)}${data.next.title ? ` — ${esc(data.next.title)}` : ''}`;
    show('#nextEp', true);
  } else show('#nextEp', false);

  const dis = data.canEdit ? '' : 'disabled';
  $('#seasons').innerHTML = data.seasons.map((se) => {
    const aired = se.episodes.filter((e) => e.aired);
    const seen = aired.filter((e) => e.watched).length;
    const p = aired.length ? Math.round((seen / aired.length) * 100) : 0;
    const all = aired.length > 0 && seen === aired.length;
    const key = `${s.trakt}:${se.number}`;
    return `<details class="season-block" data-key="${key}" ${openSeasons.has(key) ? 'open' : ''}>
      <summary class="season">
        <span>${tr('Season', 'Saison')} ${se.number}</span>
        <div class="bar"><i style="width:${p}%"></i></div>
        <span>${seen}/${aired.length}</span>
        <button class="btn mini" data-season="${se.number}" data-all="${all ? 0 : 1}" ${dis || (aired.length ? '' : 'disabled')}>${all ? tr('Untick all', 'Tout décocher') : tr('Tick all', 'Tout cocher')}</button>
      </summary>
      <ul class="eps">
        ${se.episodes.map((e) => `<li class="${e.aired ? '' : 'future'}">
          <div class="eprow">
            <input type="checkbox" aria-label="${code(se.number, e.number)} ${tr('watched', 'vu')}" data-ep="${e.trakt}" ${e.watched ? 'checked' : ''} ${dis || (e.aired ? '' : 'disabled')}>
            <button class="epopen" data-open="${e.trakt}">
            <span class="epcode">${code(se.number, e.number)}</span>
            <span class="eptitle">${esc(e.title || epName(e))}</span>
            <span class="epdate">${e.firstAired ? fmtDate(e.firstAired) : tr('unknown date', 'date inconnue')}</span>
            </button>
          </div>
        </li>`).join('')}
      </ul>
    </details>`;
  }).join('') || `<p class="muted">${tr('No episodes listed.', 'Aucun épisode listé.')}</p>`;

  const root = $('#seasons');
  root.querySelectorAll('details').forEach((d) => (d.ontoggle = () => {
    d.open ? openSeasons.add(d.dataset.key) : openSeasons.delete(d.dataset.key);
  }));
  const episodes = data.seasons.flatMap((se) => se.episodes.map((e) => ({ ...e, season: se.number })));
  root.querySelectorAll('button[data-open]').forEach((b) => (b.onclick = () => {
    openEpisode(s.trakt, { canEdit: data.canEdit, episodes, index: episodes.findIndex((e) => e.trakt === Number(b.dataset.open)) });
  }));
  if (!data.canEdit) return;

  root.querySelectorAll('input[data-ep]').forEach((cb) => (cb.onchange = () => {
    const ep = Number(cb.dataset.ep);
    sync(s, cb.checked ? { add: [ep] } : { remove: [ep] });
  }));
  root.querySelectorAll('button[data-season]').forEach((b) => (b.onclick = (e) => {
    e.preventDefault(); // ne pas replier la saison
    const se = data.seasons.find((x) => x.number === Number(b.dataset.season));
    const add = b.dataset.all === '1';
    const ids = se.episodes.filter((ep) => ep.aired && ep.watched !== add).map((ep) => ep.trakt);
    if (!add && !confirm(tr(`Remove the ${ids.length} episodes of season ${se.number} from your Trakt history?`, `Retirer les ${ids.length} épisodes de la saison ${se.number} de ton historique Trakt ?`))) return;
    sync(s, add ? { add: ids } : { remove: ids });
  }));
}

// Fiche série ouverte : chiffres, badge et liste après un changement.
function refreshDetail(s, episodes) {
  $('#facts').innerHTML = factsHtml(s);
  const badge = $('#detail .tags .badge');
  badge.textContent = BADGE[s.state];
  badge.style.setProperty('--c', STATES[s.state].color);
  renderEpisodes(s, episodes);
}

async function sync(s, body) {
  const root = $('#seasons');
  root.classList.add('busy');
  root.querySelectorAll('input, button').forEach((el) => (el.disabled = true));
  try {
    const r = await api(`/api/shows/${s.trakt}/episodes`, { method: 'POST', body });
    if (r.show) Object.assign(s, r.show);
    nextEps.delete(s.trakt);
    refreshDetail(s, r.episodes);
    render();
  } catch (err) {
    alert(err.message);
    const eps = await api(`/api/shows/${s.trakt}/episodes`).catch(() => null);
    if (eps) renderEpisodes(s, eps);
  } finally {
    root.classList.remove('busy');
  }
}

async function start() {
  const authError = await finishLogin(() => {
    $('#error').textContent = tr('Trakt is not responding yet: sign-in will finish automatically, keep the app open.', 'Trakt ne répond pas encore : la connexion va se terminer automatiquement, laisse l’app ouverte.');
    show('#error', true);
  });
  show('#error', false);
  if (authError) { $('#authError').textContent = authError; show('#authError', true); }
  await init();
}
start().catch((err) => { $('#error').textContent = err.message; show('#error', true); });
