/**
 * 页面控制器：上传解析 → 特征识别 → 参数预填 → 核价 → 渲染（明细/工序/路线/批量/假设）
 * 全部在浏览器本地完成，不上传任何文件。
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

/* ================= 基础工具 ================= */
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (n, d = 2) => (Number.isFinite(Number(n)) ? Number(n).toLocaleString('zh-CN', { minimumFractionDigits: d, maximumFractionDigits: d }) : '—');
const int = (n) => (Number.isFinite(Number(n)) ? Math.round(Number(n)).toLocaleString('zh-CN') : '—');
const pct = (x) => (x == null || !Number.isFinite(Number(x)) ? '—' : (Number(x) >= 0 ? '+' : '') + Number(x).toFixed(2) + '%');
const numOrNull = (v) => { if (v === '' || v == null) return null; const n = Number(v); return Number.isFinite(n) ? n : null; };
const fmtSize = (b) => (b > 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB');
const FIELD_LABELS = { material: '材料', roughness: '粗糙度', tolerance: '公差', qty: '数量', surface: '表面处理', heat: '热处理', thickness: '板厚', threads: '螺纹', fits: '配合', notes: '其他', hardness: '硬度' };
const LS_RATES = 'cnc-quote.rates.v1';
const CAD_EXT = { step: 'step', stp: 'step', iges: 'iges', igs: 'iges', brep: 'brep' };

const state = {
  files: [],
  model: null, dxf: null, drawing: null,
  features: null,
  rates: loadRates(),
  market: null,
  routeChoice: null,
  tab: 'breakdown',
  result: null,
  edited: new Set(),
  busy: 0,
  uid: 0,
  toastTimer: 0,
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

/* ================= 初始化下拉与事件 ================= */
function initControls() {
  // 材料（按分组）
  const groups = new Map();
  for (const [name, m] of Object.entries(MATERIALS)) {
    if (!groups.has(m.group)) groups.set(m.group, []);
    groups.get(m.group).push(name);
  }
  $('in-material').innerHTML = [...groups.entries()].map(([g, names]) =>
    `<optgroup label="${esc(g)}">${names.map((n) => `<option value="${esc(n)}">${esc(n)}（基准 ${MATERIALS[n].price} 元/kg）</option>`).join('')}</optgroup>`
  ).join('');
  $('in-material').value = '45#钢';

  $('in-tolerance').innerHTML = TOL_LIST.map((t) => `<option value="${t}">${t}</option>`).join('');
  $('in-tolerance').value = 'IT9';
  $('in-roughness').innerHTML = RA_LIST.map((t) => `<option value="${t}">${t}</option>`).join('');
  $('in-roughness').value = 'Ra3.2';
  $('in-heat').innerHTML = HEAT_LIST.map((t) => `<option value="${t}">${t}</option>`).join('');
  $('in-heat').value = '无';

  $('in-surface').innerHTML = SURFACE_LIST.slice(1).map((s) =>
    `<label class="chip-check"><input type="checkbox" value="${esc(s)}"><span>${esc(s)}</span></label>`
  ).join('');

  updateMaterialHint();
}

function updateMaterialHint() {
  const mat = $('in-material').value;
  try {
    const auto = priceWithMarket(mat, state.market, null);
    $('in-manual-price').placeholder = '自动 ' + num(auto.price, 2) + ' 元/kg';
  } catch { $('in-manual-price').placeholder = '自动'; }
}

/* ================= 输入采集 ================= */
function collectInput() {
  const surface = [...document.querySelectorAll('#in-surface input:checked')].map((x) => x.value);
  return {
    material: $('in-material').value,
    manualMaterialPrice: numOrNull($('in-manual-price').value),
    qty: Math.max(1, Math.floor(Number($('in-qty').value) || 1)),
    mode: $('in-mode').value,
    tolerance: $('in-tolerance').value,
    roughness: $('in-roughness').value,
    heat: $('in-heat').value,
    includeTax: $('in-tax').value !== '0',
    surface,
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
    qtyList: [1, 10, 50, 100, 500],
  };
}

/* ================= 计算 ================= */
function recalc() {
  const f = state.features;
  if (!f || (!f.has3d && !f.hasDxf)) { state.result = null; renderResult(); return; }
  try {
    const input = collectInput();
    state.result = quoteWithRoutes({
      features: f, input, rates: state.rates, market: state.market, preferredRoute: state.routeChoice,
    });
  } catch (e) {
    console.error(e);
    state.result = null;
    showToast('计算失败：' + (e && e.message ? e.message : e), 'error');
  }
  renderResult();
}
let recalcTimer = 0;
function scheduleRecalc() { clearTimeout(recalcTimer); recalcTimer = setTimeout(recalc, 180); }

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

async function handleFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;
  for (const file of files) {
    const ext = (file.name.split('.').pop() || '').toLowerCase();
    let kind = null;
    if (CAD_EXT[ext]) kind = 'cad';
    else if (['stl', 'obj', '3mf'].includes(ext)) kind = 'mesh';
    else if (ext === 'dxf') kind = 'dxf';
    else if (ext === 'pdf') kind = 'pdf';
    const item = {
      id: ++state.uid, name: file.name, size: file.size, kind, ext,
      status: 'parsing', error: null, model: null, dxf: null, drawing: null, info: '', ms: 0,
    };
    state.files.push(item);
    if (!kind) {
      item.status = 'error'; item.error = `不支持的文件类型（.${ext}）`;
      renderFileList(); updateParseStatus(); continue;
    }
    state.busy++;
    renderFileList(); updateParseStatus();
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
        item.info = `圆 ${item.dxf.circles.length} · 折线 ${item.dxf.polylines.length} · 文字 ${item.dxf.texts.length}`;
      } else if (kind === 'pdf') {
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
    renderFileList(); updateParseStatus();
    deriveGeometry();
    applySuggestFromFeatures();
    recalc();
  }
  updateParseStatus();
}

function deriveGeometry() {
  const models = state.files.filter((f) => f.model && f.model.meshes && f.model.meshes.length).map((f) => f.model);
  state.model = models.length ? {
    meshes: models.flatMap((m) => m.meshes),
    faceCount: models.reduce((s, m) => s + (m.faceCount || 0), 0),
  } : null;
  const dxfFile = [...state.files].reverse().find((f) => f.dxf);
  state.dxf = dxfFile ? dxfFile.dxf : null;
  const drawFile = [...state.files].reverse().find((f) => f.drawing);
  state.drawing = drawFile ? drawFile.drawing : null;
  const modelFile = state.files.find((f) => f.model);
  const fileName = dxfFile ? dxfFile.name : modelFile ? modelFile.name : (drawFile ? drawFile.name : '');
  state.features = analyzePart({ model: state.model, dxf: state.dxf, drawing: state.drawing, fileName });
  state.routeChoice = null;
}

function applySuggestFromFeatures() {
  const f = state.features;
  if (!f) return;
  const s = f.suggest || {};
  const ed = (id) => state.edited.has(id);

  if (s.material && !ed('in-material')) {
    const std = findMaterialByName(String(s.material));
    if (std && MATERIALS[std]) $('in-material').value = std;
  }
  if (s.roughness && !ed('in-roughness') && RA_LIST.includes(s.roughness)) $('in-roughness').value = s.roughness;
  if (s.tolerance && !ed('in-tolerance') && TOL_LIST.includes(s.tolerance)) $('in-tolerance').value = s.tolerance;
  if (s.qty && !ed('in-qty')) $('in-qty').value = Math.max(1, Number(s.qty) || 1);
  if (!ed('in-heat')) {
    const hv = Array.isArray(s.heat) ? s.heat : (s.heat ? [s.heat] : []);
    const h = hv.find((x) => HEAT_LIST.includes(x));
    if (h && h !== '无') $('in-heat').value = h;
  }
  if (!ed('in-surface') && Array.isArray(s.surface) && s.surface.length) {
    const boxes = [...document.querySelectorAll('#in-surface input')];
    for (const b of boxes) {
      if (s.surface.some((x) => String(x).includes(b.value.slice(0, 2)))) b.checked = true;
    }
  }
  if (!ed('in-mode')) {
    $('in-mode').value = f.mode === 'sheet' ? 'sheet' : f.mode === 'cnc' ? 'cnc' : 'auto';
  }
  $('in-thickness').placeholder = f.sheet && f.sheet.thickness ? `自动 ${f.sheet.thickness}` : '自动';
  $('in-bends').placeholder = f.sheet ? `自动 ${f.sheet.bendCount || 0}` : '自动';
  $('in-taps').placeholder = `自动 ${f.tapCount || 0}`;
  $('in-holecount').placeholder = `自动 ${f.holeCount || 0}`;
  $('in-margin').placeholder = `自动 ${state.rates.cnc.blankMarginMM}`;
  updateMaterialHint();
}

function renderFileList() {
  const ul = $('file-list');
  ul.innerHTML = state.files.map((f) => {
    const icon = f.kind === 'cad' || f.kind === 'mesh' ? '🧊' : f.kind === 'dxf' ? '📐' : f.kind === 'pdf' ? '📄' : '❓';
    const stat = f.status === 'parsing' ? '<span class="fs fs-run">解析中…</span>'
      : f.status === 'ok' ? `<span class="fs fs-ok">✓ ${esc(f.info || '完成')}</span>`
      : `<span class="fs fs-err">✕ ${esc(f.error || '失败')}</span>`;
    return `<li class="file-item ${f.status}">
      <span class="fi-icon">${icon}</span>
      <span class="fi-name" title="${esc(f.name)}">${esc(f.name)}</span>
      <span class="fi-meta">${fmtSize(f.size)}${f.ms ? ' · ' + f.ms + ' ms' : ''}</span>
      ${stat}
      <button class="fi-del" data-del="${f.id}" title="移除" type="button" aria-label="移除 ${esc(f.name)}">×</button>
    </li>`;
  }).join('');
}

function updateParseStatus() {
  const el = $('parse-status');
  let html = '';
  if (state.busy > 0) {
    html += `<div class="ps-line ps-busy"><span class="spin"></span>解析中…（首次解析 STEP/IGES 需加载 CAD 内核约 7.6 MB）</div>`;
  }
  for (const e of state.files.filter((x) => x.status === 'error')) {
    html += `<div class="ps-line ps-err">${esc(e.name)}：${esc(e.error)}</div>`;
  }
  const f = state.features;
  if (state.files.length && state.busy === 0 && f) {
    const ok = state.files.filter((x) => x.status === 'ok').length;
    const bits = [];
    if (f.has3d) bits.push(`3D ${int(f.triCount)} 三角面`);
    if (f.hasDxf) bits.push('DXF');
    if (f.drawing) bits.push(`图纸 ${(f.drawing.matches || []).length} 项`);
    html += `<div class="ps-line">已解析 ${ok} 个文件${bits.length ? '：' + bits.join(' · ') : ''}</div>`;
  }
  el.innerHTML = html;
}

/* ================= 结果渲染 ================= */
const TABS = [
  ['breakdown', '成本明细'],
  ['ops', '工序列表'],
  ['routes', '工艺路线对比'],
  ['table', '批量价格'],
  ['assume', '假设与待确认'],
];

function renderResult() {
  const f = state.features;
  const empty = $('empty-state'), body = $('result-body');
  if (!f || (!f.has3d && !f.hasDxf)) {
    body.hidden = true;
    empty.hidden = false;
    if (f && f.drawing && (f.drawing.matches || []).length) {
      empty.querySelector('.empty-tips').innerHTML =
        `<li class="ps-busy">已从 PDF/图纸识别到参数（见下方），请再上传 3D 模型（STEP/STL…）或 DXF 展开图以计算几何相关成本。</li>` +
        f.drawing.matches.map((m) => `<li><b>${esc(FIELD_LABELS[m.field] || m.field)}</b>：${esc(m.value)}</li>`).join('');
    }
    return;
  }
  empty.hidden = true;
  body.hidden = false;
  const r = state.result;
  if (!r) { body.innerHTML = `<div class="warn-box">计算失败，请检查左侧参数。</div>`; return; }
  body.innerHTML = renderSummary(r, f) + renderTabsHtml(r) + renderPanels(r, f);
}

function renderSummary(r, f) {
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
  badges.push(`<span class="badge">${esc(route.name || r.chosenRoute)}</span>`);
  if (r.chosenRoute !== r.autoRoute) badges.push(`<span class="badge b-warn">手动指定路线（自动选优：${esc(r.autoRoute)}）</span>`);
  if (p.minApplied) badges.push(`<span class="badge b-warn">最低起订 ${int(state.rates.overhead.minOrder)} 元已生效</span>`);
  if (p.smallBatch) badges.push(`<span class="badge">小批量加价 ${Math.round(state.rates.overhead.smallBatchMarkup * 100)}%</span>`);
  if (p.discount !== 1) badges.push(`<span class="badge">批量折扣 ×${p.discount}</span>`);

  const surfAmt = (r.surface || []).reduce((s, x) => s + x.amount, 0);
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
      <div class="hero-label">单件报价（${p.includeTax ? '含税' : '未税'}）</div>
      <div class="hero-price"><span class="cur">¥</span>${num(p.unit)}</div>
      <div class="hero-sub">整单 ${r.qty} 件 · 含税合计 <b>¥${num(p.totalInclTax)}</b> · 未税合计 ¥${num(p.totalExclTax)}</div>
      <div class="hero-range">估算区间 ¥${num(p.low)} – ¥${num(p.high)}<small>（±${Math.round(p.uncertainty * 100)}%）</small></div>
      <div class="badges">${badges.join('')}</div>
    </div>
    <div class="conf">
      <div class="conf-head">置信度 <b>${confPct}%</b></div>
      <div class="conf-bar"><i style="width:${confPct}%"></i></div>
      <div class="conf-note">${gapsN ? `待确认 <button class="link-btn" data-tab="assume">${gapsN} 项</button>` : '无待确认项'}</div>
    </div>
  </div>

  <div class="facts">
    <div><label>材料</label><b>${esc(mat.name)}</b><small>${num(mat.price)} 元/kg · ${esc(mat.priceSource)}</small></div>
    <div><label>成品尺寸 / 净重</label><b>${dims} mm</b><small>约 ${num(massKg)} kg</small></div>
    <div><label>数量</label><b>${int(r.qty)} 件</b><small>${r.mode === 'sheet'
      ? `展开 ${int(f.sheet.flatArea)} mm² · 板厚 ${f.sheet.thickness || r.params.thickness} mm`
      : `体积 ${num(f.volume / 1000, 1)} cm³ · 表面积 ${int(f.area)} mm²`}</small></div>
    <div><label>精度要求</label><b>${esc(r.input.tolerance)} / ${esc(r.input.roughness)}</b><small>热处理：${esc(r.input.heat)}</small></div>
    <div><label>表面处理</label><b>${r.input.surface.length ? esc(r.input.surface.join('、')) : '无'}</b><small>${surfAmt > 0 ? '¥' + num(surfAmt) + ' /件' : '未计费'}</small></div>
    <div><label>识别特征</label><b>${featBits.join(' · ')}</b><small>${r.mode === 'sheet' ? (f.has3d ? (f.hasDxf ? '来自 3D + DXF' : '来自 3D 模型') : '来自 DXF 展开图') : `三角面 ${int(f.triCount)}${f.faceCount ? ' · B-Rep 面 ' + f.faceCount : ''}`}</small></div>
  </div>

  ${matches.length ? `<div class="chips-line"><span class="chips-label">图纸识别：</span>${matches.map((x) =>
    `<span class="mini-chip" title="${esc(x.snippet || '')}">${esc(FIELD_LABELS[x.field] || x.field)}：${esc(x.value)}</span>`).join('')}</div>` : ''}

  ${(f.notes || []).length ? `<div class="notes">${f.notes.map((n) => `<div>ⓘ ${esc(n)}</div>`).join('')}</div>` : ''}`;
}

function renderTabsHtml(r) {
  return `<div class="tabs-bar">
    <div class="tabs">${TABS.map(([k, label]) =>
      `<button type="button" class="tab ${state.tab === k ? 'active' : ''}" data-tab="${k}">${label}${k === 'assume' && (r.gaps || []).length ? ` <span class="cnt">${r.gaps.length}</span>` : ''}</button>`
    ).join('')}</div>
    <button type="button" class="btn ghost small" id="btn-export-csv">导出明细 CSV</button>
  </div>`;
}

function renderPanels(r, f) {
  const show = (k) => (state.tab === k ? '' : 'hidden');
  const p = r.price;
  function panelBreakdown(r, f) {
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
          <tr><td colspan="3" class="num">单件未税</td><td class="num">${num(p.unitExclTax)}</td></tr>
          <tr><td colspan="3" class="num">单件含税（13%）</td><td class="num"><b>${num(p.unitInclTax)}</b></td></tr>
          <tr><td colspan="3" class="num">整单 ${r.qty} 件 · 未税 / 含税</td><td class="num">${num(p.totalExclTax)} / <b>${num(p.totalInclTax)}</b></td></tr>
        </tfoot>
      </table></div>
      ${p.minApplied ? `<div class="notes">已触达最低起订金额，单件价按整单金额 ÷ 数量折算。</div>` : ''}
    </div>`;
  }

  function panelOps(r) {
    const rows = (r.ops || []).map((o) => `<tr>
      <td class="num">${o.seq}</td>
      <td>${esc(o.name)}${o.amortized ? ' <span class="badge b-small">摊</span>' : ''}</td>
      <td>${esc(o.machine || '—')}</td>
      <td class="num">${o.min ? num(o.min, 2) : '—'}</td>
      <td class="num">${o.rate ? num(o.rate, 1) : '—'}</td>
      <td class="num"><b>${num(o.cost)}</b></td>
      <td class="detail">${esc(o.note || '')}</td></tr>`).join('');
    const opSum = (r.ops || []).reduce((s, o) => s + o.cost, 0);
    const matAmt = r.breakdown.find((b) => /材料/.test(b.group));
    return `<div class="tab-panel" data-panel="ops" ${show('ops')}>
      <div class="tbl-wrap"><table class="tbl">
        <thead><tr><th style="width:42px">序</th><th style="width:170px">工序</th><th style="width:120px">设备</th><th class="num" style="width:70px">时间(min)</th><th class="num" style="width:76px">费率(元/h)</th><th class="num" style="width:88px">金额(元)</th><th>说明</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="7">无工序</td></tr>'}</tbody>
        <tfoot><tr><td colspan="5" class="num">加工费合计</td><td class="num"><b>${num(opSum)}</b></td><td>材料 ${num(matAmt ? matAmt.amount : 0)} · 表面 ${num((r.surface || []).reduce((s, x) => s + x.amount, 0))}</td></tr></tfoot>
      </table></div>
      <div class="notes">标「摊」的是一次性费用（编程/装夹/调模/模具），已按数量 ${r.qty} 件摊销到单件；时间列为单件分摊后的时间。</div>
    </div>`;
  }

  function panelRoutes(r) {
    const rows = (r.routes || []).map((x) => `<tr class="${x.key === r.chosenRoute ? 'chosen' : ''}">
      <td><b>${esc(x.name)}</b>
        ${x.key === r.chosenRoute ? ' <span class="badge b-ok">当前采用</span>' : ''}
        ${x.key === r.autoRoute ? ' <span class="badge">自动选优</span>' : ''}</td>
      <td class="num"><b>${num(x.unit)}</b></td>
      <td class="num">${num(x.exclTax)}</td>
      <td class="num">${num(x.opCost)}</td>
      <td class="num">${num(x.materialCost)}</td>
      <td class="detail">${esc(x.note || '')}</td>
      <td>${x.key === r.chosenRoute ? '' : `<button type="button" class="btn primary small" data-route="${esc(x.key)}">采用此路线</button>`}</td>
    </tr>`).join('');
    return `<div class="tab-panel" data-panel="routes" ${show('routes')}>
      <div class="tbl-wrap"><table class="tbl">
        <thead><tr><th style="width:26%">工艺路线</th><th class="num">单件（${p.includeTax ? '含税' : '未税'}）</th><th class="num">单件未税</th><th class="num">加工费</th><th class="num">材料费</th><th>说明</th><th style="width:96px"></th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>
      <div class="notes">
        默认自动选「单件最低」的路线；你也可以按产能/外协能力手动指定。
        ${state.routeChoice ? `<button type="button" class="btn ghost small" data-route-reset="1">恢复自动选优</button>` : ''}
      </div>
    </div>`;
  }

  function panelTable(r) {
    const rows = (r.table || []).map((t) => `<tr class="${t.qty === r.qty ? 'chosen' : ''}">
      <td class="num">${int(t.qty)}</td>
      <td class="num"><b>${num(t.unit)}</b></td>
      <td class="num">${num(t.unit / (1 + state.rates.overhead.tax))}</td>
      <td class="num">${num(t.total)}</td>
      <td class="num">${t.discount !== 1 ? '×' + t.discount : '—'}</td>
      <td>${t.minApplied ? '触最低起订' : ''}${t.qty === r.qty ? ' <span class="badge b-ok">当前</span>' : ''}</td>
    </tr>`).join('');
    return `<div class="tab-panel" data-panel="table" ${show('table')}>
      <div class="tbl-wrap"><table class="tbl">
        <thead><tr><th class="num" style="width:90px">数量（件）</th><th class="num">单件含税</th><th class="num">单件未税</th><th class="num">整单含税</th><th class="num">批量折扣</th><th>备注</th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>
      <div class="notes">批量价按当前选定路线（${esc(r.chosenRoute)}）与当前参数计算；一次性费用随数量摊薄，折扣档来自费率表 overhead.batchDiscount。</div>
    </div>`;
  }

  function panelAssume(r, f) {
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
            `<tr><td>${esc(FIELD_LABELS[x.field] || x.field)}</td><td><b>${esc(x.value)}</b></td><td class="detail">${esc(x.snippet || '')}</td></tr>`).join('')}</tbody></table>` : '<div class="ok-line">未识别到图纸文字要求（无 PDF/DXF 文字或扫描件）</div>'}
        </div>
      </div>
    </div>`;
  }

  return panelBreakdown(r, f) + panelOps(r) + panelRoutes(r) + panelTable(r) + panelAssume(r, f);
}

