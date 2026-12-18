/* Cuaderno de apuntes: un resumen por capítulo + un resumen final, escritos por el usuario.
   Se guarda en notes.json del repo privado (separado de progress.json).
   Estructura: { "<ruta del libro>": { chapters: { "<href>": { t, i, o, text, updated } }, final: { text, updated } } }
   Al fusionar dispositivos gana, capítulo a capítulo, la versión más reciente. */
'use strict';
const NOTES_FILE = 'notes.json';

const nb = {
  local: JSON.parse(localStorage.getItem('notes') || '{}'),
  dirty: localStorage.getItem('notesDirty') === '1',
  timer: null,
  persist() { localStorage.setItem('notes', JSON.stringify(this.local)); localStorage.setItem('notesDirty', this.dirty ? '1' : '0'); },
  book(p) { return this.local[p] || (this.local[p] = { chapters: {}, final: null }); },
  setChapter(p, key, data) {
    const b = this.book(p);
    b.chapters[key] = { ...(b.chapters[key] || {}), ...data, updated: Date.now() };
    this.changed();
  },
  setFinal(p, text) { this.book(p).final = { text, updated: Date.now() }; this.changed(); },
  changed() {
    this.dirty = true; this.persist();
    if (!this.timer) this.timer = setTimeout(() => this.push(), 15000);
  },
  merge(remote) {
    for (const [p, rb] of Object.entries(remote || {})) {
      const lb = this.local[p] || { chapters: {}, final: null };
      lb.chapters = lb.chapters || {};
      for (const [k, rc] of Object.entries(rb.chapters || {})) {
        const lc = lb.chapters[k];
        if (!lc || (rc.updated || 0) > (lc.updated || 0)) lb.chapters[k] = rc;
      }
      if (rb.final && (!lb.final || (rb.final.updated || 0) > (lb.final.updated || 0))) lb.final = rb.final;
      this.local[p] = lb;
    }
    this.persist();
  },
  async pull() {
    try { const { data } = await gh.getJSON(NOTES_FILE); this.merge(data); if (this.dirty) this.push(); } catch {}
  },
  async push(retry = true) {
    clearTimeout(this.timer); this.timer = null;
    if (!this.dirty || !navigator.onLine || !CFG) return;
    try {
      const { data, sha } = await gh.getJSON(NOTES_FILE);
      this.merge(data);
      const r = await gh.putJSON(NOTES_FILE, this.local, sha, 'Apuntes');
      if (r.ok) { this.dirty = false; this.persist(); nbStatus('☁ Sincronizado'); }
      else if ((r.status === 409 || r.status === 422) && retry) return this.push(false);
    } catch {}
  },
  hasContent(p) {
    const b = this.local[p]; if (!b) return false;
    return Object.values(b.chapters || {}).some(c => (c.text || '').trim()) || !!(b.final && (b.final.text || '').trim());
  },
};
document.addEventListener('visibilitychange', () => { if (document.hidden) nb.push(); });
window.addEventListener('pagehide', () => nb.push());

/* ---------- Capítulos del libro abierto (desde su índice) ---------- */
async function nbChapters() {
  const nav = NAV || await book.loaded.navigation;
  const out = [];
  const walk = (items, d) => items.forEach(it => {
    const sec = book.spine.get(it.href);
    out.push({ key: it.href, t: it.label.trim(), d, i: sec ? sec.index : -1, o: out.length });
    if (it.subitems && it.subitems.length) walk(it.subitems, d + 1);
  });
  walk(nav.toc, 0);
  return out;
}
function nbCurrentKey(chs) {
  const loc = rendition && rendition.currentLocation();
  if (!loc || !loc.start) return chs[0] && chs[0].key;
  const cur = loc.start.index;
  let best = null;
  for (const c of chs) if (c.i >= 0 && c.i <= cur && (!best || c.i > best.i)) best = c; // primer apartado del archivo más cercano
  return (best || chs[0] || {}).key;
}

/* ---------- Cuaderno (dentro del lector) ---------- */
let nbState = { tab: 'ch', key: null, chs: [], view: false };
function nbStatus(t) { const e = document.getElementById('nbSt'); if (e) e.textContent = t; }
const nbPreview = s => { const t = (s || '').replace(/\s+/g, ' ').trim(); return t.length > 90 ? t.slice(0, 90) + '…' : t; };

