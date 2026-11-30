/* Lector EPUB personal — libros y progreso en un repo privado de GitHub */
'use strict';

const $ = s => document.querySelector(s);
const PROGRESS_FILE = 'progress.json';

/* ---------- Configuración local ---------- */
const cfg = {
  load() { try { return JSON.parse(localStorage.getItem('cfg')) || null; } catch { return null; } },
  save(c) { localStorage.setItem('cfg', JSON.stringify(c)); },
};
let CFG = cfg.load();
const prefs = Object.assign({ theme: 'light', fontSize: 100, font: 'serif', filter: 'reading' },
  JSON.parse(localStorage.getItem('prefs') || '{}'));
const savePrefs = () => localStorage.setItem('prefs', JSON.stringify(prefs));

/* ---------- IndexedDB (caché de libros, portadas y posiciones) ---------- */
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
  async req(p, opts = {}) {
    const r = await fetch(this.url(p), {
      ...opts,
      headers: { Authorization: `Bearer ${CFG.token}`, Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28', ...(opts.headers || {}) },
      cache: 'no-store',
    });
    return r;
  },
  async listEpubs() {
    const r = await this.req(`git/trees/${encodeURIComponent(CFG.branch)}?recursive=1`);
    if (!r.ok) throw new Error(r.status === 404 ? 'Repo o rama no encontrados (revisa usuario, repo y permisos del token)' :
      r.status === 401 ? 'Token no válido o caducado' : `Error GitHub ${r.status}`);
    const j = await r.json();
    return j.tree.filter(f => f.type === 'blob' && /\.epub$/i.test(f.path))
      .map(f => ({ path: f.path, sha: f.sha, size: f.size }));
  },
  async download(path) {
    const enc = path.split('/').map(encodeURIComponent).join('/');
    const r = await this.req(`contents/${enc}?ref=${encodeURIComponent(CFG.branch)}`,
      { headers: { Accept: 'application/vnd.github.raw' } });
    if (!r.ok) throw new Error(`No se pudo descargar (${r.status})`);
    return r.arrayBuffer();
  },
  async getProgress() {
    const r = await this.req(`contents/${PROGRESS_FILE}?ref=${encodeURIComponent(CFG.branch)}`);
    if (r.status === 404) return { data: {}, sha: null };
    if (!r.ok) throw new Error(`progreso ${r.status}`);
    const j = await r.json();
    const txt = new TextDecoder().decode(Uint8Array.from(atob(j.content.replace(/\n/g, '')), c => c.charCodeAt(0)));
    return { data: JSON.parse(txt || '{}'), sha: j.sha };
  },
  async putProgress(data, sha) {
    const bytes = new TextEncoder().encode(JSON.stringify(data, null, 1));
    let bin = ''; bytes.forEach(b => bin += String.fromCharCode(b));
    return this.req(`contents/${PROGRESS_FILE}`, {
      method: 'PUT',
      body: JSON.stringify({ message: 'Progreso de lectura', content: btoa(bin), branch: CFG.branch, ...(sha ? { sha } : {}) }),
    });
  },
};

