/**
 * 特征汇总：把三维网格分析、DXF、图纸文字合并成统一的“零件特征”
 */
import { analyzeMesh } from './geometry.js';

function groupByKey(list, keyFn) {
  const m = new Map();
  for (const it of list) {
    const k = keyFn(it);
    let g = m.get(k);
    if (!g) { g = { key: k, count: 0, depth: 0 }; m.set(k, g); }
    g.count++;
    g.depth = Math.max(g.depth, it.depth || 0);
  }
  return [...m.values()];
}

export function analyzePart({ model, dxf, drawing, fileName = '', meshParts = null }) {
  const notes = [];
  const parts = [];
  let volume = 0, area = 0, triCount = 0, faceCount = 0;
  const holesRaw = [];
  const bendsRaw = [];
  let bbox = null;

  if (model && model.meshes && model.meshes.length) {
    for (let mi = 0; mi < model.meshes.length; mi++) {
      const m = model.meshes[mi];
      let a;
      if (meshParts && meshParts[mi]) {
        a = meshParts[mi]; // 后台 Worker 预计算的结果（结构同 analyzeMesh 返回）
      } else {
        try { a = analyzeMesh(m.positions, m.indices, { maxTris: 400000 }); }
        catch (e) { notes.push('网格分析异常：' + e.message); continue; }
      }
      parts.push(a);
      volume += a.volume; area += a.area; triCount += a.triCount;
      holesRaw.push(...a.holes);
      bendsRaw.push(...a.bends);
      if (!bbox) bbox = { min: [...a.bbox.min], max: [...a.bbox.max] };
      else {
        for (let k = 0; k < 3; k++) { bbox.min[k] = Math.min(bbox.min[k], a.bbox.min[k]); bbox.max[k] = Math.max(bbox.max[k], a.bbox.max[k]); }
      }
    }
    faceCount = model.faceCount || 0;
  }

  const size = bbox ? [bbox.max[0] - bbox.min[0], bbox.max[1] - bbox.min[1], bbox.max[2] - bbox.min[2]] : null;
  const has3d = !!bbox;
  const hasDxf = !!(dxf && (dxf.circles || dxf.polylines || dxf.lines || dxf.arcs));

  // 板厚：几何估计 / DXF 文字 / 图纸文字
  let thickness = 0;
  let isSheet = false;
  if (has3d && area > 0) {
    const tEst = (2 * volume) / area;
    const maxDim = Math.max(...size) || 1;
    if (tEst > 0 && tEst <= 10 && tEst / maxDim < 0.22) {
      isSheet = true;
      thickness = tEst;
    }
  }
  if (!has3d && hasDxf) isSheet = true; // 只有 2D 展开图 → 按钣金
  const dxfTexts = dxf ? dxf.texts.map((t) => t.text).join(' ') : '';
  const dt = drawing && drawing.thickness;
  if (dt && (isSheet || !has3d)) thickness = dt;
  // DXF 文字标注的板厚为明确规格，优先于按网格面积/体积反推的板厚
  if (dxf && /厚度|板厚/.test(dxfTexts)) {
    const m = /(?:厚度|板厚)\s*[:：=]?\s*([0-9.]+)/.exec(dxfTexts);
    if (m && parseFloat(m[1]) > 0) thickness = parseFloat(m[1]);
  }

  // 折弯
  let bendCount = bendsRaw.length ? bendsRaw.length : 0;
  const bendRadius = bendsRaw.length ? bendsRaw.reduce((s, b) => s + b.r, 0) / bendsRaw.length : 0;
  if (dxf && dxf.bendLines) bendCount = dxf.bendLines;

  // 孔：几何优先，DXF 兜底
  let holes = [];
  if (holesRaw.length) {
    holes = groupByKey(holesRaw, (h) => h.d.toFixed(1)).map((g) => ({ d: parseFloat(g.key), count: g.count, depth: +g.depth.toFixed(1) }));
  } else if (hasDxf && dxf.circles.length) {
    holes = groupByKey(dxf.circles.map((c) => ({ d: c.d, depth: thickness || 0 })), (h) => h.d.toFixed(1)).map((g) => ({ d: parseFloat(g.key), count: g.count, depth: g.depth }));
    notes.push('未从三维模型识别到孔，已按 DXF 圆（' + dxf.circles.length + ' 个）计孔');
  } else if (dxf && dxf.circles.length) {
    holes = groupByKey(dxf.circles.map((c) => ({ d: c.d, depth: thickness || 0 })), (h) => h.d.toFixed(1)).map((g) => ({ d: parseFloat(g.key), count: g.count, depth: g.depth }));
  }

  // 切割长度 / 穿孔数（钣金）
  let cutLength = 0, pierceCount = 0, flatArea = 0;
  if (dxf && dxf.cutLength) {
    cutLength = dxf.cutLength;
    pierceCount = dxf.pierceCount;
  } else if (isSheet && has3d) {
    // 3D 无 DXF：用包围盒估算展开外形 + 孔周长
    const s2 = [...size].sort((a, b) => b - a);
    const L = s2[0], W = s2[1];
    const holePerim = holes.reduce((s, h) => s + h.count * Math.PI * h.d, 0);
    cutLength = 2 * (L + W) + holePerim;
    pierceCount = holes.reduce((s, h) => s + h.count, 0) + 1;
    notes.push('无 2D 展开图：切割长度按包围盒外形 + 孔周长估算（偏下限）');
  }
  if (isSheet) {
    if (dxf && dxf.outerArea) flatArea = dxf.outerArea;
    else if (thickness > 0 && volume > 0) flatArea = volume / thickness;
    else if (dxf && dxf.profileArea) flatArea = dxf.profileArea;
  }

  // 螺纹孔（攻丝）
  const tapGroups = drawing && drawing.tapGroups ? drawing.tapGroups : [];
  const tapCount = tapGroups.reduce((s, g) => s + g.count, 0);

  // 图纸建议参数
  const suggest = {};
  if (drawing) {
    for (const k of ['material', 'roughness', 'tolerance', 'qty', 'surface', 'heat', 'threads', 'notes']) {
      if (drawing[k] !== undefined) suggest[k] = drawing[k];
    }
  }
  if (!suggest.material && dxfTexts) {
    const t = dxfTexts;
    const m = /(45\s*#?\s*钢|Q235|Q355|304|316L|6061|7075|H62|T2|40Cr|42CrMo|Cr12MoV|POM|尼龙|ABS)/i.exec(t);
    if (m) suggest.material = m[1];
  }

  // 判断 mode
  let mode = 'unknown';
  if (isSheet) mode = 'sheet';
  else if (has3d) mode = 'cnc';
  else if (hasDxf) mode = 'sheet';

  // 备注
  if (!has3d && !hasDxf) notes.push('尚未上传可解析的模型/图纸');
  if (has3d && !hasDxf) notes.push('仅 3D 模型：孔/槽等特征靠网格识别，建议补充 2D 图纸复核');
  if (!has3d && hasDxf) notes.push('仅 2D 展开图（无 3D 模型）：体积按展开面积×板厚估算');
  if (has3d && (!dxf || !dxf.texts.length) && !(drawing && drawing.matches && drawing.matches.length)) notes.push('未识别到图纸技术要求：公差/粗糙度/表面处理按默认值计');

  const holesSummary = holes.map((h) => `${h.count}×Ø${h.d}${h.depth ? '×' + h.depth : ''}`).join('，');

  return {
    fileName,
    mode,
    has3d, hasDxf,
    bbox: bbox ? { min: bbox.min, max: bbox.max, size } : null,
    volume, area, triCount, faceCount,
    sheet: {
      isSheet,
      thickness: +(+thickness).toFixed(2),
      cutLength: +(+cutLength).toFixed(1),
      pierceCount,
      flatArea: Math.round(flatArea),
      bendCount,
      bendRadius: +(+bendRadius).toFixed(2),
    },
    holes,
    holeCount: holes.reduce((s, h) => s + h.count, 0),
    holesSummary,
    tapGroups,
    tapCount,
    dxf: dxf ? {
      circleCount: dxf.circles.length,
      polylineCount: dxf.polylines.length,
      lineCount: dxf.lines.length,
      arcCount: dxf.arcs.length,
      bendLines: dxf.bendLines,
      texts: dxf.texts.map((t) => t.text).slice(0, 40),
      layers: [...dxf.layers],
      bbox: dxf.bbox,
      cutLength: dxf.cutLength,
      outerArea: dxf.outerArea,
    } : null,
    drawing: drawing ? { matches: drawing.matches || [], textPreview: (drawing.text || '').slice(0, 1200) } : null,
    suggest,
    notes,
    parts: parts.length,
  };
}
