/**
 * 网格格式解析：STL（二进制/ASCII）、OBJ、3MF
 * 统一输出 { meshes: [{ positions: Float32Array, indices: Uint32Array, name }] }
 */
import { unzipSync } from '../../vendor/fflate.js';

export function fromTriangleSoup(positions, name = 'mesh') {
  const idx = new Uint32Array(positions.length / 3);
  for (let i = 0; i < idx.length; i++) idx[i] = i;
  return { positions: positions instanceof Float32Array ? positions : new Float32Array(positions), indices: idx, name };
}

export function parseSTL(buf) {
  const dv = new DataView(buf);
  let binary = false;
  if (buf.byteLength >= 84) {
    const n = dv.getUint32(80, true);
    if (84 + n * 50 <= buf.byteLength + 2 && n > 0) binary = true;
  }
  if (binary) {
    const n = dv.getUint32(80, true);
    const positions = new Float32Array(n * 9);
    let off = 84;
    for (let i = 0; i < n; i++) {
      off += 12; // normal
      for (let k = 0; k < 9; k++) { positions[i * 9 + k] = dv.getFloat32(off, true); off += 4; }
      off += 2; // attr
    }
    return { meshes: [fromTriangleSoup(positions, 'stl')], format: 'stl' };
  }
  // ASCII
  const text = new TextDecoder('utf-8', { fatal: false }).decode(buf);
  const re = /vertex\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)/g;
  const nums = [];
  let m;
  while ((m = re.exec(text))) {
    nums.push(parseFloat(m[1]), parseFloat(m[2]), parseFloat(m[3]));
  }
  if (!nums.length) throw new Error('STL 解析失败：未找到顶点');
  return { meshes: [fromTriangleSoup(nums, 'stl')], format: 'stl' };
}

export function parseOBJ(text) {
  const verts = [];
  const positions = [];
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const s = line.trim();
    if (s.startsWith('v ')) {
      const p = s.split(/\s+/);
      verts.push([parseFloat(p[1]), parseFloat(p[2]), parseFloat(p[3])]);
    }
  }
  for (const line of lines) {
    const s = line.trim();
    if (!s.startsWith('f ')) continue;
    const parts = s.split(/\s+/).slice(1).map((t) => {
      const vi = parseInt(t.split('/')[0], 10);
      return vi > 0 ? vi - 1 : verts.length + vi;
    });
    for (let i = 2; i < parts.length; i++) {
      const a = verts[parts[0]], b = verts[parts[i - 1]], c = verts[parts[i]];
      if (!a || !b || !c) continue;
      positions.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    }
  }
  if (!positions.length) throw new Error('OBJ 解析失败：未找到面');
  return { meshes: [fromTriangleSoup(positions, 'obj')], format: 'obj' };
}

export function parse3MF(buf) {
  const files = unzipSync(new Uint8Array(buf));
  let modelKey = null;
  for (const k of Object.keys(files)) {
    if (/3dmodel\.model$/i.test(k) || /\.model$/i.test(k)) { modelKey = k; if (/3dmodel/i.test(k)) break; }
  }
  if (!modelKey) throw new Error('3MF 解析失败：未找到 3D 模型');
  const xml = new TextDecoder('utf-8').decode(files[modelKey]);
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  const parseNums = (s) => (s || '').trim().split(/\s+/).map(Number);
  const meshes = [];
  const objects = new Map();
  const objEls = doc.getElementsByTagName('object');
  for (let i = 0; i < objEls.length; i++) {
    const el = objEls[i];
    const vEl = el.getElementsByTagName('vertex');
    const tEl = el.getElementsByTagName('triangle');
    if (!vEl.length || !tEl.length) continue;
    const objVerts = [];
    for (let j = 0; j < vEl.length; j++) {
      objVerts.push([+vEl[j].getAttribute('x'), +vEl[j].getAttribute('y'), +vEl[j].getAttribute('z')]);
    }
    const tris = [];
    for (let j = 0; j < tEl.length; j++) {
      tris.push([+tEl[j].getAttribute('v1'), +tEl[j].getAttribute('v2'), +tEl[j].getAttribute('v3')]);
    }
    objects.set(el.getAttribute('id'), { verts: objVerts, tris });
  }
  // build 节点（带变换）
  const items = doc.getElementsByTagName('item');
  const addObject = (id, transform) => {
    const o = objects.get(id);
    if (!o) return;
    const positions = [];
    const indices = [];
    const base = 0;
    let m = transform || [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];
    for (const v of o.verts) {
      const x = v[0], y = v[1], z = v[2];
      positions.push(
        x * m[0] + y * m[3] + z * m[6] + m[9],
        x * m[1] + y * m[4] + z * m[7] + m[10],
        x * m[2] + y * m[5] + z * m[8] + m[11]
      );
    }
    for (const t of o.tris) indices.push(t[0] + base, t[1] + base, t[2] + base);
    meshes.push({ positions: new Float32Array(positions), indices: new Uint32Array(indices), name: '3mf' });
  };
  if (items.length) {
    for (let i = 0; i < items.length; i++) {
      const t = items[i].getAttribute('transform');
      addObject(items[i].getAttribute('objectid'), t ? parseNums(t) : null);
    }
  } else {
    for (const id of objects.keys()) addObject(id, null);
  }
  if (!meshes.length) throw new Error('3MF 解析失败：未找到网格');
  return { meshes, format: '3mf' };
}
