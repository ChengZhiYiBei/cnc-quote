/**
 * 多零件页面控制器（v4）
 *   上传解析 → 按文件名归组（3D + 2D）→ 逐零件特征识别 → 参数合并（全局默认 + 零件单独覆盖 + 零件图纸自动识别）
 *   → 批量核价（总览 + 逐零件明细）
 * 全部在浏览器本地完成，不上传任何文件。
 *
 * 参数作用域：
 *   state.globals        全部零件的默认参数（总览状态下编辑左侧表单）
 *   part.overrides       选中某零件后编辑左侧表单 → 仅记录在该零件上（与默认值相同的项自动移除）
 *   生效参数             { ...state.globals, ...part.overrides } → buildPartInput()
 *
 * 关键约定（与 src/core/* 的真实导出对齐）：
 *   analyzePart({ model, dxf, drawing, fileName })  model = { meshes:[{positions,indices,name}], faceCount }
 *   quoteWithRoutes({ features, input, rates, market, preferredRoute })  → computeQuote 结果 + { routes, chosenRoute, autoRoute, table }
 */
import { MATERIALS, findMaterialByName, priceWithMarket } from '../core/materials.js';
import {
  DEFAULT_RATES, cloneRates, flattenRates, applyFlat, ratesToCSV, ratesFromCSV,
} from '../core/rates.js';
import { loadMarket } from '../core/market.js';
import {
  quoteWithRoutes, SURFACE_LIST, HEAT_LIST, TOL_LIST, RA_LIST,
} from '../core/pricing.js';
import { analyzePart } from '../core/features.js';
import { parseSTL, parseOBJ, parse3MF } from '../core/parsers/mesh.js';
import { parseCAD } from '../core/parsers/cad.js';
import { parseDXF } from '../core/parsers/dxf.js';
import { extractPdfText, extractDrawingInfo } from '../core/parsers/drawing.js';
import { createViewer3D } from './viewer3d.js';
import { createPdfView, evictPdfCache } from './pdfview.js';

/* ================= 基础工具 ================= */
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (n, d = 2) => (Number.isFinite(Number(n)) ? Number(n).toLocaleString('zh-CN', { minimumFractionDigits: d, maximumFractionDigits: d }) : '—');
const int = (n) => (Number.isFinite(Number(n)) ? Math.round(Number(n)).toLocaleString('zh-CN') : '—');
const pct = (x) => (x == null || !Number.isFinite(Number(x)) ? '—' : (Number(x) >= 0 ? '+' : '') + Number(x).toFixed(2) + '%');
const numOrNull = (v) => { if (v === '' || v == null) return null; const n = Number(v); return Number.isFinite(n) ? n : null; };
const clampText = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

const FIELD_LABELS = { material: '材料', roughness: '粗糙度', tolerance: '公差', qty: '数量', surface: '表面处理', heat: '热处理', thickness: '板厚', threads: '螺纹', fits: '配合', notes: '其他', hardness: '硬度' };
const LS_RATES = 'cnc-quote.rates.v2';
const CAD_EXT = { step: 'step', stp: 'step', iges: 'iges', igs: 'iges', brep: 'brep' };
const MESH_EXT = ['stl', 'obj', '3mf'];
const DEFAULT_MATERIAL = '45#钢';
const QTY_LIST = [1, 10, 50, 100, 500];
const TABS = [
  ['breakdown', '成本明细'],
  ['ops', '工序列表'],
  ['routes', '工艺路线对比'],
  ['table', '批量价格'],
  ['assume', '假设与待确认'],
];

/* ================= 状态 ================= */
const state = {
  files: [],          // 有效文件：{ id, name, size, kind, ext, status, error, model, dxf, drawing, info, ms, partId }
  badFiles: [],       // 不支持的文件（不进入零件分组）
  parts: [],          // 零件：{ id, key, name, files:[], model, dxf, drawing, features, result, quoteError, routeChoice }
  activeId: null,     // null = 全部总览
  tab: 'breakdown',
  rates: loadRates(),
  market: null,
  busy: 0,
  uid: 0,
  partUid: 0,
  toastTimer: 0,
  globals: null,      // 全部零件默认参数（左侧表单在总览状态下的值）
  lastHero: null,     // 上一次展示的单件价，用于数字滚动动画
  pvChoice: null,     // 预览选择：{ partId, modelId?, pdfId? }（多份 3D / PDF 时手动切换）
};

/* ================= 费率存取 ================= */
function loadRates() {
  try {
    const raw = localStorage.getItem(LS_RATES);
    if (raw) {
      const obj = JSON.parse(raw);
      if (obj && obj.machine && obj.overhead) {
        return applyFlat(cloneRates(DEFAULT_RATES), flattenRates(obj));
      }
    }
  } catch { /* 忽略损坏的本地缓存 */ }
  return cloneRates(DEFAULT_RATES);
}
function persistRates() {
  try { localStorage.setItem(LS_RATES, JSON.stringify(state.rates)); } catch { /* 隐私模式等 */ }
}

/* ================= 文件归组（文件名主名） ================= */
const GROUP_TAG = /(?:[\s._\-]*(?:3d|2d|drawing|draw|dwg|图纸|工程图|模型|展开图|展开|print|model))+$/i;

function stripExt(name) { return String(name || '').replace(/\.[^.\\/]+$/, ''); }
function stripGroupTags(base) {
  let b = String(base || '').trim();
  for (let i = 0; i < 4; i++) {
    const n = b.replace(GROUP_TAG, '').trim();
    if (n && n !== b) b = n; else break;
  }
  return b;
}
function groupKeyOf(name) {
  const base = stripExt(name);
  const key = (stripGroupTags(base) || base).toLowerCase().replace(/\s+/g, ' ').trim();
  return key || String(name || '').toLowerCase();
}
function partDisplayName(name) { return stripGroupTags(stripExt(name)) || stripExt(name) || String(name || '未命名零件'); }

function kindOfExt(ext) {
  if (CAD_EXT[ext]) return 'cad';
  if (MESH_EXT.includes(ext)) return 'mesh';
  if (ext === 'dxf') return 'dxf';
  if (ext === 'pdf') return 'pdf';
  return null;
}

/* ================= 初始化控件 ================= */
let EMPTY_TIPS_HTML = '';
function initControls() {
  // 材料（自动 + 分组）
  const groups = new Map();
  for (const [name, m] of Object.entries(MATERIALS)) {
    if (!groups.has(m.group)) groups.set(m.group, []);
    groups.get(m.group).push(name);
  }
  $('in-material').innerHTML = [
    `<option value="">自动（按各零件图纸识别，未标注用 ${esc(DEFAULT_MATERIAL)}）</option>`,
    ...[...groups.entries()].map(([g, names]) =>
      `<optgroup label="${esc(g)}">${names.map((n) => `<option value="${esc(n)}">${esc(n)}（基准 ${MATERIALS[n].price} 元/kg）</option>`).join('')}</optgroup>`
    ),
  ].join('');
  $('in-material').value = '';

  $('in-tolerance').innerHTML = ['<option value="">自动（按图纸 / 默认 IT9）</option>', ...TOL_LIST.map((t) => `<option value="${t}">${t}</option>`)].join('');
  $('in-tolerance').value = '';
  $('in-roughness').innerHTML = ['<option value="">自动（按图纸 / 默认 Ra3.2）</option>', ...RA_LIST.map((t) => `<option value="${t}">${t}</option>`)].join('');
  $('in-roughness').value = '';
  $('in-heat').innerHTML = ['<option value="">自动（按图纸 / 无）</option>', ...HEAT_LIST.map((t) => `<option value="${t}">${t}</option>`)].join('');
  $('in-heat').value = '';

  $('in-surface').innerHTML = SURFACE_LIST.slice(1).map((s) =>
    `<label class="chip-check"><input type="checkbox" value="${esc(s)}"><span>${esc(s)}</span></label>`
  ).join('');

  updateMaterialHint();
}

function updateMaterialHint() {
  const name = $('in-material').value || DEFAULT_MATERIAL;
  try {
    const auto = priceWithMarket(name, state.market, null);
    $('in-manual-price').placeholder = '自动 ' + num(auto.price, 2) + ' 元/kg';
  } catch { $('in-manual-price').placeholder = '自动'; }
}

/* ================= 读取左侧全局参数（手动覆盖；空 = 自动） ================= */
function readGlobals() {
  return {
    material: $('in-material').value || null,
    manualMaterialPrice: numOrNull($('in-manual-price').value),
    qty: Math.max(1, Math.floor(Number($('in-qty').value) || 1)),
    qtyAuto: $('in-qty-auto').checked,
    mode: $('in-mode').value || 'auto',
    tolerance: $('in-tolerance').value || null,
    roughness: $('in-roughness').value || null,
    heat: $('in-heat').value || null,
    includeTax: $('in-tax').value !== '0',
    surface: [...document.querySelectorAll('#in-surface input:checked')].map((x) => x.value),
    blankMarginMM: numOrNull($('in-margin').value),
    thicknessOverride: numOrNull($('in-thickness').value),
    bendsOverride: numOrNull($('in-bends').value),
    tapCount: numOrNull($('in-taps').value),
    holeCountOverride: numOrNull($('in-holecount').value),
    drillHoleCount: numOrNull($('in-drillholes').value) || 0,
    rivetCount: numOrNull($('in-rivets').value) || 0,
    weldType: $('in-weldtype').value,
    weldLength: numOrNull($('in-weldlen').value) || 0,
    weldPoints: numOrNull($('in-weldpts').value) || 0,
    assemblyMin: numOrNull($('in-assembly').value) || 0,
  };
}

function suggestSurfaces(s) {
  const list = Array.isArray(s) ? s : (s ? [s] : []);
  const out = [];
  for (const box of SURFACE_LIST.slice(1)) {
    const hit = list.some((x) => {
      const t = String(x || '');
      if (!t) return false;
      return t === box || t.includes(box.slice(0, 2)) || box.includes(t.slice(0, 2));
    });
    if (hit) out.push(box);
  }
  return out;
}

/* ================= 参数作用域：全部默认 + 每零件单独覆盖 ================= */
const PARAM_KEYS = [
  'material', 'manualMaterialPrice', 'qty', 'qtyAuto', 'mode', 'tolerance', 'roughness', 'heat',
  'includeTax', 'surface', 'blankMarginMM', 'thicknessOverride', 'bendsOverride', 'tapCount',
  'holeCountOverride', 'drillHoleCount', 'rivetCount', 'weldType', 'weldLength', 'weldPoints', 'assemblyMin',
];
const eqParam = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** 某零件生效参数：默认值 + 该零件单独设置（无零件 = 全部默认） */
function effectiveParams(part) {
  return { ...(state.globals || {}), ...((part && part.overrides) || {}) };
}

/** 该零件单独设置了几项 */
function overrideCount(part) {
  return part && part.overrides ? Object.keys(part.overrides).length : 0;
}

/** 把（当前选中零件 / 全部默认）的生效参数回填到左侧表单 */
function syncFormFromScope() {
  const p = activePart();
  const g = effectiveParams(p);
  const setVal = (id, v) => { const el = $(id); if (el) el.value = v == null ? '' : String(v); };
  setVal('in-material', g.material || '');
  setVal('in-manual-price', g.manualMaterialPrice);
  setVal('in-qty', g.qty == null ? 1 : g.qty);
  if ($('in-qty-auto')) $('in-qty-auto').checked = !!g.qtyAuto;
  setVal('in-mode', g.mode || 'auto');
  setVal('in-tolerance', g.tolerance || '');
  setVal('in-roughness', g.roughness || '');
  setVal('in-heat', g.heat || '');
  setVal('in-tax', g.includeTax ? '1' : '0');
  const surf = new Set(g.surface || []);
  for (const box of document.querySelectorAll('#in-surface input')) box.checked = surf.has(box.value);
  setVal('in-margin', g.blankMarginMM);
  setVal('in-thickness', g.thicknessOverride);
  setVal('in-bends', g.bendsOverride);
  setVal('in-taps', g.tapCount);
  setVal('in-holecount', g.holeCountOverride);
  setVal('in-drillholes', g.drillHoleCount || 0);
  setVal('in-rivets', g.rivetCount || 0);
  setVal('in-weldtype', g.weldType || '氩弧焊');
  setVal('in-weldlen', g.weldLength || 0);
  setVal('in-weldpts', g.weldPoints || 0);
  setVal('in-assembly', g.assemblyMin || 0);
  updateMaterialHint();
  updateAutoHints();
  renderScope();
}

/** 左侧表单被修改：总览 → 写入全部默认值；选中零件 → 只写入该零件的单独设置 */
function applyFormChange() {
  const cur = readGlobals();
  const p = activePart();
  if (!p) { state.globals = cur; return { scope: 'all', part: null }; }
  const ov = { ...(p.overrides || {}) };
  for (const k of PARAM_KEYS) {
    if (k in cur && eqParam(cur[k], state.globals[k])) delete ov[k];
    else if (k in cur) ov[k] = cur[k];
  }
  p.overrides = ov;
  return { scope: 'part', part: p };
}

/** 左侧参数条：当前编辑作用域一目了然 */
function renderScope() {
  const bar = $('scope-bar');
  if (!bar) return;
  const title = $('scope-title'), sub = $('scope-sub'), reset = $('btn-scope-reset'), hint = $('calc-hint');
  const p = activePart();
  bar.classList.toggle('on-part', !!p);
  if (p) {
    const n = overrideCount(p);
    title.textContent = `当前零件：${p.name}`;
    sub.textContent = n
      ? `已单独设置 ${n} 项 · 修改只影响这个零件`
      : '修改只影响这个零件，其他零件保持不变';
    reset.hidden = !n;
    if (hint) hint.textContent = `只重算「${p.name}」`;
  } else {
    const withOv = state.parts.filter((x) => overrideCount(x)).length;
    title.textContent = '全部零件 · 默认参数';
    sub.textContent = withOv
      ? `修改应用到未单独设参的零件（${withOv} 个零件有单独设置，不受影响）`
      : '修改会应用到全部零件';
    reset.hidden = true;
    if (hint) hint.textContent = '修改参数后自动重算全部零件';
  }
}

