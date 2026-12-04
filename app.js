// Peeper web app. All decoding/encoding runs in worker.js (Go/WASM); this file
// holds the document, editing operations and rendering.
//
// Document: {width, height, centerX, centerY, directions, interval, bpp, colors,
//            palette: [RRGGBB] | null, frames: Frame[]}
// Frame (immutable): {x, y, width, height, rgba: Uint8Array (straight RGBA), name?, error?}

const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------- worker RPC
const worker = new Worker('worker.js');
let rpcId = 0;
const pending = new Map();
worker.onmessage = (e) => {
  const { id, result, error } = e.data;
  const p = pending.get(id);
  pending.delete(id);
  if (error) p.reject(new Error(error)); else p.resolve(result);
};
worker.onerror = (e) => setStatus('解码器加载失败：' + (e.message || '请确认 peeper.wasm 已构建'), true);
function call(fn, ...args) {
  return new Promise((resolve, reject) => {
    const id = ++rpcId;
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, fn, args });
  });
}

// ---------------------------------------------------------------- state
let doc = null;
let docName = 'sprite';
let source = null;          // what was opened: {kind, bpp, rawBpp, colors, extPalCount, problems, frames}
let cur = 0;
let sel = new Set();
let undoStack = [];
let redoStack = [];
let dirty = false;
let playing = false;
let playTimer = 0;
let lastEncode = null;
const canvasCache = new WeakMap();

// ---------------------------------------------------------------- helpers
function setStatus(msg, error = false) {
  const s = $('status');
  s.textContent = msg;
  s.title = msg;
  s.classList.toggle('error', error);
}

let toastTimer = 0;
function toast(msg, ms = 3500) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  if (ms) toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

async function busy(label, fn) {
  setStatus(label + '…');
  document.body.style.cursor = 'progress';
  try {
    return await fn();
  } catch (err) {
    setStatus(label + '失败：' + err.message, true);
    console.error(err);
    return undefined;
  } finally {
    document.body.style.cursor = '';
  }
}

