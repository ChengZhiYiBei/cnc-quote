/**
 * 网格几何分析：包围盒 / 体积 / 表面积 / 圆柱面检测（孔、折弯、圆角）
 * 所有长度单位 mm，面积 mm²，体积 mm³
 */

export function computeBounds(positions) {
  let minx = Infinity, miny = Infinity, minz = Infinity;
  let maxx = -Infinity, maxy = -Infinity, maxz = -Infinity;
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i], y = positions[i + 1], z = positions[i + 2];
    if (x < minx) minx = x; if (x > maxx) maxx = x;
    if (y < miny) miny = y; if (y > maxy) maxy = y;
    if (z < minz) minz = z; if (z > maxz) maxz = z;
  }
  if (!isFinite(minx)) return { min: [0, 0, 0], max: [0, 0, 0], size: [0, 0, 0], center: [0, 0, 0] };
  return {
    min: [minx, miny, minz],
    max: [maxx, maxy, maxz],
    size: [maxx - minx, maxy - miny, maxz - minz],
    center: [(minx + maxx) / 2, (miny + maxy) / 2, (minz + maxz) / 2],
  };
}

/**
 * 网格基础统计
 * @returns {{bbox, volume:number, area:number, triCount:number, degenerate:number}}
 */
export function meshStats(positions, indices) {
  const triCount = Math.floor(indices.length / 3);
  let area = 0, volume = 0, degenerate = 0;
  for (let t = 0; t < triCount; t++) {
    const ia = indices[t * 3] * 3, ib = indices[t * 3 + 1] * 3, ic = indices[t * 3 + 2] * 3;
    const ax = positions[ia], ay = positions[ia + 1], az = positions[ia + 2];
    const bx = positions[ib], by = positions[ib + 1], bz = positions[ib + 2];
    const cx = positions[ic], cy = positions[ic + 1], cz = positions[ic + 2];
    const ux = bx - ax, uy = by - ay, uz = bz - az;
    const vx = cx - ax, vy = cy - ay, vz = cz - az;
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz);
    const a = len / 2;
    if (a < 1e-12) { degenerate++; continue; }
    area += a;
    volume += (ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx)) / 6;
  }
  return {
    bbox: computeBounds(positions),
    volume: Math.abs(volume),
    area,
    triCount,
    degenerate,
  };
}

function solve3(M, b) {
  // 3x3 线性方程，Cramer
  const [a, b1, c] = M[0], [d, e, f] = M[1], [g, h, i] = M[2];
  const det = a * (e * i - f * h) - b1 * (d * i - f * g) + c * (d * h - e * g);
  if (Math.abs(det) < 1e-12) return null;
  const x = (b[0] * (e * i - f * h) - b1 * (b[1] * i - f * b[2]) + c * (b[1] * h - e * b[2])) / det;
  const y = (a * (b[1] * i - f * b[2]) - b[0] * (d * i - f * g) + c * (d * b[2] - b[1] * g)) / det;
  const z = (a * (e * b[2] - b[1] * h) - b1 * (d * b[2] - b[1] * g) + b[0] * (d * h - e * g)) / det;
  return [x, y, z];
}

/**
 * 圆柱面检测
 * @returns {Array<{axis:number,cx:number,cy:number,r:number,d:number,extent:number,coverage:number,inward:boolean,kind:'hole'|'boss'|'bend'|'fillet',tris:number}>}
 */