async function openNotebook(tab) {
  if (!book) return;
  nbState.chs = await nbChapters();
  if (!nbState.chs.length) nbState.chs = [{ key: '_libro', t: 'Notas del libro', d: 0, i: 0, o: 0 }];
  if (tab === 'ch' || !nbState.key) nbState.key = nbCurrentKey(nbState.chs);
  nbState.tab = tab || nbState.tab;
  renderNotebook();
}
function renderNotebook() {
  const p = current, b = nb.book(p), chs = nbState.chs, tab = nbState.tab;
  const done = chs.filter(c => ((b.chapters[c.key] || {}).text || '').trim()).length;
  const head = `<div style="display:flex;align-items:center;gap:8px"><h3 style="flex:1;margin:4px 0">✏️ Cuaderno</h3><button class="icon" id="nbClose">✕</button></div>
    <div class="muted" style="margin-bottom:10px">${esc(info(p).title)}</div>
    <div class="seg" style="margin-bottom:12px">
      <button data-nbt="ch" class="${tab === 'ch' ? 'on' : ''}">Capítulo</button>
      <button data-nbt="list" class="${tab === 'list' ? 'on' : ''}">Todos (${done}/${chs.length})</button>
      <button data-nbt="final" class="${tab === 'final' ? 'on' : ''}">Resumen final${b.final && (b.final.text || '').trim() ? ' ✓' : ''}</button>
      <button data-nbt="export" title="Exportar">⇩</button></div>`;
  let body = '';
  if (tab === 'ch') {
    const c = chs.find(x => x.key === nbState.key) || chs[0];
    const isCur = c.key === nbCurrentKey(chs);
    body = `<select id="nbSel">${chs.map(x => `<option value="${esc(x.key)}" ${x.key === c.key ? 'selected' : ''}>${'  '.repeat(x.d)}${((b.chapters[x.key] || {}).text || '').trim() ? '✓ ' : ''}${esc(x.t)}</option>`).join('')}</select>
      ${isCur ? '<p class="muted">📍 Estás leyendo este capítulo</p>' : `<p><button id="nbGo">Ir a este capítulo</button></p>`}
      ${nbModeBar()}
      ${nbState.view ? `<div class="nbread nbview">${mdToHtml((b.chapters[c.key] || {}).text) || '<p class="muted">Vacío</p>'}</div>`
        : `<textarea id="nbText" class="nbta" placeholder="Escribe o pega aquí tu resumen de este capítulo…">${esc((b.chapters[c.key] || {}).text || '')}</textarea>`}
      <div class="muted" id="nbSt">${(b.chapters[c.key] || {}).updated ? 'Guardado' : ''}</div>`;
  } else if (tab === 'list') {
    body = chs.map(x => {
      const t = ((b.chapters[x.key] || {}).text || '').trim();
      return `<div class="ann" data-k="${esc(x.key)}" style="padding-left:${x.d * 14}px"><div>${t ? '✓' : '○'} <b>${esc(x.t)}</b></div>
        ${t ? `<div class="note muted">${esc(nbPreview(t))}</div>` : ''}</div>`;
    }).join('');
  } else if (tab === 'final') {
    body = `<p class="muted">Tu resumen completo del libro.</p>
      ${nbModeBar()}
      ${nbState.view ? `<div class="nbread nbview">${mdToHtml((b.final || {}).text) || '<p class="muted">Vacío</p>'}</div>`
        : `<textarea id="nbFinal" class="nbta" placeholder="Escribe o pega aquí tu resumen completo…">${esc((b.final || {}).text || '')}</textarea>`}
      <div class="muted" id="nbSt">${(b.final || {}).updated ? 'Guardado' : ''}</div>`;
  } else if (tab === 'export') {
    body = nbExportHTML(p);
  }
  openPanel(head + body);
  $('#panelbox').classList.add('wide');
  nbWire();
}
let nbSaveT = null;
function nbModeBar() {
  return `<div class="seg" style="margin:8px 0 0"><button data-nbv="0" class="${nbState.view ? '' : 'on'}">✏️ Editar</button><button data-nbv="1" class="${nbState.view ? 'on' : ''}">👁 Ver</button>
    <span class="muted" style="align-self:center">Formato: ## título · - lista · **negrita**</span></div>`;
}
function nbWire() {
  const p = current;
  $('#nbClose').onclick = () => { closePanel(); nb.push(); };
  document.querySelectorAll('[data-nbt]').forEach(b => b.onclick = () => { nbState.tab = b.dataset.nbt; renderNotebook(); });
  document.querySelectorAll('[data-nbv]').forEach(b => b.onclick = () => { nbState.view = b.dataset.nbv === '1'; renderNotebook(); });
  const sel = $('#nbSel'); if (sel) sel.onchange = () => { nbState.key = sel.value; renderNotebook(); };
  const go = $('#nbGo'); if (go) go.onclick = () => { rendition.display(nbState.key); closePanel(); };
  const ta = $('#nbText');
  if (ta) {
    const c = nbState.chs.find(x => x.key === nbState.key);
    ta.oninput = () => {
      nbStatus('Guardando…'); clearTimeout(nbSaveT);
      nbSaveT = setTimeout(() => { nb.setChapter(p, c.key, { t: c.t, i: c.i, o: c.o, text: ta.value }); nbStatus('Guardado'); }, 600);
    };
    if (!ta.value) ta.focus();
  }
  const fin = $('#nbFinal');
  if (fin) fin.oninput = () => {
    nbStatus('Guardando…'); clearTimeout(nbSaveT);
    nbSaveT = setTimeout(() => { nb.setFinal(p, fin.value); nbStatus('Guardado'); }, 600);
  };
  document.querySelectorAll('#panelbox .ann[data-k]').forEach(el => el.onclick = () => { nbState.key = el.dataset.k; nbState.tab = 'ch'; renderNotebook(); });
  nbWireExport(p);
}