function download(bytes, filename, type = 'application/octet-stream') {
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const fmtBytes = (n) => (n >= 1048576 ? (n / 1048576).toFixed(2) + ' MB' : (n / 1024).toFixed(1) + ' KB');
const baseName = (n) => n.replace(/\\/g, '/').split('/').pop();
const stripExt = (n) => n.replace(/\.[^.]+$/, '');
const extOf = (n) => (n.match(/\.([^.\\/]+)$/) || [, ''])[1].toLowerCase();

// Alpha options from the export settings, applied to the on-screen frames too so their
// effect is visible before exporting. Same rule as imgio.ApplyAlphaThreshold in Go.
function alphaKey() {
  const t = clamp(Number($('oAlpha').value) || 0, 0, 255);
  const bin = $('oBinary').checked;
  return t || bin ? `${t}|${bin}` : '';
}

function frameCanvas(f) {
  const key = alphaKey();
  const hit = canvasCache.get(f);
  if (hit && hit.key === key) return hit.canvas;
  const c = document.createElement('canvas');
  c.width = f.width;
  c.height = f.height;
  let data = new Uint8ClampedArray(f.rgba.buffer, f.rgba.byteOffset, f.rgba.byteLength);
  if (key) {
    const [t0, bin] = key.split('|');
    const t = Number(t0) || (bin === 'true' ? 128 : 0);
    data = new Uint8ClampedArray(data);
    for (let o = 3; o < data.length; o += 4) {
      if (data[o] < t) data[o] = 0;
      else if (bin === 'true' && data[o] > 0) data[o] = 255;
    }
  }
  c.getContext('2d').putImageData(new ImageData(data, f.width, f.height), 0, 0);
  canvasCache.set(f, { key, canvas: c });
  return c;
}

function framesPerDir(d = doc) {
  const n = d.frames.length;
  return d.directions > 1 && n % d.directions === 0 ? n / d.directions : 0;
}

// Playback range for the selected direction.
function playRange() {
  const v = $('dirSelect').value;
  const k = framesPerDir();
  if (v === 'all' || !k) return [0, doc.frames.length];
  const d = Number(v);
  return [d * k, (d + 1) * k];
}

function selection() {
  if (sel.size) return [...sel].sort((a, b) => a - b);
  return doc ? [cur] : [];
}

// ---------------------------------------------------------------- document changes
function setDoc(next, { keepHistory = false } = {}) {
  if (!keepHistory) {
    undoStack = [];
    redoStack = [];
  }
  doc = next;
  cur = clamp(cur, 0, doc.frames.length - 1);
  sel = new Set([...sel].filter((i) => i < doc.frames.length));
  renderAll();
}

function commit(next, label) {
  undoStack.push({ doc, cur, sel: new Set(sel), label });
  if (undoStack.length > 200) undoStack.shift();
  redoStack = [];
  dirty = true;
  setDoc(next, { keepHistory: true });
  if (label) setStatus(label);
}

function undo() {
  const s = undoStack.pop();
  if (!s) return;
  redoStack.push({ doc, cur, sel: new Set(sel), label: s.label });
  cur = s.cur;
  sel = s.sel;
  setDoc(s.doc, { keepHistory: true });
  setStatus('已撤销：' + (s.label || '修改'));
}

function redo() {
  const s = redoStack.pop();
  if (!s) return;
  undoStack.push({ doc, cur, sel: new Set(sel), label: s.label });
  cur = s.cur;
  sel = s.sel;
  setDoc(s.doc, { keepHistory: true });
  setStatus('已重做：' + (s.label || '修改'));
}

// ---------------------------------------------------------------- opening files
async function readInputs(files) {
  return Promise.all(files.map(async (f) => ({
    name: f.relPath || f.webkitRelativePath || f.name,
    bytes: new Uint8Array(await f.arrayBuffer()),
  })));
}

async function openFiles(files, label) {
  files = [...files].filter((f) => ['spr', 'png', 'tga', 'zip', 'json'].includes(extOf(f.name)));
  if (!files.length) {
    setStatus('没有可识别的文件（支持 .spr .png .tga .zip manifest.json）', true);
    return;
  }
  const sprs = files.filter((f) => extOf(f.name) === 'spr');
  const others = files.filter((f) => extOf(f.name) !== 'spr');
  await busy('正在打开', async () => {
    if (sprs.length && !others.filter((f) => extOf(f.name) !== 'json').length) {
      // Every SPR gets its own tab.
      let last = null;
      for (const f of sprs) {
        const d = await call('decodeSpr', new Uint8Array(await f.arrayBuffer()));
        const path = (f.relPath || f.webkitRelativePath || '').replace(/\\/g, '/');
        const src = { kind: 'spr', name: f.name, path, handle: f.handle, bpp: d.bpp, rawBpp: d.rawBpp, colors: d.colors,
          extPalCount: d.extPalCount, problems: d.problems, frames: d.frames.length };
        openDoc(d, stripExt(f.name), src, await findSameFileTab(src));
        last = { f, d };
      }
      const { f, d } = last;
      const p = d.problems.length ? `，${d.problems.length} 帧数据有问题` : '';
      const more = sprs.length > 1 ? `（共打开 ${sprs.length} 个文件）` : '';
      setStatus(`已打开 ${f.name}：${d.bpp} 位，${d.frames.length} 帧${p}${more}`, !!p);
      return;
    }
    const inputs = await readInputs(others);
    const d = await call('importFiles', inputs);
    const name = label || guessName(others);
    openDoc(d, name, { kind: d.fromManifest ? 'manifest' : 'images', name, frames: d.frames.length });
    setStatus(`已导入 ${d.frames.length} 帧${d.fromManifest ? '（按 manifest.json 还原参数和位置）' : '（按文件名自然排序）'}`);
  });
}

function guessName(files) {
  const f = files[0];
  const path = (f.relPath || f.webkitRelativePath || '').replace(/\\/g, '/');
  if (path.includes('/')) return path.split('/')[0];
  if (extOf(f.name) === 'zip') return stripExt(f.name).replace(/_png$/, '');
  return 'sprite';
}

// A clean tab is reused only when it is known to be the same file: the same OS file
// handle, or the same relative path inside a dropped/opened folder. A bare file name
// is not enough, because different folders often contain SPRs with the same name.
async function findSameFileTab(src) {
  for (const t of tabs) {
    const s = t.source;
    if (!t.doc || t.dirty || s?.kind !== 'spr') continue;
    if (src.handle && s.handle && await src.handle.isSameEntry(s.handle).catch(() => false)) return t;
    if (src.path && s.path === src.path) return t;
  }
  return null;
}

// Opens a decoded sprite in `reuse`, the current blank tab, or a new tab.
function openDoc(d, name, src, reuse = null) {
  const next = {
    width: d.width, height: d.height, centerX: d.centerX, centerY: d.centerY,
    directions: Math.max(1, d.directions || 1), interval: d.interval ?? 1,
    bpp: d.bpp || 32, colors: d.colors || 0, palette: d.palette || null, frames: d.frames,
  };
  saveActiveTab();
  let tab = reuse;
  if (!tab && activeTab && !activeTab.doc) tab = activeTab; // open into the current blank tab
  if (!tab) {
    tab = { id: ++tabSeq };
    const blank = tabs.findIndex((t) => !t.doc);
    tabs.splice(blank < 0 ? tabs.length : blank, 0, tab);
  }
  Object.assign(tab, {
    doc: next, docName: name, source: src, cur: 0, sel: new Set(),
    undoStack: [], redoStack: [], dirty: false, lastEncode: null, zoom: 100,
  });
  activateTab(tab);
}

// ---------------------------------------------------------------- tabs
// The active tab's state lives in the globals above (doc, cur, undoStack, ...); the
// other tabs keep theirs in their tab object until they are activated again.
const tabs = [];
let tabSeq = 0;
let activeTab = null;

function saveActiveTab() {
  if (!activeTab) return;
  Object.assign(activeTab, { doc, docName, source, cur, sel, undoStack, redoStack, dirty, lastEncode, zoom: zoomLevel });
}

function activateTab(tab) {
  stop();
  activeTab = tab;
  doc = tab.doc || null;
  docName = tab.docName || '新标签页';
  source = tab.source || null;
  cur = tab.cur || 0;
  sel = new Set(tab.sel || []);
  undoStack = tab.undoStack || [];
  redoStack = tab.redoStack || [];
  dirty = !!tab.dirty;
  lastEncode = tab.lastEncode || null;
  setZoom(tab.zoom || 100);
  lastRenderZoom = null; // re-centre the stage for this document
  $('encodeInfo').innerHTML = lastEncode && doc ? describeEncode(lastEncode) : '';
  $('main').classList.toggle('empty', !doc);
  if (!doc) {
    $('frameList').innerHTML = '';
    $('tabs').hidden = false;
    if (mode === 'preview') setMode('edit');
    renderButtons();
    requestAnimationFrame(updateTabScroll);
    return;
  }
  renderAll();
  if (mode === 'preview') play();
}

// "+" opens a blank tab with the open/drop start screen.
function newTab() {
  const blank = tabs.find((t) => !t.doc);
  if (blank) {
    if (blank !== activeTab) switchTab(blank.id);
    return;
  }
  saveActiveTab();
  const tab = { id: ++tabSeq, doc: null, docName: '新标签页', source: null, cur: 0, sel: new Set(),
    undoStack: [], redoStack: [], dirty: false, lastEncode: null, zoom: 100 };
  tabs.push(tab);
  activateTab(tab);
  setStatus('新标签页：拖入文件，或点“打开文件”');
}


function switchTab(id) {
  const tab = tabs.find((t) => t.id === id);
  if (!tab || tab === activeTab) return;
  saveActiveTab();
  activateTab(tab);
}

function closeTab(id) {
  const i = tabs.findIndex((t) => t.id === id);
  if (i < 0) return;
  saveActiveTab();
  const tab = tabs[i];
  if (tab.dirty && !confirm(`「${tab.docName}」有未导出的修改，确定关闭吗？`)) return;
  tabs.splice(i, 1);
  if (tab !== activeTab) { renderTabs(); return; }
  const next = tabs[i] || tabs[i - 1];
  if (next) { activateTab(next); return; }
  // Last tab closed: back to the start screen.
  stop();
  if (mode === 'preview') setMode('edit');
  activeTab = null;
  doc = null; docName = 'sprite'; source = null; cur = 0; sel = new Set();
  undoStack = []; redoStack = []; dirty = false; lastEncode = null;
  $('encodeInfo').innerHTML = '';
  $('frameList').innerHTML = '';
  $('main').classList.add('empty');
  renderButtons();
}

function renderTabs() {
  const bar = $('tabs');
  bar.hidden = !tabs.length;
  bar.innerHTML = '';
  const nameOf = (t) => t === activeTab ? docName : t.docName;
  const counts = new Map();
  for (const t of tabs) counts.set(nameOf(t), (counts.get(nameOf(t)) || 0) + 1);
  const seen = new Map();
  for (const t of tabs) {
    const live = t === activeTab;
    const isDirty = live ? dirty : t.dirty;
    const name = nameOf(t);
    const nth = (seen.get(name) || 0) + 1;
    seen.set(name, nth);
    const label = counts.get(name) > 1 ? tabLabel(t, name, nth) : name;
    const el = document.createElement('div');
    el.className = 'tab' + (live ? ' on' : '') + (isDirty ? ' dirty' : '');
    el.dataset.id = t.id;
    el.title = (t.source?.path || t.source?.name || name) + (isDirty ? '（未导出的修改）' : '');
    el.innerHTML = `<span class="tab-name"></span><button class="tab-close" title="关闭（中键单击标签也可关闭）">×</button>`;
    el.querySelector('.tab-name').textContent = label;
    if (!t.doc) el.classList.add('blank');
    bar.appendChild(el);
  }
  const on = bar.querySelector('.tab.on');
  on?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  updateTabScroll();
}

// Duplicate names show their parent folder when known, otherwise a number.
function tabLabel(t, name, nth) {
  const dir = (t.source?.path || '').split('/').filter(Boolean).slice(0, -1).at(-1);
  return dir ? `${dir}/${name}` : nth > 1 ? `${name} (${nth})` : name;
}

function updateTabScroll() {
  const bar = $('tabs');
  const overflow = !bar.hidden && bar.scrollWidth > bar.clientWidth + 1;
  $('tabScrollBack').hidden = !overflow;
  $('tabScrollNext').hidden = !overflow;
  if (!overflow) return;
  $('tabScrollBack').disabled = bar.scrollLeft <= 0;
  $('tabScrollNext').disabled = bar.scrollLeft + bar.clientWidth >= bar.scrollWidth - 1;
}

function scrollTabs(dir) {
  $('tabs').scrollBy({ left: dir * Math.max(160, $('tabs').clientWidth * 0.7), behavior: 'smooth' });
}

$('tabScrollBack').onclick = () => scrollTabs(-1);
$('tabScrollNext').onclick = () => scrollTabs(1);
$('tabs').addEventListener('scroll', updateTabScroll, { passive: true });
window.addEventListener('resize', updateTabScroll);

$('tabs').addEventListener('click', (e) => {
  const el = e.target.closest('.tab');
  if (!el) return;
  const id = Number(el.dataset.id);
  if (e.target.closest('.tab-close')) closeTab(id); else switchTab(id);
});
$('tabs').addEventListener('auxclick', (e) => {
  const el = e.target.closest('.tab');
  if (el && e.button === 1) { e.preventDefault(); closeTab(Number(el.dataset.id)); }
});
$('tabs').addEventListener('mousedown', (e) => { if (e.button === 1) e.preventDefault(); });

// Collect files from a drop, including folders.
async function filesFromDrop(dt) {
  const items = [...(dt.items || [])].map((i) => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
  if (!items.length) return { files: [...dt.files] };
  const out = [];
  const walk = async (entry, prefix) => {
    if (entry.isFile) {
      const f = await new Promise((res, rej) => entry.file(res, rej));
      f.relPath = prefix + f.name;
      out.push(f);
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      let batch;
      do {
        batch = await new Promise((res, rej) => reader.readEntries(res, rej));
        for (const e of batch) await walk(e, prefix + entry.name + '/');
      } while (batch.length);
    }
  };
  for (const e of items) await walk(e, '');
  const dir = items.length === 1 && items[0].isDirectory ? items[0].name : '';
  return { files: out, label: dir };
}

// ---------------------------------------------------------------- rendering
function renderAll() {
  renderProps();
  renderFrameList();
  renderView();
  renderButtons();
}

function renderButtons() {
  const has = !!doc;
  for (const id of ['btnSaveSpr', 'btnSaveZip', 'modePreview']) $(id).disabled = !has;
  $('btnUndo').disabled = !undoStack.length;
  $('btnRedo').disabled = !redoStack.length;
  $('btnUndo').title = undoStack.length ? `撤销：${undoStack.at(-1).label || '修改'}（Ctrl+Z）` : '撤销（Ctrl+Z）';
  document.title = has ? `${docName}${dirty ? ' *' : ''} - Peeper` : 'Peeper';
  renderTabs();
}

function renderProps() {
  if (!doc) return;
  $('pWidth').value = doc.width;
  $('pHeight').value = doc.height;
  $('pCenterX').value = doc.centerX;
  $('pCenterY').value = doc.centerY;
  $('pDirs').value = doc.directions;
  $('pInterval').value = doc.interval;
  updateIntervalHint();
  $('frameCount').textContent = `(${doc.frames.length})`;

  const k = framesPerDir();
  const lines = [];
  lines.push(`${doc.frames.length} 帧` + (doc.directions > 1 ? (k ? `，${doc.directions} 方向 × ${k} 帧` : `，<span class="warn">帧数不能被方向数 ${doc.directions} 整除</span>`) : ''));
  if (source) {
    if (source.kind === 'spr') {
      lines.push(`来源：${source.name}（${source.bpp} 位${source.bpp === 8 ? `，${source.colors} 色` : ''}）`);
      if (source.extPalCount) lines.push(`<span class="warn">原文件含 ${source.extPalCount} 套扩展调色板，导出时不保留</span>`);
      if (source.problems?.length) lines.push(`<span class="warn">${source.problems.length} 帧数据有问题，已尽量解出</span>`);
    } else {
      lines.push(`来源：${source.kind === 'manifest' ? 'PNG 序列 + manifest.json' : 'PNG/TGA 序列'}`);
    }
  }
  const outside = doc.frames.filter((f) => f.x + f.width > doc.width || f.y + f.height > doc.height).length;
  if (outside) lines.push(`<span class="warn">${outside} 帧超出画布范围</span>`);
  $('docInfo').innerHTML = lines.join('\n');

  // direction selector
  const ds = $('dirSelect');
  const prev = ds.value;
  ds.innerHTML = '<option value="all">全部</option>' +
    (k ? Array.from({ length: doc.directions }, (_, i) => `<option value="${i}">方向 ${i}</option>`).join('') : '');
  ds.value = [...ds.options].some((o) => o.value === prev) ? prev : 'all';

  renderPalette();

  // export settings
  const bpp = String(doc.bpp);
  for (const r of document.querySelectorAll('input[name=bpp]')) r.checked = r.value === bpp;
  $('bppSeg').parentElement.querySelector('.opts8').classList.toggle('off', doc.bpp !== 8);
  const hints = { 8: '调色板 ≤256 色，体积最小；颜色多时会量化', 16: 'RGB565，体积较小，有轻微色差', 32: '24 位颜色无损' };
  $('bppHint').textContent = hints[doc.bpp] + (source?.kind === 'spr' && source.bpp !== doc.bpp ? `（源文件是 ${source.bpp} 位）` : '');
}

// Shows the palette that the last encode produced when there is one, otherwise the
// palette carried by the document (from the opened SPR / manifest / reference).
function renderPalette() {
  const shown = (doc.bpp === 8 ? doc.palette : null) || [];
  const label = doc.palette && doc.bpp === 8 ? (source?.kind === 'spr' ? '（源文件）' : '（候选，编码时颜色全覆盖才沿用）') : '';
  $('paletteTitle').textContent = '调色板' + label;
  $('palette').innerHTML = shown.map((c, i) => `<i style="background:#${c}" title="${i}: #${c}"></i>`).join('');
}

function renderFrameList() {
  const list = $('frameList');
  list.innerHTML = '';
  if (!doc) return;
  const k = framesPerDir();
  const frag = document.createDocumentFragment();
  doc.frames.forEach((f, i) => {
    const t = document.createElement('div');
    t.className = 'thumb' + (i === cur ? ' cur' : '') + (sel.has(i) ? ' sel' : '') + (f.error ? ' bad' : '') +
      (k && i % k === 0 && i ? ' dir-start' : '');
    t.dataset.i = i;
    t.draggable = true;
    t.title = `帧 ${i}：${f.width}×${f.height} @ ${f.x},${f.y}${f.name ? '\n' + f.name : ''}${f.error ? '\n' + f.error : ''}\n拖动可排序`;
    const c = document.createElement('canvas');
    const s = Math.min(1, 64 / Math.max(f.width, f.height));
    c.width = Math.max(1, Math.round(f.width * s));
    c.height = Math.max(1, Math.round(f.height * s));
    const ctx = c.getContext('2d');
    ctx.imageSmoothingEnabled = s < 1;
    ctx.drawImage(frameCanvas(f), 0, 0, c.width, c.height);
    t.appendChild(c);
    t.insertAdjacentHTML('beforeend', `<span class="idx">${i}</span>` + (k ? `<span class="dir">d${Math.floor(i / k)}</span>` : ''));
    frag.appendChild(t);
  });
  list.appendChild(frag);
  list.querySelector('.thumb.cur')?.scrollIntoView({ block: 'nearest' });
}

let viewGeom = null;
let zoomFit = false; // open at 100%; resize no longer re-fits
let zoomLevel = 100;
let lastRenderZoom = null;

// Keep the sprite in the middle of the stage: when it is smaller than the stage CSS
// margin:auto centers it; when it is larger, centre the scroll position so zooming
// lands on the middle of the image instead of its top-left corner.
function centerStage() {
  const st = $('stage');
  requestAnimationFrame(() => {
    st.scrollLeft = Math.max(0, (st.scrollWidth - st.clientWidth) / 2);
    st.scrollTop = Math.max(0, (st.scrollHeight - st.clientHeight) / 2);
  });
}

// The slider is logarithmic: its value is 100·log2(zoom/100), from -300 (12.5%) to
// +300 (800%), so 100% sits in the middle and equal distances are equal ratios.
const ZOOM_MIN = 12.5, ZOOM_MAX = 800;
const zoomToSlider = (pct) => Math.round(Math.log2(pct / 100) * 100);
const sliderToZoom = (v) => 100 * Math.pow(2, v / 100);
// Whole percents. Slider and buttons snap to exactly 100 within ±4% so the middle is easy
// to hit; Ctrl+wheel moves in small steps and must not get stuck there, so it skips the snap.
function roundZoom(pct, snap = true) {
  pct = clamp(pct, ZOOM_MIN, ZOOM_MAX);
  if (!snap) return pct; // keep the exact value so tiny wheel steps accumulate
  if (Math.abs(pct - 100) <= 4) return 100;
  return pct < 20 ? Math.round(pct * 2) / 2 : Math.round(pct);
}
const fmtZoom = (pct) => (pct < 20 ? (Math.round(pct * 2) / 2) : Math.round(pct)) + '%';

function setZoom(percent, fit = false, snap = true) {
  zoomFit = fit;
  zoomLevel = roundZoom(percent, snap);
  showZoom(zoomLevel);
}

function showZoom(pct) {
  $('zoomRange').value = zoomToSlider(pct);
  placeZoomBubble(pct);
  $('btnZoom100').hidden = pct === 100;
}

// Percentage bubble rides on the slider thumb.
function placeZoomBubble(pct) {
  const t = (zoomToSlider(clamp(pct, ZOOM_MIN, ZOOM_MAX)) + 300) / 600;
  $('zoomLabel').textContent = fmtZoom(pct);
  // Thumb centre = t·(width − thumb) + thumb/2, thumb is 42px wide.
  $('zoomLabel').style.left = `calc(${(t * 100).toFixed(3)}% - ${(t * 42 - 21).toFixed(2)}px)`;
}
function zoomBy(factor) {
  setZoom(zoomLevel * factor);
  renderView();
}
function renderView() {
  const cv = $('view');
  if (!doc) return;
  const shown = doc;
  const f = shown.frames[cur];
  const pv = mode === 'preview';
  // View bounds. Edit: canvas, center and every frame, so nothing is clipped.
  // Preview: only the area the animation actually covers, so the sprite fills the screen
  // and does not jump around between frames.
  let x0, y0, x1, y1;
  if (pv) {
    x0 = y0 = Infinity; x1 = y1 = -Infinity;
    for (const g of shown.frames) {
      x0 = Math.min(x0, g.x); y0 = Math.min(y0, g.y);
      x1 = Math.max(x1, g.x + g.width); y1 = Math.max(y1, g.y + g.height);
    }
    const m = Math.max(4, Math.round(Math.max(x1 - x0, y1 - y0) * 0.06));
    x0 -= m; y0 -= m; x1 += m; y1 += m;
  } else {
    x0 = 0; y0 = 0; x1 = doc.width; y1 = doc.height;
    for (const g of shown.frames) {
      x0 = Math.min(x0, g.x); y0 = Math.min(y0, g.y);
      x1 = Math.max(x1, g.x + g.width); y1 = Math.max(y1, g.y + g.height);
    }
    x0 = Math.min(x0, doc.centerX - 8); y0 = Math.min(y0, doc.centerY - 8);
    x1 = Math.max(x1, doc.centerX + 8); y1 = Math.max(y1, doc.centerY + 8);
  }
  const w = Math.max(1, x1 - x0), h = Math.max(1, y1 - y0);
  let z = pv || zoomFit ? 'fit' : zoomLevel / 100;
  if (z === 'fit') {
    const st = $('stage');
    const padY = pv ? 56 + 24 : 24;
    z = Math.max(0.1, Math.min((st.clientWidth - 24) / w, (st.clientHeight - padY) / h));
    if (z >= 1) z = Math.floor(z);
  } else z = Number(z);
  if (!pv) {
    if (zoomFit) zoomLevel = roundZoom(z * 100);
    showZoom(zoomLevel);
  }
  const dpr = window.devicePixelRatio || 1;
  cv.width = Math.round(w * z * dpr);
  cv.height = Math.round(h * z * dpr);
  cv.style.width = Math.round(w * z) + 'px';
  cv.style.height = Math.round(h * z) + 'px';
  if (lastRenderZoom === null || Math.abs(lastRenderZoom - z) > 1e-4) {
    lastRenderZoom = z;
    centerStage();
  }
  const ctx = cv.getContext('2d');
  ctx.setTransform(z * dpr, 0, 0, z * dpr, -x0 * z * dpr, -y0 * z * dpr);
  ctx.imageSmoothingEnabled = false;
  viewGeom = { x0, y0, z };

  // canvas area (edit mode only; preview shows just the sprite)
  if (!pv) {
    ctx.fillStyle = 'rgba(255,255,255,0.04)';
    ctx.fillRect(0, 0, doc.width, doc.height);
    ctx.lineWidth = 1 / z;
    ctx.strokeStyle = 'rgba(255,255,255,0.35)';
    ctx.setLineDash([4 / z, 4 / z]);
    ctx.strokeRect(0, 0, doc.width, doc.height);
    ctx.setLineDash([]);
  }

  if (!pv && $('onion').checked) {
    const [a, b] = playRange();
    const pi = cur - 1 >= a ? cur - 1 : b - 1;
    const p = shown.frames[pi];
    if (p && pi !== cur) {
      ctx.globalAlpha = 0.3;
      ctx.drawImage(frameCanvas(p), p.x, p.y);
      ctx.globalAlpha = 1;
    }
  }
  if (f) ctx.drawImage(frameCanvas(f), f.x, f.y);
  if (!pv && f && $('showBox').checked) {
    ctx.strokeStyle = '#3d8bfd';
    ctx.strokeRect(f.x, f.y, f.width, f.height);
  }
  if (!pv && $('showCenter').checked) {
    const cx = doc.centerX + 0.5, cy = doc.centerY + 0.5, r = Math.max(6, 10 / z);
    ctx.strokeStyle = '#ff3b30';
    ctx.lineWidth = Math.max(1, 1.5 / z);
    ctx.beginPath();
    ctx.moveTo(cx - r, cy); ctx.lineTo(cx + r, cy);
    ctx.moveTo(cx, cy - r); ctx.lineTo(cx, cy + r);
    ctx.stroke();
  }
  const k = framesPerDir();
  $('frameInfo').textContent = f
    ? `帧 ${cur}/${doc.frames.length - 1}` +
      (k ? ` · 方向 ${Math.floor(cur / k)} 第 ${cur % k} 帧` : '') +
      ` · ${f.width}×${f.height} @ ${f.x},${f.y}`
    : '';
  $('pvInfo').textContent = f ? `${docName} · 帧 ${cur}` + (k ? ` · 方向 ${Math.floor(cur / k)}` : '') : '';
  $('stage').classList.toggle('picking', !pv && $('pickCenter').checked);
}

// ---------------------------------------------------------------- edit / preview mode
// Preview hides every editing panel and the canvas guides, plays the animation at the
// sprite's own speed and keeps only playback controls in a floating bar.
let mode = 'edit';
function setMode(m) {
  if (m === 'preview' && !doc) return;
  mode = m;
  document.body.classList.toggle('preview-mode', m === 'preview');
  $('modeEdit').classList.toggle('on', m === 'edit');
  $('modePreview').classList.toggle('on', m === 'preview');
  $('previewBar').hidden = m !== 'preview';
  if (m === 'preview') {
    // The game plays one direction at a time; default to the current frame's direction.
    const k = framesPerDir();
    if (k && $('dirSelect').value === 'all') {
      $('dirSelect').value = String(Math.floor(cur / k));
    }
    $('pvDir').innerHTML = $('dirSelect').innerHTML;
    $('pvDir').value = $('dirSelect').value;
    $('pvFps').value = $('fps').value;
    $('pvFpsMode').value = fpsMode;
    $('stage').className = 'stage custom-scroll bg-' + $('pvBg').value;
    play();
  } else {
    $('stage').className = 'stage custom-scroll';
    stop();
  }
  requestAnimationFrame(renderView);
}

// ---------------------------------------------------------------- playback / navigation
function goto(i) {
  if (!doc) return;
  cur = clamp(i, 0, doc.frames.length - 1);
  renderView();
  for (const t of $('frameList').children) t.classList.toggle('cur', Number(t.dataset.i) === cur);
  $('frameList').querySelector('.thumb.cur')?.scrollIntoView({ block: 'nearest' });
}

function step(d) {
  if (!doc) return;
  const [a, b] = playRange();
  let i = cur < a || cur >= b ? a : cur + d;
  if (i >= b) i = a;
  if (i < a) i = b - 1;
  goto(i);
}

function play() {
  if (!doc) return;
  clearTimeout(playTimer);
  playing = true;
  $('btnPlay').textContent = '❚❚';
  $('pvPlay').textContent = '❚❚';
  const tick = () => {
    if (!playing) return;
    step(1);
    playTimer = setTimeout(tick, 1000 / clamp(Number($('fps').value) || 10, 0.1, 60));
  };
  tick();
}

function stop() {
  playing = false;
  clearTimeout(playTimer);
  $('btnPlay').textContent = '▶';
  $('pvPlay').textContent = '▶';
}

// ---------------------------------------------------------------- editing operations
function withFrames(frames, label, nextCur = cur, nextSel = sel) {
  cur = clamp(nextCur, 0, frames.length - 1);
  sel = new Set(nextSel);
  commit({ ...doc, frames }, label);
}

function setHeader(field, value, label) {
  if (!doc || doc[field] === value) return;
  commit({ ...doc, [field]: value }, label);
}

async function pickFiles(input) {
  return new Promise((resolve) => {
    input.value = '';
    input.onchange = () => resolve([...input.files]);
    input.click();
  });
}

async function insertImages() {
  const files = await pickFiles($('frameInput'));
  if (!files.length) return;
  await busy('正在导入图片', async () => {
    const d = await call('importFiles', await readInputs(files));
    const at = (selection().at(-1) ?? doc.frames.length - 1) + 1;
    const frames = [...doc.frames.slice(0, at), ...d.frames, ...doc.frames.slice(at)];
    const added = d.frames.map((_, i) => at + i);
    withFrames(frames, `插入 ${d.frames.length} 帧`, at, added);
  });
}

async function replaceFrame() {
  const files = await pickFiles($('frameInput'));
  if (!files.length) return;
  await busy('正在替换', async () => {
    const d = await call('importFiles', await readInputs(files.slice(0, 1)));
    const frames = doc.frames.slice();
    frames[cur] = d.frames[0];
    withFrames(frames, `替换帧 ${cur}`);
  });
}

function duplicate() {
  const s = selection();
  const at = s.at(-1) + 1;
  const copies = s.map((i) => ({ ...doc.frames[i] }));
  const frames = [...doc.frames.slice(0, at), ...copies, ...doc.frames.slice(at)];
  withFrames(frames, `复制 ${s.length} 帧`, at, copies.map((_, i) => at + i));
}

function remove() {
  const s = new Set(selection());
  if (s.size >= doc.frames.length) {
    setStatus('至少要保留一帧', true);
    return;
  }
  const frames = doc.frames.filter((_, i) => !s.has(i));
  withFrames(frames, `删除 ${s.size} 帧`, Math.min(...s), []);
}

function move(dir) {
  const s = new Set(selection());
  const frames = doc.frames.slice();
  const order = [...s].sort((a, b) => (dir < 0 ? a - b : b - a));
  const next = new Set();
  for (const i of order) {
    const j = i + dir;
    if (j < 0 || j >= frames.length || next.has(j)) {
      next.add(i);
      continue;
    }
    [frames[i], frames[j]] = [frames[j], frames[i]];
    next.add(j);
  }
  withFrames(frames, dir < 0 ? '帧前移' : '帧后移', cur + (s.has(cur) && next.has(cur + dir) ? dir : 0), next);
}

function reverse() {
  const s = sel.size > 1 ? [...sel].sort((a, b) => a - b) : doc.frames.map((_, i) => i);
  const frames = doc.frames.slice();
  const picked = s.map((i) => doc.frames[i]).reverse();
  s.forEach((i, k) => { frames[i] = picked[k]; });
  withFrames(frames, `反转 ${s.length} 帧`);
}

function nudge(dx, dy) {
  const s = new Set(selection());
  let clamped = false;
  const frames = doc.frames.map((f, i) => {
    if (!s.has(i)) return f;
    const x = Math.max(0, f.x + dx), y = Math.max(0, f.y + dy);
    if (x !== f.x + dx || y !== f.y + dy) clamped = true;
    return { ...f, x, y };
  });
  withFrames(frames, `位移 ${s.size} 帧 (${dx},${dy})`);
  if (clamped) setStatus('帧位置不能小于 0，已在边缘停住；需要的话先调大画布并移动中心点', true);
}

// Scale every frame's pixels, position, the canvas and the center by the same factor.
// Nearest-neighbour keeps the original palette; smooth interpolation adds colors.
function scaleFrameImage(f, p, smooth) {
  const w = Math.max(1, Math.round(f.width * p)), h = Math.max(1, Math.round(f.height * p));
  const src = document.createElement('canvas');
  src.width = f.width; src.height = f.height;
  src.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(f.rgba), f.width, f.height), 0, 0);
  const dst = document.createElement('canvas');
  dst.width = w; dst.height = h;
  const ctx = dst.getContext('2d');
  ctx.imageSmoothingEnabled = smooth;
  ctx.drawImage(src, 0, 0, w, h);
  const out = new Uint8Array(ctx.getImageData(0, 0, w, h).data.buffer);
  return { ...f, width: w, height: h, x: Math.round(f.x * p), y: Math.round(f.y * p), rgba: out };
}