/* ---------- Progreso: local + sincronizado ---------- */
const progress = {
  local: JSON.parse(localStorage.getItem('progress') || '{}'),
  remoteSha: null,
  dirty: false,
  timer: null,
  saveLocal() { localStorage.setItem('progress', JSON.stringify(this.local)); },
  get(path) { return this.local[path]; },
  set(path, entry) {
    this.local[path] = { ...(this.local[path] || {}), ...entry, updated: Date.now() };
    this.saveLocal(); this.dirty = true; setSync('pending');
    clearTimeout(this.timer); this.timer = setTimeout(() => this.push(), 20000);
  },
  merge(remote) {
    let changed = false;
    for (const [k, v] of Object.entries(remote)) {
      const l = this.local[k];
      if (!l || (v.updated || 0) > (l.updated || 0)) { this.local[k] = v; changed = true; }
    }
    this.saveLocal(); return changed;
  },
  async pull() {
    try {
      const { data, sha } = await gh.getProgress();
      this.remoteSha = sha; this.merge(data);
      // ¿tenemos cosas locales más nuevas que el remoto?
      if (Object.entries(this.local).some(([k, v]) => !data[k] || (v.updated || 0) > (data[k].updated || 0))) this.dirty = true;
      setSync(this.dirty ? 'pending' : 'ok');
      return true;
    } catch (e) { setSync('off'); return false; }
  },
  async push(retry = true) {
    clearTimeout(this.timer);
    if (!this.dirty || !navigator.onLine) return;
    setSync('syncing');
    try {
      // Traer lo último para no pisar avances de otro dispositivo
      const { data, sha } = await gh.getProgress();
      this.merge(data);
      const r = await gh.putProgress(this.local, sha);
      if (r.ok) { this.remoteSha = (await r.json()).content.sha; this.dirty = false; setSync('ok'); }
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
document.addEventListener('visibilitychange', () => { if (document.hidden) progress.push(); });
window.addEventListener('pagehide', () => progress.push());
window.addEventListener('online', () => progress.push());

/* ---------- Utilidades ---------- */
function toast(msg, ms = 2500) {
  const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add('hidden'), ms);
}
const nameOf = path => path.split('/').pop().replace(/\.epub$/i, '').replace(/[_]+/g, ' ');
const folderOf = path => path.includes('/') ? path.split('/').slice(0, -1).join(' / ') : '';
function applyTheme() { document.body.classList.toggle('dark', prefs.theme === 'dark'); }
function show(id) {
  ['#setup', '#library', '#reader'].forEach(s => $(s).classList.toggle('hidden', s !== id));
}

/* ---------- Ajustes ---------- */
function openSetup(cancelable) {
  show('#setup');
  $('#cfgCancel').classList.toggle('hidden', !cancelable);
  if (CFG) { $('#cfgOwner').value = CFG.owner; $('#cfgRepo').value = CFG.repo; $('#cfgBranch').value = CFG.branch; $('#cfgToken').value = CFG.token; }
}
$('#cfgSave').onclick = async () => {
  const c = { owner: $('#cfgOwner').value.trim(), repo: $('#cfgRepo').value.trim(),
    branch: $('#cfgBranch').value.trim() || 'main', token: $('#cfgToken').value.trim() };
  if (!c.owner || !c.repo || !c.token) { $('#cfgMsg').textContent = 'Rellena todos los campos.'; return; }
  CFG = c; $('#cfgMsg').textContent = 'Comprobando…';
  try { await gh.listEpubs(); cfg.save(c); $('#cfgMsg').textContent = ''; openLibrary(true); }
  catch (e) { $('#cfgMsg').textContent = e.message; }
};
$('#cfgCancel').onclick = () => openLibrary();

/* ---------- Biblioteca ---------- */
let BOOKS = [];
async function openLibrary(refresh = false) {
  show('#library'); applyTheme();
  document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('on', b.dataset.f === prefs.filter));
  const cached = await db.get('meta', 'list');
  if (cached && !refresh) { BOOKS = cached; render(); }
  $('#status').textContent = 'Actualizando…';
  const [list] = await Promise.allSettled([gh.listEpubs(), progress.pull()]);
  if (list.status === 'fulfilled') { BOOKS = list.value; await db.set('meta', 'list', BOOKS); $('#status').textContent = ''; }
  else $('#status').textContent = BOOKS.length ? 'Sin conexión: mostrando la última lista guardada.' : list.reason.message;
  render();
}
function render() {
  const q = $('#search').value.trim().toLowerCase();
  let items = BOOKS.map(b => ({ ...b, p: progress.get(b.path) }));
  if (q) items = items.filter(b => b.path.toLowerCase().includes(q) || (b.p?.title || '').toLowerCase().includes(q));
  if (prefs.filter === 'reading') items = items.filter(b => b.p && b.p.cfi && !(b.p.pct >= 0.995));
  if (prefs.filter === 'done') items = items.filter(b => b.p && b.p.pct >= 0.995);
  if (prefs.filter === 'all') items.sort((a, b) => a.path.localeCompare(b.path, 'es'));
  else items.sort((a, b) => (b.p?.updated || 0) - (a.p?.updated || 0));

  const grid = $('#grid'); grid.innerHTML = '';
  if (!items.length && !q && prefs.filter === 'reading' && BOOKS.length) {
    $('#status').textContent = 'No estás leyendo nada aún. Mira en "Todos".';
  }
  for (const b of items) {
    const el = document.createElement('div'); el.className = 'book';
    const title = b.p?.title || nameOf(b.path);
    const pct = Math.round((b.p?.pct || 0) * 100);
    el.innerHTML = `<div class="cover"><span></span></div>
      <div class="bar"><i style="width:${pct}%"></i></div>
      <div class="btitle"></div><div class="bmeta"></div>`;
    el.querySelector('.cover span').textContent = title;
    el.querySelector('.btitle').textContent = title;
    el.querySelector('.bmeta').textContent = [b.p?.author || folderOf(b.path), pct ? pct + '%' : ''].filter(Boolean).join(' · ');
    db.get('covers', b.path).then(blob => {
      if (blob) { const img = new Image(); img.src = URL.createObjectURL(blob); el.querySelector('.cover').appendChild(img); }
    });
    el.onclick = () => openBook(b.path);
    grid.appendChild(el);
  }
}
$('#search').oninput = render;
$('#tabs').onclick = e => { if (e.target.dataset.f) { prefs.filter = e.target.dataset.f; savePrefs();
  document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('on', b === e.target)); $('#status').textContent = ''; render(); } };