/** 每个零件：全局手动覆盖 > 图纸识别建议 > 默认值 */
function buildPartInput(part, g) {
  const f = part.features || {};
  const s = f.suggest || {};

  let material = g.material;
  if (!material) {
    const nm = s.material ? findMaterialByName(String(s.material)) : null;
    material = (nm && MATERIALS[nm]) ? nm : DEFAULT_MATERIAL;
  }
  let tolerance = g.tolerance || ((s.tolerance && TOL_LIST.includes(s.tolerance)) ? s.tolerance : 'IT9');
  let roughness = g.roughness || ((s.roughness && RA_LIST.includes(s.roughness)) ? s.roughness : 'Ra3.2');
  let heat = g.heat;
  if (!heat) {
    const hv = Array.isArray(s.heat) ? s.heat : (s.heat ? [s.heat] : []);
    heat = hv.find((x) => HEAT_LIST.includes(x) && x !== '无') || '无';
  }
  let surface = g.surface;
  if (!surface.length) surface = suggestSurfaces(s.surface);

  let qty = g.qty;
  const sq = Number(s.qty);
  if (g.qtyAuto && Number.isFinite(sq) && sq >= 1) qty = Math.floor(sq);

  return {
    material,
    manualMaterialPrice: g.manualMaterialPrice,
    qty,
    mode: g.mode,
    tolerance,
    roughness,
    heat,
    includeTax: g.includeTax,
    surface,
    blankMarginMM: g.blankMarginMM,
    thicknessOverride: g.thicknessOverride,
    bendsOverride: g.bendsOverride,
    tapCount: g.tapCount,
    holeCountOverride: g.holeCountOverride,
    drillHoleCount: g.drillHoleCount,
    rivetCount: g.rivetCount,
    weldType: g.weldType,
    weldLength: g.weldLength,
    weldPoints: g.weldPoints,
    assemblyMin: g.assemblyMin,
    qtyList: QTY_LIST,
  };
}

/* ================= 计算 ================= */
function recalcPart(part, g) {
  const f = part.features;
  if (!f || (!f.has3d && !f.hasDxf)) { part.result = null; part.quoteError = null; return; }
  try {
    const input = buildPartInput(part, g || effectiveParams(part));
    part.result = quoteWithRoutes({
      features: f, input, rates: state.rates, market: state.market, preferredRoute: part.routeChoice,
    });
    if (part.routeChoice && part.result.routes && !part.result.routes.some((x) => x.key === part.routeChoice)) {
      part.routeChoice = null;
    }
    part.quoteError = null;
  } catch (e) {
    console.error(e);
    part.result = null;
    part.quoteError = String((e && e.message) || e);
  }
}

function recalcAll(render = true) {
  for (const p of state.parts) recalcPart(p);
  if (render) { renderResult(); renderPartList(); updateAutoHints(); renderScope(); }
}

/** 表单输入 → 落进当前作用域（全部 / 该零件）→ 只重算受影响的零件 */
function recalcFromForm(render = true) {
  const { part } = applyFormChange();
  if (part) recalcPart(part); else for (const p of state.parts) recalcPart(p);
  if (render) {
    renderResult();
    if (part) refreshPartCard(part); else renderPartList();
    updateAutoHints(); renderScope();
  }
}

let recalcTimer = 0;
function scheduleRecalc() { clearTimeout(recalcTimer); recalcTimer = setTimeout(() => recalcFromForm(true), 35); }

/* ================= 文件解析 ================= */
function decodeText(buf) {
  const u8 = new Uint8Array(buf);
  let t = new TextDecoder('utf-8').decode(u8);
  if (t.includes('\uFFFD')) {
    try { t = new TextDecoder('gb18030').decode(u8); } catch { /* 浏览器不支持时保留 utf-8 */ }
  }
  return t;
}
function normalizeModel(m) {
  return { meshes: (m && m.meshes) || [], faceCount: (m && m.faceCount) || 0 };
}

/* ---- 大网格后台分析：Web Worker 优先，不可用/超时则回退主线程同步分析 ---- */
const GEO_WORKER_MIN_TRIS = 30000;
const GEO_WORKER_TIMEOUT_MS = 15000;
let geoWorkerInst = null;
let geoMsgSeq = 0;
const geoPending = new Map();

function getGeoWorker() {
  if (geoWorkerInst) return geoWorkerInst.dead ? null : geoWorkerInst;
  if (typeof Worker === 'undefined') return null;
  try {
    const w = new Worker(new URL('./analysis-worker.js', import.meta.url), { type: 'module' });
    w.onmessage = (e) => {
      const d = e.data || {};
      const job = geoPending.get(d.id);
      if (!job) return;
      geoPending.delete(d.id);
      clearTimeout(job.timer);
      if (d.ok) job.resolve(d.parts || []); else job.reject(new Error(d.error || '后台分析失败'));
    };
    w.onerror = () => {
      geoWorkerInst = { dead: true };
      for (const [, job] of geoPending) { clearTimeout(job.timer); job.reject(new Error('后台分析 Worker 不可用')); }
      geoPending.clear();
    };
    geoWorkerInst = w;
    return w;
  } catch {
    geoWorkerInst = { dead: true };
    return null;
  }
}

/** 网格三角面数达到阈值才走 Worker；返回 null 表示直接在主线程分析 */
function analyzeMeshesOffThread(meshes) {
  let tris = 0;
  for (const m of meshes) tris += m.indices ? Math.floor(m.indices.length / 3) : 0;
  if (tris < GEO_WORKER_MIN_TRIS) return null;
  const w = getGeoWorker();
  if (!w) return null;
  const id = ++geoMsgSeq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { geoPending.delete(id); reject(new Error('后台分析超时')); }, GEO_WORKER_TIMEOUT_MS);
    geoPending.set(id, { resolve, reject, timer });
    try {
      w.postMessage({ id, meshes: meshes.map((m) => ({ positions: m.positions, indices: m.indices })) });
    } catch (err) {
      clearTimeout(timer); geoPending.delete(id);
      reject(err);
    }
  });
}

function createPart(key, name) {
  return {
    id: ++state.partUid,
    key,
    name: partDisplayName(name),
    files: [],
    model: null, dxf: null, drawing: null,
    features: null, result: null, quoteError: null,
    routeChoice: null,
    overrides: {},
  };
}
function partById(id) { return state.parts.find((p) => p.id === id) || null; }
function activePart() { return state.activeId == null ? null : partById(state.activeId); }

async function handleFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;
  // 批量上传（>3 个文件）：解析期间节流刷新，结束后统一渲染总览，避免逐文件重建 DOM 造成 O(n²) 卡顿
  const batch = files.length > 3;
  let lastPaint = 0;
  const paintProgress = (force) => {
    const now = performance.now();
    if (!force && now - lastPaint < 120) return;
    lastPaint = now;
    renderPartList(); updateParseStatus();
  };
  for (const file of files) {
    const ext = (file.name.split('.').pop() || '').toLowerCase();
    const kind = kindOfExt(ext);
    if (!kind) {
      if (!state.badFiles.some((b) => b.name === file.name)) {
        state.badFiles.push({ id: ++state.uid, name: file.name, size: file.size, ext, error: `不支持的文件类型（.${ext || '?'}）` });
        renderInvalidFiles();
      }
      continue;
    }
    const key = groupKeyOf(file.name);
    let part = state.parts.find((p) => p.key === key);
    // 同一个零件重复上传同名同大小文件：忽略，避免重复解析/重复计数
    if (part && part.files.some((x) => x.name === file.name && x.size === file.size)) {
      showToast(`已忽略重复文件：${file.name}`);
      continue;
    }
    if (!part) {
      part = createPart(key, file.name);
      state.parts.push(part);
    }
    const item = {
      id: ++state.uid, partId: part.id, name: file.name, size: file.size, kind, ext,
      status: 'parsing', error: null, model: null, dxf: null, drawing: null, info: '', ms: 0,
    };
    state.files.push(item);
    part.files.push(item);

    state.busy++;
    if (batch) paintProgress(); else { renderPartList(); updateParseStatus(); }
    try {
      const buf = await file.arrayBuffer();
      const t0 = performance.now();
      if (kind === 'cad') {
        const m = await parseCAD(new Uint8Array(buf), CAD_EXT[ext]);
        item.model = { meshes: m.meshes || [], faceCount: m.faceCount || 0 };
        item.info = `${(m.meshes || []).length} 网格 · ${m.faceCount || '?'} B-Rep 面`;
      } else if (kind === 'mesh') {
        if (ext === 'stl') item.model = normalizeModel(parseSTL(buf));
        else if (ext === 'obj') item.model = normalizeModel(parseOBJ(decodeText(buf)));
        else item.model = normalizeModel(parse3MF(buf));
        item.info = `${item.model.meshes.length} 网格`;
      } else if (kind === 'dxf') {
        item.dxf = parseDXF(decodeText(buf));
        const texts = (item.dxf.texts || []).map((t) => t.text).join('\n');
        if (texts.trim()) item.drawing = extractDrawingInfo(texts);
        item.info = `圆 ${item.dxf.circles.length} · 折线 ${item.dxf.polylines.length} · 文字 ${item.dxf.texts.length}`;
      } else if (kind === 'pdf') {
        item.pdfBytes = new Uint8Array(buf.slice(0)); // 保留原始字节供图纸预览（原件不被 pdf.js 转移）
        const text = await extractPdfText(buf);
        item.drawing = extractDrawingInfo(text);
        item.info = text.trim()
          ? `文字 ${text.length} 字符 · 识别 ${item.drawing.matches.length} 项`
          : '未提取到文字（可能是扫描件 PDF）';
      }
      item.status = 'ok';
      item.ms = Math.round(performance.now() - t0);
    } catch (e) {
      item.status = 'error';
      item.error = String((e && e.message) || e);
    } finally {
      state.busy--;
    }
    // 文件在解析期间被移除 / 零件被删掉：直接跳过
    if (!state.parts.includes(part) || !part.files.includes(item)) {
      if (batch) paintProgress(); else { renderPartList(); updateParseStatus(); }
      continue;
    }

    await derivePart(part);
    recalcPart(part);
    if (batch) paintProgress(); else { renderPartList(); updateParseStatus(); }
    if (state.activeId == null || state.activeId === part.id) { if (!batch) renderResult(); }
    if (!batch) updateAutoHints();
  }
  if (batch) { renderPartList(); updateParseStatus(); renderResult(); updateAutoHints(); }
  else updateParseStatus();
}

async function derivePart(part) {
  const seq = (part._deriveSeq || 0) + 1;
  part._deriveSeq = seq;
  const models = part.files.filter((f) => f.model && f.model.meshes && f.model.meshes.length).map((f) => f.model);
  part.model = models.length ? {
    meshes: models.flatMap((m) => m.meshes),
    faceCount: models.reduce((s, m) => s + (m.faceCount || 0), 0),
  } : null;

  const dxfFile = [...part.files].reverse().find((f) => f.dxf);
  part.dxf = dxfFile ? dxfFile.dxf : null;

  // 图纸文字：优先取 matches 最多的（PDF / DXF 文字）
  const drawFiles = part.files.filter((f) => f.drawing && f.drawing.matches && f.drawing.matches.length);
  drawFiles.sort((a, b) => (b.drawing.matches.length - a.drawing.matches.length) || (a.kind === 'pdf' ? -1 : 1));
  part.drawing = drawFiles.length ? drawFiles[0].drawing : null;

  const primary = part.files.find((f) => f.model) || dxfFile || drawFiles[0] || part.files[0];
  // 大网格：先让 Worker 在后台算，主线程把界面刷出来；算完再回填特征
  let meshParts = null;
  if (part.model && part.model.meshes.length) {
    try {
      const job = analyzeMeshesOffThread(part.model.meshes);
      if (job) meshParts = await job;
    } catch { meshParts = null; /* Worker 失败/超时 → 回退主线程同步分析 */ }
    if (part._deriveSeq !== seq || !state.parts.includes(part)) return; // 已有更新的推导任务
  }
  part.features = analyzePart({
    model: part.model, dxf: part.dxf, drawing: part.drawing,
    fileName: primary ? primary.name : part.name,
    meshParts,
  });
  part.error = null;
}

/* ================= 左侧：零件清单 / 无效文件 / 解析状态 ================= */
function fileKindTag(f) {
  if (f.kind === 'cad' || f.kind === 'mesh') return ['3D', 'k-3d'];
  if (f.kind === 'dxf') return ['DXF', 'k-dxf'];
  if (f.kind === 'pdf') return ['PDF', 'k-pdf'];
  return ['—', ''];
}
function fileStatusText(f) {
  if (f.status === 'parsing') return '<span class="spin"></span> 解析中…';
  if (f.status === 'error') return esc(clampText(f.error || '解析失败', 60));
  return esc(clampText(f.info || '已解析', 48));
}