async function scaleSprite() {
  if (!doc) return;
  const f = doc.frames[cur] || doc.frames[0];
  const body = `
    <div class="row scale-row">
      <label>比例 <input id="scalePct" type="number" min="10" max="1000" step="5" value="200">%</label>
      <label>插值 <select id="scaleSmooth">
        <option value="0" selected>最近邻（保留原色）</option>
        <option value="1">平滑（会新增颜色）</option>
      </select></label>
    </div>
    <div class="scale-preview"><canvas id="scalePreview"></canvas></div>
    <div id="scaleSummary"></div>`;
  const answer = confirmExport('缩放精灵', body, '应用缩放');
  const pct = $('scalePct'), smooth = $('scaleSmooth');
  const update = () => {
    const p = clamp((Number(pct.value) || 100) / 100, 0.1, 10);
    const sw = Math.max(1, Math.round(doc.width * p)), sh = Math.max(1, Math.round(doc.height * p));
    const sf = { w: Math.max(1, Math.round(f.width * p)), h: Math.max(1, Math.round(f.height * p)) };
    $('scaleSummary').textContent =
      `当前：画布 ${doc.width}×${doc.height}，中心 ${doc.centerX},${doc.centerY}，当前帧 ${f.width}×${f.height} @ ${f.x},${f.y}\n` +
      `缩放后：画布 ${sw}×${sh}，中心 ${Math.round(doc.centerX * p)},${Math.round(doc.centerY * p)}，` +
      `当前帧 ${sf.w}×${sf.h} @ ${Math.round(f.x * p)},${Math.round(f.y * p)}` +
      (doc.bpp === 8 && smooth.value === '1' ? '\n注意：平滑插值会新增颜色，8 位导出时会量化。' : '');
    const c = $('scalePreview');
    const fit = Math.min(1, 200 / Math.max(sf.w, sf.h));
    c.width = Math.max(1, Math.round(sf.w * fit));
    c.height = Math.max(1, Math.round(sf.h * fit));
    const ctx = c.getContext('2d');
    ctx.imageSmoothingEnabled = smooth.value === '1';
    ctx.drawImage(frameCanvas(f), 0, 0, c.width, c.height);
  };
  pct.addEventListener('input', update);
  smooth.addEventListener('change', update);
  update();
  if (!(await answer)) { setStatus('已取消缩放'); return; }
  const p = clamp((Number(pct.value) || 100) / 100, 0.1, 10);
  const useSmooth = smooth.value === '1';
  const frames = doc.frames.map((fr) => scaleFrameImage(fr, p, useSmooth));
  commit({
    ...doc,
    width: Math.max(1, Math.round(doc.width * p)), height: Math.max(1, Math.round(doc.height * p)),
    centerX: Math.round(doc.centerX * p), centerY: Math.round(doc.centerY * p),
    frames,
  }, `缩放 ${Math.round(p * 100)}%`);
  setStatus(`已缩放为 ${Math.round(p * 100)}%：画布 ${doc.width}×${doc.height}，中心 ${doc.centerX},${doc.centerY}`);
}