/* ---------- Exportar ---------- */
function nbMarkdown(p) {
  const b = nb.local[p] || {}, inf = info(p);
  const chs = Object.values(b.chapters || {}).filter(c => (c.text || '').trim()).sort((a, c) => (a.o ?? 0) - (c.o ?? 0));
  let md = `# ${inf.title}\n${inf.author ? `*${inf.author}*\n` : ''}\n`;
  if (chs.length) md += `## Resúmenes por capítulo\n\n` + chs.map(c => `### ${c.t}\n\n${c.text.trim()}\n`).join('\n') + '\n';
  if (b.final && (b.final.text || '').trim()) md += `## Resumen completo\n\n${b.final.text.trim()}\n`;
  return md;
}
function nbExportHTML(p) {
  return `<p class="muted">Exporta tus resúmenes de este libro en Markdown (se abre en cualquier editor de texto, Obsidian, Notion…).</p>
    <div class="row"><button class="primary" id="nbDl">⇩ Descargar .md</button><button id="nbCopy">📋 Copiar</button></div>
    <pre style="white-space:pre-wrap;background:var(--card);padding:12px;border-radius:8px;font-size:.85rem;max-height:55vh;overflow:auto">${esc(nbMarkdown(p))}</pre>`;
}
function nbWireExport(p) {
  const dl = $('#nbDl'); if (dl) dl.onclick = () => {
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([nbMarkdown(p)], { type: 'text/markdown' }));
    a.download = `${info(p).title} - resúmenes.md`; a.click();
  };
  const cp = $('#nbCopy'); if (cp) cp.onclick = () => navigator.clipboard?.writeText(nbMarkdown(p)).then(() => toast('Copiado'), () => toast('No se pudo copiar'));
}