function partCardHTML(p, i) {
    const [kt, kc] = ['', ''];
    const rows = p.files.map((f) => {
      const [tag, kls] = fileKindTag(f);
      return `<div class="pf-row ${f.status === 'ok' ? 'ok' : f.status === 'error' ? 'error' : ''}">
        <span class="pf-kind ${kls}">${tag}</span>
        <span class="pf-name">${esc(f.name)}</span>
        <span class="pf-msg">${fileStatusText(f)}</span>
        <button class="icon-btn pf-del" type="button" data-del-file="${f.id}" title="移除该文件" aria-label="移除文件 ${esc(f.name)}">✕</button>
      </div>`;
    }).join('');

    const tags = [];
    if (p.result) {
      const r = p.result;
      tags.push(`<span class="mini-tag tag-ok">¥${num(r.price.unit)} /件</span>`);
      tags.push(`<span class="mini-tag">成本 ¥${num(r.price.costUnit)}</span>`);
      tags.push(`<span class="mini-tag">${r.mode === 'sheet' ? '钣金' : '机加工'} · ${int(r.qty)} 件</span>`);
      tags.push(`<span class="mini-tag">${esc(r.material.name)}</span>`);
      tags.push(`<span class="mini-tag">置信 ${Math.round(r.price.confidence * 100)}%</span>`);
      if ((r.gaps || []).length) tags.push(`<span class="mini-tag tag-warn">待确认 ${r.gaps.length}</span>`);
    } else if (p.quoteError) {
      tags.push(`<span class="mini-tag tag-err">计算失败</span>`);
    } else if (p.files.some((f) => f.status === 'parsing')) {
      tags.push('<span class="mini-tag">解析中…</span>');
    } else if (p.features && (p.features.has3d || p.features.hasDxf)) {
      tags.push('<span class="mini-tag tag-warn">待计算</span>');
    } else {
      tags.push('<span class="mini-tag tag-warn">无可用模型/图纸</span>');
    }
    if (overrideCount(p)) tags.push(`<span class="mini-tag tag-custom">单独设参 ${overrideCount(p)}</span>`);

    return `<div class="part-card ${state.activeId === p.id ? 'active' : ''}" data-part-id="${p.id}" role="button" tabindex="0" aria-label="查看零件 ${esc(p.name)} 的报价">
      <div class="pc-top">
        <span class="pc-idx">${i + 1}</span>
        <span class="pc-name" title="${esc(p.name)}">${esc(p.name)}</span>
        <button class="icon-btn pc-rename" type="button" data-rename-part="${p.id}" title="重命名 / 合并到其他零件" aria-label="重命名零件 ${esc(p.name)}">✎</button>
      </div>
      <div class="pc-files">${rows}</div>
      <div class="pc-meta">${tags.join('')}</div>
    </div>`;
}

function renderPartList() {
  const sec = $('part-section'), box = $('part-list');
  $('part-count').textContent = `${state.parts.length} 个零件`;
  if (!state.parts.length) { sec.hidden = true; box.innerHTML = ''; return; }
  sec.hidden = false;
  box.innerHTML = state.parts.map((p, i) => partCardHTML(p, i)).join('');
}

/** 只替换一张零件卡片（参数修改后局部刷新，不重建整个清单） */
function refreshPartCard(part) {
  const box = $('part-list');
  if (!box) return;
  const i = state.parts.indexOf(part);
  if (i < 0) return;
  const el = box.querySelector(`.part-card[data-part-id="${part.id}"]`);
  if (!el) { renderPartList(); return; }
  const tmp = document.createElement('div');
  tmp.innerHTML = partCardHTML(part, i);
  const fresh = tmp.firstElementChild;
  if (fresh) el.replaceWith(fresh);
}

/** 选中态切换：只改卡片高亮，不重建清单 DOM */
function markPartCardsActive() {
  const box = $('part-list');
  if (!box) return;
  for (const c of box.querySelectorAll('.part-card')) c.classList.toggle('active', Number(c.dataset.partId) === state.activeId);
}

function renderInvalidFiles() {
  const box = $('invalid-files');
  if (!state.badFiles.length) { box.hidden = true; box.innerHTML = ''; return; }
  box.hidden = false;
  box.innerHTML = state.badFiles.map((b) =>
    `<div class="inv-row"><span class="inv-name">${esc(b.name)} — ${esc(b.error)}</span>
      <button class="icon-btn" type="button" data-del-bad="${b.id}" title="移除" aria-label="移除 ${esc(b.name)}">✕</button></div>`
  ).join('');
}

function updateParseStatus() {
  const el = $('parse-status');
  const lines = [];
  if (state.busy > 0) lines.push(`<div class="ps-line ps-busy"><span class="spin"></span> 正在解析 ${state.busy} 个文件…</div>`);
  const errs = state.files.filter((f) => f.status === 'error');
  for (const f of errs) lines.push(`<div class="ps-line ps-err">${esc(f.name)}：${esc(f.error || '解析失败')}</div>`);
  if (state.busy === 0 && state.parts.length) {
    const dead = state.parts.filter((p) => !p.features || (!p.features.has3d && !p.features.hasDxf));
    if (dead.length) lines.push(`<div class="ps-line">${dead.length} 个零件暂无可解析的 3D 模型或 DXF 展开图，无法核价（见右侧零件列表）。</div>`);
  }
  el.innerHTML = lines.join('');

  // 空状态提示中的“解析中”
  if (!state.parts.length) {
    const tips = $('empty-tips');
    if (tips) {
      tips.innerHTML = (state.busy > 0 ? `<li class="ps-busy"><span class="spin"></span> 正在解析 ${state.busy} 个文件…</li>` : '') + EMPTY_TIPS_HTML;
    }
  }
}

/* ================= 右侧：切换条 / 总览 / 明细 ================= */
function routeName(r) {
  if (!r) return '—';
  const x = (r.routes || []).find((y) => y.key === r.chosenRoute);
  return (x && x.name) || r.chosenRoute || '—';
}

function renderResult() {
  const empty = $('empty-state'), body = $('result-body');
  if (!state.parts.length) {
    if (state.activeId != null) state.activeId = null;
    destroyPreview(); state.pvChoice = null;
    empty.hidden = false; body.hidden = true; body.innerHTML = '';
    updateParseStatus();
    renderScope();
    return;
  }
  if (state.activeId != null && !partById(state.activeId)) state.activeId = null;
  empty.hidden = true; body.hidden = false;
  body.innerHTML = renderSwitchBar()
    + `<div class="view-body">${state.activeId == null ? renderOverview() : renderPartDetail(partById(state.activeId))}</div>`;
  if (state.activeId == null) destroyPreview(); else schedulePreviewMount();
  positionThumbs();
  revealActivePill();
  animateHeroPrice();
  updateAutoHints();
  renderScope();
}

function renderSwitchBar() {
  const pills = [`<button type="button" class="view-pill ${state.activeId == null ? 'active' : ''}" data-view="overview" aria-pressed="${state.activeId == null}">全部总览 <span class="vc">${state.parts.length}</span></button>`];
  state.parts.forEach((p, i) => {
    const v = p.result ? `¥${num(p.result.price.unit)}` : '—';
    pills.push(`<button type="button" class="view-pill ${state.activeId === p.id ? 'active' : ''}" data-part-id="${p.id}" title="${esc(p.name)}" aria-pressed="${state.activeId === p.id}">${i + 1}. ${esc(p.name)} <span class="vc">${v}</span>${overrideCount(p) ? '<span class="vdot" title="该零件有单独设置的参数"></span>' : ''}</button>`);
  });
  return `<div class="switch-bar" role="group" aria-label="零件切换"><span class="seg-thumb" aria-hidden="true"></span>${pills.join('')}</div>`;
}

/** 分段控件滑块：跟着激活项滑动（tabs 与零件切换条） */
function positionThumbs() {
  const body = $('result-body');
  if (!body) return;
  for (const sel of ['.switch-bar', '.tabs']) {
    const host = body.querySelector(sel);
    if (!host) continue;
    const thumb = host.querySelector(':scope > .seg-thumb');
    const act = host.querySelector(sel === '.tabs' ? '.tab.active' : '.view-pill.active');
    if (!thumb) continue;
    if (!act || !act.offsetWidth) { thumb.style.opacity = '0'; continue; }
    thumb.style.opacity = '1';
    thumb.style.width = act.offsetWidth + 'px';
    thumb.style.transform = `translateX(${act.offsetLeft}px)`;
  }
}

function revealActivePill() {
  const bar = $('result-body') && $('result-body').querySelector('.switch-bar');
  const act = bar && bar.querySelector('.view-pill.active');
  if (!act || !bar.scrollWidth || bar.scrollWidth <= bar.clientWidth + 2) return;
  const l = act.offsetLeft - 16, r = act.offsetLeft + act.offsetWidth + 16;
  if (l < bar.scrollLeft) bar.scrollTo({ left: Math.max(0, l), behavior: 'smooth' });
  else if (r > bar.scrollLeft + bar.clientWidth) bar.scrollTo({ left: r - bar.clientWidth, behavior: 'smooth' });
}

/** 单件价数字滚动：同一零件切换参数/路线时从旧值过渡到新值 */
function animateHeroPrice() {
  const el = document.querySelector('#result-body .hero-price');
  const p = activePart();
  if (!el || !p) { state.lastHero = null; return; }
  const pv = el.querySelector('.pv');
  const target = Number(el.dataset.price);
  if (!pv || !Number.isFinite(target)) { state.lastHero = null; return; }
  const key = 'p' + p.id;
  const prev = state.lastHero && state.lastHero.key === key ? state.lastHero.val : null;
  state.lastHero = { key, val: target };
  const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (prev == null || prev === target || reduce) { pv.textContent = num(target); return; }
  const from = prev, t0 = performance.now(), dur = 420;
  const ease = (t) => 1 - Math.pow(1 - t, 3);
  pv.textContent = num(from);
  const step = (now) => {
    if (!el.isConnected) return;
    const t = Math.min(1, (now - t0) / dur);
    pv.textContent = num(from + (target - from) * ease(t));
    if (t < 1) requestAnimationFrame(step); else pv.textContent = num(target);
  };
  requestAnimationFrame(step);
}

/** 就地切换明细 tab（不重排整页，保留滚动位置，滑块与面板动效） */
function switchTab(k) {
  state.tab = k;
  const body = $('result-body');
  if (!body) return;
  // 懒渲染：除当前 tab 外的面板先留空壳，第一次切过去时才生成内容
  const target = body.querySelector(`.tab-panel[data-panel="${k}"]`);
  const part = activePart();
  if (target && !target.childElementCount && part && part.result) {
    const tmp = document.createElement('div');
    tmp.innerHTML = renderPanels(part.result, part.features, part);
    const fresh = tmp.querySelector(`.tab-panel[data-panel="${k}"]`);
    if (fresh) target.innerHTML = fresh.innerHTML;
  }
  for (const b of body.querySelectorAll('.tabs .tab[data-tab]')) {
    const on = b.dataset.tab === k;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
  }
  for (const p of body.querySelectorAll('.tab-panel[data-panel]')) {
    const on = p.dataset.panel === k;
    p.hidden = !on;
    p.classList.toggle('panel-in', false);
    if (on) { void p.offsetWidth; p.classList.add('panel-in'); }
  }
  positionThumbs();
}

function partBlockedReason(p) {
  if (p.files.some((f) => f.status === 'parsing')) return '解析中';
  if (p.quoteError) return `计算失败：${p.quoteError}`;
  const errs = p.files.filter((f) => f.status === 'error');
  if (errs.length && (!p.features || (!p.features.has3d && !p.features.hasDxf))) return `文件解析失败：${errs.map((e) => e.name).join('、')}`;
  if (!p.features || (!p.features.has3d && !p.features.hasDxf)) return '缺少可解析的 3D 模型或 DXF 展开图';
  return '';
}

function renderOverview() {
  const priced = state.parts.filter((p) => p.result);
  const anyTax = priced.length ? priced[0].result.price.includeTax : true;
  const totalAll = priced.reduce((s, p) => s + p.result.price.total, 0);
  const totalExcl = priced.reduce((s, p) => s + p.result.price.totalExclTax, 0);
  const costAll = priced.reduce((s, p) => s + p.result.price.costTotal, 0);
  const totalQty = priced.reduce((s, p) => s + p.result.qty, 0);
  const minConf = priced.length ? Math.min(...priced.map((p) => p.result.price.confidence)) : 0;
  const gapTotal = priced.reduce((s, p) => s + (p.result.gaps || []).length, 0);

  const rows = state.parts.map((p, i) => {
    const r = p.result, f = p.features;
    const filesLine = `<div class="ov-files">${p.files.map((x) => esc(x.name)).join('、')}</div>`;
    if (r) {
      const gapN = (r.gaps || []).length;
      return `<tr data-part-id="${p.id}" tabindex="0" aria-label="查看零件 ${esc(p.name)} 的明细">
        <td class="num">${i + 1}</td>
        <td><div class="ov-name">${esc(p.name)}</div>${filesLine}</td>
        <td class="nowrap">${r.mode === 'sheet' ? '钣金' : '机加工'}</td>
        <td class="nowrap">${esc(r.material.name)}</td>
        <td class="num">${int(r.qty)}</td>
        <td class="num">¥${num(r.price.costUnit)}<div class="ov-files">材 ${num(r.price.materialCost)} · 工 ${num(r.price.opCost)}${r.price.surfaceCost > 0 ? ` · 外 ${num(r.price.surfaceCost)}` : ''}</div></td>
        <td class="num"><b>¥${num(r.price.unit)}</b><div class="ov-files">整单 ¥${num(r.price.total)}</div>${r.price.includeTax ? `<div class="ov-files">未税 ¥${num(r.price.unitExclTax)}/件</div>` : ''}</td>
        <td class="num">${Math.round(r.price.confidence * 100)}%${gapN ? `<div class="ov-files">待确认 ${gapN} 项</div>` : ''}${r.price.needsReview ? '<div class="ov-files">区间宽 · 复核</div>' : ''}</td>
        <td><button type="button" class="link-btn" data-part-id="${p.id}">查看明细 →</button></td>
      </tr>`;
    }
    const why = partBlockedReason(p);
    const st = why === '解析中' ? 'st-mute' : 'st-warn';
    const geo = f && (f.has3d || f.hasDxf) ? (f.has3d ? '含 3D 模型' : '仅 2D 图纸') : '—';
    return `<tr data-part-id="${p.id}" tabindex="0" aria-label="查看零件 ${esc(p.name)} 的详情">
      <td class="num">${i + 1}</td>
      <td><div class="ov-name">${esc(p.name)}</div>${filesLine}</td>
      <td class="nowrap">${geo === '—' ? '—' : geo}</td>
      <td class="nowrap">—</td><td class="num">—</td><td class="num">—</td><td class="num">—</td><td class="num">—</td>
      <td class="num"><span class="st ${st}">${esc(why || '无法核价')}</span></td>
      <td><button type="button" class="link-btn" data-part-id="${p.id}">查看 →</button></td>
    </tr>`;
  }).join('');

  return `<div class="ov-head">
      <h3>全部零件核价总览 <small>共 ${state.parts.length} 个零件 · ${priced.length} 个已核价${state.busy ? ` · 解析中 ${state.busy} 个文件` : ''}</small></h3>
    </div>
    <div class="tbl-wrap"><table class="tbl ov-tbl">
      <thead><tr>
        <th class="num" style="width:34px">#</th>
        <th>零件 / 文件</th><th style="width:56px">类型</th><th style="width:78px">材料</th>
        <th class="num" style="width:48px">数量</th>
        <th class="num" style="width:140px">单件成本</th>
        <th class="num" style="width:140px">客户价 · 整单（${anyTax ? '含税' : '未税'}）</th>
        <th class="num" style="width:92px">置信度</th><th style="width:96px"></th>
      </tr></thead>
      <tbody>${rows}</tbody>
      ${priced.length ? `<tfoot><tr>
        <td colspan="4" class="num">合计（${priced.length} 个可核价零件）</td>
        <td class="num">${int(totalQty)}</td>
        <td class="num">—</td>
        <td class="num"><b>¥${num(totalAll)}</b><div class="ov-files">成本合计 ¥${num(costAll)}${totalExcl !== totalAll ? ` · 未税 ¥${num(totalExcl)}` : ''}</div></td>
        <td class="num">最低 ${Math.round(minConf * 100)}%${gapTotal ? ` · 待确认 ${gapTotal}` : ''}</td>
        <td></td>
      </tr></tfoot>` : ''}
    </table></div>
    <div class="ov-actions">
      <button type="button" class="btn primary small" id="btn-export-summary" ${priced.length ? '' : 'disabled'}>导出汇总 CSV</button>
      <button type="button" class="btn ghost small" id="btn-print-all" ${priced.length ? '' : 'disabled'}>打印批量汇总单</button>
      <span class="tiny">点击任意行或切换条进入该零件的成本明细、工序列表、工艺路线对比与批量价格；项目 1~N 与左侧「零件清单」一一对应。</span>
    </div>`;
}