async function exportFramePng() {
  const f = doc.frames[cur];
  const png = await busy('正在导出帧', () => call('encodePng', f));
  if (png) {
    download(png, `${docName}_${String(cur).padStart(3, '0')}.png`, 'image/png');
    setStatus(`已导出帧 ${cur}（${f.width}×${f.height}，位置 ${f.x},${f.y}）`);
  }
}

// ---------------------------------------------------------------- encoding
function encodeOptions() {
  return {
    bpp: doc.bpp,
    maxColors: clamp(Number($('oColors').value) || 256, 2, 256),
    dither: $('oDither').checked,
    palette: $('oPalette').value,
    alphaThreshold: clamp(Number($('oAlpha').value) || 0, 0, 255),
    binaryAlpha: $('oBinary').checked,
  };
}

function describeEncode(r) {
  const lines = [`${r.bpp} 位，${r.frames} 帧，${fmtBytes(r.size)}`];
  if (r.bpp === 8) {
    const src = { exact: '颜色全部保留', preferred: '沿用原调色板', fixed: '强制原调色板', quantized: '已量化' }[r.paletteSource] || r.paletteSource;
    lines.push(`调色板 ${r.colors} 色（${src}，原图 ${r.uniqueColors} 色）`);
  }
  if (r.avgError !== undefined) {
    const warn = r.maxError > 48 ? ' class="warn"' : '';
    lines.push(`<span${warn}>色差：平均 ${r.avgError.toFixed(1)}，最大 ${r.maxError}</span>`);
    if (r.bpp === 8 && r.paletteSource === 'quantized') lines.push('需要更准的颜色可改用 16/32 位，或勾选抖动');
  }
  lines.push('已回读校验：全部帧解码正常');
  return lines.join('\n');
}