export function detectCylinders(positions, indices, opts = {}) {
  const maxTris = opts.maxTris || 400000;
  const triCount = Math.min(Math.floor(indices.length / 3), maxTris);
  const found = [];
  const normals = new Float32Array(triCount * 3);
  const areas = new Float32Array(triCount);
  const centroids = new Float32Array(triCount * 3);
  const axFlags = new Uint8Array(triCount); // bit0/1/2：法向与 X/Y/Z 轴近似垂直（候选圆柱带）
  for (let t = 0; t < triCount; t++) {
    const ia = indices[t * 3] * 3, ib = indices[t * 3 + 1] * 3, ic = indices[t * 3 + 2] * 3;
    const ax = positions[ia], ay = positions[ia + 1], az = positions[ia + 2];
    const bx = positions[ib], by = positions[ib + 1], bz = positions[ib + 2];
    const cx = positions[ic], cy = positions[ic + 1], cz = positions[ic + 2];
    const ux = bx - ax, uy = by - ay, uz = bz - az;
    const vx = cx - ax, vy = cy - ay, vz = cz - az;
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const len = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
    const nnx = nx / len, nny = ny / len, nnz = nz / len;
    const i3 = t * 3;
    normals[i3] = nnx; normals[i3 + 1] = nny; normals[i3 + 2] = nnz;
    const a = len / 2;
    areas[t] = a;
    centroids[i3] = (ax + bx + cx) / 3; centroids[i3 + 1] = (ay + by + cy) / 3; centroids[i3 + 2] = (az + bz + cz) / 3;
    if (a >= 1e-9) {
      let f = 0;
      if (Math.abs(nnx) < 0.22) f |= 1;
      if (Math.abs(nny) < 0.22) f |= 2;
      if (Math.abs(nnz) < 0.22) f |= 4;
      axFlags[t] = f;
    }
  }

  // 顶点量化：只为候选三角（至少一个轴向处于候选带）的顶点建立「规范 id」。
  // 用开放寻址的数值表（Int32Array）替代字符串 Map，大网格（数十万三角面）快 3–4 倍。
  const nPos = Math.floor(positions.length / 3);
  const vcanon = new Int32Array(nPos).fill(-1);
  const cap = 1 << Math.ceil(Math.log2(Math.max(16, nPos * 2)));
  const mask = cap - 1;
  const table = new Int32Array(cap).fill(-1);
  const rep = new Int32Array(nPos).fill(-1);
  let nCanon = 0;
  const getCanon = (vi) => {
    if (vi < 0 || vi >= nPos) return -1;
    const c = vcanon[vi];
    if (c >= 0) return c;
    const p = vi * 3;
    const x = Math.round(positions[p] * 100), y = Math.round(positions[p + 1] * 100), z = Math.round(positions[p + 2] * 100);
    let h = (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) & mask;
    for (;;) {
      const id = table[h];
      if (id < 0) {
        table[h] = nCanon; rep[nCanon] = vi; vcanon[vi] = nCanon;
        return nCanon++;
      }
      const rp = rep[id] * 3;
      if (Math.round(positions[rp] * 100) === x && Math.round(positions[rp + 1] * 100) === y && Math.round(positions[rp + 2] * 100) === z) {
        vcanon[vi] = id;
        return id;
      }
      h = (h + 1) & mask;
    }
  };
  for (let t = 0; t < triCount; t++) {
    if (!axFlags[t]) continue;
    const i3 = t * 3;
    getCanon(indices[i3]); getCanon(indices[i3 + 1]); getCanon(indices[i3 + 2]);
  }
  const firstAt = new Int32Array(nCanon);
  const seenStamp = new Int32Array(nCanon);
  let stamp = 0;

  for (let axis = 0; axis < 3; axis++) {
    const bit = 1 << axis;
    const a1 = (axis + 1) % 3, a2 = (axis + 2) % 3;
    const cand = [];
    for (let t = 0; t < triCount; t++) if (axFlags[t] & bit) cand.push(t);
    if (cand.length < 4) continue;
    // 并查集：按规范顶点 id 连通
    const parent = new Int32Array(cand.length);
    for (let i = 0; i < parent.length; i++) parent[i] = i;
    const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
    const union = (x, y) => { x = find(x); y = find(y); if (x !== y) parent[x] = y; };
    firstAt.fill(-1);
    for (let ci = 0; ci < cand.length; ci++) {
      const t = cand[ci];
      for (let k = 0; k < 3; k++) {
        const cid = vcanon[indices[t * 3 + k]];
        if (cid < 0) continue;
        const prev = firstAt[cid];
        if (prev < 0) firstAt[cid] = ci;
        else union(ci, prev);
      }
    }
    const groups = new Map();
    for (let ci = 0; ci < cand.length; ci++) {
      const r = find(ci);
      let g = groups.get(r);
      if (!g) { g = []; groups.set(r, g); }
      g.push(cand[ci]);
    }
    for (const tris of groups.values()) {
      if (tris.length < 4) continue;
      // 去重顶点（按规范 id，同一位置只取一次）
      stamp++;
      const P = [];
      for (const t of tris) {
        for (let k = 0; k < 3; k++) {
          const cid = vcanon[indices[t * 3 + k]];
          if (cid < 0 || seenStamp[cid] === stamp) continue;
          seenStamp[cid] = stamp;
          const vi = indices[t * 3 + k] * 3;
          P.push([positions[vi], positions[vi + 1], positions[vi + 2]]);
        }
      }
      if (P.length < 4) continue;
      // 投影到 a1,a2 平面
      let su = 0, sv = 0, n = P.length;
      let emin = Infinity, emax = -Infinity;
      for (const p of P) {
        su += p[a1]; sv += p[a2];
        const e = p[axis];
        if (e < emin) emin = e; if (e > emax) emax = e;
      }
      const mu = su / n, mv = sv / n;
      let suu = 0, svv = 0, suv = 0;
      for (const p of P) { const du = p[a1] - mu, dv = p[a2] - mv; suu += du * du; svv += dv * dv; suv += du * dv; }
      // 共线性检查（平面投影为线段）
      const tr = suu + svv;
      const det2 = suu * svv - suv * suv;
      const disc = Math.sqrt(Math.max(0, tr * tr - 4 * det2));
      const l1 = (tr + disc) / 2, l2 = (tr - disc) / 2;
      if (l1 <= 0 || l2 / l1 < 0.02) continue;
      // Kasa 圆拟合
      let Su2 = 0, Sv2 = 0, Suv = 0, Su = 0, Sv = 0, Suz = 0, Svz = 0, Sz = 0;
      for (const p of P) {
        const u = p[a1] - mu, v = p[a2] - mv, z = u * u + v * v;
        Su2 += u * u; Sv2 += v * v; Suv += u * v; Su += u; Sv += v;
        Suz += u * z; Svz += v * z; Sz += z;
      }
      const sol = solve3([[Su2, Suv, Su], [Suv, Sv2, Sv], [Su, Sv, n]], [Suz, Svz, Sz]);
      let cx, cy, rMean;
      if (!sol) continue;
      // 圆方程: z = A u + B v + C → 圆心 (A/2, B/2), r² = C + cx² + cy²
      cx = mu + sol[0] / 2; cy = mv + sol[1] / 2;
      const r2 = sol[2] + (sol[0] * sol[0] + sol[1] * sol[1]) / 4;
      if (r2 <= 0) continue;
      rMean = Math.sqrt(r2);
      if (rMean < 0.4 || rMean > 400) continue;
      // 半径离散度
      let rmin = Infinity, rmax = -Infinity, rsum = 0;
      for (const p of P) {
        const du = p[a1] - cx, dv = p[a2] - cy;
        const rr = Math.sqrt(du * du + dv * dv);
        if (rr < rmin) rmin = rr; if (rr > rmax) rmax = rr; rsum += rr;
      }
      const rAvg = rsum / P.length;
      if (rAvg <= 0) continue;
      if ((rmax - rmin) / rAvg > 0.32) continue;
      // 角度覆盖
      const angs = P.map((p) => Math.atan2(p[a2] - cy, p[a1] - cx)).sort((x, y) => x - y);
      let maxGap = 0;
      for (let i = 0; i < angs.length; i++) {
        const cur = angs[i], nxt = i + 1 < angs.length ? angs[i + 1] : angs[0] + Math.PI * 2;
        const g = nxt - cur;
        if (g > maxGap) maxGap = g;
      }
      const coverage = 1 - maxGap / (Math.PI * 2);
      if (coverage < 0.12) continue;
      // 法向朝向：向内 → 孔
      let inwardScore = 0, wsum = 0;
      const c3 = [0, 0, 0];
      c3[a1] = cx; c3[a2] = cy;
      for (const t of tris) {
        const n1 = normals[t * 3 + a1], n2 = normals[t * 3 + a2];
        const d1 = cx - centroids[t * 3 + a1], d2 = cy - centroids[t * 3 + a2];
        const w = areas[t];
        inwardScore += (n1 * d1 + n2 * d2) * w;
        wsum += w;
      }
      inwardScore /= (wsum || 1);
      let kind;
      const extent = emax - emin;
      if (coverage >= 0.55) kind = inwardScore > 0 ? 'hole' : 'boss';
      else if (rAvg <= 15 && extent >= 3 * rAvg) kind = 'bend';
      else kind = 'fillet';
      if (kind === 'fillet') continue;
      found.push({
        axis, cx: +cx.toFixed(3), cy: +cy.toFixed(3), r: +rAvg.toFixed(3), d: +(rAvg * 2).toFixed(3),
        extent: +extent.toFixed(3), coverage: +coverage.toFixed(3), inward: inwardScore > 0,
        kind, tris: tris.length,
      });
    }
  }
  // 去重合并（同一圆柱被接缝拆成多片）
  const merged = [];
  const keyOf = (c) => `${c.axis}|${Math.round(c.cx * 5)}|${Math.round(c.cy * 5)}|${Math.round(c.r * 20)}|${c.kind}`;
  const map = new Map();
  for (const c of found) {
    const k = keyOf(c);
    const prev = map.get(k);
    if (prev) {
      prev.extent = Math.max(prev.extent, c.extent);
      prev.tris += c.tris;
    } else {
      const copy = { ...c };
      map.set(k, copy);
      merged.push(copy);
    }
  }
  return merged;
}

/**
 * 汇总几何特征
 */
export function analyzeMesh(positions, indices, opts = {}) {
  const stats = meshStats(positions, indices);
  const { bbox, volume, area, triCount } = stats;
  const cyls = detectCylinders(positions, indices, opts);
  const holes = [];
  for (const c of cyls) {
    if (c.kind !== 'hole') continue;
    if (c.r < 0.4 || c.r > 150) continue;
    holes.push({ d: +c.d.toFixed(1), depth: +c.extent.toFixed(1), axis: c.axis });
  }
  const bends = cyls.filter((c) => c.kind === 'bend');
  // 薄板估算：t ≈ 2V / A
  const tEst = area > 0 ? (2 * volume) / area : 0;
  const minDim = Math.min(...bbox.size);
  const maxDim = Math.max(...bbox.size) || 1;
  const isSheet = tEst > 0 && tEst <= 8 && tEst / maxDim < 0.2;
  return {
    bbox, volume, area, triCount,
    cylinders: cyls,
    holes,
    bends,
    sheet: { isSheet, thickness: +tEst.toFixed(2), minDim: +minDim.toFixed(2), maxDim: +maxDim.toFixed(2) },
  };
}