function detailSub(part) {
  const f = part.features, r = part.result;
  const bits = [`${part.files.length} 个文件`];
  if (f && (f.has3d || f.hasDxf)) bits.push(f.has3d ? '含 3D 模型' : '仅 2D 图纸');
  if (r) bits.push(`${r.mode === 'sheet' ? '钣金' : '机加工'} · ${routeName(r)} · ${int(r.qty)} 件`);
  else if (part.files.some((x) => x.status === 'parsing')) bits.push('解析中…');
  else bits.push('暂无法核价');
  bits.push(overrideCount(part) ? `单独设参 ${overrideCount(part)} 项` : '参数跟随默认');
  return bits.join(' · ');
}

function fileTagHTML(f) {
  const dot = f.status === 'ok' ? 'ok' : f.status === 'error' ? 'error' : 'parsing';
  const tail = f.status === 'ok' ? (f.info ? ' · ' + f.info : '') : f.status === 'error' ? ' · ' + (f.error || '解析失败') : ' · 解析中…';
  return `<span class="filetag" title="${esc(f.name)}${tail ? ' ' + esc(tail) : ''}"><i class="ft-dot ${dot}"></i><span>${esc(f.name)}${esc(tail)}</span></span>`;
}

/* ================= 零件详情：3D 模型 / PDF 图纸预览 ================= */
const preview = { key: '', grid: null, cleanups: [] };

function previewSources(part) {
  const models = [];
  const pdfs = [];
  let parsing = false;
  for (const f of part.files) {
    if (f.status === 'parsing') parsing = true;
    if (f.status !== 'ok') continue;
    if (f.kind === 'pdf' && f.pdfBytes && f.pdfBytes.length) pdfs.push(f);
    else if (f.model && f.model.meshes && f.model.meshes.length) models.push(f);
  }
  return { models, pdfs, parsing };
}

function pvPickId(kind, part) {
  const c = state.pvChoice;
  if (!c || c.partId !== part.id) return null;
  return kind === 'model' ? c.modelId || null : c.pdfId || null;
}

function pvResolve(list, wanted) {
  if (wanted) { const hit = list.find((f) => f.id === wanted); if (hit) return hit; }
  return list[0] || null;
}

function pvKey(part) {
  return part.id + '|' + part.files.map((f) => f.id + ':' + f.status + ':' + (f.pdfBytes ? 1 : 0)).join(',')
    + '|' + (pvPickId('model', part) || '') + '|' + (pvPickId('pdf', part) || '');
}

function fmtCount(n) {
  return Number(n || 0).toLocaleString('en-US');
}

function pvSelectHTML(kind, list, chosen) {
  if (list.length < 2) return '';
  return `<select class="pv-select" data-pv-pick="${kind}" aria-label="${kind === 'model' ? '选择 3D 模型文件' : '选择 PDF 图纸文件'}">
    ${list.map((f) => `<option value="${f.id}" ${f.id === chosen.id ? 'selected' : ''}>${esc(f.name)}</option>`).join('')}
  </select>`;
}

function buildPreview(part) {
  const { models, pdfs, parsing } = previewSources(part);
  const grid = document.createElement('div');
  grid.className = 'preview-grid';
  grid.dataset.previewPart = String(part.id);

  if (!models.length && !pdfs.length) {
    grid.classList.add('single');
    grid.innerHTML = parsing
      ? '<div class="pv-card pv-note"><div class="pv-loading"><span class="spin" aria-hidden="true"></span>正在解析模型与图纸，预览稍后自动出现…</div></div>'
      : '<div class="pv-card pv-note"><div class="pv-kicker">3D / 图纸预览</div><div class="pv-note-text">该零件没有可预览的 3D 模型或 PDF 图纸（STEP / STP / IGES / BREP / STL / OBJ / 3MF，或 PDF 图纸）。</div></div>';
    return grid;
  }

  grid.classList.add(models.length && pdfs.length ? 'two' : 'single');
  const model = pvResolve(models, pvPickId('model', part));
  const pdf = pvResolve(pdfs, pvPickId('pdf', part));
  let html = '';
  if (model) {
    html += `<article class="pv-card pv-card-3d">
      <header class="pv-head">
        <div class="pv-titles">
          <div class="pv-kicker">3D 模型</div>
          <div class="pv-file" title="${esc(model.name)}">${esc(model.name)}</div>
        </div>
        <div class="pv-tools">
          ${pvSelectHTML('model', models, model)}
          <button type="button" class="pv-btn" data-pv-act="wire" aria-pressed="false">线框</button>
          <button type="button" class="pv-btn" data-pv-act="rotate" aria-pressed="false">自动旋转</button>
          <button type="button" class="pv-btn" data-pv-act="reset">复位</button>
        </div>
      </header>
      <div class="pv-stage pv-stage-3d" data-pv-stage="3d"></div>
      <footer class="pv-foot">
        <span class="pv-hint">拖动旋转 · 滚轮缩放 · 右键拖动平移 · 双击复位</span>
        <span class="pv-meta" data-pv-meta="3d"></span>
      </footer>
    </article>`;
  }
  if (pdf) {
    html += `<article class="pv-card pv-card-pdf">
      <header class="pv-head">
        <div class="pv-titles">
          <div class="pv-kicker">PDF 图纸</div>
          <div class="pv-file" title="${esc(pdf.name)}">${esc(pdf.name)}</div>
        </div>
        <div class="pv-tools">
          ${pvSelectHTML('pdf', pdfs, pdf)}
          <button type="button" class="pv-btn" data-pv-act="expand">放大查看</button>
        </div>
      </header>
      <div class="pv-stage pv-stage-pdf" data-pv-stage="pdf"></div>
      <footer class="pv-foot">
        <span class="pv-pager">
          <button type="button" class="pv-pg" data-pv-pdf="prev" aria-label="上一页" disabled>‹</button>
          <span class="pv-pageno" data-pv-pdf-label>加载中…</span>
          <button type="button" class="pv-pg" data-pv-pdf="next" aria-label="下一页" disabled>›</button>
        </span>
        <span class="pv-hint">点击「放大查看」可全屏翻阅图纸</span>
      </footer>
    </article>`;
  }
  grid.innerHTML = html;
  return grid;
}

function wirePreview(grid, part) {
  const cleanups = [];
  const pick = (kind, id) => {
    state.pvChoice = { ...(state.pvChoice && state.pvChoice.partId === part.id ? state.pvChoice : { partId: part.id }), [kind + 'Id']: id };
    destroyPreview();
    renderResult();
  };
  const modelSel = grid.querySelector('[data-pv-pick="model"]');
  const pdfSel = grid.querySelector('[data-pv-pick="pdf"]');
  if (modelSel) modelSel.addEventListener('change', () => pick('model', Number(modelSel.value)));
  if (pdfSel) pdfSel.addEventListener('change', () => pick('pdf', Number(pdfSel.value)));

  const stage3d = grid.querySelector('[data-pv-stage="3d"]');
  if (stage3d) {
    const file = pvResolve(previewSources(part).models, pvPickId('model', part));
    if (file) {
      const viewer = createViewer3D(stage3d, file.model, { label: file.name });
      const meta = grid.querySelector('[data-pv-meta="3d"]');
      if (viewer.engine === 'none') {
        if (meta) meta.textContent = '该模型没有可显示的三角网格';
      } else {
        const st = viewer.stats || {};
        if (meta) meta.textContent = `${fmtCount(st.tris)} 三角面 · ${st.meshes || 1} 个网格${viewer.engine === 'canvas2d' ? ' · 兼容渲染' : ''}`;
        const btnWire = grid.querySelector('[data-pv-act="wire"]');
        const btnRot = grid.querySelector('[data-pv-act="rotate"]');
        const btnReset = grid.querySelector('[data-pv-act="reset"]');
        if (btnWire) btnWire.addEventListener('click', () => {
          const on = btnWire.getAttribute('aria-pressed') !== 'true';
          btnWire.setAttribute('aria-pressed', String(on));
          viewer.setWireframe(on);
        });
        if (btnRot) btnRot.addEventListener('click', () => {
          const on = btnRot.getAttribute('aria-pressed') !== 'true';
          btnRot.setAttribute('aria-pressed', String(on));
          viewer.setAutoRotate(on);
        });
        if (btnReset) btnReset.addEventListener('click', () => viewer.reset());
      }
      cleanups.push(() => viewer.destroy());
    }
  }

  const stagePdf = grid.querySelector('[data-pv-stage="pdf"]');
  if (stagePdf) {
    const file = pvResolve(previewSources(part).pdfs, pvPickId('pdf', part));
    if (file) {
      const label = grid.querySelector('[data-pv-pdf-label]');
      const prev = grid.querySelector('[data-pv-pdf="prev"]');
      const next = grid.querySelector('[data-pv-pdf="next"]');
      const view = createPdfView(stagePdf, file.pdfBytes, {
        cacheKey: 'f' + file.id,
        fileName: file.name,
        onInfo: (info) => {
          if (label) label.textContent = info.pages ? `${info.page} / ${info.pages}` : '加载中…';
          if (prev) prev.disabled = !info.ready || info.page <= 1;
          if (next) next.disabled = !info.ready || info.page >= info.pages;
        },
      });
      if (prev) prev.addEventListener('click', () => view.prev());
      if (next) next.addEventListener('click', () => view.next());
      const expand = grid.querySelector('[data-pv-act="expand"]');
      if (expand) expand.addEventListener('click', () => view.openLightbox());
      cleanups.push(() => view.destroy());
    }
  }
  return cleanups;
}

function destroyPreview() {
  for (const fn of preview.cleanups) { try { fn(); } catch { /* ignore */ } }
  preview.cleanups = [];
  if (preview.grid && preview.grid.parentNode) preview.grid.parentNode.removeChild(preview.grid);
  preview.grid = null;
  preview.key = '';
}

function mountPreview(slot) {
  if (!slot) { destroyPreview(); return; }
  const part = state.activeId == null ? null : partById(state.activeId);
  if (!part) { destroyPreview(); return; }
  const key = pvKey(part);
  if (preview.key === key && preview.grid) {
    if (preview.grid.parentNode !== slot) slot.appendChild(preview.grid);
    return;
  }
  destroyPreview();
  const grid = buildPreview(part);
  slot.appendChild(grid);
  preview.key = key;
  preview.grid = grid;
  preview.cleanups = wirePreview(grid, part);
}

let pvRaf = 0, pvTimer = 0;
/** 延迟一帧再挂 3D/PDF 预览：先让价格与明细完成首帧绘制，避免大模型/PDF 初始化抢主线程 */
function schedulePreviewMount() {
  if (pvRaf) cancelAnimationFrame(pvRaf);
  clearTimeout(pvTimer);
  pvRaf = requestAnimationFrame(() => {
    pvRaf = 0;
    pvTimer = setTimeout(() => {
      const slot = document.querySelector('#result-body #preview-slot');
      if (slot) mountPreview(slot); else destroyPreview();
    }, 0);
  });
}