async function encode() {
  const r = await call('encodeSpr', doc, encodeOptions());
  lastEncode = r;
  $('encodeInfo').innerHTML = describeEncode(r);
  return r;
}

// Promise-based confirmation modal; the caller decides what to do on confirm.
function confirmExport(title, bodyHTML, okText = '导出') {
  return new Promise((resolve) => {
    const modal = $('modal');
    $('modalTitle').textContent = title;
    $('modalBody').innerHTML = bodyHTML;
    $('modalOk').textContent = okText;
    modal.hidden = false;
    $('modalOk').focus();
    const finish = (ok) => {
      modal.hidden = true;
      $('modalOk').onclick = null;
      $('modalCancel').onclick = null;
      document.removeEventListener('keydown', onKey, true);
      resolve(ok);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); finish(false); }
      else if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    };
    $('modalOk').onclick = () => finish(true);
    $('modalCancel').onclick = () => finish(false);
    document.addEventListener('keydown', onKey, true);
  });
}

async function saveSpr() {
  if (!doc) return;
  const r = await busy('正在编码', encode);
  if (!r) return;
  const body = `<span class="file">${docName}.spr</span>\n${describeEncode(r)}\n\n导出后当前修改会被标记为已保存。`;
  if (!(await confirmExport('导出 SPR？', body, '导出 SPR'))) {
    setStatus('已取消导出');
    return;
  }
  download(r.bytes, docName + '.spr');
  dirty = false;
  renderButtons();
  setStatus(`已导出 ${docName}.spr（${r.bpp} 位，${fmtBytes(r.size)}）`);
}