$('#btnRefresh').onclick = () => openLibrary(true);
$('#btnSettings').onclick = () => openSetup(true);
$('#btnTheme').onclick = () => { prefs.theme = prefs.theme === 'dark' ? 'light' : 'dark'; savePrefs(); applyTheme(); };

/* ---------- Lector ---------- */
let book = null, rendition = null, current = null;

async function openBook(path) {
  current = path;
  show('#reader'); $('#reader').classList.remove('chrome-off');
  $('#rtitle').textContent = progress.get(path)?.title || nameOf(path);
  $('#loading').classList.remove('hidden'); $('#loading').textContent = 'Cargando libro…';
  $('#progress').disabled = true; $('#rPct').textContent = '';
  setSync(progress.dirty ? 'pending' : 'ok');

  let data = await db.get('books', path);
  if (!data) {
    try { $('#loading').textContent = 'Descargando…'; data = await gh.download(path); await db.set('books', path, data); }
    catch (e) { $('#loading').textContent = e.message + ' — ¿sin conexión?'; return; }
  }
  if (current !== path) return;
  // Por si otro dispositivo avanzó mientras tanto
  progress.pull();

  book = ePub(data);
  rendition = book.renderTo('viewer', { width: '100%', height: '100%', flow: 'paginated', spread: 'auto', allowScriptedContent: false });
  setupThemes();

  const saved = progress.get(path);
  await rendition.display(saved?.cfi || undefined).catch(() => rendition.display());
  $('#loading').classList.add('hidden');

  // Metadatos y portada (una vez)
  book.loaded.metadata.then(m => {
    if (m.title) $('#rtitle').textContent = m.title;
    if (!saved?.title && m.title) progress.local[path] = { ...(progress.local[path] || {}), title: m.title, author: m.creator || '' };
  });
  db.get('covers', path).then(async c => {
    if (c) return;
    try { const u = await book.coverUrl(); if (u) { const blob = await (await fetch(u)).blob(); db.set('covers', path, blob); } } catch {}
  });

  // Posiciones para el % (se calcula una vez y se guarda)
  const locKey = path;
  const cachedLoc = await db.get('locations', locKey);
  if (cachedLoc) book.locations.load(cachedLoc);
  else { $('#rPct').textContent = 'calculando…'; await book.locations.generate(1600); db.set('locations', locKey, book.locations.save()); }
  if (current !== path) return;
  $('#progress').disabled = false; updatePct(rendition.currentLocation());

  rendition.on('relocated', loc => {
    updatePct(loc);
    const pct = book.locations.length() ? book.locations.percentageFromCfi(loc.start.cfi) : (progress.get(path)?.pct || 0);
    progress.set(path, { cfi: loc.start.cfi, pct: loc.atEnd ? 1 : pct });
  });
  rendition.on('keyup', onKey);
  rendition.on('click', () => $('#reader').classList.toggle('chrome-off'));
}
function updatePct(loc) {
  if (!loc || !loc.start || !book.locations.length()) return;
  const p = book.locations.percentageFromCfi(loc.start.cfi);
  $('#rPct').textContent = Math.round(p * 100) + '%';
  $('#progress').value = Math.round(p * 1000);
}
$('#progress').onchange = e => rendition && rendition.display(book.locations.cfiFromPercentage(e.target.value / 1000));