function renderPartDetail(part) {
  const idx = state.parts.indexOf(part);
  const head = `<div class="detail-head">
    <div class="dh-main">
      <div class="dh-title">${idx + 1}. ${esc(part.name)}</div>
      <div class="dh-sub">${esc(detailSub(part))}</div>
      <div class="dh-files">${part.files.map(fileTagHTML).join('')}</div>
    </div>
    <div class="dh-nav">
      ${idx > 0 ? `<button type="button" class="btn ghost small" data-part-prev="${part.id}">← 上一个零件</button>` : ''}
      ${idx < state.parts.length - 1 ? `<button type="button" class="btn ghost small" data-part-next="${part.id}">下一个零件 →</button>` : ''}
      <button type="button" class="btn ghost small" data-view="overview">全部总览</button>
      ${part.result ? `
        <button type="button" class="btn ghost small" data-print-part="${part.id}">打印本零件</button>
        <button type="button" class="btn ghost small" data-export-part="${part.id}">导出明细 CSV</button>` : ''}
      <button type="button" class="btn ghost small" data-rename-part="${part.id}">重命名 / 合并</button>
    </div>
  </div>`;

  const slot = '<div id="preview-slot" class="preview-slot"></div>';
  const r = part.result, f = part.features;
  if (!r) return head + slot + renderPartEmpty(part);
  return head + slot + renderSummary(r, f, part) + renderTabsHtml(r) + renderPanels(r, f, part);
}

function renderPartEmpty(part) {
  const f = part.features;
  const noGeom = !f || (!f.has3d && !f.hasDxf);
  const lines = part.files.map((x) => `<div class="pm-err">${esc(x.name)}：${x.status === 'error' ? esc(x.error || '解析失败') : x.status === 'parsing' ? '仍在解析，请稍候…' : esc(x.info || '已解析，但不含可用于核价的几何/图纸')}</div>`).join('');
  let msg;
  if (part.quoteError) msg = '该零件计算时出现异常，请检查左侧参数，或移除异常文件后重试。';
  else if (noGeom) msg = '这个零件目前没有可用于核价的几何或图纸：至少需要一个能解析的 3D 模型（STEP / STP / IGES / BREP / STL / OBJ / 3MF）或一份 DXF 展开图。单独的 PDF 图纸只能提取文字要求，不能生成零件几何。';
  else msg = '暂无法生成报价。';
  return `<div class="part-empty">
    <div class="pe-title">该零件暂无法核价</div>
    <div>${esc(msg)}</div>
    ${lines}
  </div>`;
}

/* ================= 报价摘要（单零件） ================= */
function renderSummary(r, f, part) {
  const p = r.price, mat = r.material, m = r.materialDetail || {};
  const route = (r.routes || []).find((x) => x.key === r.chosenRoute) || {};
  const massKg = r.mode === 'sheet' ? (m.mass || 0) : (f.volume * mat.density) / 1e6;
  const dims = f.bbox
    ? f.bbox.size.map((v) => Math.round(v * 10) / 10).join(' × ')
    : (f.dxf && f.dxf.bbox
      ? `${Math.round(f.dxf.bbox.w * 10) / 10} × ${Math.round(f.dxf.bbox.h * 10) / 10} × ${f.sheet.thickness || r.params.thickness || '?'} mm（展开）`
      : '—');
  const confPct = Math.round(p.confidence * 100);
  const gapsN = (r.gaps || []).length;
  const matches = (f.drawing && f.drawing.matches) || [];
  const badges = [];
  badges.push(r.mode === 'sheet'
    ? `<span class="badge b-sheet">钣金件</span>`
    : `<span class="badge b-cnc">机加工件</span>`);
  if (f.sheet && f.sheet.isSheet && r.mode === 'cnc') badges.push(`<span class="badge b-warn">几何像薄板，但按机加工算</span>`);
  badges.push(`<span class="badge">${esc(route.name || r.chosenRoute || '—')}</span>`);
  if (r.chosenRoute !== r.autoRoute) badges.push(`<span class="badge b-warn">手动指定路线（自动选优：${esc((r.routes || []).find((x) => x.key === r.autoRoute)?.name || r.autoRoute)}）</span>`);
  if (p.minApplied) badges.push(`<span class="badge b-warn">最低起订 ${int(state.rates.overhead.minOrder)} 元已生效</span>`);
  if (p.needsReview) badges.push(`<span class="badge b-warn">成本区间宽 ${Math.round(p.widthPct)}% · 建议人工复核</span>`);
  if (r.mode === 'cnc' && r.params && r.params.nearNet) badges.push(`<span class="badge">近净料毛坯（体积×${r.params.nearNetFactor || 1.3}）</span>`);
  badges.push(`<span class="badge">客户系数 ×${num(p.customerFactor)}</span>`);
  const ovN = overrideCount(part);
  badges.push(ovN
    ? `<span class="badge b-custom">单独设参 ${ovN} 项</span>`
    : `<span class="badge b-soft">参数跟随默认</span>`);

  const surfAmt = Number(p.surfaceCost || 0);
  const featBits = [];
  if (f.holesSummary) featBits.push(esc(f.holesSummary));
  if (f.tapCount) featBits.push(`螺纹 ${f.tapCount} 孔`);
  if (f.mode === 'sheet') {
    featBits.push(`折弯 ${f.sheet.bendCount} 刀`);
    if (f.sheet.cutLength) featBits.push(`切割 ${int(f.sheet.cutLength)} mm`);
    if (f.sheet.pierceCount) featBits.push(`穿孔 ${f.sheet.pierceCount}`);
  }
  if (!featBits.length) featBits.push('未识别到孔/螺纹特征');

  return `
  <div class="hero">
    <div class="hero-main">
      <div class="hero-label">客户价 · 单件（${p.includeTax ? '含税' : '未税'}）</div>
      <div class="hero-price" data-price="${Number(p.unit)}"><span class="cur">¥</span><span class="pv">${num(p.unit)}</span></div>
      <div class="hero-sub">单件成本 <b>¥${num(p.costUnit)}</b>（材 ${num(p.materialCost)} + 工 ${num(p.opCost)} + 外协 ${num(p.surfaceCost)} + 管理 ${num(p.management)}）· 整单 ${r.qty} 件含税合计 <b>¥${num(p.totalInclTax)}</b> · 未税 ¥${num(p.totalExclTax)}</div>
      <div class="hero-range">成本参考区间 ¥${num(p.low)} – ¥${num(p.high)}<small>（基准残差 ±12% + 资料不确定度 ±${Math.round((p.uncertainty || 0) * 100)}% · 宽度 ${Math.round(p.widthPct)}%${p.needsReview ? '，建议人工复核' : ''}）</small></div>
      <div class="badges">${badges.join('')}</div>
    </div>
    <div class="conf">
      <div class="conf-head">置信度 <b>${confPct}%</b></div>
      <div class="conf-bar"><i style="width:${confPct}%"></i></div>
      <div class="conf-note">${gapsN ? `待确认 <button type="button" class="link-btn" data-tab="assume">${gapsN} 项</button>` : '无待确认项'}</div>
    </div>
  </div>

  <div class="facts">
    <div><label>材料</label><b>${esc(mat.name)}</b><small>${num(mat.price)} 元/kg · ${esc(mat.priceSource)}</small></div>
    <div><label>成品尺寸 / 净重</label><b>${dims} mm</b><small>约 ${num(massKg)} kg</small></div>
    <div><label>数量</label><b>${int(r.qty)} 件</b><small>${r.mode === 'sheet'
      ? `展开 ${int(f.sheet.flatArea)} mm² · 板厚 ${f.sheet.thickness || r.params.thickness || '?'} mm`
      : `体积 ${num(f.volume / 1000, 1)} cm³ · 表面积 ${int(f.area)} mm²`}</small></div>
    <div><label>精度要求</label><b>${esc(r.input.tolerance)} / ${esc(r.input.roughness)}</b><small>热处理：${esc(r.input.heat)}</small></div>
    <div><label>表面处理 / 外协</label><b>${r.input.surface.length ? esc(r.input.surface.join('、')) : '无'}</b><small>${surfAmt > 0 ? '¥' + num(surfAmt) + ' /件（含最低收费摊销）' : '未计费'}</small></div>
    <div><label>识别特征</label><b>${featBits.join(' · ')}</b><small>${r.mode === 'sheet'
      ? (f.has3d ? (f.hasDxf ? '来自 3D + DXF' : '来自 3D 模型') : '来自 DXF 展开图')
      : `三角面 ${int(f.triCount)}${f.faceCount ? ' · B-Rep 面 ' + f.faceCount : ''}`}</small></div>
  </div>

  ${matches.length ? `<div class="chips-line"><span class="chips-label">图纸识别：</span>${matches.map((x) =>
    `<span class="mini-chip" title="${esc(x.snippet || '')}">${esc(FIELD_LABELS[x.field] || x.field)}：${esc(Array.isArray(x.value) ? x.value.join(' ') : x.value)}</span>`).join('')}</div>` : ''}

  ${(f.notes || []).length ? `<div class="notes">${f.notes.map((n) => `<div>ⓘ ${esc(n)}</div>`).join('')}</div>` : ''}`;
}

function renderTabsHtml(r) {
  return `<div class="tabs-bar">
    <div class="tabs" role="tablist" aria-label="报价明细"><span class="seg-thumb" aria-hidden="true"></span>${TABS.map(([k, label]) =>
      `<button type="button" role="tab" aria-selected="${state.tab === k}" class="tab ${state.tab === k ? 'active' : ''}" data-tab="${k}">${label}${k === 'assume' && (r.gaps || []).length ? ` <span class="cnt">${r.gaps.length}</span>` : ''}</button>`
    ).join('')}</div>
    <button type="button" class="btn ghost small" id="btn-export-csv">导出 CSV</button>
  </div>`;
}