// Frames with the current alpha options applied (what the canvas shows).
function docWithAlpha() {
  const key = alphaKey();
  if (!key) return doc;
  const [t0, bin] = key.split('|');
  const t = Number(t0) || (bin === 'true' ? 128 : 0);
  const frames = doc.frames.map((f) => {
    const rgba = new Uint8Array(f.rgba);
    for (let o = 3; o < rgba.length; o += 4) {
      if (rgba[o] < t) rgba[o] = 0;
      else if (bin === 'true' && rgba[o] > 0) rgba[o] = 255;
    }
    return { ...f, rgba };
  });
  return { ...doc, frames };
}

async function saveZip() {
  if (!doc) return;
  const alpha = alphaKey();
  const body = `<span class="file">${docName}_png.zip</span>\n` +
    `${doc.frames.length} 张 PNG + manifest.json\n` +
    (alpha ? '透明处理：按右侧设置（与画布显示一致）\n' : '') +
    '\n<label><input type="radio" name="zipLayout" value="full" checked> 每张都是整张画布（无需 manifest 定位）</label>' +
    '\n<label><input type="radio" name="zipLayout" value="trim"> 每张只保留可见区域（文件更小，位置记在 manifest.json）</label>' +
    '\n\nmanifest.json 与 CLI spr2png 格式一致，可直接用 png2spr 回包。';
  if (!(await confirmExport('导出序列帧？', body, '导出'))) {
    setStatus('已取消导出');
    return;
  }
  const trim = document.querySelector('input[name=zipLayout]:checked')?.value === 'trim';
  const zip = await busy('正在打包 PNG', () => call('exportZip', docWithAlpha(), { trim, base: docName }));
  if (!zip) return;
  download(zip, `${docName}_png.zip`, 'application/zip');
  setStatus(`已导出 ${doc.frames.length} 张 PNG + manifest.json（${fmtBytes(zip.length)}）`);
}

// ---------------------------------------------------------------- wiring
function bindNumber(id, field, label, lo, hi) {
  $(id).addEventListener('change', (e) => {
    if (!doc) return;
    const v = clamp(Math.round(Number(e.target.value)), lo, hi);
    if (Number.isNaN(v)) { renderProps(); return; }
    setHeader(field, v, `${label} = ${v}`);
  });
}

bindNumber('pWidth', 'width', '画布宽', 1, 65535);
bindNumber('pHeight', 'height', '画布高', 1, 65535);
bindNumber('pCenterX', 'centerX', '中心 X', 0, 65535);
bindNumber('pCenterY', 'centerY', '中心 Y', 0, 65535);
bindNumber('pDirs', 'directions', '方向数', 1, 64);
// SPRHEAD.Interval is milliseconds per frame. Scene sprites turn it into game loops with
// a hard-coded "/ 50" (KNpcRes::SetSpecialSpr / SetMenuStateSpr, KNpc::OnDeath), i.e.
// they assume 50 ms per loop (20 loops/s). The client actually runs FS_GAMEFPS loops per
// second (KCore.h, currently 18), so real time per frame = interval / 50 / gameFps.
// The loop rate is a setting because it is not fixed across clients; the 50 is code.
const MS_PER_LOOP_IN_CODE = 50;
const GAME_FPS_KEY = 'peeper.gameFps';
let gameFps = clamp(Number(localStorage.getItem(GAME_FPS_KEY)) || 18, 1, 120);
$('gameFps').value = gameFps;
// Preview speed: "sprite" derives fps from the sprite's interval and the game loop rate
// (the default); "custom" uses whatever the user typed. Both only affect playback here.
let fpsMode = 'sprite';
let customFps = 10;

function setFpsMode(m) {
  fpsMode = m === 'custom' ? 'custom' : 'sprite';
  for (const id of ['fpsMode', 'pvFpsMode']) $(id).value = fpsMode;
  // With "by sprite" the fps is derived from the sprite; show only the mode, not a number.
  for (const id of ['fps', 'pvFps', 'fpsUnit', 'pvFpsUnit']) {
    $(id).hidden = fpsMode === 'sprite';
  }
  for (const id of ['fps', 'pvFps']) $(id).disabled = fpsMode === 'sprite';
  if (fpsMode === 'custom') {
    $('fps').value = customFps;
    $('pvFps').value = customFps;
  }
  updateIntervalHint();
}

function setCustomFps(v) {
  customFps = clamp(Number(v) || 10, 0.1, 60);
  $('fps').value = customFps;
  $('pvFps').value = customFps;
}

function updateIntervalHint() {
  if (!doc) return;
  const ms = Math.max(1, doc.interval || 1);
  const loops = ms / MS_PER_LOOP_IN_CODE;
  const secs = loops / gameFps; // in-game seconds per frame
  const fps = 1 / secs;
  const k = framesPerDir() || doc.frames.length;
  $('intervalHint').textContent =
    `${ms} ms ÷ 50 = ${loops.toFixed(1)} 个游戏循环；按 ${gameFps} 次/秒 ≈ ${fps.toFixed(1)} fps，` +
    `一个方向 ${k} 帧一轮 ${(secs * k).toFixed(2)} 秒`;
  if (fpsMode === 'sprite') {
    const v = clamp(Math.round(fps * 10) / 10, 0.1, 60);
    $('fps').value = v;
    $('pvFps').value = v;
  }
}

bindNumber('pInterval', 'interval', '帧间隔', 0, 65535);
$('fpsMode').onchange = () => setFpsMode($('fpsMode').value);
$('pvFpsMode').onchange = () => setFpsMode($('pvFpsMode').value);
$('fps').addEventListener('input', () => setCustomFps($('fps').value));
$('gameFps').addEventListener('change', () => {
  gameFps = clamp(Math.round(Number($('gameFps').value)) || 18, 1, 120);
  $('gameFps').value = gameFps;
  localStorage.setItem(GAME_FPS_KEY, String(gameFps));
  updateIntervalHint();
});
setFpsMode('sprite');

for (const r of document.querySelectorAll('input[name=bpp]')) {
  r.addEventListener('change', () => {
    if (!doc) return;
    doc = { ...doc, bpp: Number(r.value) };
    lastEncode = null;
    $('encodeInfo').textContent = '';
    renderProps();
    renderView();
  });
}

$('btnOpen').onclick = async () => openFiles(await pickFiles($('fileInput')));
$('btnOpenDir').onclick = async () => {
  const files = await pickFiles($('dirInput'));
  if (files.length) openFiles(files, (files[0].webkitRelativePath || '').split('/')[0] || undefined);
};
$('btnNewTab').onclick = newTab;
$('modeEdit').onclick = () => setMode('edit');
$('modePreview').onclick = () => setMode('preview');
$('pvExit').onclick = () => setMode('edit');
$('pvPlay').onclick = () => (playing ? stop() : play());
$('pvDir').onchange = () => {
  $('dirSelect').value = $('pvDir').value;
  $('dirSelect').dispatchEvent(new Event('change'));
};
$('pvFps').oninput = () => setCustomFps($('pvFps').value);
$('pvBg').onchange = () => { $('stage').className = 'stage custom-scroll bg-' + $('pvBg').value; };
$('btnUndo').onclick = undo;
$('btnRedo').onclick = redo;
$('btnSaveSpr').onclick = saveSpr;
$('btnSaveZip').onclick = saveZip;
$('btnAddFrames').onclick = () => doc && insertImages();
$('btnReplace').onclick = () => doc && replaceFrame();
$('btnDup').onclick = () => doc && duplicate();
$('btnDelete').onclick = () => doc && remove();
$('btnLeft').onclick = () => doc && move(-1);
$('btnRight').onclick = () => doc && move(1);
$('btnReverse').onclick = () => doc && reverse();
$('btnExportFrame').onclick = () => doc && exportFramePng();
$('btnScaleSprite').onclick = () => doc && scaleSprite();
$('btnPrev').onclick = () => { stop(); step(-1); };
$('btnNext').onclick = () => { stop(); step(1); };
$('btnPlay').onclick = () => (playing ? stop() : play());
// Alpha options change what will be written, so show it right away on canvas and thumbs.
for (const id of ['oAlpha', 'oBinary']) {
  $(id).addEventListener('input', () => {
    if (!doc) return;
    lastEncode = null;
    $('encodeInfo').textContent = '';
    renderFrameList();
    renderView();
  });
}
$('zoomRange').addEventListener('input', () => {
  setZoom(sliderToZoom(Number($('zoomRange').value)));
  renderView();
});
$('zoomRange').addEventListener('dblclick', () => { setZoom(100); renderView(); });
$('btnZoomIn').onclick = () => zoomBy(1.25);
$('btnZoomOut').onclick = () => zoomBy(0.8);
$('btnZoom100').onclick = () => { setZoom(100); renderView(); };