/* ---------- Todos los apuntes (desde la biblioteca) ---------- */
function openAllNotes() {
  const paths = Object.keys(nb.local).filter(p => nb.hasContent(p))
    .sort((a, b) => info(a).title.localeCompare(info(b).title, 'es'));
  openPanel(`<div style="display:flex;align-items:center;gap:8px"><h3 style="flex:1;margin:4px 0">📓 Mis apuntes</h3><button class="icon" id="nbClose">✕</button></div>
    ${paths.length ? paths.map(p => {
      const b = nb.local[p], n = Object.values(b.chapters || {}).filter(c => (c.text || '').trim()).length;
      return `<div class="ann" data-p="${esc(p)}"><b>${esc(info(p).title)}</b>
        <div class="muted">${n} capítulo${n === 1 ? '' : 's'} resumido${n === 1 ? '' : 's'}${b.final && (b.final.text || '').trim() ? ' · ✓ resumen final' : ''}</div></div>`;
    }).join('') : '<p class="muted">Aún no tienes apuntes. Abre un libro y pulsa ✏️ para resumir el capítulo que estás leyendo.</p>'}`);
  $('#panelbox').classList.add('wide');
  $('#nbClose').onclick = closePanel;
  document.querySelectorAll('#panelbox .ann[data-p]').forEach(el => el.onclick = () => viewNotes(el.dataset.p));
}
function viewNotes(p) {
  openPanel(`<div style="display:flex;align-items:center;gap:8px"><button class="icon" id="nbBack">←</button><h3 style="flex:1;margin:4px 0">${esc(info(p).title)}</h3><button class="icon" id="nbClose">✕</button></div>
    <div class="row"><button class="primary" id="nbOpen">📖 Abrir libro</button><button id="nbDl">⇩ .md</button><button id="nbCopy">📋 Copiar</button></div>
    <div class="nbread">${nbRender(p)}</div>`);
  $('#panelbox').classList.add('wide');
  $('#nbClose').onclick = closePanel; $('#nbBack').onclick = openAllNotes;
  $('#nbOpen').onclick = () => { closePanel(); openBook(p); };
  nbWireExport(p);
}
function nbRender(p) {
  const b = nb.local[p] || {};
  const chs = Object.values(b.chapters || {}).filter(c => (c.text || '').trim()).sort((a, c) => (a.o ?? 0) - (c.o ?? 0));
  return chs.map(c => `<h4 class="nbch">${esc(c.t)}</h4>${mdToHtml(c.text)}`).join('') +
    (b.final && (b.final.text || '').trim() ? `<h4 class="nbch">📘 Resumen completo</h4>${mdToHtml(b.final.text)}` : '');
}

$('#rNotebook').onclick = () => openNotebook('ch');
$('#btnNotebook').onclick = openAllNotes;

/* ---------- Formato: pegar con estructura y ver formateado ----------
   Al pegar, el HTML (Gemini, Docs, webs…) se convierte en Markdown sencillo:
   ## títulos, - listas, 1. listas numeradas, **negrita**, *cursiva*, > citas. */