/* ================= 打印报价单 ================= */
function buildPrintHTML() {
  const r = state.result, f = state.features;
  if (!r) return '';
  const p = r.price, mat = r.material;
  const route = (r.routes || []).find((x) => x.key === r.chosenRoute) || {};
  const dims = f.bbox
    ? f.bbox.size.map((v) => Math.round(v * 10) / 10).join(' × ')
    : (f.dxf && f.dxf.bbox
      ? `${Math.round(f.dxf.bbox.w * 10) / 10} × ${Math.round(f.dxf.bbox.h * 10) / 10} × ${f.sheet.thickness || r.params.thickness || '?'} mm（展开）`
      : '—');
  const now = new Date();
  const ts = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const quoteNo = 'Q' + now.getFullYear() + String(now.getMonth() + 1).padStart(2, '0') + String(now.getDate()).padStart(2, '0') + '-' + String(Math.floor(Math.random() * 9000) + 1000);
  const breakdownRows = r.breakdown.map((b) => `<tr><td>${esc(b.group)}</td><td>${esc(b.name)}</td><td class="d">${esc(b.detail || '')}</td><td class="n">${b.amount == null ? '—' : num(b.amount)}</td></tr>`).join('');
  const opsRows = (r.ops || []).map((o) => `<tr><td class="n">${o.seq}</td><td>${esc(o.name)}</td><td>${esc(o.machine || '—')}</td><td class="n">${o.min ? num(o.min, 2) : '—'}</td><td class="n">${o.rate ? num(o.rate, 1) : '—'}</td><td class="n">${num(o.cost)}</td><td class="d">${esc(o.note || '')}</td></tr>`).join('');
  const tableRows = (r.table || []).map((t) => `<tr><td class="n">${int(t.qty)}</td><td class="n">${num(t.unit)}</td><td class="n">${num(t.total)}</td><td class="n">${t.discount !== 1 ? '×' + t.discount : '—'}</td></tr>`).join('');
  return `
  <div class="pq">
    <div class="pq-head">
      <div>
        <h1>零件报价单</h1>
        <div class="pq-sub">机加 / 钣金 在线核价估算 · 币种 CNY · ${p.includeTax ? '含税价（增值税 13%）' : '未税价'}</div>
      </div>
      <div class="pq-no">报价编号：${quoteNo}<br>报价时间：${ts}</div>
    </div>
    <table class="pq-tbl pq-kv">
      <tr><th>零件 / 文件</th><td>${esc(f.fileName || '—')}</td><th>材料</th><td>${esc(mat.name)}（${num(mat.price)} 元/kg）</td></tr>
      <tr><th>数量</th><td>${int(r.qty)} 件</td><th>工艺类型 / 路线</th><td>${r.mode === 'sheet' ? '钣金' : '机加工'} · ${esc(route.name || r.chosenRoute)}</td></tr>
      <tr><th>成品尺寸</th><td>${dims} mm</td><th>精度 / 表面</th><td>${esc(r.input.tolerance)} / ${esc(r.input.roughness)}${r.input.surface.length ? ' · ' + esc(r.input.surface.join('、')) : ''}</td></tr>
      <tr><th>单件报价（${p.includeTax ? '含税' : '未税'}）</th><td class="big">¥ ${num(p.unit)}</td><th>整单合计</th><td class="big">¥ ${num(p.total)}</td></tr>
      <tr><th>估算区间</th><td>¥ ${num(p.low)} – ¥ ${num(p.high)}（±${Math.round(p.uncertainty * 100)}%）</td><th>置信度</th><td>${Math.round(p.confidence * 100)}%（待确认 ${(r.gaps || []).length} 项）</td></tr>
    </table>

    <h2>成本明细（元/件）</h2>
    <table class="pq-tbl"><thead><tr><th>类别</th><th>项目</th><th>计算说明</th><th class="n">金额</th></tr></thead>
      <tbody>${breakdownRows}</tbody>
      <tfoot><tr><td colspan="3" class="n">单件未税 / 单件含税</td><td class="n">${num(p.unitExclTax)} / ${num(p.unitInclTax)}</td></tr>
      <tr><td colspan="3" class="n">整单未税 / 整单含税</td><td class="n">${num(p.totalExclTax)} / ${num(p.totalInclTax)}</td></tr></tfoot>
    </table>

    <h2>工序列表</h2>
    <table class="pq-tbl"><thead><tr><th>序</th><th>工序</th><th>设备</th><th class="n">时间min</th><th class="n">费率元/h</th><th class="n">金额元</th><th>说明</th></tr></thead>
      <tbody>${opsRows}</tbody></table>

    <h2>批量价格</h2>
    <table class="pq-tbl"><thead><tr><th class="n">数量</th><th class="n">单件（${p.includeTax ? '含税' : '未税'}）</th><th class="n">整单</th><th class="n">折扣</th></tr></thead>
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

function exportResultCSV() {
  const r = state.result; if (!r) return;
  const rows = [];
  rows.push(['零件/文件', state.features.fileName || '']);
  rows.push(['材料', r.material.name, '单价(元/kg)', r.material.price, '来源', r.material.priceSource]);
  rows.push(['数量', r.qty, '工艺类型', r.mode === 'sheet' ? '钣金' : '机加工', '路线', r.chosenRoute]);
  rows.push(['单件未税', r.price.unitExclTax, '单件含税', r.price.unitInclTax, '整单含税', r.price.totalInclTax]);
  rows.push(['区间下限', r.price.low, '区间上限', r.price.high, '置信度', r.price.confidence]);
  rows.push([]);
  rows.push(['成本明细']);
  rows.push(['类别', '项目', '计算说明', '金额(元/件)']);
  for (const b of r.breakdown) rows.push([b.group, b.name, b.detail || '', b.amount == null ? '' : b.amount]);
  rows.push([]);
  rows.push(['工序列表']);
  rows.push(['序', '工序', '设备', '时间(min)', '费率(元/h)', '金额(元/件)', '说明']);
  for (const o of r.ops) rows.push([o.seq, o.name, o.machine || '', o.min || '', o.rate || '', o.cost, o.note || '']);
  rows.push([]);
  rows.push(['工艺路线对比']);
  rows.push(['路线', '单件', '单件未税', '加工费', '材料费', '说明']);
  for (const x of r.routes) rows.push([x.name, x.unit, x.exclTax, x.opCost, x.materialCost, x.note || '']);
  rows.push([]);
  rows.push(['批量价格']);
  rows.push(['数量', '单件含税', '整单含税', '折扣']);
  for (const t of r.table) rows.push([t.qty, t.unit, t.total, t.discount]);
  rows.push([]);
  rows.push(['待确认项']);
  for (const g of r.gaps || []) rows.push([g]);
  download(`报价明细-${(state.features.fileName || 'part').replace(/\.[^.]+$/, '')}.csv`, toCSV(rows), 'text/csv;charset=utf-8');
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
  recalc();
  showToast('费率已保存，并按新费率重算');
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
    recalc();
    showToast('已导入费率表并重算');
  } catch (e) {
    showToast('导入失败：' + e.message, 'error');
  }
}
function resetRates() {
  state.rates = cloneRates(DEFAULT_RATES);
  try { localStorage.removeItem(LS_RATES); } catch { /* ignore */ }
  renderRatesRows();
  updateMaterialHint();
  recalc();
  showToast('已恢复默认费率');
}

/* ================= 行情 ================= */
async function initMarket() {
  const m = await loadMarket('./data/prices.json');
  state.market = m;
  renderMarket();
  updateMaterialHint();
  recalc();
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

/* ================= 示例 ================= */
async function loadDemo() {
  try {
    const files = [];
    const [a, b] = await Promise.all([
      fetch('./samples/sample-plate.stl'),
      fetch('./samples/sample-sheet.dxf'),
    ]);
    if (a.ok) files.push(new File([await a.blob()], 'sample-plate.stl'));
    if (b.ok) files.push(new File([await b.blob()], 'sample-sheet.dxf'));
    if (!files.length) { showToast('示例文件不可用（samples/ 未找到）', 'error'); return; }
    state.edited.clear();
    await handleFiles(files);
    showToast('已载入示例：带孔安装板（STL）+ 钣金展开图（DXF）');
  } catch (e) {
    showToast('载入示例失败：' + (e && e.message ? e.message : e), 'error');
  }
}

/* ================= 事件绑定 ================= */
function bindEvents() {
  const drop = $('drop'), input = $('file-input');
  drop.addEventListener('click', () => input.click());
  drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } });
  input.addEventListener('change', () => { const fs = [...input.files]; input.value = ''; handleFiles(fs); });
  ['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('drag'); }));
  ['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('drag'); }));
  drop.addEventListener('drop', (e) => {
    const fs = [...(e.dataTransfer && e.dataTransfer.files ? e.dataTransfer.files : [])];
    if (fs.length) handleFiles(fs);
  });
  // 防止拖到页面其他位置跳转
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());

  $('file-list').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-del]');
    if (!btn) return;
    const id = Number(btn.dataset.del);
    state.files = state.files.filter((f) => f.id !== id);
    renderFileList();
    deriveGeometry();
    applySuggestFromFeatures();
    recalc();
    updateParseStatus();
  });

  const panel = $('input-panel');
  panel.addEventListener('input', (e) => {
    const t = e.target;
    if (t.matches('input[type="number"], input[type="text"]')) {
      if (t.id) state.edited.add(t.id);
      scheduleRecalc();
    }
  });
  panel.addEventListener('change', (e) => {
    const t = e.target;
    if (t.matches('#in-surface input')) { state.edited.add('in-surface'); recalc(); return; }
    if (!t.id) return;
    state.edited.add(t.id);
    if (t.id === 'in-material') updateMaterialHint();
    recalc();
  });

  $('btn-calc').addEventListener('click', () => { recalc(); showToast('已重新计算'); });
  $('btn-demo').addEventListener('click', loadDemo);
  $('btn-print').addEventListener('click', () => {
    if (!state.result) { showToast('请先上传模型/图纸并完成核价', 'error'); return; }
    $('print-area').innerHTML = buildPrintHTML();
    window.print();
  });

  $('result-body').addEventListener('click', (e) => {
    const tabBtn = e.target.closest('[data-tab]');
    if (tabBtn) { state.tab = tabBtn.dataset.tab; renderResult(); return; }
    const rt = e.target.closest('[data-route]');
    if (rt) { state.routeChoice = rt.dataset.route; recalc(); showToast('已切换工艺路线'); return; }
    if (e.target.closest('[data-route-reset]')) { state.routeChoice = null; recalc(); return; }
    if (e.target.closest('#btn-export-csv')) { exportResultCSV(); return; }
  });

  $('market-chip').addEventListener('click', () => {
    const box = $('market-box');
    box.open = true;
    box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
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
}

/* ================= 启动 ================= */
function boot() {
  initControls();
  bindEvents();
  renderFileList();
  renderResult();
  initMarket();
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
else boot();