// Ctrl/Cmd + wheel over the canvas zooms around the cursor. Plain wheel keeps scrolling.
$('stage').addEventListener('wheel', (e) => {
  if (!doc || !(e.ctrlKey || e.metaKey)) return;
  e.preventDefault();
  const st = $('stage'), r = st.getBoundingClientRect();
  const mx = e.clientX - r.left, my = e.clientY - r.top;
  const old = zoomLevel, oldLeft = st.scrollLeft, oldTop = st.scrollTop;
  const factor = Math.pow(1.0015, -e.deltaY);
  setZoom(old * factor, false, false);
  if (zoomLevel === old) return;
  renderView();
  const ratio = zoomLevel / old;
  requestAnimationFrame(() => {
    st.scrollLeft = (oldLeft + mx) * ratio - mx;
    st.scrollTop = (oldTop + my) * ratio - my;
  });
}, { passive: false });
for (const id of ['showCenter', 'showBox', 'onion', 'pickCenter', 'dirSelect']) {
  $(id).addEventListener('change', () => {
    if (id === 'dirSelect' && doc) {
      const [a, b] = playRange();
      if (cur < a || cur >= b) goto(a);
    }
    renderView();
  });
}
for (const b of document.querySelectorAll('.nudge button')) {
  b.onclick = () => doc && nudge(Number(b.dataset.dx), Number(b.dataset.dy));
}
window.addEventListener('resize', () => {
  applySideWidths();
  if (doc) renderView();
});

// ------------------------------------------------------------ drag to reorder frames
// Dragging moves the selected frames (or just the dragged one) to the drop position.
let dragIndices = null;
let dropAt = null; // {index, after}

function clearDropMarks() {
  for (const t of $('frameList').children) t.classList.remove('drop-before', 'drop-after', 'dragging');
}

function reorderFrames(from, toIndex, after) {
  const set = new Set(from);
  const moving = from.map((i) => doc.frames[i]);
  let insert = toIndex + (after ? 1 : 0);
  insert -= from.filter((i) => i < insert).length;
  const rest = doc.frames.filter((_, i) => !set.has(i));
  insert = clamp(insert, 0, rest.length);
  const frames = [...rest.slice(0, insert), ...moving, ...rest.slice(insert)];
  withFrames(frames, `拖动排序 ${moving.length} 帧`, insert, moving.map((_, k) => insert + k));
}

$('frameList').addEventListener('dragstart', (e) => {
  const t = e.target.closest('.thumb');
  if (!t || !doc) return;
  const i = Number(t.dataset.i);
  if (!sel.has(i)) {
    // Do not re-render here: replacing the dragged element cancels the drag.
    sel = new Set([i]);
    cur = i;
    for (const el of $('frameList').children) {
      const j = Number(el.dataset.i);
      el.classList.toggle('sel', j === i);
      el.classList.toggle('cur', j === i);
    }
  }
  dragIndices = [...sel].sort((a, b) => a - b);
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', dragIndices.join(','));
  for (const el of $('frameList').children) if (dragIndices.includes(Number(el.dataset.i))) el.classList.add('dragging');
});

$('frameList').addEventListener('dragover', (e) => {
  if (!dragIndices) return;
  e.preventDefault();
  const t = e.target.closest('.thumb');
  clearDropMarks();
  for (const el of $('frameList').children) if (dragIndices.includes(Number(el.dataset.i))) el.classList.add('dragging');
  if (!t) {
    dropAt = { index: doc.frames.length - 1, after: true };
    return;
  }
  const r = t.getBoundingClientRect();
  const after = e.clientY > r.top + r.height / 2;
  const index = Number(t.dataset.i);
  dropAt = { index, after };
  t.classList.add(after ? 'drop-after' : 'drop-before');
});

$('frameList').addEventListener('drop', (e) => {
  if (!dragIndices || !dropAt) return;
  e.preventDefault();
  e.stopPropagation();
  const from = dragIndices.slice();
  const where = dropAt;
  dragIndices = null;
  dropAt = null;
  clearDropMarks();
  reorderFrames(from, where.index, where.after);
});

// Listen on document: after a drop the list re-renders, the dragged element is detached
// and its dragend no longer bubbles to the list.
document.addEventListener('dragend', () => {
  dragIndices = null;
  dropAt = null;
  clearDropMarks();
});

$('frameList').addEventListener('click', (e) => {
  const t = e.target.closest('.thumb');
  if (!t) return;
  const i = Number(t.dataset.i);
  if (e.shiftKey) {
    const a = Math.min(cur, i), b = Math.max(cur, i);
    sel = new Set(Array.from({ length: b - a + 1 }, (_, k) => a + k));
  } else if (e.ctrlKey || e.metaKey) {
    if (sel.has(i)) sel.delete(i); else sel.add(i);
  } else {
    sel = new Set();
  }
  stop();
  cur = i;
  renderFrameList();
  renderView();
});

$('view').addEventListener('click', (e) => {
  if (!doc || !$('pickCenter').checked || !viewGeom) return;
  const r = e.target.getBoundingClientRect();
  const x = Math.floor((e.clientX - r.left) / viewGeom.z + viewGeom.x0);
  const y = Math.floor((e.clientY - r.top) / viewGeom.z + viewGeom.y0);
  if (x < 0 || y < 0) {
    setStatus('中心点不能是负坐标', true);
    return;
  }
  commit({ ...doc, centerX: x, centerY: y }, `中心点设为 ${x},${y}`);
});

// drag & drop of files from the OS (internal frame reordering must pass through)
const main = $('main');
const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
let dragDepth = 0;
main.addEventListener('dragenter', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth++;
  main.classList.add('dragging');
});
main.addEventListener('dragleave', (e) => {
  if (!hasFiles(e)) return;
  if (--dragDepth <= 0) { dragDepth = 0; main.classList.remove('dragging'); }
});
main.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
main.addEventListener('drop', async (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  main.classList.remove('dragging');
  const { files, label } = await filesFromDrop(e.dataTransfer);
  openFiles(files, label || undefined);
});