function htmlToMd(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const inline = n => {
    if (n.nodeType === 3) return n.textContent.replace(/\s+/g, ' ');
    if (n.nodeType !== 1) return '';
    const tag = n.tagName, st = n.getAttribute('style') || '';
    if (/^(SCRIPT|STYLE|META|LINK|TITLE)$/.test(tag)) return '';
    if (tag === 'BR') return '\n';
    let s = [...n.childNodes].map(inline).join('');
    const bold = tag === 'B' || tag === 'STRONG' || /font-weight:\s*(bold|[6-9]00)/.test(st);
    const ital = tag === 'I' || tag === 'EM' || /font-style:\s*italic/.test(st);
    const wrap = (x, m) => { const t = x.trim(); return t ? x.replace(t, m + t + m) : x; };
    if (bold && !/^\*\*/.test(s.trim())) s = wrap(s, '**');
    if (ital) s = wrap(s, '*');
    return s;
  };
  const out = [];
  const block = (n, ctx = {}) => {
    if (n.nodeType === 3) { const t = n.textContent.replace(/\s+/g, ' '); if (t.trim()) out.push({ t: 'p', s: t }); return; }
    if (n.nodeType !== 1) return;
    const tag = n.tagName;
    if (/^(SCRIPT|STYLE|META|LINK|TITLE|HEAD)$/.test(tag)) return;
    const hasBlocks = [...n.children].some(c => /^(P|DIV|H[1-6]|UL|OL|LI|BLOCKQUOTE|TABLE|SECTION|ARTICLE|PRE)$/.test(c.tagName));
    if (/^H[1-6]$/.test(tag)) { out.push({ t: 'h', lvl: Math.min(+tag[1], 3), s: inline(n).replace(/\*\*/g, '') }); return; }
    if (tag === 'UL' || tag === 'OL') { let k = 0; [...n.children].forEach(li => { if (li.tagName === 'LI') block(li, { list: tag, n: ++k, depth: (ctx.depth || 0) + (ctx.list ? 1 : 0) }); }); return; }
    if (tag === 'LI') {
      const sub = [...n.childNodes].filter(c => c.nodeType === 1 && /^(UL|OL)$/.test(c.tagName));
      const text = [...n.childNodes].filter(c => !sub.includes(c)).map(inline).join('');
      out.push({ t: 'li', s: text, mark: ctx.list === 'OL' ? `${ctx.n}.` : '-', depth: ctx.depth || 0 });
      sub.forEach(s => block(s, { list: s.tagName, depth: (ctx.depth || 0) }));
      return;
    }
    if (tag === 'BLOCKQUOTE') { out.push({ t: 'q', s: inline(n) }); return; }
    if (tag === 'TR') { out.push({ t: 'p', s: [...n.children].map(inline).map(x => x.trim()).join(' | ') }); return; }
    if (hasBlocks || /^(BODY|HTML|SECTION|ARTICLE|MAIN|TABLE|TBODY|THEAD)$/.test(tag)) { [...n.childNodes].forEach(c => block(c, ctx)); return; }
    out.push({ t: 'p', s: inline(n) });
  };
  block(doc.body);
  let md = '', prev = null;
  for (const b of out) {
    const s = b.s.replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+/g, '\n').replace(/[ \t]{2,}/g, ' ').trim();
    if (!s) continue;
    if (b.t === 'li') { md += (prev === 'li' ? '\n' : (md ? '\n\n' : '')) + '  '.repeat(b.depth) + b.mark + ' ' + s; }
    else if (b.t === 'h') md += (md ? '\n\n' : '') + '#'.repeat(b.lvl === 1 ? 2 : b.lvl) + ' ' + s;
    else if (b.t === 'q') md += (md ? '\n\n' : '') + '> ' + s;
    else md += (md ? '\n\n' : '') + s;
    prev = b.t;
  }
  return md.replace(/\u00a0/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}
function mdToHtml(md) {
  const inl = s => esc(s).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/(^|[^*])\*(?!\s)(.+?)\*(?!\*)/g, '$1<em>$2</em>');
  const lines = String(md || '').replace(/\r/g, '').split('\n');
  let html = '', para = [], list = null;
  const flushP = () => { if (para.length) { html += `<p>${para.map(inl).join('<br>')}</p>`; para = []; } };
  const closeL = () => { if (list) { html += `</${list}>`; list = null; } };
  for (const raw of lines) {
    const line = raw.trimEnd();
    let m;
    if (!line.trim()) { flushP(); closeL(); continue; }
    if ((m = line.match(/^(#{1,4})\s+(.*)$/))) { flushP(); closeL(); const l = Math.min(m[1].length + 2, 6); html += `<h${l}>${inl(m[2])}</h${l}>`; continue; }
    if ((m = line.match(/^\s*([-*•]|\d+[.)])\s+(.*)$/))) {
      flushP(); const t = /\d/.test(m[1]) ? 'ol' : 'ul';
      if (list !== t) { closeL(); html += `<${t}>`; list = t; }
      html += `<li${/^\s{2,}/.test(line) ? ' class="sub"' : ''}>${inl(m[2])}</li>`; continue;
    }
    if ((m = line.match(/^>\s?(.*)$/))) { flushP(); closeL(); html += `<blockquote>${inl(m[1])}</blockquote>`; continue; }
    closeL(); para.push(line);
  }
  flushP(); closeL();
  return html;
}
// Pegado inteligente en cualquier área de texto del cuaderno
document.addEventListener('paste', e => {
  const ta = e.target;
  if (!ta || !ta.classList || !ta.classList.contains('nbta')) return;
  const html = e.clipboardData && e.clipboardData.getData('text/html');
  if (!html) return; // texto plano: pegado normal
  const md = htmlToMd(html);
  if (!md) return;
  e.preventDefault();
  ta.setRangeText(md, ta.selectionStart, ta.selectionEnd, 'end');
  ta.dispatchEvent(new Event('input'));
}, true);