/* ================= 明细面板（复用旧单零件版渲染，全部按传入的 part 渲染） ================= */
function renderPanels(r, f, part) {
  const show = (k) => (state.tab === k ? '' : 'hidden');
  const p = r.price;
  const routeChoice = part ? part.routeChoice : null;

  function panelBreakdown() {
    const rows = r.breakdown.map((b) => `<tr>
      <td><span class="gtag g-${/材料/.test(b.group) ? 'mat' : /加工/.test(b.group) ? 'op' : /表面|热处/.test(b.group) ? 'sur' : /管理|利润|包装/.test(b.group) ? 'oh' : 'tax'}">${esc(b.group)}</span></td>
      <td>${esc(b.name)}</td>
      <td class="detail">${esc(b.detail || '')}</td>
      <td class="num">${b.amount == null ? '—' : num(b.amount)}</td></tr>`).join('');
    return `<div class="tab-panel" data-panel="breakdown" ${show('breakdown')}>
      <div class="tbl-wrap"><table class="tbl">
        <thead><tr><th style="width:88px">类别</th><th style="width:190px">项目</th><th>计算说明</th><th class="num" style="width:110px">金额(元/件)</th></tr></thead>
        <tbody>${rows}</tbody>
        <tfoot>
          <tr><td colspan="3" class="num">单件成本（材料 + 加工 + 外协 + 管理）</td><td class="num">${num(p.costUnit)}</td></tr>
          <tr><td colspan="3" class="num">单件未税</td><td class="num">${num(p.unitExclTax)}</td></tr>
          <tr><td colspan="3" class="num">单件含税（${Math.round((p.taxRate || 0.13) * 100)}%）</td><td class="num"><b>${num(p.unitInclTax)}</b></td></tr>
          <tr><td colspan="3" class="num">整单 ${r.qty} 件 · 未税 / 含税</td><td class="num">${num(p.totalExclTax)} / <b>${num(p.totalInclTax)}</b></td></tr>
        </tfoot>
      </table></div>
      <div class="notes">
        ${p.minApplied ? '已触达最低起订金额，单件价按整单金额 ÷ 数量折算。 ' : ''}${p.needsReview ? `成本区间 ¥${num(p.low)} – ¥${num(p.high)} 宽度 ${Math.round(p.widthPct)}% > ${p.reviewWidthPct}%，建议人工复核。 ` : ''}管理费按加工费的 ${Math.round((state.rates.overhead.management || 0) * 100)}% 计；利润不计入成本，客户价 = 单件成本 × ${num(p.customerFactor)}。
      </div>
    </div>`;
  }

  function panelOps() {
    const rows = (r.ops || []).map((o) => `<tr>
      <td class="num">${o.seq}</td>
      <td>${esc(o.name)}${o.amortized ? ' <span class="badge b-small">摊</span>' : ''}${o.basis === 'formula' ? ' <span class="badge b-small">按量</span>' : ''}${o.external ? ' <span class="badge b-small">外协</span>' : ''}</td>
      <td>${esc(o.machine || '—')}</td>
      <td class="num">${o.cut ? num(o.cut, 2) : '—'}</td>
      <td class="num">${o.aux ? num(o.aux, 2) : '—'}</td>
      <td class="num">${o.min ? num(o.min, 2) : '—'}</td>
      <td class="num">${o.rate ? num(o.rate, 1) : (o.basis === 'formula' ? '按量' : '—')}</td>
      <td class="num"><b>${num(o.cost)}</b></td>
      <td class="detail">${esc(o.note || '')}</td></tr>`).join('');
    const matAmt = r.breakdown.find((b) => /材料/.test(b.group));
    return `<div class="tab-panel" data-panel="ops" ${show('ops')}>
      <div class="tbl-wrap"><table class="tbl">
        <thead><tr><th style="width:42px">序</th><th style="width:168px">工序</th><th style="width:112px">设备</th><th class="num" style="width:58px">切削</th><th class="num" style="width:58px">辅助</th><th class="num" style="width:58px">合计</th><th class="num" style="width:62px">费率</th><th class="num" style="width:80px">金额</th><th>说明</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="9">无工序</td></tr>'}</tbody>
        <tfoot><tr><td colspan="7" class="num">加工费合计（工时×费率×校准 + 按量计价）</td><td class="num"><b>${num(r.price.opCost)}</b></td><td>材料 ${num(matAmt ? matAmt.amount : 0)} · 外协 ${num(r.price.surfaceCost)}</td></tr></tfoot>
      </table></div>
      <div class="notes">时间单位 min（单件分摊后）。标「摊」为一次性费用（编程 / 装夹 / 调模 / 模具）按 ${r.qty} 件摊销；标「按量」为按面积 / 长度 / 冲次计价的工序（激光、折弯、冲压等），金额按公式计，不乘工时费率；「外协」按整批金额 ÷ 数量。切削 / 辅助时间均为 0 的外协行不计工时。</div>
    </div>`;
  }

  function panelRoutes() {
    const rows = (r.routes || []).map((x) => `<tr class="${x.key === r.chosenRoute ? 'chosen' : ''}${x.applicable === false ? ' muted' : ''}">
      <td><b>${esc(x.name)}</b>
        ${x.key === r.chosenRoute ? ' <span class="badge b-ok">当前采用</span>' : ''}
        ${x.key === r.autoRoute ? ' <span class="badge">自动选优</span>' : ''}
        ${x.lowest && x.key !== r.autoRoute ? ' <span class="badge">最低价</span>' : ''}
        ${x.applicable === false ? ' <span class="badge b-warn">不适用</span>' : ''}</td>
      <td class="num">${x.applicable === false ? '—' : `<b>${num(x.costUnit)}</b>`}</td>
      <td class="num">${x.applicable === false ? '—' : num(x.unitInclTax)}</td>
      <td class="num">${x.applicable === false ? '—' : (x.base ? '基准' : `${x.deltaAbs > 0 ? '+' : ''}${num(x.deltaAbs)}（${x.deltaPct > 0 ? '+' : ''}${num(x.deltaPct, 1)}%）`)}</td>
      <td class="detail">${esc(x.note || '')}${x.applicable === false && x.caveat ? `<br><span class="muted">${esc(x.caveat)}</span>` : ''}</td>
      <td>${x.key === r.chosenRoute || x.applicable === false ? '' : `<button type="button" class="btn primary small" data-route="${esc(x.key)}">采用此路线</button>`}</td>
    </tr>`).join('');
    return `<div class="tab-panel" data-panel="routes" ${show('routes')}>
      <div class="tbl-wrap"><table class="tbl">
        <thead><tr><th style="width:26%">工艺路线</th><th class="num">单件成本</th><th class="num">客户价（含税）</th><th class="num">较基准</th><th>说明</th><th style="width:96px"></th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>
      <div class="notes">
        ${esc(r.compareNote || '')}${r.routeNote ? ' ' + esc(r.routeNote) : ''} 默认：机加按「常规分工序」为基准，钣金按「单件成本最低」自动选；你也可以按产能 / 外协能力手动指定（只影响当前零件）。
        ${routeChoice ? `<button type="button" class="btn ghost small" data-route-reset="1">恢复自动选优</button>` : ''}
      </div>
    </div>`;
  }

  function panelTable() {
    const rows = (r.table || []).map((t) => `<tr class="${t.qty === r.qty ? 'chosen' : ''}">
      <td class="num">${int(t.qty)}</td>
      <td class="num">${num(t.costUnit)}</td>
      <td class="num">${num(t.unitExclTax)}</td>
      <td class="num"><b>${num(t.unitInclTax)}</b></td>
      <td class="num">${num(t.total)}</td>
      <td>${t.minApplied ? '触最低起订' : ''}${t.qty === r.qty ? ' <span class="badge b-ok">当前</span>' : ''}</td>
    </tr>`).join('');
    return `<div class="tab-panel" data-panel="table" ${show('table')}>
      <div class="tbl-wrap"><table class="tbl">
        <thead><tr><th class="num" style="width:90px">数量（件）</th><th class="num">单件成本</th><th class="num">单件未税</th><th class="num">单件含税</th><th class="num">整单含税</th><th>备注</th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>
      <div class="notes">批量价按当前选定路线（${esc(routeName(r))}）与当前参数计算；一次性费用（编程 / 装夹 / 调模 / 模具）随数量摊薄；客户价 = 单件成本 × ${num(p.customerFactor)}，未税 ×（1 + ${Math.round((p.taxRate || 0.13) * 100)}%）。</div>
    </div>`;
  }

  function panelAssume() {
    const li = (arr) => arr.map((x) => `<li>${esc(x)}</li>`).join('');
    const matches = (f.drawing && f.drawing.matches) || [];
    return `<div class="tab-panel" data-panel="assume" ${show('assume')}>
      <div class="assume-grid">
        <div class="assume-card">
          <h4>待确认项（${(r.gaps || []).length}）</h4>
          ${(r.gaps || []).length ? `<ul class="gap-list">${li(r.gaps)}</ul>` : '<div class="ok-line">没有明显缺口，仍建议对照图纸复核。</div>'}
        </div>
        <div class="assume-card">
          <h4>计算假设（${(r.assumptions || []).length}）</h4>
          <ul>${li(r.assumptions || [])}</ul>
        </div>
        <div class="assume-card">
          <h4>识别备注（${(f.notes || []).length + (r.notes || []).length}）</h4>
          ${(f.notes || []).length || (r.notes || []).length ? `<ul>${li([...(f.notes || []), ...(r.notes || [])])}</ul>` : '<div class="ok-line">无</div>'}
        </div>
        <div class="assume-card">
          <h4>图纸识别项（${matches.length}）</h4>
          ${matches.length ? `<table class="tbl mini"><thead><tr><th>字段</th><th>值</th><th>原文片段</th></tr></thead><tbody>${matches.map((x) =>
            `<tr><td>${esc(FIELD_LABELS[x.field] || x.field)}</td><td><b>${esc(Array.isArray(x.value) ? x.value.join(' ') : x.value)}</b></td><td class="detail">${esc(x.snippet || '')}</td></tr>`).join('')}</tbody></table>` : '<div class="ok-line">未识别到图纸文字要求（无 PDF/DXF 文字或扫描件）</div>'}
        </div>
      </div>
    </div>`;
  }

  // 只构建当前 tab 的面板；其它 tab 先输出空壳，切 tab 时再由 switchTab 按需生成
  const builders = { breakdown: panelBreakdown, ops: panelOps, routes: panelRoutes, table: panelTable, assume: panelAssume };
  const cur = builders[state.tab] ? state.tab : 'breakdown';
  const html = builders[cur]();
  return TABS.map(([k]) => (k === cur ? html : `<div class="tab-panel" data-panel="${k}" hidden></div>`)).join('');
}

/* ================= 打印报价单 ================= */
function quoteMeta() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const ymd = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const ts = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
  const quoteNo = 'Q' + ymd + '-' + String(Math.floor(Math.random() * 9000) + 1000);
  return { ymd, ts, quoteNo };
}

function buildPrintHTML(part) {
  const r = part.result, f = part.features;
  if (!r) return '';
  const p = r.price, mat = r.material;
  const route = (r.routes || []).find((x) => x.key === r.chosenRoute) || {};
  const dims = f.bbox
    ? f.bbox.size.map((v) => Math.round(v * 10) / 10).join(' × ')
    : (f.dxf && f.dxf.bbox
      ? `${Math.round(f.dxf.bbox.w * 10) / 10} × ${Math.round(f.dxf.bbox.h * 10) / 10} × ${f.sheet.thickness || r.params.thickness || '?'} mm（展开）`
      : '—');
  const { ts, quoteNo } = quoteMeta();
  const breakdownRows = r.breakdown.map((b) => `<tr><td>${esc(b.group)}</td><td>${esc(b.name)}</td><td class="d">${esc(b.detail || '')}</td><td class="n">${b.amount == null ? '—' : num(b.amount)}</td></tr>`).join('');
  const opsRows = (r.ops || []).map((o) => `<tr><td class="n">${o.seq}</td><td>${esc(o.name)}${o.amortized ? '（摊）' : ''}${o.basis === 'formula' ? '（按量）' : ''}${o.external ? '（外协）' : ''}</td><td>${esc(o.machine || '—')}</td><td class="n">${o.cut ? num(o.cut, 2) : '—'}</td><td class="n">${o.aux ? num(o.aux, 2) : '—'}</td><td class="n">${o.min ? num(o.min, 2) : '—'}</td><td class="n">${o.rate ? num(o.rate, 1) : '—'}</td><td class="n">${num(o.cost)}</td><td class="d">${esc(o.note || '')}</td></tr>`).join('');
  const tableRows = (r.table || []).map((t) => `<tr><td class="n">${int(t.qty)}</td><td class="n">${num(t.costUnit)}</td><td class="n">${num(t.unitExclTax)}</td><td class="n">${num(t.unitInclTax)}</td><td class="n">${num(t.total)}</td><td class="n">${t.minApplied ? '触最低起订' : ''}</td></tr>`).join('');
  return `
  <div class="pq">
    <div class="pq-head">
      <div>
        <h1>零件报价单 · ${esc(part.name)}</h1>
        <div class="pq-sub">机加 / 钣金 在线核价估算 · 币种 CNY · ${p.includeTax ? '含税价（增值税 13%）' : '未税价'}</div>
      </div>
      <div class="pq-no">报价编号：${quoteNo}<br>报价时间：${ts}</div>
    </div>
    <table class="pq-tbl pq-kv">
      <tr><th>零件 / 文件</th><td>${esc(part.name)}（${esc(part.files.map((x) => x.name).join('、') || '—')}）</td><th>材料</th><td>${esc(mat.name)}（${num(mat.price)} 元/kg）</td></tr>
      <tr><th>数量</th><td>${int(r.qty)} 件</td><th>工艺类型 / 路线</th><td>${r.mode === 'sheet' ? '钣金' : '机加工'} · ${esc(route.name || r.chosenRoute)}</td></tr>
      <tr><th>成品尺寸</th><td>${dims} mm</td><th>精度 / 表面</th><td>${esc(r.input.tolerance)} / ${esc(r.input.roughness)}${r.input.surface.length ? ' · ' + esc(r.input.surface.join('、')) : ''}</td></tr>
      <tr><th>单件成本</th><td>¥ ${num(p.costUnit)}（材 ${num(p.materialCost)} + 工 ${num(p.opCost)} + 外协 ${num(p.surfaceCost)} + 管理 ${num(p.management)}）</td><th>客户系数</th><td>× ${num(p.customerFactor)}${p.needsReview ? '（区间宽 ' + Math.round(p.widthPct) + '%，建议复核）' : ''}</td></tr>
      <tr><th>单件报价（${p.includeTax ? '含税' : '未税'}）</th><td class="big">¥ ${num(p.unit)}</td><th>整单合计</th><td class="big">¥ ${num(p.total)}</td></tr>
      <tr><th>成本参考区间</th><td>¥ ${num(p.low)} – ¥ ${num(p.high)}（基准残差 ±12% + 资料不确定度，宽度 ${Math.round(p.widthPct)}%）</td><th>置信度</th><td>${Math.round(p.confidence * 100)}%（待确认 ${(r.gaps || []).length} 项）</td></tr>
    </table>

    <h2>成本明细（元/件）</h2>
    <table class="pq-tbl"><thead><tr><th>类别</th><th>项目</th><th>计算说明</th><th class="n">金额</th></tr></thead>
      <tbody>${breakdownRows}</tbody>
      <tfoot><tr><td colspan="3" class="n">单件成本</td><td class="n">${num(p.costUnit)}</td></tr>
      <tr><td colspan="3" class="n">单件未税 / 单件含税</td><td class="n">${num(p.unitExclTax)} / ${num(p.unitInclTax)}</td></tr>
      <tr><td colspan="3" class="n">整单未税 / 整单含税</td><td class="n">${num(p.totalExclTax)} / ${num(p.totalInclTax)}</td></tr></tfoot>
    </table>

    <h2>工序列表</h2>
    <table class="pq-tbl"><thead><tr><th>序</th><th>工序</th><th>设备</th><th class="n">切削</th><th class="n">辅助</th><th class="n">合计min</th><th class="n">费率元/h</th><th class="n">金额元</th><th>说明</th></tr></thead>
      <tbody>${opsRows}</tbody></table>

    <h2>批量价格</h2>
    <table class="pq-tbl"><thead><tr><th class="n">数量</th><th class="n">单件成本</th><th class="n">单件未税</th><th class="n">单件含税</th><th class="n">整单含税</th><th class="n">备注</th></tr></thead>
      <tbody>${tableRows}</tbody></table>

    <h2>计算假设与待确认项</h2>
    <ul class="pq-list">
      ${(r.assumptions || []).map((x) => `<li>${esc(x)}</li>`).join('')}
      ${(r.gaps || []).map((x) => `<li class="gap">待确认：${esc(x)}</li>`).join('')}
    </ul>
    <div class="pq-foot">说明：本报价为基于上传模型/图纸与内置（或自定义）费率表的自动估算，自动识别的特征（孔、折弯、螺纹等）为近似结果；正式报价请以实际图纸复核、材料行情与贵司费率校准为准。报价有效期建议 3 天。</div>
    <div class="pq-sign"><span>报价人：________</span><span>审核：________</span><span>客户确认：________</span><span>日期：________</span></div>
  </div>`;
}

