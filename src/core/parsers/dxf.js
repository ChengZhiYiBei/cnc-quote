/**
 * ASCII DXF 解析（R12~2018 常见实体）
 * 提取：圆（孔）、多段线/直线/圆弧（切割轮廓）、文字、图层（折弯线）
 */

const SKIP_LAYER_RE = /(中心|中心线|CENTER|DASH|标注|DIM|辅助|HATCH|文字|TEXT|轴线|轴线层|隐藏|HIDDEN|虚线)/i;
const BEND_LAYER_RE = /(折弯|BEND|bend_line|bendline|折弯线)/i;

function num(v) { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; }

export function parseDXF(text) {
  const lines = String(text).split(/\r?\n/);
  const pairs = [];
  for (let i = 0; i < lines.length - 1; ) {
    const code = parseInt(lines[i].trim(), 10);
    if (Number.isNaN(code)) { i++; continue; }
    pairs.push([code, lines[i + 1].trim()]);
    i += 2;
  }
  // 提取 ENTITIES 段
  const blocks = [];
  let inEntities = false;
  let expectSectionName = false;
  for (let i = 0; i < pairs.length; i++) {
    const [c, v] = pairs[i];
    if (c === 0 && v === 'SECTION') { expectSectionName = true; continue; }
    if (expectSectionName && c === 2) { inEntities = (v === 'ENTITIES'); expectSectionName = false; continue; }
    if (!inEntities) continue;
    if (c === 0) {
      if (v === 'ENDSEC') { inEntities = false; continue; }
      blocks.push({ type: v, codes: [] });
    } else if (blocks.length) {
      blocks[blocks.length - 1].codes.push([c, v]);
    }
  }
  // 处理 POLYLINE + VERTEX
  const entities = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.type === 'SEQEND') continue;
    if (b.type === 'VERTEX') continue;
    if (b.type === 'POLYLINE') {
      const verts = [];
      let j = i + 1;
      while (j < blocks.length && blocks[j].type === 'VERTEX') {
        const vc = blocks[j].codes;
        verts.push([num(getCode(vc, 10)), num(getCode(vc, 20))]);
        j++;
      }
      const pl = { type: 'POLYLINE', layer: layerOf(b.codes), flags: Math.round(num(getCode(b.codes, 70))), points: verts };
      entities.push(pl);
      i = j - 1;
      continue;
    }
    entities.push(b);
  }

  const out = {
    circles: [], lines: [], polylines: [], arcs: [], texts: [],
    layers: new Set(), bendLines: 0, insertCount: 0,
    bbox: null, cutLength: 0, pierceCount: 0, outerArea: 0, closedContours: 0,
    profileArea: 0, skippedOnHoleLayer: 0,
  };
  let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
  const expand = (x, y) => { if (x < minx) minx = x; if (x > maxx) maxx = x; if (y < miny) miny = y; if (y > maxy) maxy = y; };

  for (const ent of entities) {
    const layer = layerOf(ent.codes) || '0';
    out.layers.add(layer);
    const skip = SKIP_LAYER_RE.test(layer);
    if (ent.type === 'LINE') {
      const x1 = num(getCode(ent.codes, 10)), y1 = num(getCode(ent.codes, 20));
      const x2 = num(getCode(ent.codes, 11)), y2 = num(getCode(ent.codes, 21));
      const len = Math.hypot(x2 - x1, y2 - y1);
      expand(x1, y1); expand(x2, y2);
      if (skip) continue;
      if (BEND_LAYER_RE.test(layer)) { out.bendLines++; continue; }
      out.lines.push({ x1, y1, x2, y2, len, layer });
      out.cutLength += len;
    } else if (ent.type === 'CIRCLE') {
      const x = num(getCode(ent.codes, 10)), y = num(getCode(ent.codes, 20)), r = num(getCode(ent.codes, 40));
      if (r <= 0) continue;
      expand(x - r, y - r); expand(x + r, y + r);
      if (skip) continue;
      out.circles.push({ x, y, r, d: 2 * r, layer });
    } else if (ent.type === 'ARC') {
      const x = num(getCode(ent.codes, 10)), y = num(getCode(ent.codes, 20)), r = num(getCode(ent.codes, 40));
      let a0 = num(getCode(ent.codes, 50)), a1 = num(getCode(ent.codes, 51));
      if (a1 <= a0) a1 += 360;
      const len = r * ((a1 - a0) * Math.PI / 180);
      expand(x - r, y - r); expand(x + r, y + r);
      if (skip) continue;
      out.arcs.push({ x, y, r, a0, a1, len, layer });
      out.cutLength += len;
    } else if (ent.type === 'LWPOLYLINE') {
      const points = [];
      let pend = null;
      for (const [c, v] of ent.codes) {
        if (c === 10) pend = [num(v), null];
        else if (c === 20 && pend) { pend[1] = num(v); points.push(pend); pend = null; }
      }
      if (points.length < 2) continue;
      const closed = (Math.round(num(getCode(ent.codes, 70))) & 1) === 1;
      for (const p of points) expand(p[0], p[1]);
      if (skip) continue;
      let len = 0;
      for (let k = 0; k < points.length - 1; k++) len += Math.hypot(points[k + 1][0] - points[k][0], points[k + 1][1] - points[k][1]);
      if (closed) len += Math.hypot(points[0][0] - points[points.length - 1][0], points[0][1] - points[points.length - 1][1]);
      if (BEND_LAYER_RE.test(layer)) { out.bendLines++; continue; }
      out.polylines.push({ points, closed, len, layer });
      out.cutLength += len;
      if (closed) { out.closedContours++; out.pierceCount++; const a = Math.abs(polyArea(points)); out.profileArea += a; out.outerArea = Math.max(out.outerArea, a); }
    } else if (ent.type === 'TEXT' || ent.type === 'MTEXT') {
      const t = String(getCode(ent.codes, 1) ?? '').replace(/\\[A-Za-z][^;]*;?/g, '').replace(/[{}]/g, '').trim();
      const x = num(getCode(ent.codes, 10)), y = num(getCode(ent.codes, 20));
      if (x || y) expand(x, y);
      if (t) out.texts.push({ text: t, layer });
    } else if (ent.type === 'INSERT') {
      out.insertCount++;
    }
  }
  // 汇总
  out.holeCircles = out.circles.map((c) => ({ d: +c.d.toFixed(2), r: c.r, x: c.x, y: c.y }));
  for (const c of out.circles) { out.cutLength += 2 * Math.PI * c.r; out.pierceCount++; out.profileArea += Math.PI * c.r * c.r; }
  if (minx < Infinity) {
    out.bbox = { min: [minx, miny], max: [maxx, maxy], w: maxx - minx, h: maxy - miny };
  }
  out.outerArea = Math.round(out.outerArea * 100) / 100;
  out.profileArea = Math.round(out.profileArea * 100) / 100;
  out.cutLength = Math.round(out.cutLength * 100) / 100;
  return out;
}

function getCode(codes, code) {
  for (const [c, v] of codes) if (c === code) return v;
  return null;
}
function layerOf(codes) {
  let layer = null;
  for (const [c, v] of codes) if (c === 8) layer = v;
  return layer;
}
function polyArea(pts) {
  let s = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    s += a[0] * b[1] - b[0] * a[1];
  }
  return s / 2;
}
