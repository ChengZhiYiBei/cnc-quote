// 大网格后台分析 Worker：把 analyzeMesh（体积/面积/圆柱面/孔/折弯识别）移出主线程，
// 避免几十万三角面的 STL/OBJ/3MF 在解析后卡住界面。
// 结果结构 = analyzeMesh 的返回值数组（每个 mesh 一项），由 features.js 的 analyzePart({ meshParts }) 直接使用。
import { analyzeMesh } from '../core/geometry.js';

self.onmessage = (e) => {
  const { id, meshes, opts } = e.data || {};
  try {
    const list = Array.isArray(meshes) ? meshes : [];
    const parts = list.map((m) => analyzeMesh(m.positions, m.indices, opts || { maxTris: 400000 }));
    self.postMessage({ id, ok: true, parts });
  } catch (err) {
    self.postMessage({ id, ok: false, error: String((err && err.message) || err) });
  }
};
