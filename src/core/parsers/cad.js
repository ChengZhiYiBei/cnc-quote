/**
 * STEP / IGES / BREP 解析：通过 occt-import-js (OpenCASCADE WASM)
 * 仅浏览器环境；WASM 与 JS 位于 src/vendor/
 */
let occtPromise = null;

function scriptBase() {
  return new URL('../../vendor/', import.meta.url).href;
}

async function loadOcct() {
  if (!occtPromise) {
    occtPromise = (async () => {
      if (!window.occtimportjs) {
        await new Promise((resolve, reject) => {
          const s = document.createElement('script');
          s.src = scriptBase() + 'occt-import-js.js';
          s.onload = resolve;
          s.onerror = () => reject(new Error('加载 CAD 解析内核失败（occt-import-js.js）'));
          document.head.appendChild(s);
        });
      }
      const mod = await window.occtimportjs({ locateFile: (f) => scriptBase() + f });
      return mod;
    })();
  }
  return occtPromise;
}

/**
 * @param {ArrayBuffer} buf
 * @param {'step'|'iges'|'brep'} format
 */
export async function parseCAD(buf, format) {
  const occt = await loadOcct();
  const params = {
    linearUnit: 'millimeter',
    linearDeflectionType: 'absolute_value',
    linearDeflection: 0.05,
    angularDeflection: 0.3,
  };
  const bytes = new Uint8Array(buf);
  let res;
  if (format === 'step' || format === 'stp') res = occt.ReadStepFile(bytes, params);
  else if (format === 'iges' || format === 'igs') res = occt.ReadIgesFile(bytes, params);
  else if (format === 'brep') res = occt.ReadBrepFile(bytes, params);
  else res = occt.ReadFile(format, bytes, params);
  if (!res || !res.success || !res.meshes || !res.meshes.length) {
    throw new Error('CAD 文件解析失败（STEP/IGES/BREP）');
  }
  const meshes = [];
  let faceCount = 0;
  for (const m of res.meshes) {
    const posArr = m.attributes && m.attributes.position && m.attributes.position.array;
    const idxArr = m.index && m.index.array;
    if (!posArr || !idxArr || !idxArr.length) continue;
    meshes.push({
      positions: posArr instanceof Float32Array ? posArr : new Float32Array(posArr),
      indices: idxArr instanceof Uint32Array ? idxArr : new Uint32Array(idxArr),
      name: m.name || 'cad',
    });
    if (Array.isArray(m.brep_faces)) faceCount += m.brep_faces.length;
  }
  if (!meshes.length) throw new Error('CAD 文件未包含可用网格');
  return { meshes, faceCount, format };
}