function buildPrintSummaryHTML() {
  const priced = state.parts.filter((p) => p.result);
  const anyTax = priced.length ? priced[0].result.price.includeTax : true;
  const { ts, quoteNo } = quoteMeta();
  const rows = state.parts.map((p, i) => {
    const r = p.result;
    if (!r) {
      return `<tr><td class="n">${i + 1}</td><td>${esc(p.name)}<div class="d">${esc(p.files.map((x) => x.name).join('、'))}</div></td><td>—</td><td>—</td><td class="n">—</td><td class="n">—</td><td class="n">—</td><td class="d">${esc(partBlockedReason(p) || '无法核价')}</td></tr>`;
    }
    const gapN = (r.gaps || []).length;
    return `<tr>
      <td class="n">${i + 1}</td>
      <td>${esc(p.name)}<div class="d">${esc(p.files.map((x) => x.name).join('、'))}</div></td>
      <td>${r.mode === 'sheet' ? '钣金' : '机加工'}</td>
      <td>${esc(r.material.name)}</td>
      <td class="n">${int(r.qty)}</td>
      <td class="n">¥ ${num(r.price.unit)}</td>
      <td class="n"><b>¥ ${num(r.price.total)}</b></td>
      <td class="d">置信 ${Math.round(r.price.confidence * 100)}%${gapN ? ` · 待确认 ${gapN} 项` : ''}</td>
    </tr>`;
  }).join('');
  const totalAll = priced.reduce((s, p) => s + p.result.price.total, 0);
  const totalExcl = priced.reduce((s, p) => s + p.result.price.totalExclTax, 0);
  const totalQty = priced.reduce((s, p) => s + p.result.qty, 0);
  const gaps = [];
  state.parts.forEach((p, i) => {
    if (!p.result) return;
    for (const g of (p.result.gaps || [])) gaps.push(`${i + 1}. ${p.name}：${g}`);
  });
  return `
  <div class="pq">
    <div class="pq-head">
      <div>
        <h1>批量零件报价汇总单</h1>
        <div class="pq-sub">机加 / 钣金 在线核价估算 · 币种 CNY · ${anyTax ? '含税价（增值税 13%）' : '未税价'}</div>
      </div>
      <div class="pq-no">报价编号：${quoteNo}<br>报价时间：${ts}</div>
    </div>
    <table class="pq-tbl">
      <thead><tr><th class="n">#</th><th>零件 / 文件</th><th>类型</th><th>材料</th><th class="n">数量</th><th class="n">单件（${anyTax ? '含税' : '未税'}）</th><th class="n">整单</th><th>状态</th></tr></thead>
      <tbody>${rows}</tbody>
      <tfoot><tr>
        <td colspan="4" class="n">合计（${priced.length} / ${state.parts.length} 个可核价零件）</td>
        <td class="n">${int(totalQty)}</td><td class="n">—</td>
        <td class="n"><b>¥ ${num(totalAll)}</b>${totalExcl !== totalAll ? `（未税 ¥ ${num(totalExcl)}）` : ''}</td>
        <td></td>
      </tr></tfoot>
    </table>

    <h2>待确认项汇总（${gaps.length}）</h2>
    ${gaps.length ? `<ul class="pq-list">${gaps.map((g) => `<li class="gap">${esc(g)}</li>`).join('')}</ul>` : '<div class="pq-foot">无待确认项。</div>'}

    <div class="pq-foot">说明：本汇总单为基于上传模型/图纸与内置（或自定义）费率表的自动估算；每个零件的成本明细、工序列表、工艺路线对比与批量价格见各零件明细页。正式报价请以实际图纸复核、材料行情与贵司费率校准为准。</div>
    <div class="pq-sign"><span>报价人：________</span><span>审核：________</span><span>客户确认：________</span><span>日期：________</span></div>
  </div>`;
}

function printPart(part) {
  if (!part || !part.result) { showToast('该零件尚未完成核价', 'error'); return; }
  $('print-area').innerHTML = buildPrintHTML(part);
  window.print();
}
function printSummary() {
  if (!state.parts.some((p) => p.result)) { showToast('还没有可核价的零件', 'error'); return; }
  $('print-area').innerHTML = buildPrintSummaryHTML();
  window.print();
}

