/**
 * PDF 图纸预览（基于 vendor/pdf.min.mjs）
 * - createPdfView(stageEl, bytes, { cacheKey, fileName, onInfo })：
 *   在卡片 stage 内按比例渲染当前页（白纸居中、清晰渲染），支持翻页 / 自适应尺寸；
 *   openLightbox() 打开全屏放大预览（翻页、缩放档位、键盘 Esc/←/→/+/-/0）。
 * - 同一缓存键（文件 id）的 PDFDocumentProxy 复用，避免重复解析。
 */

let pdfjsPromise = null;
function loadPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import('../vendor/pdf.min.mjs').then((mod) => {
      mod.GlobalWorkerOptions.workerSrc = new URL('../vendor/pdf.worker.min.mjs', import.meta.url).href;
      return mod;
    });
  }
  return pdfjsPromise;
}

const docCache = new Map(); // cacheKey -> Promise<PDFDocumentProxy>
function getDocument(bytes, cacheKey) {
  if (cacheKey && docCache.has(cacheKey)) return docCache.get(cacheKey);
  const p = (async () => {
    const pdfjs = await loadPdfjs();
    if (!bytes || !bytes.byteLength) throw new Error('PDF 文件为空');
    return pdfjs.getDocument({ data: bytes.slice(), isEvalSupported: false }).promise;
  })();
  if (cacheKey) {
    docCache.set(cacheKey, p);
    p.catch(() => { if (docCache.get(cacheKey) === p) docCache.delete(cacheKey); });
  }
  return p;
}

export function evictPdfCache(cacheKey) {
  const p = docCache.get(cacheKey);
  if (!p) return;
  docCache.delete(cacheKey);
  p.then((doc) => { try { doc.destroy(); } catch { /* ignore */ } }).catch(() => {});
}

function cssSize(el, fallbackW = 360, fallbackH = 300) {
  const r = el.getBoundingClientRect();
  return { w: Math.max(120, Math.round(r.width || fallbackW)), h: Math.max(120, Math.round(r.height || fallbackH)) };
}

/* ================= 卡片内预览 ================= */
export function createPdfView(stage, bytes, opts = {}) {
  const { cacheKey = null, fileName = '图纸.pdf', onInfo = null } = opts;
  const state = { alive: true, doc: null, pages: 0, page: 1, token: 0, task: null, renderTimer: 0 };
  const info = { page: 0, pages: 0, ready: false, error: null };
  const emit = () => { try { onInfo && onInfo({ ...info }); } catch { /* ignore */ } };

  const canvas = document.createElement('canvas');
  canvas.className = 'pv-pdf-canvas';
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', `${fileName} 图纸预览`);
  const loading = document.createElement('div');
  loading.className = 'pv-loading';
  loading.innerHTML = '<span class="spin"></span> 正在渲染图纸…';
  const msg = document.createElement('div');
  msg.className = 'pv-pdf-msg';
  stage.innerHTML = '';
  stage.append(loading, msg, canvas);

  function showMsg(text) { msg.textContent = text || ''; msg.hidden = !text; }

  async function renderPage(n) {
    if (!state.alive || !state.doc) return;
    const total = state.pages;
    const pageNo = Math.min(Math.max(1, n), total);
    state.page = pageNo;
    const my = ++state.token;
    if (state.task) { try { state.task.cancel(); } catch { /* ignore */ } state.task = null; }
    try {
      const page = await state.doc.getPage(pageNo);
      if (!state.alive || my !== state.token) return;
      const base = page.getViewport({ scale: 1 });
      const { w, h } = cssSize(stage);
      const pad = 16;
      const fit = Math.max(0.04, Math.min((w - pad * 2) / base.width, (h - pad * 2) / base.height));
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const vp = page.getViewport({ scale: fit * dpr });
      canvas.width = Math.max(1, Math.floor(vp.width));
      canvas.height = Math.max(1, Math.floor(vp.height));
      canvas.style.width = Math.round(canvas.width / dpr) + 'px';
      canvas.style.height = Math.round(canvas.height / dpr) + 'px';
      const ctx = canvas.getContext('2d');
      ctx.save();
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.restore();
      const task = page.render({ canvasContext: ctx, viewport: vp });
      state.task = task;
      await task.promise;
      state.task = null;
      if (!state.alive || my !== state.token) return;
      loading.hidden = true;
      showMsg('');
      info.ready = true; info.error = null; info.page = pageNo; info.pages = total;
      emit();
    } catch (e) {
      if (!state.alive || my !== state.token) return;
      if (e && e.name === 'RenderingCancelledException') return;
      loading.hidden = true;
      info.error = String((e && e.message) || e);
      emit();
      showMsg('图纸渲染失败：' + info.error);
    }
  }

  function scheduleResize() {
    if (!state.alive) return;
    clearTimeout(state.renderTimer);
    state.renderTimer = setTimeout(() => { if (state.alive && state.doc) renderPage(state.page); }, 120);
  }
  let ro = null;
  if (typeof ResizeObserver === 'function') {
    ro = new ResizeObserver(scheduleResize);
    ro.observe(stage);
  }
  const onWinResize = () => scheduleResize();
  window.addEventListener('resize', onWinResize);

  getDocument(bytes, cacheKey).then((doc) => {
    if (!state.alive) return;
    state.doc = doc;
    state.pages = doc.numPages || 0;
    if (!state.pages) {
      loading.hidden = true;
      info.error = 'PDF 没有页面';
      emit();
      showMsg('该 PDF 没有可显示的页面');
      return;
    }
    renderPage(1);
  }).catch((e) => {
    if (!state.alive) return;
    loading.hidden = true;
    info.error = String((e && e.message) || e);
    emit();
    showMsg('PDF 解析失败：' + info.error);
  });

  const api = {
    get page() { return state.page; },
    get pages() { return state.pages; },
    get doc() { return state.doc; },
    go(n) { if (state.doc) renderPage(n); },
    prev() { if (state.doc && state.page > 1) renderPage(state.page - 1); },
    next() { if (state.doc && state.page < state.pages) renderPage(state.page + 1); },
    redraw() { if (state.doc) renderPage(state.page); },
    openLightbox() {
      if (!state.doc) return;
      openPdfLightbox({ doc: state.doc, fileName, page: state.page });
    },
    destroy() {
      state.alive = false;
      state.token++;
      clearTimeout(state.renderTimer);
      if (state.task) { try { state.task.cancel(); } catch { /* ignore */ } state.task = null; }
      if (ro) ro.disconnect();
      window.removeEventListener('resize', onWinResize);
      stage.innerHTML = '';
    },
  };
  return api;
}

