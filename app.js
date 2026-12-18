/* Lector EPUB personal v2 — libros, progreso, marcadores, subrayados y estadísticas en un repo privado de GitHub */
'use strict';

const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const PROGRESS_FILE = 'progress.json';
const LIBRARY_FILE = 'library.json';
const DONE = 0.995;

/* ---------- Configuración y preferencias locales ---------- */
let CFG = (() => { try { return JSON.parse(localStorage.getItem('cfg')); } catch { return null; } })();
const prefs = Object.assign({
  theme: 'light', fontSize: 100, font: 'georgia', lineHeight: 1.6, margin: 2, justify: true,
  flow: 'paginated', wakeLock: true, filter: 'reading', sort: 'recent', folder: '', view: 'grid',
}, JSON.parse(localStorage.getItem('prefs') || '{}'));
// Ajustes antiguos o inválidos (p. ej. de la v1) -> valores por defecto
{
  const ok = { font: ['georgia', 'literata', 'sans', 'dyslexic'], theme: ['light', 'sepia', 'dark', 'night'],
    flow: ['paginated', 'scrolled'], filter: ['reading', 'all', 'unread', 'done'], sort: ['recent', 'title', 'author', 'progress'], view: ['grid', 'list'] };
  const def = { font: 'georgia', theme: 'light', flow: 'paginated', filter: 'reading', sort: 'recent', view: 'grid' };
  if (prefs.font === 'serif') prefs.font = 'georgia';
  for (const k in ok) if (!ok[k].includes(prefs[k])) prefs[k] = def[k];
  for (const [k, lo, hi, d] of [['fontSize', 60, 220, 100], ['lineHeight', 1, 3, 1.6], ['margin', 0, 20, 2]])
    if (!(typeof prefs[k] === 'number' && prefs[k] >= lo && prefs[k] <= hi)) prefs[k] = d;
}
const savePrefs = () => localStorage.setItem('prefs', JSON.stringify(prefs));
const DEVICE = localStorage.getItem('device') || (() => {
  const id = Math.random().toString(36).slice(2, 10); localStorage.setItem('device', id); return id;
})();

/* ---------- IndexedDB: libros, portadas y posiciones en caché ---------- */
const db = (() => {
  let p;
  const open = () => p || (p = new Promise((res, rej) => {
    const r = indexedDB.open('biblioteca', 1);
    r.onupgradeneeded = () => ['books', 'covers', 'locations', 'meta'].forEach(s => r.result.createObjectStore(s));
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  }));
  const tx = async (store, mode, fn) => {
    const d = await open();
    return new Promise((res, rej) => {
      const t = d.transaction(store, mode), req = fn(t.objectStore(store));
      t.oncomplete = () => res(req && req.result); t.onerror = () => rej(t.error);
    });
  };
  return {
    get: (s, k) => tx(s, 'readonly', st => st.get(k)),
    set: (s, k, v) => tx(s, 'readwrite', st => st.put(v, k)),
    del: (s, k) => tx(s, 'readwrite', st => st.delete(k)),
  };
})();

/* ---------- API de GitHub ---------- */
const gh = {
  url: p => `https://api.github.com/repos/${CFG.owner}/${CFG.repo}/${p}`,
  encPath: p => p.split('/').map(encodeURIComponent).join('/'),
  req(p, opts = {}) {
    return fetch(this.url(p), {
      ...opts, cache: 'no-store',
      headers: { Authorization: `Bearer ${CFG.token}`, Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28', ...(opts.headers || {}) },
    });
  },
  async listEpubs() {
    const r = await this.req(`git/trees/${encodeURIComponent(CFG.branch)}?recursive=1`);
    if (!r.ok) throw new Error(r.status === 404 ? 'Repo o rama no encontrados (revisa usuario, repo y permisos del token)' :
      r.status === 401 ? 'Token no válido o caducado' : `Error GitHub ${r.status}`);
    const j = await r.json();
    return j.tree.filter(f => f.type === 'blob' && /\.epub$/i.test(f.path)).map(f => ({ path: f.path, size: f.size }));
  },
  async raw(path) {
    const r = await this.req(`contents/${this.encPath(path)}?ref=${encodeURIComponent(CFG.branch)}`,
      { headers: { Accept: 'application/vnd.github.raw' } });
    if (!r.ok) { const e = new Error(`No se pudo descargar (${r.status})`); e.status = r.status; throw e; }
    return r;
  },
  async getJSON(path) {
    const r = await this.req(`contents/${path}?ref=${encodeURIComponent(CFG.branch)}`);
    if (r.status === 404) return { data: null, sha: null };
    if (!r.ok) throw new Error(`${path} ${r.status}`);
    const j = await r.json();
    let txt;
    if (j.content) txt = new TextDecoder().decode(Uint8Array.from(atob(j.content.replace(/\n/g, '')), c => c.charCodeAt(0)));
    else txt = await (await this.raw(path)).text(); // archivos > 1 MB
    return { data: JSON.parse(txt || '{}'), sha: j.sha };
  },
  putJSON(path, data, sha, message) {
    const bytes = new TextEncoder().encode(JSON.stringify(data));
    let bin = ''; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return this.req(`contents/${path}`, {
      method: 'PUT',
      body: JSON.stringify({ message, content: btoa(bin), branch: CFG.branch, ...(sha ? { sha } : {}) }),
    });
  },
};

/* ---------- Datos sincronizados (progress.json) ----------
   Claves: ruta del libro -> { cfi, pct, title, author, finishedAt, bookmarks[], highlights[], updated }
           "_stats_<dispositivo>" -> { days: {fecha: segundos}, pages: {fecha: n}, updated }
   Al fusionar gana la entrada con "updated" más reciente; las estadísticas van por dispositivo para no pisarse. */
const store = {
  local: JSON.parse(localStorage.getItem('progress') || '{}'),
  dirty: localStorage.getItem('dirty') === '1',
  timer: null,
  persist() { localStorage.setItem('progress', JSON.stringify(this.local)); localStorage.setItem('dirty', this.dirty ? '1' : '0'); },
  get(k) { return this.local[k]; },
  set(k, patch) {
    this.local[k] = { ...(this.local[k] || {}), ...patch, updated: Date.now() };
    this.dirty = true; this.persist(); setSync('pending');
    if (!this.timer) this.timer = setTimeout(() => this.push(), 30000);
  },
  merge(remote) {
    for (const [k, v] of Object.entries(remote || {})) {
      const l = this.local[k];
      if (!l || (v.updated || 0) > (l.updated || 0)) this.local[k] = v;
    }
    this.persist();
  },
  async pull() {
    try {
      const { data } = await gh.getJSON(PROGRESS_FILE);
      this.merge(data);
      if (Object.entries(this.local).some(([k, v]) => !data?.[k] || (v.updated || 0) > (data[k].updated || 0))) this.dirty = true;
      this.persist(); setSync(this.dirty ? 'pending' : 'ok');
      if (this.dirty) this.push();
    } catch { setSync('off'); }
  },
  async push(retry = true) {
    clearTimeout(this.timer); this.timer = null;
    if (!this.dirty || !navigator.onLine || !CFG) return;
    setSync('syncing');
    try {
      const { data, sha } = await gh.getJSON(PROGRESS_FILE); // lo último, para no pisar a otro dispositivo
      this.merge(data);
      const r = await gh.putJSON(PROGRESS_FILE, this.local, sha, 'Progreso de lectura');
      if (r.ok) { this.dirty = false; this.persist(); setSync('ok'); }
      else if ((r.status === 409 || r.status === 422) && retry) return this.push(false);
      else { setSync('off'); if (r.status === 403) toast('El token no tiene permiso de escritura (Contents: Read and write)'); }
    } catch { setSync('off'); }
  },
};
function setSync(s) {
  const el = $('#rSync'); if (!el) return;
  el.textContent = { ok: '☁✓', pending: '☁…', syncing: '☁⟳', off: '☁✕' }[s];
  el.title = { ok: 'Sincronizado', pending: 'Pendiente de sincronizar', syncing: 'Sincronizando', off: 'Sin conexión con GitHub' }[s];
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) store.push(); else if (rendition) requestWake();
});
window.addEventListener('pagehide', () => store.push());
window.addEventListener('online', () => store.push());