document.addEventListener('keydown', (e) => {
  if (e.target.matches('input, select, textarea')) return;
  const ctrl = e.ctrlKey || e.metaKey;
  const k = e.key;
  if (!$('modal').hidden) return;
  if (mode === 'preview') {
    // Preview: playback keys only; editing shortcuts are disabled.
    if (k === 'Escape' || k.toLowerCase() === 'p') { e.preventDefault(); setMode('edit'); }
    else if (k === ' ') { e.preventDefault(); playing ? stop() : play(); }
    else if (k === 'ArrowLeft' || k === 'ArrowUp') { e.preventDefault(); stop(); step(-1); }
    else if (k === 'ArrowRight' || k === 'ArrowDown') { e.preventDefault(); stop(); step(1); }
    return;
  }
  if (ctrl && k.toLowerCase() === 'o') { e.preventDefault(); $('btnOpen').click(); return; }
  if (!doc) return;
  if (!ctrl && !e.altKey && k.toLowerCase() === 'p') { e.preventDefault(); setMode('preview'); }
  else if (ctrl && k.toLowerCase() === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
  else if (ctrl && (k.toLowerCase() === 'y' || (k.toLowerCase() === 'z' && e.shiftKey))) { e.preventDefault(); redo(); }
  else if (ctrl && k.toLowerCase() === 's') { e.preventDefault(); saveSpr(); }
  else if (ctrl && k.toLowerCase() === 'd') { e.preventDefault(); duplicate(); }
  else if (ctrl && k.toLowerCase() === 'a') { e.preventDefault(); sel = new Set(doc.frames.map((_, i) => i)); renderFrameList(); }
  else if (e.altKey && k.startsWith('Arrow')) {
    e.preventDefault();
    const n = e.shiftKey ? 10 : 1;
    const d = { ArrowLeft: [-n, 0], ArrowRight: [n, 0], ArrowUp: [0, -n], ArrowDown: [0, n] }[k];
    nudge(...d);
  } else if (k === 'ArrowLeft' || k === 'ArrowUp') { e.preventDefault(); stop(); step(-1); }
  else if (k === 'ArrowRight' || k === 'ArrowDown') { e.preventDefault(); stop(); step(1); }
  else if (k === ' ') { e.preventDefault(); playing ? stop() : play(); }
  else if (k === '+' || k === '=') { e.preventDefault(); zoomBy(1.25); }
  else if (k === '-' || k === '_') { e.preventDefault(); zoomBy(0.8); }
  else if (k === '0') { e.preventDefault(); setZoom(100); renderView(); }
  else if (k === 'Delete') { e.preventDefault(); remove(); }
  else if (k === 'Escape') { sel = new Set(); renderFrameList(); }
});

window.addEventListener('beforeunload', (e) => {
  saveActiveTab();
  if (tabs.some((t) => t.dirty)) { e.preventDefault(); e.returnValue = ''; }
});

// Files opened via the OS ("Open with" on an installed PWA).
if ('launchQueue' in window) {
  window.launchQueue.setConsumer(async (params) => {
    if (!params.files?.length) return;
    const files = await Promise.all(params.files.map(async (h) => Object.assign(await h.getFile(), { handle: h })));
    openFiles(files);
  });
}

// Offline support (the service worker fetches from the network first, so updates
// apply on the next load without a prompt).
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js').catch((err) => console.warn('service worker', err));
}

call('ready').then(
  (v) => {
    newTab();
    setStatus(`新标签页：拖入文件，或点“打开文件”（peeper ${v}）`);
  },
  (err) => setStatus('解码器加载失败：' + err.message, true),
);

// ---------------------------------------------------------------- overlay scrollbars
// Native scrollbars are hidden in CSS; these float over the right/bottom edge and take
// no layout space. They appear on hover or while scrolling.
function overlayScrollbar(el) {
  const wrap = el.parentElement;
  if (!wrap?.classList.contains('scroll-wrap') && !wrap?.classList.contains('stage-wrap')) return;
  const bars = {};
  for (const axis of ['v', 'h']) {
    const bar = document.createElement('div');
    bar.className = `sb sb-${axis}`;
    const thumb = document.createElement('div');
    thumb.className = 'sb-thumb';
    bar.appendChild(thumb);
    wrap.appendChild(bar);
    bars[axis] = { bar, thumb, track: 0, size: 0 };
  }
  let hideTimer = 0;
  const update = () => {
    const cw = el.clientWidth, ch = el.clientHeight;
    const sx = el.scrollLeft, sy = el.scrollTop;
    const sw = el.scrollWidth, sh = el.scrollHeight;
    for (const [axis, need, view, content, scroll] of [['v', sh > ch + 1, ch, sh, sy], ['h', sw > cw + 1, cw, sw, sx]]) {
      const { bar, thumb } = bars[axis];
      bar.classList.toggle('off', !need);
      if (!need) continue;
      const track = (axis === 'v' ? wrap.clientHeight : wrap.clientWidth) - 4;
      const size = Math.max(24, Math.round(track * view / content));
      const pos = Math.round((track - size) * scroll / Math.max(1, content - view));
      bars[axis].track = track;
      bars[axis].size = size;
      if (axis === 'v') { thumb.style.height = size + 'px'; thumb.style.top = pos + 'px'; }
      else { thumb.style.width = size + 'px'; thumb.style.left = pos + 'px'; }
    }
    wrap.classList.toggle('has-overflow', sw > cw + 1 || sh > ch + 1);
  };
  const show = () => {
    wrap.classList.add('scrolling');
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => wrap.classList.remove('scrolling'), 900);
    update();
  };
  el.addEventListener('scroll', show, { passive: true });
  new ResizeObserver(update).observe(el);
  if (el.firstElementChild) new ResizeObserver(update).observe(el.firstElementChild);
  new MutationObserver(update).observe(el, { childList: true, subtree: true });

  for (const [axis, index] of [['v', 'clientY'], ['h', 'clientX']]) {
    const { bar, thumb } = bars[axis];
    let drag = null;
    thumb.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      thumb.setPointerCapture(e.pointerId);
      drag = { start: e[index], scroll: axis === 'v' ? el.scrollTop : el.scrollLeft };
      bar.classList.add('dragging');
      thumb.classList.add('dragging');
    });
    thumb.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const { track, size } = bars[axis];
      const range = axis === 'v' ? el.scrollHeight - el.clientHeight : el.scrollWidth - el.clientWidth;
      const delta = e[index] - drag.start;
      const value = drag.scroll + delta / Math.max(1, track - size) * range;
      if (axis === 'v') el.scrollTop = value; else el.scrollLeft = value;
    });
    const end = () => {
      drag = null;
      bar.classList.remove('dragging');
      thumb.classList.remove('dragging');
    };
    thumb.addEventListener('pointerup', end);
    thumb.addEventListener('pointercancel', end);
    bar.addEventListener('pointerdown', (e) => {
      if (e.target === thumb) return;
      const r = bar.getBoundingClientRect();
      const pos = (axis === 'v' ? e.clientY - r.top : e.clientX - r.left) - bars[axis].size / 2;
      const range = axis === 'v' ? el.scrollHeight - el.clientHeight : el.scrollWidth - el.clientWidth;
      const value = pos / Math.max(1, bars[axis].track - bars[axis].size) * range;
      if (axis === 'v') el.scrollTop = value; else el.scrollLeft = value;
    });
  }
  update();
}

for (const id of ['frameScroll', 'propsScroll', 'stage']) overlayScrollbar($(id));

// ------------------------------------------------------- resizable side panels
// Drag the divider between a side panel and the canvas. Widths persist per browser.
const LEFT_DEFAULT = 250, RIGHT_DEFAULT = 290, LEFT_MIN = 180, RIGHT_MIN = 220, SIDE_MAX = 560;
const W_KEY = { left: 'peeper.leftWidth', right: 'peeper.rightWidth' };
let sideW = { left: LEFT_DEFAULT, right: RIGHT_DEFAULT };
const sideMax = () => Math.min(SIDE_MAX, Math.floor(innerWidth * 0.45));

function saveSide(side) {
  try { localStorage.setItem(W_KEY[side], String(sideW[side])); } catch (_) { /* private mode */ }
}
function applySideWidths() {
  sideW.left = clamp(sideW.left, LEFT_MIN, sideMax());
  sideW.right = clamp(sideW.right, RIGHT_MIN, sideMax());
  document.documentElement.style.setProperty('--left-w', sideW.left + 'px');
  document.documentElement.style.setProperty('--right-w', sideW.right + 'px');
}
function bindResizer(el, side) {
  let startX = 0, startW = 0, dragging = false, frame = 0;
  el.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    el.setPointerCapture(e.pointerId);
    dragging = true;
    el.classList.add('dragging');
    startX = e.clientX;
    startW = sideW[side];
  });
  el.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const dx = e.clientX - startX;
    sideW[side] = side === 'left' ? startW + dx : startW - dx;
    applySideWidths();
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; if (doc) renderView(); });
  });
  const end = () => {
    if (!dragging) return;
    dragging = false;
    el.classList.remove('dragging');
    saveSide(side);
    if (doc) renderView();
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
  el.addEventListener('dblclick', () => {
    sideW[side] = side === 'left' ? LEFT_DEFAULT : RIGHT_DEFAULT;
    applySideWidths();
    saveSide(side);
    if (doc) renderView();
  });
}
for (const [side, id] of [['left', 'resizeLeft'], ['right', 'resizeRight']]) {
  sideW[side] = clamp(Number(localStorage.getItem(W_KEY[side])) || (side === 'left' ? LEFT_DEFAULT : RIGHT_DEFAULT),
    side === 'left' ? LEFT_MIN : RIGHT_MIN, sideMax());
  bindResizer($(id), side);
}
applySideWidths();

// Exposed for automated tests.
window.peeperApp = { call, openFiles, get doc() { return doc; }, get lastEncode() { return lastEncode; } };