/* ================= 全屏放大预览 ================= */
let lightbox = null;

export function openPdfLightbox({ doc, fileName = '图纸.pdf', page = 1 }) {
  if (lightbox) closeLightbox();
  const lb = { doc, page, pages: doc.numPages || 0, zoom: 0, token: 0, task: null, prevFocus: document.activeElement, onKey: null, onResize: null };
  if (!lb.pages) return;
  lb.page = Math.min(Math.max(1, page), lb.pages);
  const ZOOMS = [0, 1.5, 2, 3]; // 0 = 适应
  lb.zooms = ZOOMS;

  const root = document.createElement('div');
  root.className = 'pdf-lb';
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-modal', 'true');
  root.setAttribute('aria-label', `图纸预览 ${fileName}`);
  root.innerHTML = `
    <div class="pdf-lb-panel" role="document">
      <header class="pdf-lb-head">
        <div class="pdf-lb-title">
          <span class="pdf-lb-kicker">PDF 图纸</span>
          <span class="pdf-lb-name" title="${escAttr(fileName)}">${escHtml(fileName)}</span>
        </div>
        <div class="pdf-lb-tools">
          <button type="button" class="lb-btn" data-lb="prev" aria-label="上一页" title="上一页（←）">‹</button>
          <span class="pdf-lb-page" data-lb="page">1 / ${lb.pages}</span>
          <button type="button" class="lb-btn" data-lb="next" aria-label="下一页" title="下一页（→）">›</button>
          <span class="lb-sep" aria-hidden="true"></span>
          <button type="button" class="lb-btn" data-lb="zoom-out" aria-label="缩小" title="缩小（-）">−</button>
          <span class="pdf-lb-zoom" data-lb="zoom">适应</span>
          <button type="button" class="lb-btn" data-lb="zoom-in" aria-label="放大" title="放大（+）">＋</button>
          <span class="lb-sep" aria-hidden="true"></span>
          <button type="button" class="lb-btn pdf-lb-close" data-lb="close" aria-label="关闭" title="关闭（Esc）">关闭</button>
        </div>
      </header>
      <div class="pdf-lb-stage" data-lb="stage">
        <canvas class="pdf-lb-canvas" aria-label="${escAttr(fileName)} 第 1 页"></canvas>
        <div class="pdf-lb-msg" hidden></div>
        <div class="pdf-lb-loading"><span class="spin"></span> 正在渲染…</div>
      </div>
    </div>`;
  document.body.appendChild(root);
  document.body.classList.add('modal-open');

  const $ = (sel) => root.querySelector(sel);
  const stage = $('[data-lb="stage"]');
  const canvas = $('.pdf-lb-canvas');
  const msgEl = $('.pdf-lb-msg');
  const loadingEl = $('.pdf-lb-loading');

  function updateChrome() {
    $('[data-lb="page"]').textContent = `${lb.page} / ${lb.pages}`;
    $('[data-lb="zoom"]').textContent = lb.zoom === 0 ? '适应' : `${Math.round(lb.zooms[lb.zoom] * 100)}%`;
    $('[data-lb="prev"]').disabled = lb.page <= 1;
    $('[data-lb="next"]').disabled = lb.page >= lb.pages;
  }

  async function render() {
    const my = ++lb.token;
    if (lb.task) { try { lb.task.cancel(); } catch { /* ignore */ } lb.task = null; }
    loadingEl.hidden = false;
    msgEl.hidden = true;
    try {
      const p = await doc.getPage(lb.page);
      if (my !== lb.token || !lightbox || lightbox.lb !== lb) return;
      const base = p.getViewport({ scale: 1 });
      const rect = stage.getBoundingClientRect();
      const sw = Math.max(200, rect.width - 40), sh = Math.max(200, rect.height - 40);
      const fitScale = Math.min(sw / base.width, sh / base.height);
      const zoom = lb.zoom === 0 ? 1 : lb.zooms[lb.zoom];
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const vp = p.getViewport({ scale: fitScale * zoom * dpr });
      canvas.width = Math.max(1, Math.floor(vp.width));
      canvas.height = Math.max(1, Math.floor(vp.height));
      canvas.style.width = Math.round(vp.width / dpr) + 'px';
      canvas.style.height = Math.round(vp.height / dpr) + 'px';
      canvas.setAttribute('aria-label', `${fileName} 第 ${lb.page} 页`);
      const ctx = canvas.getContext('2d');
      ctx.save();
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.restore();
      const task = p.render({ canvasContext: ctx, viewport: vp });
      lb.task = task;
      await task.promise;
      lb.task = null;
      if (my !== lb.token || !lightbox || lightbox.lb !== lb) return;
      loadingEl.hidden = true;
      stage.scrollTop = 0; stage.scrollLeft = 0;
      updateChrome();
    } catch (e) {
      if (e && e.name === 'RenderingCancelledException') return;
      if (my !== lb.token || !lightbox || lightbox.lb !== lb) return;
      loadingEl.hidden = true;
      msgEl.hidden = false;
      msgEl.textContent = '图纸渲染失败：' + String((e && e.message) || e);
    }
  }

  function go(delta) {
    const n = Math.min(Math.max(1, lb.page + delta), lb.pages);
    if (n === lb.page) return;
    lb.page = n;
    render();
  }
  function setZoom(idx) {
    lb.zoom = Math.max(0, Math.min(lb.zooms.length - 1, idx));
    render();
  }

  root.addEventListener('click', (e) => {
    if (e.target === root) { closeLightbox(); return; }
    const btn = e.target.closest('[data-lb]');
    if (!btn) return;
    const act = btn.dataset.lb;
    if (act === 'prev') go(-1);
    else if (act === 'next') go(1);
    else if (act === 'zoom-in') setZoom(lb.zoom + 1);
    else if (act === 'zoom-out') setZoom(lb.zoom - 1);
    else if (act === 'close') closeLightbox();
  });

  lb.onKey = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); closeLightbox(); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); go(-1); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); go(1); }
    else if (e.key === '+' || e.key === '=') { e.preventDefault(); setZoom(lb.zoom + 1); }
    else if (e.key === '-' || e.key === '_') { e.preventDefault(); setZoom(lb.zoom - 1); }
    else if (e.key === '0') { e.preventDefault(); setZoom(0); }
  };
  document.addEventListener('keydown', lb.onKey);

  let rt = 0;
  lb.onResize = () => { clearTimeout(rt); rt = setTimeout(() => { if (lightbox && lightbox.lb === lb) render(); }, 140); };
  window.addEventListener('resize', lb.onResize);

  lightbox = { root, lb };
  updateChrome();
  render();
  root.tabIndex = -1;
  root.focus({ preventScroll: true });
}

export function closeLightbox() {
  if (!lightbox) return;
  const { root, lb } = lightbox;
  lightbox = null;
  lb.token++;
  if (lb.task) { try { lb.task.cancel(); } catch { /* ignore */ } }
  document.removeEventListener('keydown', lb.onKey);
  window.removeEventListener('resize', lb.onResize);
  root.remove();
  if (!document.querySelector('.pdf-lb')) document.body.classList.remove('modal-open');
  if (lb.prevFocus && lb.prevFocus.focus) { try { lb.prevFocus.focus({ preventScroll: true }); } catch { /* ignore */ } }
}

function escHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function escAttr(s) { return escHtml(s); }