/* ================= CSV 导出 ================= */
function download(name, content, type) {
  const blob = new Blob([content], { type });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
}
const csvCell = (s) => { s = String(s ?? ''); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
const toCSV = (rows) => '\ufeff' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n');

function exportPartCSV(part) {
  const r = part && part.result; if (!r) { showToast('该零件尚未完成核价', 'error'); return; }
  const f = part.features;
  const rows = [];
  rows.push(['零件', part.name, '文件', part.files.map((x) => x.name).join('、')]);
  rows.push(['材料', r.material.name, '单价(元/kg)', r.material.price, '来源', r.material.priceSource]);
  rows.push(['数量', r.qty, '工艺类型', r.mode === 'sheet' ? '钣金' : '机加工', '路线', routeName(r)]);
  rows.push(['单件成本', r.price.costUnit, '客户系数', r.price.customerFactor, '单件未税', r.price.unitExclTax, '单件含税', r.price.unitInclTax, '整单含税', r.price.totalInclTax]);
  rows.push(['成本区间下限', r.price.low, '成本区间上限', r.price.high, '区间宽度%', r.price.widthPct, '建议复核', r.price.needsReview ? '是' : '否', '置信度', r.price.confidence]);
  rows.push(['最低起订生效', r.price.minApplied ? '是' : '否', '成本构成', `材料 ${r.price.materialCost} / 加工 ${r.price.opCost} / 外协 ${r.price.surfaceCost} / 管理 ${r.price.management}`]);
  rows.push([]);
  rows.push(['成本明细']);
  rows.push(['类别', '项目', '计算说明', '金额(元/件)']);
  for (const b of r.breakdown) rows.push([b.group, b.name, b.detail || '', b.amount == null ? '' : b.amount]);
  rows.push([]);
  rows.push(['工序列表']);
  rows.push(['序', '工序', '设备', '切削(min)', '辅助(min)', '合计(min)', '费率(元/h)', '金额(元/件)', '计价方式', '说明']);
  for (const o of r.ops) rows.push([o.seq, o.name, o.machine || '', o.cut ?? '', o.aux ?? '', o.min ?? '', o.rate ?? '', o.cost, o.external ? '外协' : o.basis === 'formula' ? '按量' : '工时', o.note || '']);
  rows.push([]);
  rows.push(['工艺路线对比']);
  rows.push(['路线', '单件成本', '客户价(含税)', '较基准(元)', '较基准(%)', '是否适用', '说明']);
  for (const x of r.routes) rows.push([x.name, x.applicable === false ? '' : x.costUnit, x.applicable === false ? '' : x.unitInclTax, x.deltaAbs ?? '', x.deltaPct ?? '', x.applicable === false ? '不适用' : '适用', (x.note || '') + (x.applicable === false && x.caveat ? ' · ' + x.caveat : '')]);
  rows.push([]);
  rows.push(['批量价格']);
  rows.push(['数量', '单件成本', '单件未税', '单件含税', '整单含税', '备注']);
  for (const t of r.table) rows.push([t.qty, t.costUnit, t.unitExclTax, t.unitInclTax, t.total, t.minApplied ? '触最低起订' : '']);
  rows.push([]);
  rows.push(['计算假设']);
  for (const x of (r.assumptions || [])) rows.push([x]);
  rows.push([]);
  rows.push(['待确认项']);
  for (const g of (r.gaps || [])) rows.push([g]);
  download(`报价明细-${part.name || 'part'}.csv`, toCSV(rows), 'text/csv;charset=utf-8');
}

function exportSummaryCSV() {
  const priced = state.parts.filter((p) => p.result);
  if (!priced.length) { showToast('还没有可核价的零件', 'error'); return; }
  const rows = [];
  rows.push(['批量零件核价汇总', '生成时间', quoteMeta().ts]);
  rows.push(['#', '零件', '文件', '类型', '路线', '材料', '材料单价(元/kg)', '数量', '单件成本', '单件未税', '单件含税', '整单未税', '整单含税', '置信度', '建议复核', '待确认项数', '状态']);
  state.parts.forEach((p, i) => {
    const r = p.result;
    if (!r) { rows.push([i + 1, p.name, p.files.map((x) => x.name).join('、'), '', '', '', '', '', '', '', '', '', '', '', '', '', partBlockedReason(p) || '无法核价']); return; }
    rows.push([
      i + 1, p.name, p.files.map((x) => x.name).join('、'),
      r.mode === 'sheet' ? '钣金' : '机加工', routeName(r), r.material.name, r.material.price,
      r.qty, r.price.costUnit, r.price.unitExclTax, r.price.unitInclTax, r.price.totalExclTax, r.price.totalInclTax,
      r.price.confidence, r.price.needsReview ? '是' : '否', (r.gaps || []).length, '已核价',
    ]);
  });
  const totalAll = priced.reduce((s, p) => s + p.result.price.total, 0);
  const totalExcl = priced.reduce((s, p) => s + p.result.price.totalExclTax, 0);
  const totalCost = priced.reduce((s, p) => s + p.result.price.costTotal, 0);
  rows.push([]);
  rows.push(['合计', `${priced.length} / ${state.parts.length} 个可核价零件`, '', '', '', '', '', priced.reduce((s, p) => s + p.result.qty, 0), totalCost, '', '', totalExcl, totalAll]);
  rows.push([]);
  rows.push(['待确认项汇总']);
  state.parts.forEach((p, i) => { if (p.result) for (const g of (p.result.gaps || [])) rows.push([`${i + 1}. ${p.name}`, g]); });
  download(`报价汇总-${quoteMeta().ymd}.csv`, toCSV(rows), 'text/csv;charset=utf-8');
}

/* ================= 费率表弹窗 ================= */
function renderRatesRows() {
  const rows = flattenRates(state.rates);
  $('rates-body').innerHTML = rows.map((r) => {
    const isArr = typeof r.value === 'string' && /^\s*\[/.test(r.value);
    const ctl = isArr
      ? `<textarea data-path="${esc(r.path)}" rows="2" spellcheck="false">${esc(r.value)}</textarea>`
      : `<input data-path="${esc(r.path)}" type="text" value="${esc(r.value)}">`;
    return `<tr data-search="${esc((r.path + ' ' + String(r.value)).toLowerCase())}"><td class="mono">${esc(r.path)}</td><td>${ctl}</td></tr>`;
  }).join('');
  const meta = state.rates.meta || {};
  $('rates-meta').textContent = `${meta.title || ''} ${meta.version || ''} ${meta.region || ''}`;
}
function filterRates() {
  const q = ($('rates-filter').value || '').trim().toLowerCase();
  for (const tr of document.querySelectorAll('#rates-body tr')) {
    tr.hidden = !!q && !(tr.dataset.search || '').includes(q);
  }
}
function openRates() {
  renderRatesRows();
  $('rates-filter').value = '';
  $('rates-modal').hidden = false;
  document.body.classList.add('modal-open');
  setTimeout(() => $('rates-filter').focus(), 30);
}
function closeRates() {
  $('rates-modal').hidden = true;
  document.body.classList.remove('modal-open');
}
function saveRatesFromModal() {
  const rows = [...document.querySelectorAll('#rates-body [data-path]')].map((el) => ({ path: el.dataset.path, value: el.value }));
  for (const r of rows) {
    const v = String(r.value).trim();
    if (/^\[/.test(v)) {
      try {
        if (!Array.isArray(JSON.parse(v))) throw new Error('不是数组');
      } catch (e) {
        showToast(`JSON 格式有误：${r.path}`, 'error');
        return;
      }
    }
  }
  state.rates = applyFlat(state.rates, rows);
  persistRates();
  closeRates();
  updateMaterialHint();
  recalcAll(true);
  showToast('费率已保存，并按新费率重算全部零件');
}
function exportRatesCSV() {
  download('cnc-quote-rates.csv', ratesToCSV(state.rates), 'text/csv;charset=utf-8');
}
async function importRatesCSV(file) {
  try {
    const text = await file.text();
    const next = ratesFromCSV(text, cloneRates(DEFAULT_RATES));
    state.rates = next;
    persistRates();
    renderRatesRows();
    updateMaterialHint();
    recalcAll(true);
    showToast('已导入费率表并重算全部零件');
  } catch (e) {
    showToast('导入失败：' + e.message, 'error');
  }
}
function resetRates() {
  state.rates = cloneRates(DEFAULT_RATES);
  try { localStorage.removeItem(LS_RATES); } catch { /* ignore */ }
  renderRatesRows();
  updateMaterialHint();
  recalcAll(true);
  showToast('已恢复默认费率并重算');
}

/* ================= 行情 ================= */
async function initMarket() {
  try {
    const m = await loadMarket('./data/prices.json');
    state.market = m;
  } catch (e) {
    state.market = null;
  }
  renderMarket();
  updateMaterialHint();
  recalcAll(true);
}
function renderMarket() {
  const m = state.market;
  const chip = $('market-chip');
  const box = $('market-table');
  if (!m || !m.ok) {
    chip.textContent = '行情未加载 · 材料按基准价';
    chip.classList.add('muted');
    $('market-date').textContent = '—';
    box.innerHTML = '<div class="tiny">未取到行情文件 data/prices.json，材料按基准价估算（可在费率表调整或手填单价）。</div>';
    return;
  }
  const q = m.quotes;
  const pick = ['cu', 'al', 'ni', 'ss'].filter((k) => q[k]);
  chip.classList.remove('muted');
  chip.textContent = `行情 ${m.date || ''} · ${pick.map((k) => `${q[k].name.replace('主连', '')} ${num(q[k].price, 0)}`).join(' · ')}`;
  $('market-date').textContent = m.date || '—';
  const rows = Object.values(q).map((x) => `<tr>
    <td>${esc(x.name)}</td><td class="num">${num(x.price, 0)}</td>
    <td class="num ${x.changePct > 0 ? 'up' : x.changePct < 0 ? 'down' : ''}">${pct(x.changePct)}</td>
    <td class="num">${x.vsRefPct == null ? '—' : pct(x.vsRefPct)}</td>
    <td>${x.check && x.check.shfeClose != null ? `上期所 ${num(x.check.shfeClose, 0)}（差 ${pct(x.check.diffPct)}）` : '—'}</td>
  </tr>`).join('');
  box.innerHTML = `<div class="tbl-wrap"><table class="tbl mini">
    <thead><tr><th>品种（上期所主力）</th><th class="num">收盘价</th><th class="num">当日涨跌</th><th class="num">相对基准</th><th>上期所官网校验</th></tr></thead>
    <tbody>${rows}</tbody></table></div>
    <div class="tiny">数据来源：东方财富期货行情接口（主力合约）+ 上海期货交易所官网每日行情（交叉校验），由 GitHub Actions 每个交易日更新 data/prices.json。</div>`;
}

/* ================= Toast ================= */
function showToast(msg, type = 'ok') {
  const el = $('toast');
  el.textContent = msg;
  el.className = 'toast ' + (type === 'error' ? 'toast-err' : 'toast-ok');
  el.hidden = false;
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => { el.hidden = true; }, 2600);
}

/* ================= 自动识别提示 ================= */
function updateAutoHints() {
  const el = $('surface-hint');
  if (!el) return;
  const p = activePart();
  const g = effectiveParams(p);
  const who = p ? `当前零件「${esc(p.name)}」` : '全部零件';
  const bits = [];
  if (!g.surface.length && p && p.features) {
    const s = p.features.suggest || {};
    const surf = suggestSurfaces(s.surface);
    if (surf.length) bits.push(`${who} 自动识别：${surf.join('、')}`);
    else bits.push(`${who} 未识别到图纸表面处理；未勾选 = 无 / 按图纸`);
  } else if (!g.surface.length) {
    bits.push('未勾选 = 按各零件图纸自动识别；勾选 = 对全部零件强制覆盖');
  } else {
    bits.push(`已勾选：${g.surface.join('、')}（${p ? '只对当前零件生效，未勾选时按图纸' : '覆盖全部零件的图纸识别'}）`);
  }
  if (p && p.features) {
    const s = p.features.suggest || {};
    const auto = [];
    if (g.material ? false : (s.material || DEFAULT_MATERIAL)) auto.push(`材料 ${s.material ? (findMaterialByName(String(s.material)) || s.material) : DEFAULT_MATERIAL}`);
    if (!g.qtyAuto) auto.push('数量按左侧固定值');
    else if (s.qty) auto.push(`数量 ${s.qty} 件（图纸）`);
    if (!g.roughness && s.roughness && RA_LIST.includes(s.roughness)) auto.push(`粗糙度 ${s.roughness}`);
    if (!g.tolerance && s.tolerance && TOL_LIST.includes(s.tolerance)) auto.push(`公差 ${s.tolerance}`);
    if (auto.length) bits.push('｜' + esc(auto.join(' · ')));
    if (overrideCount(p)) bits.push(`｜<b class="ov-note">该零件有 ${overrideCount(p)} 项单独设置，其余跟随默认</b>`);
  }
  el.innerHTML = bits.join(' ');
}

/* ================= 示例 ================= */
async function loadDemo() {
  try {
    const names = ['sample-block.step', 'sample-plate.stl', 'sample-sheet.dxf'];
    const res = await Promise.all(names.map((n) => fetch('./samples/' + n)));
    const files = [];
    for (let i = 0; i < names.length; i++) {
      if (res[i].ok) files.push(new File([await res[i].blob()], names[i]));
    }
    if (!files.length) { showToast('示例文件不可用（samples/ 未找到）', 'error'); return; }
    // 清空当前内容，载入确定性的示例
    if (state.parts.length) for (const p of state.parts) for (const f of p.files) if (f.kind === 'pdf') evictPdfCache('f' + f.id);
    destroyPreview();
    state.files = []; state.parts = []; state.badFiles = []; state.activeId = null;
    state.pvChoice = null;
    state.lastHero = null;
    syncFormFromScope();
    renderInvalidFiles(); renderPartList(); updateParseStatus(); renderResult();
    await handleFiles(files);
    showToast(`已载入示例：${state.parts.length} 个零件（STEP 机加块 + STL 安装板 + DXF 钣金件）`);
  } catch (e) {
    showToast('载入示例失败：' + (e && e.message ? e.message : e), 'error');
  }
}

/* ================= 删除 ================= */
async function removeFile(fileId) {
  const idx = state.files.findIndex((f) => f.id === fileId);
  if (idx < 0) return;
  const item = state.files[idx];
  state.files.splice(idx, 1);
  if (item.kind === 'pdf') evictPdfCache('f' + fileId);
  const part = partById(item.partId);
  if (part) {
    part.files = part.files.filter((x) => x.id !== fileId);
    if (!part.files.length) {
      state.parts.splice(state.parts.indexOf(part), 1);
      if (state.activeId === part.id) state.activeId = null;
    } else {
      await derivePart(part);
      recalcPart(part);
    }
  }
  renderPartList(); updateParseStatus(); renderResult();
  syncFormFromScope();
}
function removeBadFile(id) {
  state.badFiles = state.badFiles.filter((b) => b.id !== id);
  renderInvalidFiles();
}

function selectPart(id) {
  if (id != null && !partById(id)) return;
  clearTimeout(recalcTimer);
  applyFormChange();          // 把当前表单值先落到旧作用域，避免输入防抖丢失
  const changed = id !== state.activeId;
  state.activeId = id;
  if (changed) { state.tab = 'breakdown'; state.lastHero = null; state.pvChoice = null; }
  syncFormFromScope();
  renderResult();
  markPartCardsActive();
}

/** 清除当前零件的单独设置，回到全部默认参数 */
function resetScopeOverrides() {
  const p = activePart();
  if (!p) return;
  p.overrides = {};
  syncFormFromScope();
  recalcPart(p);
  renderResult();
  refreshPartCard(p);
  showToast(`已恢复「${p.name}」的默认参数`);
}

/** 重命名零件；若新名字与其他零件同名，则把当前零件的文件并入那个零件 */
async function renamePart(id) {
  const part = partById(id);
  if (!part) return;
  const input = window.prompt('修改零件名（会按新名字重新归组；若与其他零件同名，则自动合并到那个零件）：', part.name);
  if (input == null) return;
  const raw = String(input).trim();
  if (!raw) return;
  const newName = partDisplayName(raw) || raw;
  const key = newName.toLowerCase().replace(/\s+/g, ' ').trim();
  if (key === part.key) { part.name = newName; renderPartList(); renderResult(); return; }
  const other = state.parts.find((p) => p !== part && p.key === key);
  if (other) {
    for (const f of part.files) { f.partId = other.id; other.files.push(f); }
    state.parts.splice(state.parts.indexOf(part), 1);
    if (state.activeId === part.id) state.activeId = other.id;
    state.lastHero = null;
    state.pvChoice = null;
    await derivePart(other);
    recalcPart(other);
    syncFormFromScope();
    renderPartList(); updateParseStatus(); renderResult();
    showToast(`已合并「${part.name}」→「${other.name}」（${other.files.length} 个文件）`);
  } else {
    part.key = key;
    part.name = newName;
    recalcPart(part);
    syncFormFromScope();
    renderPartList(); renderResult();
    showToast(`已重命名为「${newName}」`);
  }
}

/* ================= 事件绑定 ================= */
function bindEvents() {
  EMPTY_TIPS_HTML = $('empty-tips') ? $('empty-tips').innerHTML : '';

  const drop = $('drop'), input = $('file-input');
  drop.addEventListener('click', () => input.click());
  drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } });
  input.addEventListener('change', () => { const fs = [...input.files]; input.value = ''; handleFiles(fs); });
  ['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); e.stopPropagation(); drop.classList.add('drag'); }));
  ['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); e.stopPropagation(); drop.classList.remove('drag'); }));
  drop.addEventListener('drop', (e) => {
    const fs = [...(e.dataTransfer && e.dataTransfer.files ? e.dataTransfer.files : [])];
    if (fs.length) handleFiles(fs);
  });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());

  // 左侧：零件清单（卡片切换、删除文件、键盘）
  $('part-list').addEventListener('click', (e) => {
    const rn = e.target.closest('[data-rename-part]');
    if (rn) { e.stopPropagation(); renamePart(Number(rn.dataset.renamePart)); return; }
    const del = e.target.closest('[data-del-file]');
    if (del) { e.stopPropagation(); removeFile(Number(del.dataset.delFile)); return; }
    const card = e.target.closest('.part-card');
    if (card) selectPart(Number(card.dataset.partId));
  });
  $('part-list').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const card = e.target.closest('.part-card');
    if (!card || e.target.closest('[data-del-file]') || e.target.closest('[data-rename-part]')) return;
    e.preventDefault();
    selectPart(Number(card.dataset.partId));
  });
  $('invalid-files').addEventListener('click', (e) => {
    const b = e.target.closest('[data-del-bad]');
    if (b) removeBadFile(Number(b.dataset.delBad));
  });

  // 参数区
  const panel = $('input-panel');
  panel.addEventListener('input', (e) => {
    if (e.target.matches('input[type="number"], input[type="text"]')) scheduleRecalc();
  });
  panel.addEventListener('change', (e) => {
    const t = e.target;
    if (t.matches('#in-surface input') || t.id === 'in-qty-auto') { recalcFromForm(true); return; }
    if (!t.id) return;
    if (t.id === 'in-material') updateMaterialHint();
    recalcFromForm(true);
  });

  $('btn-calc').addEventListener('click', () => {
    recalcFromForm(true);
    const p = activePart();
    showToast(p ? `已按当前参数重算「${p.name}」` : '已按当前参数重算全部零件');
  });
  $('btn-scope-reset').addEventListener('click', resetScopeOverrides);
  $('btn-demo').addEventListener('click', loadDemo);

  // 右侧：结果区委托（切换条 / 总览行 / tabs / 路线 / 按钮）
  const body = $('result-body');
  body.addEventListener('click', (e) => {
    const renBtn = e.target.closest('[data-rename-part]');
    if (renBtn) { renamePart(Number(renBtn.dataset.renamePart)); return; }
    const viewBtn = e.target.closest('[data-view="overview"]');
    if (viewBtn) { selectPart(null); return; }

    const delTab = e.target.closest('[data-tab]');
    if (delTab && !delTab.matches('[data-part-id]')) { switchTab(delTab.dataset.tab); return; }

    const routeBtn = e.target.closest('[data-route]');
    if (routeBtn) {
      const part = activePart(); if (!part) return;
      part.routeChoice = routeBtn.dataset.route;
      recalcPart(part); renderResult(); refreshPartCard(part);
      showToast('已切换工艺路线（仅当前零件）');
      return;
    }
    if (e.target.closest('[data-route-reset]')) {
      const part = activePart(); if (!part) return;
      part.routeChoice = null;
      recalcPart(part); renderResult(); refreshPartCard(part);
      return;
    }

    const prev = e.target.closest('[data-part-prev]');
    if (prev) {
      const i = state.parts.findIndex((p) => p.id === Number(prev.dataset.partPrev));
      if (i > 0) selectPart(state.parts[i - 1].id);
      return;
    }
    const next = e.target.closest('[data-part-next]');
    if (next) {
      const i = state.parts.findIndex((p) => p.id === Number(next.dataset.partNext));
      if (i >= 0 && i < state.parts.length - 1) selectPart(state.parts[i + 1].id);
      return;
    }
    const printPartBtn = e.target.closest('[data-print-part]');
    if (printPartBtn) { printPart(partById(Number(printPartBtn.dataset.printPart))); return; }
    const expPartBtn = e.target.closest('[data-export-part]');
    if (expPartBtn) { exportPartCSV(partById(Number(expPartBtn.dataset.exportPart))); return; }

    if (e.target.closest('#btn-export-csv')) { exportPartCSV(activePart()); return; }
    if (e.target.closest('#btn-export-summary')) { exportSummaryCSV(); return; }
    if (e.target.closest('#btn-print-all')) { printSummary(); return; }

    const pidEl = e.target.closest('[data-part-id]');
    if (pidEl) { selectPart(Number(pidEl.dataset.partId)); return; }
  });
  body.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const sec = e.target.closest('[data-part-id]');
    if (!sec || sec.matches('button')) return;
    e.preventDefault();
    selectPart(Number(sec.dataset.partId));
  });

  $('btn-print').addEventListener('click', () => {
    const p = activePart();
    if (p) printPart(p); else printSummary();
  });

  $('market-chip').addEventListener('click', () => {
    const box = $('market-box');
    if (box) { box.open = true; box.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); }
  });

  // 费率弹窗
  $('btn-rates').addEventListener('click', openRates);
  $('btn-rates-close').addEventListener('click', closeRates);
  $('btn-rates-save').addEventListener('click', saveRatesFromModal);
  $('btn-rates-export').addEventListener('click', exportRatesCSV);
  $('btn-rates-reset').addEventListener('click', resetRates);
  $('rates-filter').addEventListener('input', filterRates);
  $('rates-import').addEventListener('change', (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (f) importRatesCSV(f);
  });
  $('rates-modal').addEventListener('click', (e) => { if (e.target === $('rates-modal')) closeRates(); });

  // 帮助弹窗
  $('btn-help').addEventListener('click', () => { $('help-modal').hidden = false; document.body.classList.add('modal-open'); });
  $('btn-help-close').addEventListener('click', () => { $('help-modal').hidden = true; document.body.classList.remove('modal-open'); });
  $('help-modal').addEventListener('click', (e) => { if (e.target === $('help-modal')) { $('help-modal').hidden = true; document.body.classList.remove('modal-open'); } });

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!$('rates-modal').hidden) closeRates();
      if (!$('help-modal').hidden) { $('help-modal').hidden = true; document.body.classList.remove('modal-open'); }
  });

  window.addEventListener('resize', () => positionThumbs());
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => positionThumbs()).catch(() => {});
}

/* ================= 启动 ================= */
function boot() {
  initControls();
  state.globals = readGlobals();
  bindEvents();
  renderPartList();
  updateParseStatus();
  renderInvalidFiles();
  renderScope();
  renderResult();
  initMarket();
}
/* 调试/自动化测试句柄（只读挂载，不参与页面逻辑） */
window.__cncq = {
  state, recalcAll, recalcFromForm, renderResult, renderPartList, selectPart, derivePart, recalcPart,
  quoteWithRoutes, buildPreview, mountPreview, destroyPreview, preview, scheduleRecalc,
};

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
else boot();