/* ---------- Utilidades ---------- */
function toast(msg, ms = 2500) {
  const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add('hidden'), ms);
}
const fileName = path => path.split('/').pop().replace(/\.epub$/i, '').replace(/_+/g, ' ');
const folderOf = path => path.includes('/') ? path.split('/').slice(0, -1).join('/') : '';
const today = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const fmtMin = s => { const m = Math.round(s / 60); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`; };
const THEMES = ['light', 'sepia', 'dark', 'night'];
function applyTheme() { document.body.classList.remove(...THEMES); document.body.classList.add(prefs.theme); }
function show(id) { ['#setup', '#library', '#stats', '#reader'].forEach(s => $(s).classList.toggle('hidden', s !== id)); }

/* ---------- Ajustes de conexión ---------- */
function openSetup(cancelable) {
  show('#setup');
  $('#cfgCancel').classList.toggle('hidden', !cancelable);
  $('#pairBox').classList.toggle('hidden', !CFG);
  if (CFG) { $('#cfgOwner').value = CFG.owner; $('#cfgRepo').value = CFG.repo; $('#cfgBranch').value = CFG.branch; $('#cfgToken').value = CFG.token; }
}
$('#cfgSave').onclick = async () => {
  const c = { owner: $('#cfgOwner').value.trim(), repo: $('#cfgRepo').value.trim(),
    branch: $('#cfgBranch').value.trim() || 'main', token: $('#cfgToken').value.trim() };
  if (!c.owner || !c.repo || !c.token) { $('#cfgMsg').textContent = 'Rellena todos los campos.'; return; }
  CFG = c; $('#cfgMsg').textContent = 'Comprobando…';
  try { await gh.listEpubs(); localStorage.setItem('cfg', JSON.stringify(c)); $('#cfgMsg').textContent = ''; openLibrary(true); }
  catch (e) { $('#cfgMsg').textContent = e.message; }
};
$('#cfgCancel').onclick = () => openLibrary();
$('#pairSend').onclick = () => {
  const code = KPair.clean($('#pairCode').value);
  if (code.length !== 16) { $('#pairMsg').textContent = 'El código tiene 16 letras y números (sin contar los guiones).'; return; }
  $('#pairMsg').textContent = 'Enviando…';
  KPair.send(code, CFG.token, err => {
    $('#pairMsg').textContent = err ? `No se pudo enviar: ${err}` : '✓ Enviado. En unos segundos el otro dispositivo lo recibirá.';
    if (!err) $('#pairCode').value = '';
  });
};

/* ---------- Biblioteca ---------- */
let BOOKS = [], LIBMETA = {};
const info = path => {
  const m = LIBMETA[path] || {}, p = store.get(path) || {};
  return { title: m.title || p.title || fileName(path), author: m.author || p.author || '', cover: m.cover, p };
};

async function openLibrary(refresh = false) {
  show('#library'); applyTheme();
  syncLibraryControls();
  const cached = await db.get('meta', 'list');
  if (cached && !refresh) { BOOKS = cached.books; LIBMETA = cached.meta || {}; render(); }
  $('#status').textContent = 'Actualizando…';
  const [list, meta] = await Promise.allSettled([gh.listEpubs(), gh.getJSON(LIBRARY_FILE), store.pull(), typeof nb !== 'undefined' && nb.pull()]);
  if (list.status === 'fulfilled') {
    BOOKS = list.value;
    if (meta.status === 'fulfilled' && meta.value.data) LIBMETA = meta.value.data.books || meta.value.data;
    await db.set('meta', 'list', { books: BOOKS, meta: LIBMETA });
    $('#status').textContent = '';
  } else $('#status').textContent = BOOKS.length ? 'Sin conexión: mostrando la última lista guardada.' : list.reason.message;
  render();
}
function syncLibraryControls() {
  document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('on', b.dataset.f === prefs.filter));
  $('#sort').value = prefs.sort;
  $('#grid').classList.toggle('list', prefs.view === 'list');
  $('#btnView').textContent = prefs.view === 'list' ? '☰' : '▦';
}
function render() {
  // Carpetas
  const folders = [...new Set(BOOKS.map(b => folderOf(b.path)).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'es'));
  $('#folder').innerHTML = `<option value="">Todas las carpetas</option>` +
    folders.map(f => `<option value="${esc(f)}">${esc(f.replace(/\//g, ' / '))}</option>`).join('');
  $('#folder').classList.toggle('hidden', !folders.length);
  if (!folders.includes(prefs.folder)) prefs.folder = '';
  $('#folder').value = prefs.folder;

  const q = $('#search').value.trim().toLowerCase();
  let items = BOOKS.map(b => ({ ...b, ...info(b.path) }));
  if (prefs.folder) items = items.filter(b => folderOf(b.path) === prefs.folder || folderOf(b.path).startsWith(prefs.folder + '/'));
  if (q) items = items.filter(b => `${b.path} ${b.title} ${b.author}`.toLowerCase().includes(q));
  const pct = b => b.p.pct || 0;
  if (prefs.filter === 'reading') items = items.filter(b => b.p.cfi && pct(b) < DONE);
  if (prefs.filter === 'unread') items = items.filter(b => !b.p.cfi);
  if (prefs.filter === 'done') items = items.filter(b => pct(b) >= DONE);
  const cmp = (a, b) => a.localeCompare(b, 'es', { sensitivity: 'base' });
  const sorters = {
    recent: (a, b) => (b.p.lastRead || b.p.updated || 0) - (a.p.lastRead || a.p.updated || 0) || cmp(a.title, b.title),
    title: (a, b) => cmp(a.title, b.title),
    author: (a, b) => cmp(a.author || '~', b.author || '~') || cmp(a.title, b.title),
    progress: (a, b) => pct(b) - pct(a) || cmp(a.title, b.title),
  };
  items.sort(sorters[prefs.sort]);

  const grid = $('#grid'); grid.innerHTML = '';
  if (!$('#status').textContent || $('#status').dataset.auto) {
    $('#status').dataset.auto = '1';
    $('#status').textContent = items.length ? `${items.length} libro${items.length > 1 ? 's' : ''}` :
      (prefs.filter === 'reading' && !q ? 'No estás leyendo nada aún. Mira en "Todos".' : 'Nada por aquí.');
  }
  const frag = document.createDocumentFragment();
  for (const b of items) {
    const el = document.createElement('div'); el.className = 'book';
    const pc = Math.round(pct(b) * 100);
    el.innerHTML = `<div class="cover"><span>${esc(b.title)}</span></div>
      <div class="btitle">${esc(b.title)}</div>
      <div class="bmeta">${esc([b.author || folderOf(b.path), pc ? (pc >= 100 ? '✓ Terminado' : pc + '%') : ''].filter(Boolean).join(' · '))}</div>
      <div class="bar"><i style="width:${pc}%"></i></div>`;
    el.dataset.path = b.path;
    el.onclick = () => openBook(b.path);
    frag.appendChild(el); coverObserver.observe(el);
  }
  grid.appendChild(frag);
}
// Portadas: se cargan al aparecer en pantalla (caché en el dispositivo)
const coverObserver = new IntersectionObserver(entries => entries.forEach(en => {
  if (!en.isIntersecting) return;
  coverObserver.unobserve(en.target); loadCover(en.target);
}), { rootMargin: '300px' });
async function loadCover(el) {
  const path = el.dataset.path;
  let blob = await db.get('covers', path);
  const coverPath = LIBMETA[path]?.cover;
  if (!blob && coverPath && navigator.onLine) {
    try { blob = await (await gh.raw(coverPath)).blob(); db.set('covers', path, blob); } catch {}
  }
  if (blob) { const img = new Image(); img.loading = 'lazy'; img.src = URL.createObjectURL(blob); el.querySelector('.cover').appendChild(img); }
}

$('#search').oninput = () => { $('#status').dataset.auto = '1'; render(); };
$('#tabs').onclick = e => { if (e.target.dataset.f) { prefs.filter = e.target.dataset.f; savePrefs(); syncLibraryControls(); render(); } };
$('#sort').onchange = e => { prefs.sort = e.target.value; savePrefs(); render(); };
$('#folder').onchange = e => { prefs.folder = e.target.value; savePrefs(); render(); };
$('#btnView').onclick = () => { prefs.view = prefs.view === 'list' ? 'grid' : 'list'; savePrefs(); syncLibraryControls(); };
$('#btnRefresh').onclick = () => openLibrary(true);
$('#btnUpload').onclick = () => {
  const folders = [...new Set(BOOKS.map(b => folderOf(b.path)).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'es'));
  openPanel(`<h3>＋ Subir libros</h3>
    <p class="muted">Se suben a tu repositorio privado. Las portadas y fichas se generan solas en 1–3 minutos.</p>
    <div class="row"><span>Carpeta</span><select id="upFolder"><option value="">(raíz)</option>
      ${folders.map(f => `<option value="${esc(f)}" ${f === prefs.folder ? 'selected' : ''}>${esc(f)}</option>`).join('')}
      <option value="__new">Nueva carpeta…</option></select></div>
    <input id="upNewFolder" class="hidden" placeholder="Nombre de la carpeta (p. ej. Novela/Rusa)">
    <div id="upDrop" style="border:2px dashed var(--muted);border-radius:12px;padding:28px;text-align:center;margin:12px 0;cursor:pointer">
      Arrastra aquí tus EPUB<br><span class="muted">o toca para elegirlos</span></div>
    <div id="upList"></div>`);
  $('#upFolder').onchange = e => $('#upNewFolder').classList.toggle('hidden', e.target.value !== '__new');
  const drop = $('#upDrop');
  drop.onclick = () => $('#upFile').click();
  drop.ondragover = e => { e.preventDefault(); drop.style.borderColor = 'var(--accent)'; };
  drop.ondragleave = () => { drop.style.borderColor = 'var(--muted)'; };
  drop.ondrop = e => { e.preventDefault(); drop.style.borderColor = 'var(--muted)'; uploadBooks([...e.dataTransfer.files]); };
};
$('#upFile').onchange = e => { uploadBooks([...e.target.files]); e.target.value = ''; };
async function uploadBooks(files) {
  files = files.filter(f => /\.epub$/i.test(f.name));
  if (!files.length) { toast('Solo se pueden subir archivos .epub'); return; }
  let folder = $('#upFolder')?.value || '';
  if (folder === '__new') folder = ($('#upNewFolder').value || '').trim();
  folder = folder.split('/').map(p => p.trim().replace(/[\\:*?"<>|]/g, '')).filter(Boolean).join('/');
  const list = $('#upList');
  const clean = n => n.replace(/[\\/:*?"<>|#%]/g, '').replace(/\s+/g, '_').replace(/_+/g, '_');
  const existing = new Set(BOOKS.map(b => b.path));
  let ok = 0;
  for (const f of files) {
    const path = (folder ? folder + '/' : '') + clean(f.name);
    const row = document.createElement('div'); row.className = 'upl';
    row.innerHTML = `<span>${esc(f.name)}</span><span class="st muted">…</span>`; list && list.appendChild(row);
    const st = t => { const s = row.querySelector('.st'); if (s) s.textContent = t; };
    if (existing.has(path)) { st('ya existe'); continue; }
    if (f.size > 95 * 1024 * 1024) { st('demasiado grande (máx. ~95 MB)'); continue; }
    try {
      st('subiendo…');
      const buf = await f.arrayBuffer(), bytes = new Uint8Array(buf);
      let bin = ''; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      const r = await gh.req(`contents/${gh.encPath(path)}`, { method: 'PUT',
        body: JSON.stringify({ message: `Añadir ${path}`, content: btoa(bin), branch: CFG.branch }) });
      if (r.ok) { st('✓ subido'); ok++; existing.add(path); BOOKS.push({ path, size: f.size }); await db.set('books', path, buf); }
      else if (r.status === 422) st('ya existe');
      else if (r.status === 403) st('✕ el token no tiene permiso de escritura');
      else st('✕ error ' + r.status);
    } catch (e) { st('✕ ' + (navigator.onLine ? 'error' : 'sin conexión')); }
  }
  if (ok) {
    await db.set('meta', 'list', { books: BOOKS, meta: LIBMETA });
    toast(`${ok} libro${ok > 1 ? 's' : ''} subido${ok > 1 ? 's' : ''}. Portadas en unos minutos.`, 4000);
    render();
  }
}
$('#btnSettings').onclick = () => openSetup(true);
$('#btnTheme').onclick = () => { prefs.theme = THEMES[(THEMES.indexOf(prefs.theme) + 1) % THEMES.length]; savePrefs(); applyTheme(); };
$('#btnStats').onclick = openStats;

/* ---------- Estadísticas ---------- */
const statsKey = '_stats_' + DEVICE;
function allDays(field = 'days') {
  const out = {};
  for (const [k, v] of Object.entries(store.local)) {
    if (!k.startsWith('_stats_')) continue;
    for (const [d, n] of Object.entries(v[field] || {})) out[d] = (out[d] || 0) + n;
  }
  return out;
}
function openStats() {
  show('#stats');
  const days = allDays('days'), pages = allDays('pages');
  const t = today(), now = new Date();
  const dayStr = off => { const d = new Date(now); d.setDate(d.getDate() - off); return today(d); };
  // Racha: días seguidos con ≥ 1 min (si hoy aún no has leído, cuenta desde ayer)
  let streak = 0, off = (days[t] || 0) >= 60 ? 0 : 1;
  while ((days[dayStr(off)] || 0) >= 60) { streak++; off++; }
  let best = 0, run = 0;
  Object.keys(days).sort().forEach((d, i, arr) => {
    if (days[d] < 60) { run = 0; return; }
    const prev = i && new Date(arr[i - 1]); const cur = new Date(d);
    run = prev && days[arr[i - 1]] >= 60 && (cur - prev) / 864e5 === 1 ? run + 1 : 1; best = Math.max(best, run);
  });
  let week = 0, month = 0; for (let i = 0; i < 7; i++) week += days[dayStr(i)] || 0; for (let i = 0; i < 30; i++) month += days[dayStr(i)] || 0;
  const total = Object.values(days).reduce((a, b) => a + b, 0);
  const year = now.getFullYear();
  const finished = Object.entries(store.local).filter(([k, v]) => !k.startsWith('_') && v.finishedAt)
    .map(([k, v]) => ({ path: k, at: v.finishedAt, ...info(k) })).sort((a, b) => b.at - a.at);
  const thisYear = finished.filter(f => new Date(f.at).getFullYear() === year);
  const reading = Object.entries(store.local).filter(([k, v]) => !k.startsWith('_') && v.cfi && (v.pct || 0) < DONE).length;
  const vals = Array.from({ length: 30 }, (_, i) => days[dayStr(29 - i)] || 0), max = Math.max(...vals, 60);

  $('#stats').innerHTML = `
    <header><button class="icon" id="sBack">←</button><h1>📊 Estadísticas</h1></header>
    <div class="kpis">
      <div class="kpi"><b>${fmtMin(days[t] || 0)}</b><span>Hoy</span></div>
      <div class="kpi"><b>${streak} 🔥</b><span>Racha de días (mejor: ${best})</span></div>
      <div class="kpi"><b>${fmtMin(week)}</b><span>Últimos 7 días</span></div>
      <div class="kpi"><b>${fmtMin(month)}</b><span>Últimos 30 días</span></div>
      <div class="kpi"><b>${thisYear.length}</b><span>Libros terminados en ${year}</span></div>
      <div class="kpi"><b>${reading}</b><span>Leyendo ahora</span></div>
      <div class="kpi"><b>${Math.round(total / 3600)} h</b><span>Tiempo total</span></div>
      <div class="kpi"><b>${Object.values(pages).reduce((a, b) => a + b, 0)}</b><span>Páginas pasadas</span></div>
    </div>
    <div class="sect">Minutos de lectura · últimos 30 días</div>
    <div class="chart">${vals.map((v, i) => `<div class="${v ? '' : 'zero'}" style="height:${Math.max(2, v / max * 100)}%" title="${dayStr(29 - i)}: ${fmtMin(v)}"></div>`).join('')}</div>
    <div class="chartx"><span>hace 30 días</span><span>hoy</span></div>
    <div class="sect">Terminados</div>
    <div class="flist">${finished.length ? finished.map(f => `<div>✓ ${esc(f.title)} <span class="muted">· ${new Date(f.at).toLocaleDateString('es-ES')}</span></div>`).join('')
      : '<div class="muted">Aún ninguno. ¡A por el primero!</div>'}</div>
    <p class="muted" style="padding:16px">El tiempo cuenta solo con el libro abierto y en pantalla; si pasas más de 3 minutos sin pasar página, se pausa.</p>`;
  $('#sBack').onclick = () => openLibrary();
}

// Cronómetro de lectura
let lastActivity = 0, tickTimer = null;
const touchActivity = () => { lastActivity = Date.now(); };
function startTicking() {
  stopTicking(); touchActivity();
  tickTimer = setInterval(() => {
    if (document.hidden || !rendition || Date.now() - lastActivity > 180000) return;
    const s = store.get(statsKey) || { days: {}, pages: {} }, d = today();
    s.days = { ...s.days, [d]: (s.days?.[d] || 0) + 15 };
    store.set(statsKey, { days: s.days });
  }, 15000);
}
function stopTicking() { clearInterval(tickTimer); tickTimer = null; }
function countPage() {
  const s = store.get(statsKey) || {}, d = today();
  store.local[statsKey] = { ...s, pages: { ...(s.pages || {}), [d]: (s.pages?.[d] || 0) + 1 }, updated: Date.now() };
}

/* ---------- Pantalla siempre encendida ---------- */
let wakeLock = null;
async function requestWake() {
  if (!prefs.wakeLock || !('wakeLock' in navigator) || document.hidden) return;
  try { wakeLock = await navigator.wakeLock.request('screen'); } catch {}
}
function releaseWake() { try { wakeLock && wakeLock.release(); } catch {} wakeLock = null; }

/* ---------- Lector ---------- */
let book = null, rendition = null, current = null;
const FONTS = {
  georgia: { label: 'Georgia', css: 'Georgia, "Times New Roman", serif' },
  literata: { label: 'Literata', css: '"Literata", Georgia, serif', url: 'https://fonts.googleapis.com/css2?family=Literata:ital,wght@0,400;0,700;1,400&display=swap' },
  sans: { label: 'Sans', css: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif' },
  dyslexic: { label: 'OpenDyslexic', css: '"OpenDyslexic", sans-serif', url: 'https://fonts.cdnfonts.com/css/opendyslexic' },
};
const THEME_CSS = {
  light: { body: { color: '#2b2620 !important', background: '#f6f1e7 !important' } },
  sepia: { body: { color: '#4a3b28 !important', background: '#f1e4c8 !important' } },
  dark: { body: { color: '#e8e1d4 !important', background: '#1d1b18 !important' }, a: { color: '#d9905f !important' } },
  night: { body: { color: '#9c8f78 !important', background: '#000 !important' }, a: { color: '#a8703f !important' }, img: { opacity: '.6' } },
};
const HL_COLORS = { yellow: '#f5d142', green: '#7bd389', blue: '#6fb3f2', pink: '#f28bb8' };

async function openBook(path) {
  try { await openBookInner(path); }
  catch (e) { showLoadError(path, e); }
}
function showLoadError(path, e) {
  if (current !== path) return;
  console.error(e);
  const l = $('#loading'); l.classList.remove('hidden');
  l.innerHTML = `<div style="text-align:center;max-width:420px;padding:16px">⚠️ No se pudo abrir el libro.<br><small class="muted">${esc(e && (e.message || e))}</small><br><br>
    <button id="lRetry">Reintentar</button> <button id="lClear">Volver a descargarlo</button></div>`;
  $('#lRetry').onclick = () => reopen(path);
  $('#lClear').onclick = async () => { await db.del('books', path); await db.del('locations', path); reopen(path); };
}
const withTimeout = (p, ms, msg) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(msg)), ms))]);
async function openBookInner(path) {
  current = path;
  show('#reader'); applyTheme(); $('#reader').classList.remove('chrome-off');
  $('#rtitle').textContent = info(path).title;
  $('#loading').classList.remove('hidden'); $('#loading').textContent = 'Cargando libro…';
  $('#viewer').querySelectorAll('.epub-container').forEach(n => n.remove());
  $('#progress').disabled = true; $('#rPct').textContent = ''; $('#rLeft').textContent = ''; lastLoc = null;
  setSync(store.dirty ? 'pending' : 'ok');

  let data = await db.get('books', path);
  if (!data) {
    try { $('#loading').textContent = 'Descargando…'; data = await (await gh.raw(path)).arrayBuffer(); await db.set('books', path, data); }
    catch (e) { $('#loading').textContent = e.message + ' — ¿sin conexión?'; return; }
  }
  if (current !== path) return;
  await withTimeout(store.pull(), 8000, 'sync').catch(() => {}); // por si otro dispositivo avanzó

  book = ePub(data);
  NAV = null; book.loaded.navigation.then(n => { NAV = n; });
  rendition = book.renderTo('viewer', {
    width: '100%', height: '100%', flow: prefs.flow === 'scrolled' ? 'scrolled-doc' : 'paginated', spread: 'auto', allowScriptedContent: false,
  });
  // Fuentes web dentro del libro
  rendition.hooks.content.register(contents => {
    const f = FONTS[prefs.font];
    if (f.url) { const l = contents.document.createElement('link'); l.rel = 'stylesheet'; l.href = f.url; contents.document.head.appendChild(l); }
  });
  applyReaderStyle();

  const saved = store.get(path) || {};
  let ready = false;
  const me = rendition;
  rendition.on('relocated', loc => ready && me === rendition && onRelocated(loc));
  await withTimeout(rendition.display(saved.cfi || undefined).catch(() => rendition.display()), 20000,
    'El libro tarda demasiado en mostrarse');
  if (saved.posFrom === 'kindle' && saved.spine != null) {
    const cfi = await withTimeout(cfiFromKindle(saved.spine, saved.chFrac || 0), 15000, 'kindle').catch(() => null);
    if (cfi) { saved.cfi = cfi; await rendition.display(cfi).catch(() => {}); toast('Continuando donde lo dejaste en el Kindle'); }
  }
  if (prefs.flow === 'scrolled' && saved.cfi) { // el modo scroll necesita un segundo salto tras maquetar
    await new Promise(r => setTimeout(r, 400)); await rendition.display(saved.cfi).catch(() => {});
  }
  ready = true;
  $('#loading').classList.add('hidden');
  store.set(path, { lastRead: Date.now() });
  drawHighlights();
  updateBookmarkBtn();

  book.loaded.metadata.then(m => {
    if (!LIBMETA[path]?.title && m.title) { $('#rtitle').textContent = m.title; store.set(path, { title: m.title, author: m.creator || '' }); }
  });
  // Portada desde el propio libro si no hay una generada
  db.get('covers', path).then(async c => {
    if (c || LIBMETA[path]?.cover) return;
    try { const u = await book.coverUrl(); if (u) db.set('covers', path, await (await fetch(u)).blob()); } catch {}
  });

  rendition.on('selected', onSelected);
  rendition.on('keyup', onKey);
  rendition.on('click', onTap);
  rendition.on('touchstart', e => { tStart = { x: e.changedTouches[0].screenX, y: e.changedTouches[0].screenY, t: Date.now() }; });
  rendition.on('touchend', onSwipe);
  startTicking(); requestWake();

  // Posiciones para el % (se calcula una vez por libro y se guarda)
  const cachedLoc = await db.get('locations', path);
  if (cachedLoc) book.locations.load(cachedLoc);
  else { $('#rPct').textContent = 'calculando…'; await book.locations.generate(1600); db.set('locations', path, book.locations.save()); }
  if (current !== path) return;
  $('#progress').disabled = false; updatePct(rendition.currentLocation()); updateTimeLeft();
}

function onRelocated(loc) {
  trackSpeed(loc);
  touchActivity(); countPage(); updatePct(loc); updateBookmarkBtn(); updateTimeLeft(loc);
  const prev = store.get(current) || {};
  const pct = book.locations.length() ? book.locations.percentageFromCfi(loc.start.cfi) : (prev.pct || 0);
  const patch = { cfi: loc.start.cfi, pct: loc.atEnd ? 1 : pct, lastRead: Date.now(), posFrom: 'web' };
  const kp = kindlePos(loc); if (kp) { patch.spine = kp.spine; patch.chFrac = kp.chFrac; }
  if ((loc.atEnd || pct >= DONE) && !prev.finishedAt) { patch.finishedAt = Date.now(); toast('🎉 ¡Libro terminado!'); }
  store.set(current, patch);
}
/* ---------- Posición compartida con el Kindle ----------
   Capítulo (índice del spine) + fracción de caracteres sin espacios dentro del capítulo. */
const nwsLen = s => s.replace(/\s+/g, '').length;
function textNodes(doc) {
  const out = [], w = doc.createTreeWalker(doc.body || doc.documentElement, NodeFilter.SHOW_TEXT);
  let n; while ((n = w.nextNode())) out.push(n);
  return out;
}
function kindlePos(loc) {
  try {
    const idx = loc.start.index, c = rendition.getContents().find(x => x.sectionIndex === idx);
    if (!c) return null;
    const range = new ePub.CFI(loc.start.cfi).toRange(c.document);
    if (!range) return null;
    let node = range.startContainer, off = range.startOffset;
    if (node.nodeType !== 3) { // apunta a un elemento: usar el primer texto a partir de ahí
      const target = node.childNodes[off] || node; const w = c.document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
      node = w.nextNode() || node; off = 0;
    }
    let before = 0;
    for (const t of textNodes(c.document)) {
      if (t === node) { before += nwsLen(t.textContent.slice(0, off)); break; }
      before += nwsLen(t.textContent);
    }
    const total = nwsLen(c.document.body.textContent);
    return total ? { spine: idx, chFrac: Math.round(before / total * 10000) / 10000 } : null;
  } catch { return null; }
}
async function cfiFromKindle(spine, frac) {
  const item = book.spine.get(spine); if (!item) return null;
  await rendition.display(item.href);
  const c = rendition.getContents().find(x => x.sectionIndex === spine); if (!c) return null;
  const total = nwsLen(c.document.body.textContent), target = frac * total;
  let acc = 0;
  for (const t of textNodes(c.document)) {
    const n = nwsLen(t.textContent);
    if (n && acc + n >= target) {
      let need = Math.max(0, Math.round(target - acc)), i = 0;
      const s = t.textContent;
      while (i < s.length && need > 0) { if (!/\s/.test(s[i])) need--; i++; }
      const r = c.document.createRange(); r.setStart(t, Math.min(i, s.length)); r.setEnd(t, Math.min(i, s.length));
      return c.cfiFromRange(r);
    }
    acc += n;
  }
  return null;
}
function updatePct(loc) {
  if (!loc || !loc.start || !book.locations.length()) return;
  const p = book.locations.percentageFromCfi(loc.start.cfi);
  $('#rPct').textContent = Math.round(p * 100) + '%';
  $('#progress').value = Math.round(p * 1000);
}
/* Tiempo restante: velocidad = segundos por "posición" (~1600 caracteres), medida al pasar páginas */
const speed = JSON.parse(localStorage.getItem('speed') || '{"secs":0,"locs":0}');
let lastLoc = null;
function trackSpeed(loc) {
  if (!book.locations.length() || !loc?.start) return;
  const n = book.locations.locationFromCfi(loc.start.cfi), now = Date.now();
  if (lastLoc && lastLoc.path === current) {
    const dl = n - lastLoc.n, dt = (now - lastLoc.t) / 1000;
    // solo avances normales hacia delante (no saltos del índice ni pausas largas)
    if (dl > 0 && dl <= 3 && dt >= 2 && dt <= 180) {
      speed.secs += dt; speed.locs += dl;
      if (speed.locs > 2000) { speed.secs /= 2; speed.locs /= 2; } // da más peso a lo reciente
      localStorage.setItem('speed', JSON.stringify(speed));
    }
  }
  lastLoc = { path: current, n, t: now };
}
const secsPerLoc = () => speed.locs >= 20 ? speed.secs / speed.locs : 64; // por defecto ≈ 250 palabras/min
const fmtLeft = s => { const m = Math.max(1, Math.round(s / 60)); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}`; };
function updateTimeLeft(loc) {
  const el = $('#rLeft'); loc = loc || rendition?.currentLocation();
  if (!el || !book || !book.locations.length() || !loc?.start) { if (el) el.textContent = ''; return; }
  const total = book.locations.length(), n = book.locations.locationFromCfi(loc.start.cfi);
  let chEnd = total;
  for (let i = loc.start.index + 1; i < book.spine.length; i++) {
    const it = book.spine.get(i); if (!it || it.linear === false || it.linear === 'no') continue;
    const l = book.locations.locationFromCfi(`epubcfi(${it.cfiBase}!/4)`);
    if (l > n) { chEnd = l; break; }
  }
  const spl = secsPerLoc();
  const ch = Math.max(0, chEnd - n) * spl, all = Math.max(0, total - n) * spl;
  el.textContent = loc.atEnd ? 'Fin' : `⏱ ${fmtLeft(ch)} cap. · ${fmtLeft(all)} libro`;
  el.title = `Estimado con tu velocidad${speed.locs >= 20 ? '' : ' (aún calibrando: lee un poco más)'}`;
}
$('#progress').onchange = e => rendition && rendition.display(book.locations.cfiFromPercentage(e.target.value / 1000));

function applyReaderStyle() {
  if (!rendition) return;
  Object.entries(THEME_CSS).forEach(([k, v]) => rendition.themes.register(k, v));
  rendition.themes.select(prefs.theme);
  rendition.themes.fontSize(prefs.fontSize + '%');
  rendition.themes.override('font-family', FONTS[prefs.font].css, true);
  rendition.themes.override('line-height', String(prefs.lineHeight), true);
  rendition.themes.override('text-align', prefs.justify ? 'justify' : 'left', true);
  rendition.themes.override('hyphens', prefs.justify ? 'auto' : 'manual', true);
  const pad = `0 ${prefs.margin}%`;
  if ($('#viewer').style.padding !== pad) {
    const cfi = rendition.location?.start?.cfi;
    $('#viewer').style.padding = pad;
    setTimeout(() => { try { rendition.resize(); if (cfi) rendition.display(cfi); } catch {} }, 250);
  }
}

function closeBook() {
  hideHlBar(); closePanel(); stopTicking(); releaseWake(); store.push(); if (typeof nb !== 'undefined') nb.push();
  if (book) book.destroy();
  book = rendition = current = null; lastSearch = { path: null, q: '', results: [] };
  $('#viewer').querySelectorAll('.epub-container').forEach(n => n.remove());
  openLibrary();
}
$('#rBack').onclick = closeBook;

/* Navegación: tocar laterales, deslizar, teclado */
const next = () => { touchActivity(); rendition && rendition.next(); };
const prev = () => { touchActivity(); rendition && rendition.prev(); };
let tStart = null, lastSwipe = 0;
function onTap(e) {
  if (Date.now() - lastSwipe < 400) return;
  const sel = e.view && e.view.getSelection && e.view.getSelection();
  if (sel && !sel.isCollapsed) return;
  if (e.target.closest && e.target.closest('a')) return;
  if (!$('#hlbar').classList.contains('hidden')) { hideHlBar(); return; }
  const frame = e.view.frameElement, rect = frame ? frame.getBoundingClientRect() : { left: 0 };
  const x = rect.left + e.clientX, w = window.innerWidth;
  if (prefs.flow === 'paginated' && x < w * 0.25) prev();
  else if (prefs.flow === 'paginated' && x > w * 0.75) next();
  else $('#reader').classList.toggle('chrome-off');
}
function onSwipe(e) {
  if (!tStart || prefs.flow !== 'paginated') return;
  const dx = e.changedTouches[0].screenX - tStart.x, dy = e.changedTouches[0].screenY - tStart.y;
  const sel = e.view && e.view.getSelection && e.view.getSelection();
  if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5 && Date.now() - tStart.t < 800 && (!sel || sel.isCollapsed)) {
    lastSwipe = Date.now(); dx < 0 ? next() : prev();
  }
  tStart = null;
}
function onKey(e) {
  if ($('#reader').classList.contains('hidden') || /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName)) return;
  if (['ArrowRight', 'PageDown'].includes(e.key)) next();
  if (['ArrowLeft', 'PageUp'].includes(e.key)) prev();
  if (e.key === 'Escape') { closePanel(); hideHlBar(); }
  if (e.key === 'b') toggleBookmark();
  if (e.key === 'f' || e.key === '/') openSearch();
}
document.addEventListener('keyup', onKey);

/* ---------- Marcadores ---------- */
function bookmarkHere() {
  const loc = rendition?.currentLocation(); if (!loc || !loc.start) return -1;
  const list = store.get(current)?.bookmarks || [], CFI = new ePub.CFI();
  return list.findIndex(b => { try { return CFI.compare(b.cfi, loc.start.cfi) >= 0 && CFI.compare(b.cfi, loc.end.cfi) <= 0; } catch { return false; } });
}
function updateBookmarkBtn() { $('#rBookmark').classList.toggle('on', bookmarkHere() >= 0); $('#rBookmark').textContent = bookmarkHere() >= 0 ? '🔖' : '🏷'; }
async function toggleBookmark() {
  if (!rendition) return;
  const list = [...(store.get(current)?.bookmarks || [])], i = bookmarkHere();
  if (i >= 0) { list.splice(i, 1); toast('Marcador quitado'); }
  else {
    const loc = rendition.currentLocation();
    let snippet = '';
    try {
      const contents = rendition.getContents()[0];
      const range = contents && new ePub.CFI(loc.start.cfi).toRange(contents.document);
      const node = range && (range.startContainer.nodeType === 3 ? range.startContainer.parentNode : range.startContainer);
      snippet = (node?.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 120);
    } catch {}
    list.push({ id: Date.now().toString(36), cfi: loc.start.cfi, pct: book.locations.length() ? book.locations.percentageFromCfi(loc.start.cfi) : 0,
      chapter: chapterOf(loc.start.href), text: snippet, at: Date.now() });
    toast('Marcador añadido');
  }
  store.set(current, { bookmarks: list }); updateBookmarkBtn();
}
$('#rBookmark').onclick = toggleBookmark;
let NAV = null;
function chapterOf(href) {
  if (!NAV || !href) return '';
  const clean = h => (h || '').split('#')[0].split('/').pop();
  let found = '';
  const walk = items => items.forEach(i => { if (clean(i.href) === clean(href) && !found) found = i.label.trim(); if (i.subitems) walk(i.subitems); });
  walk(NAV.toc); return found;
}

/* ---------- Subrayados y notas ---------- */
let pendingSel = null;
function onSelected(cfiRange, contents) {
  touchActivity();
  pendingSel = { cfi: cfiRange, contents };
  showHlBar(null);
}
function showHlBar(existing) {
  const bar = $('#hlbar');
  const sel = existing ? existing.color : null;
  bar.innerHTML = Object.entries(HL_COLORS).map(([k, c]) =>
    `<button class="dot${sel === k ? ' sel' : ''}" data-c="${k}" style="background:${c}" title="${k}"></button>`).join('') +
    `<button class="icon" data-a="note" title="Nota">📝</button><button class="icon" data-a="dict" title="Diccionario">📖</button><button class="icon" data-a="copy" title="Copiar">📋</button>` +
    (existing ? `<button class="icon" data-a="del" title="Borrar">🗑</button>` : '') + `<button class="icon" data-a="x">✕</button>`;
  bar.classList.remove('hidden');
  bar.onclick = async e => {
    const c = e.target.dataset.c, a = e.target.dataset.a;
    if (c) existing ? updateHighlight(existing.id, { color: c }) : await saveHighlight(c);
    if (a === 'note') { const h = existing || await saveHighlight('yellow'); if (h) editNote(h.id); }
    if (a === 'copy') { const t = existing ? existing.text : await selText(); navigator.clipboard?.writeText(t).then(() => toast('Copiado')); }
    if (a === 'del') deleteHighlight(existing.id);
    if (a === 'dict') { const t = existing ? existing.text : await selText(); hideHlBar(); return lookup(t); }
    if (c || a) hideHlBar();
  };
}
function hideHlBar() {
  $('#hlbar').classList.add('hidden');
  try { pendingSel?.contents?.window.getSelection().removeAllRanges(); } catch {}
  pendingSel = null;
}
async function selText() {
  try { const t = pendingSel.contents.window.getSelection().toString(); if (t.trim()) return t; } catch {}
  try { return (await book.getRange(pendingSel.cfi)).toString(); } catch { return ''; }
}
async function saveHighlight(color) {
  if (!pendingSel) return null;
  const h = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 5), cfi: pendingSel.cfi, color,
    text: (await selText()).trim().slice(0, 1000), note: '', chapter: chapterOf(rendition.currentLocation()?.start?.href), at: Date.now(),
    pct: book.locations.length() ? book.locations.percentageFromCfi(pendingSel.cfi) : 0 };
  const list = [...(store.get(current)?.highlights || []), h];
  store.set(current, { highlights: list }); paintHighlight(h);
  return h;
}
function updateHighlight(id, patch) {
  const list = (store.get(current)?.highlights || []).map(h => h.id === id ? { ...h, ...patch } : h);
  store.set(current, { highlights: list });
  const h = list.find(x => x.id === id);
  try { rendition.annotations.remove(h.cfi, 'highlight'); } catch {}
  paintHighlight(h);
}
function deleteHighlight(id) {
  const all = store.get(current)?.highlights || [], h = all.find(x => x.id === id);
  if (h) try { rendition.annotations.remove(h.cfi, 'highlight'); } catch {}
  store.set(current, { highlights: all.filter(x => x.id !== id) }); toast('Subrayado borrado');
}
function paintHighlight(h) {
  try {
    rendition.annotations.add('highlight', h.cfi, { id: h.id }, () => {
      const cur = (store.get(current)?.highlights || []).find(x => x.id === h.id);
      if (cur) { pendingSel = null; showHlBar(cur); if (cur.note) toast('📝 ' + cur.note, 4000); }
    }, 'hl', { fill: HL_COLORS[h.color] || HL_COLORS.yellow, 'fill-opacity': prefs.theme === 'dark' || prefs.theme === 'night' ? '0.35' : '0.45', 'mix-blend-mode': 'multiply' });
  } catch {}
}
function drawHighlights() { (store.get(current)?.highlights || []).forEach(paintHighlight); }
function editNote(id) {
  const h = (store.get(current)?.highlights || []).find(x => x.id === id); if (!h) return;
  openPanel(`<h3>📝 Nota</h3><div class="ann"><q style="border-color:${HL_COLORS[h.color]}">${esc(h.text)}</q></div>
    <textarea id="noteTxt" rows="6" placeholder="Escribe tu nota…">${esc(h.note)}</textarea>
    <div class="row"><button class="primary" id="noteSave">Guardar</button><button id="noteCancel">Cancelar</button></div>`);
  $('#noteTxt').focus();
  $('#noteSave').onclick = () => { updateHighlight(id, { note: $('#noteTxt').value.trim() }); closePanel(); toast('Nota guardada'); };
  $('#noteCancel').onclick = closePanel;
}

/* ---------- Diccionario (Wikcionario en español + enlace a la RAE) ---------- */
const dictCache = {};
async function lookup(text) {
  const word = (text || '').trim().replace(/^[^\p{L}]+|[^\p{L}]+$/gu, '').split(/\s+/).slice(0, 3).join(' ');
  if (!word) return;
  const lower = word.toLowerCase();
  const links = `<div class="row"><a href="https://dle.rae.es/${encodeURIComponent(lower)}" target="_blank" rel="noopener">Ver en la RAE ↗</a>
    <a href="https://es.wiktionary.org/wiki/${encodeURIComponent(lower)}" target="_blank" rel="noopener">Wikcionario ↗</a></div>`;
  openPanel(`<h3>📖 ${esc(lower)}</h3><div id="dRes" class="muted">Buscando…</div>${links}`);
  try {
    let r = await wiktionary(lower);
    if (!r.defs.length && word !== lower) r = await wiktionary(word);
    if (!r.defs.length && r.lemma && r.lemma !== lower) { const r2 = await wiktionary(r.lemma); if (r2.defs.length) r = { ...r2, from: r.lemma }; }
    if (!$('#dRes')) return;
    $('#dRes').classList.remove('muted');
    $('#dRes').innerHTML = r.defs.length
      ? (r.from ? `<p class="muted">Forma de <b>${esc(r.from)}</b></p>` : '') + r.defs.slice(0, 12).map((d, i) => `<div class="def"><b>${i + 1}</b>${d.tag ? `<i class="muted">${esc(d.tag)}</i> ` : ''}${esc(d.text)}</div>`).join('')
      : `<p class="muted">No he encontrado definición en el Wikcionario. Prueba en la RAE.</p>`;
  } catch {
    if ($('#dRes')) $('#dRes').textContent = navigator.onLine ? 'No se pudo consultar el diccionario. Prueba en la RAE.' : 'Sin conexión.';
  }
}
async function wiktionary(word) {
  if (dictCache[word]) return dictCache[word];
  const url = `https://es.wiktionary.org/w/api.php?action=parse&page=${encodeURIComponent(word)}&prop=text&format=json&formatversion=2&redirects=1&origin=*`;
  const j = await (await fetch(url)).json();
  const out = { defs: [], lemma: null };
  if (!j.parse) return (dictCache[word] = out);
  const doc = new DOMParser().parseFromString(j.parse.text, 'text/html');
  // Quedarse con la sección "Español" (desde su h2 hasta el siguiente h2)
  const all = [...doc.body.querySelectorAll('*')];
  const h2s = all.filter(el => el.tagName === 'H2');
  const esH = h2s.find(h => /espa[ñn]ol/i.test(h.textContent));
  const startEl = esH ? (esH.closest('.mw-heading') || esH) : null;
  const inSection = el => {
    if (!startEl) return true;
    if (!(startEl.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) return false;
    const next = h2s.find(h => h !== esH && (startEl.compareDocumentPosition(h) & Node.DOCUMENT_POSITION_FOLLOWING));
    const nextEl = next ? (next.closest('.mw-heading') || next) : null;
    return !nextEl || (el.compareDocumentPosition(nextEl) & Node.DOCUMENT_POSITION_FOLLOWING);
  };
  for (const dt of doc.querySelectorAll('dl > dt')) {
    if (!inSection(dt)) continue;
    const dd = dt.nextElementSibling; if (!dd || dd.tagName !== 'DD') continue;
    dd.querySelectorAll('sup, .reference, style, script, dl, ul').forEach(n => n.remove());
    const text = dd.textContent.replace(/\s+/g, ' ').trim();
    if (!text || /^(Sinónimos?|Antónimos?|Relacionados?|Hiperónimos?|Hipónimos?|Uso|Ámbito|Derivad[oa]s?|Véase|Ejemplos?)\s*:/i.test(text)) continue;
    const tag = dt.textContent.replace(/^\s*\d+\s*/, '').replace(/\s+/g, ' ').trim();
    if (!out.lemma) { const m = text.match(/(?:forma (?:del?|flexiva)|plural de|femenino de|participio de|gerundio de|\b(?:persona|singular|plural)\b.*? de)\s+[«"]?([\p{L}]+)/iu); if (m) out.lemma = m[1].toLowerCase(); }
    out.defs.push({ tag, text });
  }
  // Formas flexivas: Wikcionario las marca con enlaces al lema
  if (!out.lemma) {
    const fl = [...doc.querySelectorAll('.forma-flexiva a, .definicion-impropia a')].find(inSection);
    if (fl) out.lemma = (fl.getAttribute('title') || fl.textContent).toLowerCase();
  }
  return (dictCache[word] = out);
}

/* ---------- Paneles ---------- */
function openPanel(html) { $('#panelbox').classList.remove('wide'); $('#panelbox').innerHTML = html; $('#panel').classList.remove('hidden'); }
function closePanel() { $('#panel').classList.add('hidden'); }
$('#panel').onclick = e => { if (e.target.id === 'panel') closePanel(); };

$('#rToc').onclick = async () => {
  if (!book) return;
  NAV = NAV || await book.loaded.navigation;
  openPanel('<h3>Índice</h3><div id="toc"></div>');
  const add = (items, depth) => items.forEach(i => {
    const a = document.createElement('a'); a.href = '#'; a.className = 'item'; a.textContent = i.label.trim();
    a.style.paddingLeft = depth * 14 + 'px';
    a.onclick = ev => { ev.preventDefault(); rendition.display(i.href); closePanel(); };
    $('#toc').appendChild(a); if (i.subitems?.length) add(i.subitems, depth + 1);
  });
  add(NAV.toc, 0);
};

$('#rNotes').onclick = () => renderNotes('hl');

/* ---------- Buscar dentro del libro ---------- */
let lastSearch = { path: null, q: '', results: [] }, searchFlash = null;
$('#rSearch').onclick = () => openSearch();
function openSearch() {
  if (!book) return;
  const same = lastSearch.path === current;
  openPanel(`<h3>🔍 Buscar en el libro</h3>
    <form id="sForm" class="row" style="flex-wrap:nowrap"><input id="sQ" type="search" placeholder="Palabra o frase…" value="${same ? esc(lastSearch.q) : ''}" autocomplete="off">
    <button class="primary">Buscar</button></form><div id="sInfo" class="muted"></div><div id="sRes"></div>`);
  $('#sForm').onsubmit = e => { e.preventDefault(); runSearch($('#sQ').value.trim()); };
  if (same && lastSearch.results.length) showResults(lastSearch.results, lastSearch.q); else setTimeout(() => $('#sQ').focus(), 50);
}
async function runSearch(q) {
  if (q.length < 2) { $('#sInfo').textContent = 'Escribe al menos 2 letras.'; return; }
  const myBook = book, results = [], MAX = 300;
  $('#sRes').innerHTML = ''; $('#sInfo').textContent = 'Buscando…';
  const norm = s => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  for (const item of book.spine.spineItems) {
    if (book !== myBook || results.length >= MAX) break;
    try {
      await item.load(book.load.bind(book));
      // búsqueda sin distinguir mayúsculas ni tildes
      const doc = item.document, nq = norm(q);
      const walker = doc.createTreeWalker(doc.body || doc.documentElement, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode()) && results.length < MAX) {
        const txt = node.textContent, nt = norm(txt);
        let pos = nt.indexOf(nq);
        while (pos !== -1 && results.length < MAX) {
          const range = doc.createRange(); range.setStart(node, pos); range.setEnd(node, pos + q.length);
          const cfi = item.cfiFromRange(range);
          const s = Math.max(0, pos - 50), e = Math.min(txt.length, pos + q.length + 70);
          results.push({ cfi, before: (s ? '…' : '') + txt.slice(s, pos), hit: txt.slice(pos, pos + q.length), after: txt.slice(pos + q.length, e) + (e < txt.length ? '…' : ''),
            chapter: chapterOf(item.href), pct: book.locations.length() ? book.locations.percentageFromCfi(cfi) : null });
          pos = nt.indexOf(nq, pos + nq.length);
        }
      }
      item.unload();
    } catch (e) { console.warn('búsqueda', e); }
    if (results.length) $('#sInfo').textContent = `Buscando… ${results.length} resultados`;
  }
  if (book !== myBook) return;
  lastSearch = { path: current, q, results };
  showResults(results, q);
}
function showResults(results, q) {
  $('#sInfo').textContent = results.length ? `${results.length >= 300 ? 'Más de 300' : results.length} resultado${results.length > 1 ? 's' : ''}` : `Sin resultados para "${q}".`;
  $('#sRes').innerHTML = results.map((r, i) => `<div class="res" data-i="${i}">${esc(r.before)}<mark>${esc(r.hit)}</mark>${esc(r.after)}
    <div class="muted">${esc(r.chapter || '')}${r.pct != null ? ' · ' + Math.round(r.pct * 100) + '%' : ''}</div></div>`).join('');
  $('#sRes').onclick = e => {
    const el = e.target.closest('.res'); if (!el) return;
    const r = lastSearch.results[el.dataset.i]; closePanel();
    rendition.display(r.cfi).then(() => {
      if (searchFlash) try { rendition.annotations.remove(searchFlash, 'highlight'); } catch {}
      searchFlash = r.cfi;
      try { rendition.annotations.add('highlight', r.cfi, {}, null, 'search-hit', { fill: '#ff7a00', 'fill-opacity': '0.5' }); } catch {}
      setTimeout(() => { try { rendition.annotations.remove(r.cfi, 'highlight'); } catch {} }, 4000);
    });
  };
}
function renderNotes(tab) {
  const e = store.get(current) || {};
  const hls = [...(e.highlights || [])].sort((a, b) => (a.pct || 0) - (b.pct || 0));
  const bms = [...(e.bookmarks || [])].sort((a, b) => (a.pct || 0) - (b.pct || 0));
  const pc = x => Math.round((x || 0) * 100) + '%';
  openPanel(`<div class="seg" style="margin-bottom:12px">
      <button data-t="hl" class="${tab === 'hl' ? 'on' : ''}">Subrayados (${hls.length})</button>
      <button data-t="bm" class="${tab === 'bm' ? 'on' : ''}">Marcadores (${bms.length})</button>
      ${hls.length ? '<button data-t="export" title="Exportar subrayados">⇩</button>' : ''}</div>
    <div id="annlist">${tab === 'hl'
      ? (hls.map(h => `<div class="ann" data-id="${h.id}" data-cfi="${esc(h.cfi)}"><q style="border-color:${HL_COLORS[h.color]}">${esc(h.text)}</q>
          ${h.note ? `<div class="note">📝 ${esc(h.note)}</div>` : ''}
          <div class="meta"><span>${esc(h.chapter || '')} · ${pc(h.pct)}</span><span><a href="#" data-edit="${h.id}">nota</a> · <a href="#" data-del="${h.id}">borrar</a></span></div></div>`).join('')
        || '<p class="muted">Selecciona texto mientras lees para subrayar.</p>')
      : (bms.map(b => `<div class="ann" data-cfi="${esc(b.cfi)}"><div>🔖 ${esc(b.chapter || 'Marcador')} · ${pc(b.pct)}</div>
          ${b.text ? `<div class="note muted">${esc(b.text)}…</div>` : ''}
          <div class="meta"><span>${new Date(b.at).toLocaleDateString('es-ES')}</span><span><a href="#" data-delbm="${b.id}">borrar</a></span></div></div>`).join('')
        || '<p class="muted">Pulsa 🏷 arriba para marcar la página actual.</p>')}</div>`);
  $('#panelbox').onclick = ev => {
    const t = ev.target;
    if (t.dataset.t === 'export') return exportNotes();
    if (t.dataset.t) return renderNotes(t.dataset.t);
    if (t.dataset.edit) { ev.preventDefault(); return editNote(t.dataset.edit); }
    if (t.dataset.del) { ev.preventDefault(); deleteHighlight(t.dataset.del); return renderNotes('hl'); }
    if (t.dataset.delbm) { ev.preventDefault(); store.set(current, { bookmarks: (store.get(current).bookmarks || []).filter(b => b.id !== t.dataset.delbm) }); updateBookmarkBtn(); return renderNotes('bm'); }
    const item = t.closest('.ann');
    if (item) { rendition.display(item.dataset.cfi); closePanel(); }
  };
}
function exportNotes() {
  const e = store.get(current) || {}, inf = info(current);
  const md = `# ${inf.title}\n${inf.author ? `*${inf.author}*\n` : ''}\n` + [...(e.highlights || [])].sort((a, b) => a.pct - b.pct)
    .map(h => `> ${h.text.replace(/\n+/g, ' ')}\n\n${h.note ? `📝 ${h.note}\n\n` : ''}— ${h.chapter || ''} (${Math.round(h.pct * 100)}%)\n`).join('\n');
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([md], { type: 'text/markdown' }));
  a.download = `${inf.title} - subrayados.md`; a.click();
}

/* ---------- Ajustes de lectura ---------- */
$('#rSettings').onclick = renderTextSettings;
function renderTextSettings() {
  const seg = (name, opts, cur) => `<div class="seg">${opts.map(([v, l]) =>
    `<button data-k="${name}" data-v="${v}" class="${String(cur) === String(v) ? 'on' : ''}">${l}</button>`).join('')}</div>`;
  openPanel(`<h3>Texto y pantalla</h3>
    <div class="row"><span>Tamaño</span><button data-fs="-10">A−</button><b>${prefs.fontSize}%</b><button data-fs="10">A+</button></div>
    <div class="row"><span>Letra</span>${seg('font', Object.entries(FONTS).map(([k, f]) => [k, f.label]), prefs.font)}</div>
    <div class="row"><span>Interlineado</span>${seg('lineHeight', [[1.3, 'Compacto'], [1.6, 'Normal'], [1.9, 'Amplio'], [2.2, 'Muy amplio']], prefs.lineHeight)}</div>
    <div class="row"><span>Márgenes</span>${seg('margin', [[0, 'Ninguno'], [2, 'Pequeños'], [6, 'Medios'], [12, 'Grandes']], prefs.margin)}</div>
    <div class="row"><span>Alineación</span>${seg('justify', [[true, 'Justificado'], [false, 'Izquierda']], prefs.justify)}</div>
    <div class="row"><span>Tema</span>${seg('theme', [['light', '☀ Claro'], ['sepia', '📜 Sepia'], ['dark', '🌙 Oscuro'], ['night', '🌑 Noche']], prefs.theme)}</div>
    <div class="row"><span>Modo</span>${seg('flow', [['paginated', 'Páginas'], ['scrolled', 'Scroll']], prefs.flow)}</div>
    <div class="row"><span>Pantalla</span>${seg('wakeLock', [[true, 'Siempre encendida'], [false, 'Normal']], prefs.wakeLock)}</div>
    ${'wakeLock' in navigator ? '' : '<p class="muted">Tu navegador no permite mantener la pantalla encendida.</p>'}
    <hr><button id="dl">Quitar este libro de la caché del dispositivo</button>`);
  $('#panelbox').onclick = e => {
    const t = e.target;
    if (t.dataset.fs) { prefs.fontSize = Math.min(220, Math.max(60, prefs.fontSize + Number(t.dataset.fs))); }
    else if (t.dataset.k) {
      const k = t.dataset.k, raw = t.dataset.v;
      const v = raw === 'true' ? true : raw === 'false' ? false : isNaN(raw) ? raw : Number(raw);
      const flowChanged = k === 'flow' && v !== prefs.flow;
      prefs[k] = v;
      if (k === 'wakeLock') v ? requestWake() : releaseWake();
      if (flowChanged) { savePrefs(); const p = current; closePanel(); reopen(p); return; }
    } else if (t.id === 'dl') { db.del('books', current); toast('Se volverá a descargar la próxima vez'); return; }
    else return;
    savePrefs(); applyTheme(); applyReaderStyle(); renderTextSettings();
  };
}
async function reopen(path) {
  stopTicking(); store.push();
  if (book) book.destroy(); book = rendition = null;
  $('#viewer').querySelectorAll('.epub-container').forEach(n => n.remove());
  openBook(path);
}

/* ---------- Arranque ---------- */
applyTheme();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
CFG ? openLibrary() : openSetup(false);