function setupThemes() {
  const light = { body: { color: '#2b2620', background: '#f6f1e7' } };
  const dark = { body: { color: '#e8e1d4', background: '#1d1b18' }, a: { color: '#d9905f' } };
  rendition.themes.register('light', light); rendition.themes.register('dark', dark);
  rendition.themes.select(prefs.theme);
  rendition.themes.fontSize(prefs.fontSize + '%');
  rendition.themes.override('font-family', prefs.font === 'serif' ? 'Georgia, "Times New Roman", serif' : 'system-ui, sans-serif');
  rendition.themes.override('line-height', '1.6');
}

function closeBook() {
  progress.push();
  if (book) book.destroy();
  book = rendition = current = null;
  $('#viewer').querySelectorAll('.epub-container').forEach(n => n.remove());
  openLibrary();
}
$('#rBack').onclick = closeBook;

/* Navegación: toques laterales, deslizar y teclado */
const next = () => rendition && rendition.next();
const prev = () => rendition && rendition.prev();
$('#zprev').onclick = prev; $('#znext').onclick = next;
$('#zmid').onclick = () => $('#reader').classList.toggle('chrome-off');
let tx0 = null;
$('#viewer').addEventListener('touchstart', e => { tx0 = e.touches[0].clientX; }, { passive: true });
$('#viewer').addEventListener('touchend', e => {
  if (tx0 === null) return; const dx = e.changedTouches[0].clientX - tx0; tx0 = null;
  if (Math.abs(dx) > 50) dx < 0 ? next() : prev();
}, { passive: true });
function onKey(e) {
  if ($('#reader').classList.contains('hidden')) return;
  if (['ArrowRight', 'PageDown', ' '].includes(e.key)) next();
  if (['ArrowLeft', 'PageUp'].includes(e.key)) prev();
  if (e.key === 'Escape') closePanel();
}
document.addEventListener('keyup', onKey);

/* Paneles: índice y ajustes de lectura */
function openPanel(html) { $('#panelbox').innerHTML = html; $('#panel').classList.remove('hidden'); }
function closePanel() { $('#panel').classList.add('hidden'); }
$('#panel').onclick = e => { if (e.target.id === 'panel') closePanel(); };

$('#rToc').onclick = async () => {
  if (!book) return;
  const nav = await book.loaded.navigation;
  openPanel('<h3>Índice</h3><div id="toc"></div>');
  const add = (items, depth) => items.forEach(i => {
    const a = document.createElement('a'); a.href = '#'; a.textContent = i.label.trim();
    a.style.paddingLeft = depth * 14 + 'px';
    a.onclick = ev => { ev.preventDefault(); rendition.display(i.href); closePanel(); };
    $('#toc').appendChild(a); if (i.subitems?.length) add(i.subitems, depth + 1);
  });
  add(nav.toc, 0);
};
$('#rSettings').onclick = () => {
  openPanel(`<h3>Lectura</h3>
    <div class="row">Tamaño <button id="fsm">A−</button><span id="fsv">${prefs.fontSize}%</span><button id="fsp">A+</button></div>
    <div class="row">Letra <button id="fserif">Serif</button><button id="fsans">Sans</button></div>
    <div class="row">Tema <button id="tl">Claro</button><button id="td">Oscuro</button></div>
    <hr><div class="row"><button id="dl">Quitar este libro de la caché del dispositivo</button></div>`);
  const fs = d => { prefs.fontSize = Math.min(200, Math.max(60, prefs.fontSize + d)); savePrefs();
    $('#fsv').textContent = prefs.fontSize + '%'; rendition.themes.fontSize(prefs.fontSize + '%'); };
  $('#fsm').onclick = () => fs(-10); $('#fsp').onclick = () => fs(10);
  const font = f => { prefs.font = f; savePrefs(); setupThemes(); };
  $('#fserif').onclick = () => font('serif'); $('#fsans').onclick = () => font('sans');
  const th = t => { prefs.theme = t; savePrefs(); applyTheme(); rendition.themes.select(t); };
  $('#tl').onclick = () => th('light'); $('#td').onclick = () => th('dark');
  $('#dl').onclick = async () => { await db.del('books', current); toast('Se volverá a descargar la próxima vez'); };
};

/* ---------- Arranque ---------- */
applyTheme();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
CFG ? openLibrary() : openSetup(false);
