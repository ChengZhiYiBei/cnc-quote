/**
 * 轻量 3D 零件预览器（零依赖）
 * - 首选 WebGL（双面平直法线着色 + 可选网格线框 + 轮廓环境光），不可用时退回 Canvas2D 画家算法。
 * - 交互：左键拖动旋转 · 滚轮缩放 · 右键 / Shift+左键平移 · 双击复位；键盘方向键旋转、+/- 缩放、0 复位。
 * - 对外：createViewer3D(container, model, opts) -> { destroy, resize, reset, setAutoRotate, setWireframe, engine, stats }
 */

const FOV = (30 * Math.PI) / 180;
const TAN_HALF = Math.tan(FOV / 2);
const MAX_TRIS = 300000;
const MAX_EDGES = 220000;
const MAX_TRIS_2D = 14000;

const INITIAL_VIEW = { yaw: -0.86, pitch: 0.42, dist: 3.6, tx: 0, ty: 0, tz: 0 }; // 3.6 ≈ 单位球在 30° 视场下完整入镜（半高约 0.96）

/* ---------------- 数学 ---------------- */
function sub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
function cross(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
function normalize(v) { const l = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l]; }
function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }

function mat4Perspective(fovy, aspect, near, far) {
  const f = 1 / Math.tan(fovy / 2);
  const nf = 1 / (near - far);
  return new Float32Array([
    f / aspect, 0, 0, 0,
    0, f, 0, 0,
    0, 0, (far + near) * nf, -1,
    0, 0, 2 * far * near * nf, 0,
  ]);
}
function mat4LookAt(eye, center, up) {
  const z = normalize(sub(eye, center));
  const x = normalize(cross(up, z));
  const y = cross(z, x);
  return new Float32Array([
    x[0], y[0], z[0], 0,
    x[1], y[1], z[1], 0,
    x[2], y[2], z[2], 0,
    -(x[0] * eye[0] + x[1] * eye[1] + x[2] * eye[2]),
    -(y[0] * eye[0] + y[1] * eye[1] + y[2] * eye[2]),
    -(z[0] * eye[0] + z[1] * eye[1] + z[2] * eye[2]),
    1,
  ]);
}
function mat4Mul(a, b) {
  const out = new Float32Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
    }
  }
  return out;
}

/* ---------------- 几何预处理：归一化到单位球 + 三角面汤 + 去重边集 ---------------- */
function buildGeometry(model) {
  const meshes = (model && model.meshes) || [];
  let totalTris = 0;
  let mnx = Infinity, mny = Infinity, mnz = Infinity, mxx = -Infinity, mxy = -Infinity, mxz = -Infinity;
  for (const m of meshes) {
    if (!m || !m.positions || !m.indices) continue;
    const p = m.positions;
    for (let i = 0; i + 2 < p.length; i += 3) {
      const x = p[i], y = p[i + 1], z = p[i + 2];
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
      if (x < mnx) mnx = x; if (x > mxx) mxx = x;
      if (y < mny) mny = y; if (y > mxy) mxy = y;
      if (z < mnz) mnz = z; if (z > mxz) mxz = z;
    }
    totalTris += Math.floor(m.indices.length / 3);
  }
  if (!totalTris || !Number.isFinite(mnx)) return null;
  const cx = (mnx + mxx) / 2, cy = (mny + mxy) / 2, cz = (mnz + mxz) / 2;
  const radius = Math.max(1e-9, 0.5 * Math.hypot(mxx - mnx, mxy - mny, mxz - mnz));
  const s = 1 / radius;

  const stride = Math.max(1, Math.ceil(totalTris / MAX_TRIS));
  const triPos = [];
  const triNor = [];
  const linePos = [];
  const vertMap = new Map();
  const edgeSet = new Set();
  let tris = 0;

  for (const m of meshes) {
    if (!m || !m.positions || !m.indices) continue;
    const p = m.positions;
    const idx = m.indices;
    const nTri = Math.floor(idx.length / 3);
    let local = 0;
    for (let t = 0; t < nTri; t++, local++) {
      if (stride > 1 && local % stride !== 0) continue;
      const i0 = idx[t * 3] * 3, i1 = idx[t * 3 + 1] * 3, i2 = idx[t * 3 + 2] * 3;
      if (i0 + 2 >= p.length || i1 + 2 >= p.length || i2 + 2 >= p.length) continue;
      let ax = (p[i0] - cx) * s, ay = (p[i0 + 1] - cy) * s, az = (p[i0 + 2] - cz) * s;
      let bx = (p[i1] - cx) * s, by = (p[i1 + 1] - cy) * s, bz = (p[i1 + 2] - cz) * s;
      let dx = (p[i2] - cx) * s, dy = (p[i2 + 1] - cy) * s, dz = (p[i2 + 2] - cz) * s;
      const ux = bx - ax, uy = by - ay, uz = bz - az;
      const vx = dx - ax, vy = dy - ay, vz = dz - az;
      let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const nl = Math.hypot(nx, ny, nz);
      if (nl < 1e-12) continue; // 退化三角形
      nx /= nl; ny /= nl; nz /= nl;
      triPos.push(ax, ay, az, bx, by, bz, dx, dy, dz);
      triNor.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
      tris++;

      // 线框边：按量化坐标去重（跨网格合并顶点）
      if (linePos.length / 3 < MAX_EDGES * 2 && (tris < 60000)) {
        const ids = [0, 0, 0];
        const pts = [ax, ay, az, bx, by, bz, dx, dy, dz];
        for (let k = 0; k < 3; k++) {
          const key = Math.round(pts[k * 3] * 4000) + ',' + Math.round(pts[k * 3 + 1] * 4000) + ',' + Math.round(pts[k * 3 + 2] * 4000);
          let id = vertMap.get(key);
          if (id == null) { id = vertMap.size; vertMap.set(key, id); }
          ids[k] = id;
        }
        for (let k = 0; k < 3; k++) {
          const a = ids[k], b = ids[(k + 1) % 3];
          if (a === b) continue;
          const ek = a < b ? a + ':' + b : b + ':' + a;
          if (edgeSet.has(ek)) continue;
          edgeSet.add(ek);
          linePos.push(pts[k * 3], pts[k * 3 + 1], pts[k * 3 + 2], pts[((k + 1) % 3) * 3], pts[((k + 1) % 3) * 3 + 1], pts[((k + 1) % 3) * 3 + 2]);
          if (linePos.length / 3 >= MAX_EDGES * 2) break;
        }
      }
    }
  }
  if (!tris) return null;
  return {
    triPos: new Float32Array(triPos),
    triNor: new Float32Array(triNor),
    linePos: new Float32Array(linePos),
    tris,
    lineVerts: linePos.length / 3,
    meshes: meshes.length,
    dims: [(mxx - mnx) / 10, (mxy - mny) / 10, (mxz - mnz) / 10],
  };
}

/* ---------------- 共享相机状态与交互 ---------------- */
function createOrbit(canvas, onChange) {
  const view = { ...INITIAL_VIEW };
  const cur = { ...INITIAL_VIEW };
  const vel = { yaw: 0, pitch: 0 };
  let dragging = null; // { mode:'rotate'|'pan', x, y, t }
  let pointers = new Map();
  let pinch = null;
  let raf = 0;
  let last = 0;
  let autoRotate = false;
  let destroyed = false;
  const reduce = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  function start() {
    if (raf || destroyed) return;
    last = performance.now();
    raf = requestAnimationFrame(tick);
  }
  function stop() {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
  }
  function moving() {
    if (autoRotate) return true;
    if (dragging) return true;
    if (Math.abs(vel.yaw) > 1e-3 || Math.abs(vel.pitch) > 1e-3) return true;
    const e = 1e-4;
    return Math.abs(cur.yaw - view.yaw) > e || Math.abs(cur.pitch - view.pitch) > e || Math.abs(cur.dist - view.dist) > e
      || Math.abs(cur.tx - view.tx) > e || Math.abs(cur.ty - view.ty) > e || Math.abs(cur.tz - view.tz) > e;
  }
  function tick(now) {
    raf = 0;
    if (destroyed) return;
    const dt = Math.min(0.05, Math.max(0.001, (now - last) / 1000));
    last = now;
    if (autoRotate && !dragging) view.yaw += dt * 0.55;
    if (!dragging) {
      if (Math.abs(vel.yaw) > 1e-4 || Math.abs(vel.pitch) > 1e-4) {
        view.yaw += vel.yaw * dt;
        view.pitch = clamp(view.pitch + vel.pitch * dt, -1.45, 1.45);
        const decay = Math.exp(-dt * (reduce ? 14 : 4.6));
        vel.yaw *= decay; vel.pitch *= decay;
        if (Math.abs(vel.yaw) < 2e-3) vel.yaw = 0;
        if (Math.abs(vel.pitch) < 2e-3) vel.pitch = 0;
      }
    }
    const k = 1 - Math.exp(-dt * (reduce ? 40 : 16));
    let changed = false;
    for (const key of ['yaw', 'pitch', 'dist', 'tx', 'ty', 'tz']) {
      const d = view[key] - cur[key];
      if (Math.abs(d) > 1e-5) { cur[key] += d * k; changed = true; } else cur[key] = view[key];
    }
    if (changed || moving()) onChange(cur);
    if (moving()) start();
  }
  function wake() { start(); }

  function panBy(dx, dy) {
    const dir = [Math.cos(cur.pitch) * Math.cos(cur.yaw), Math.cos(cur.pitch) * Math.sin(cur.yaw), Math.sin(cur.pitch)];
    const right = [-Math.sin(cur.yaw), Math.cos(cur.yaw), 0];
    const up = cross(dir, right);
    const h = canvas.clientHeight || 300;
    const k = (2 * cur.dist * TAN_HALF) / h;
    view.tx -= right[0] * dx * k - up[0] * dy * k;
    view.ty -= right[1] * dx * k - up[1] * dy * k;
    view.tz -= right[2] * dx * k - up[2] * dy * k;
    // 限幅，避免把模型拖丢
    const lim = 3;
    view.tx = clamp(view.tx, -lim, lim); view.ty = clamp(view.ty, -lim, lim); view.tz = clamp(view.tz, -lim, lim);
  }
  function rotateBy(dx, dy) {
    view.yaw -= dx * 0.0085;
    view.pitch = clamp(view.pitch + dy * 0.0085, -1.45, 1.45);
  }
  function zoomBy(factor) {
    view.dist = clamp(view.dist * factor, 0.55, 9);
  }
  function reset() {
    Object.assign(view, INITIAL_VIEW);
    vel.yaw = 0; vel.pitch = 0;
    wake();
  }

  function onPointerDown(e) {
    if (e.pointerType === 'mouse' && e.button !== 0 && e.button !== 2 && e.button !== 1) return;
    e.preventDefault();
    try { canvas.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    canvas.focus({ preventScroll: true });
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    vel.yaw = 0; vel.pitch = 0;
    if (pointers.size === 2) {
      const pts = [...pointers.values()];
      pinch = { d: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y), mx: (pts[0].x + pts[1].x) / 2, my: (pts[0].y + pts[1].y) / 2 };
      dragging = null;
    } else {
      pinch = null;
      const pan = e.button === 2 || e.button === 1 || e.shiftKey;
      dragging = { mode: pan ? 'pan' : 'rotate', x: e.clientX, y: e.clientY, px: e.clientX, py: e.clientY, t: performance.now() };
      canvas.classList.add('dragging');
      if (pan) canvas.classList.add('panning');
    }
    wake();
  }
  function onPointerMove(e) {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 2 && pinch) {
      const pts = [...pointers.values()];
      const d = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      const mx = (pts[0].x + pts[1].x) / 2, my = (pts[0].y + pts[1].y) / 2;
      if (pinch.d > 4 && d > 4) zoomBy(pinch.d / d);
      panBy(mx - pinch.mx, my - pinch.my);
      pinch = { d, mx, my };
      wake();
      return;
    }
    if (!dragging) return;
    const dx = e.clientX - dragging.x, dy = e.clientY - dragging.y;
    dragging.x = e.clientX; dragging.y = e.clientY;
    if (dragging.mode === 'rotate') {
      rotateBy(dx, dy);
      const now = performance.now();
      const dt = Math.max(0.008, (now - dragging.t) / 1000);
      dragging.t = now;
      vel.yaw = clamp((-dx * 0.0085) / dt, -7, 7);
      vel.pitch = clamp((dy * 0.0085) / dt, -5, 5);
    } else {
      panBy(dx, dy);
    }
    wake();
  }
  function endPointer(e) {
    if (!pointers.has(e.pointerId)) return;
    pointers.delete(e.pointerId);
    try { canvas.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    if (pointers.size < 2) pinch = null;
    if (pointers.size === 0) {
      const wasRotate = dragging && dragging.mode === 'rotate';
      dragging = null;
      canvas.classList.remove('dragging', 'panning');
      if (wasRotate && e.pointerType !== 'mouse') { vel.yaw = 0; vel.pitch = 0; }
      wake();
    } else if (pointers.size === 1) {
      const [p] = [...pointers.values()];
      dragging = { mode: 'rotate', x: p.x, y: p.y, t: performance.now() };
    }
  }
  function onWheel(e) {
    e.preventDefault();
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 240 : 1;
    zoomBy(Math.exp(e.deltaY * unit * 0.0012));
    vel.yaw = 0; vel.pitch = 0;
    wake();
  }
  function onDblClick(e) { e.preventDefault(); reset(); }
  function onContextMenu(e) { e.preventDefault(); }
  function onKey(e) {
    let used = true;
    if (e.key === 'ArrowLeft') view.yaw += 0.2;
    else if (e.key === 'ArrowRight') view.yaw -= 0.2;
    else if (e.key === 'ArrowUp') view.pitch = clamp(view.pitch + 0.14, -1.45, 1.45);
    else if (e.key === 'ArrowDown') view.pitch = clamp(view.pitch - 0.14, -1.45, 1.45);
    else if (e.key === '+' || e.key === '=') zoomBy(0.88);
    else if (e.key === '-' || e.key === '_') zoomBy(1.14);
    else if (e.key === '0') reset();
    else used = false;
    if (used) { e.preventDefault(); wake(); }
  }

  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', endPointer);
  canvas.addEventListener('pointercancel', endPointer);
  canvas.addEventListener('lostpointercapture', (e) => { if (pointers.has(e.pointerId)) endPointer(e); });
  canvas.addEventListener('wheel', onWheel, { passive: false });
  canvas.addEventListener('dblclick', onDblClick);
  canvas.addEventListener('contextmenu', onContextMenu);
  canvas.addEventListener('keydown', onKey);

  return {
    cur,
    view,
    setAutoRotate(v) { autoRotate = !!v; if (!v) view.yaw = cur.yaw; wake(); },
    reset,
    wake,
    redraw() { onChange(cur); },
    start,
    destroy() {
      destroyed = true;
      stop();
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', endPointer);
      canvas.removeEventListener('pointercancel', endPointer);
      canvas.removeEventListener('wheel', onWheel);
      canvas.removeEventListener('dblclick', onDblClick);
      canvas.removeEventListener('contextmenu', onContextMenu);
      canvas.removeEventListener('keydown', onKey);
    },
  };
}

/* ---------------- WebGL 渲染器 ---------------- */
const VERT_SRC = `
attribute vec3 aPos;
attribute vec3 aNor;
uniform mat4 uMVP;
uniform mat4 uMV;
varying vec3 vNor;
varying vec3 vView;
void main() {
  vNor = mat3(uMV) * aNor;
  vec4 p = uMV * vec4(aPos, 1.0);
  vView = -p.xyz;
  gl_Position = uMVP * vec4(aPos, 1.0);
}`;
const FRAG_SRC = `
precision mediump float;
varying vec3 vNor;
varying vec3 vView;
uniform vec3 uColor;
uniform float uMode;
void main() {
  if (uMode > 0.5) {
    gl_FragColor = vec4(uColor, 1.0);
    return;
  }
  vec3 N = normalize(vNor);
  vec3 V = normalize(vView);
  vec3 L1 = normalize(vec3(-0.42, 0.62, 0.86));
  vec3 L2 = normalize(vec3(0.78, -0.42, 0.46));
  float d1 = dot(N, L1);
  float d2 = dot(N, L2);
  float s1 = d1 >= 0.0 ? d1 : -d1 * 0.28;
  float s2 = d2 >= 0.0 ? d2 : -d2 * 0.18;
  float fres = pow(1.0 - clamp(abs(dot(N, V)), 0.0, 1.0), 2.6);
  vec3 col = uColor * (0.30 + 0.66 * s1 + 0.16 * s2) + vec3(0.82, 0.88, 1.0) * (fres * 0.22);
  gl_FragColor = vec4(col, 1.0);
}`;

function compile(gl, type, src) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const msg = gl.getShaderInfoLog(sh);
    gl.deleteShader(sh);
    throw new Error('shader: ' + msg);
  }
  return sh;
}

function createGLRenderer(canvas, geo) {
  const gl = canvas.getContext('webgl2', { antialias: true, alpha: true, premultipliedAlpha: true })
    || canvas.getContext('webgl', { antialias: true, alpha: true, premultipliedAlpha: true });
  if (!gl) return null;
  let prog, loc;
  try {
    const vs = compile(gl, gl.VERTEX_SHADER, VERT_SRC);
    const fs = compile(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
    prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error('link: ' + gl.getProgramInfoLog(prog));
    loc = {
      aPos: gl.getAttribLocation(prog, 'aPos'),
      aNor: gl.getAttribLocation(prog, 'aNor'),
      uMVP: gl.getUniformLocation(prog, 'uMVP'),
      uMV: gl.getUniformLocation(prog, 'uMV'),
      uColor: gl.getUniformLocation(prog, 'uColor'),
      uMode: gl.getUniformLocation(prog, 'uMode'),
    };
  } catch (e) {
    return null;
  }
  const posBuf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
  gl.bufferData(gl.ARRAY_BUFFER, geo.triPos, gl.STATIC_DRAW);
  const norBuf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, norBuf);
  gl.bufferData(gl.ARRAY_BUFFER, geo.triNor, gl.STATIC_DRAW);
  const lineBuf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, lineBuf);
  gl.bufferData(gl.ARRAY_BUFFER, geo.linePos, gl.STATIC_DRAW);

  let wire = false;
  const color = [0.80, 0.835, 0.885];
  const lineColor = [0.23, 0.29, 0.37];
  let lost = false;

  function draw(view) {
    if (lost || gl.isContextLost()) return;
    const w = canvas.width, h = canvas.height;
    if (!w || !h) return;
    const dir = [Math.cos(view.pitch) * Math.cos(view.yaw), Math.cos(view.pitch) * Math.sin(view.yaw), Math.sin(view.pitch)];
    const target = [view.tx, view.ty, view.tz];
    const eye = [target[0] + view.dist * dir[0], target[1] + view.dist * dir[1], target[2] + view.dist * dir[2]];
    const mv = mat4LookAt(eye, target, [0, 0, 1]);
    const proj = mat4Perspective(FOV, w / h, 0.05, 40);
    const mvp = mat4Mul(proj, mv);

    gl.viewport(0, 0, w, h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.disable(gl.CULL_FACE);
    gl.useProgram(prog);
    gl.uniformMatrix4fv(loc.uMVP, false, mvp);
    gl.uniformMatrix4fv(loc.uMV, false, mv);

    gl.enableVertexAttribArray(loc.aPos);
    gl.enableVertexAttribArray(loc.aNor);
    gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
    gl.vertexAttribPointer(loc.aPos, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, norBuf);
    gl.vertexAttribPointer(loc.aNor, 3, gl.FLOAT, false, 0, 0);

    gl.uniform3f(loc.uColor, color[0], color[1], color[2]);
    gl.uniform1f(loc.uMode, 0);
    if (wire) { gl.enable(gl.POLYGON_OFFSET_FILL); gl.polygonOffset(1.0, 1.0); }
    else gl.disable(gl.POLYGON_OFFSET_FILL);
    gl.drawArrays(gl.TRIANGLES, 0, geo.tris * 3);

    if (wire && geo.lineVerts) {
      gl.disable(gl.POLYGON_OFFSET_FILL);
      gl.disableVertexAttribArray(loc.aNor);
      gl.bindBuffer(gl.ARRAY_BUFFER, lineBuf);
      gl.vertexAttribPointer(loc.aPos, 3, gl.FLOAT, false, 0, 0);
      gl.uniform3f(loc.uColor, lineColor[0], lineColor[1], lineColor[2]);
      gl.uniform1f(loc.uMode, 1);
      gl.drawArrays(gl.LINES, 0, geo.lineVerts);
      gl.enableVertexAttribArray(loc.aNor);
    }
  }

  canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); lost = true; });

  return {
    engine: 'webgl',
    draw,
    setWire(v) { wire = !!v; },
    destroy() {
      try {
        const ext = gl.getExtension('WEBGL_lose_context');
        if (ext) ext.loseContext();
      } catch { /* ignore */ }
    },
  };
}

/* ---------------- Canvas2D 兜底渲染器（画家算法） ---------------- */
function create2DRenderer(canvas, geo) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const step = Math.max(1, Math.ceil(geo.tris / MAX_TRIS_2D));
  const src = geo.triPos, nor = geo.triNor;
  const tris = [];
  for (let t = 0; t < geo.tris; t += step) {
    tris.push({
      p: [src[t * 9], src[t * 9 + 1], src[t * 9 + 2], src[t * 9 + 3], src[t * 9 + 4], src[t * 9 + 5], src[t * 9 + 6], src[t * 9 + 7], src[t * 9 + 8]],
      n: [nor[t * 9], nor[t * 9 + 1], nor[t * 9 + 2]],
      c: [(src[t * 9] + src[t * 9 + 3] + src[t * 9 + 6]) / 3, (src[t * 9 + 1] + src[t * 9 + 4] + src[t * 9 + 7]) / 3, (src[t * 9 + 2] + src[t * 9 + 5] + src[t * 9 + 8]) / 3],
    });
  }
  let wire = false;
  const L = normalize([-0.42, 0.62, 0.86]);

  function draw(view) {
    const w = canvas.width, h = canvas.height;
    if (!w || !h) return;
    ctx.clearRect(0, 0, w, h);
    const cy = Math.cos(view.yaw), sy = Math.sin(view.yaw);
    const cp = Math.cos(view.pitch), sp = Math.sin(view.pitch);
    // 相机基：dir（target->eye）、right、up
    const dir = [cp * cy, cp * sy, sp];
    const right = [-sy, cy, 0];
    const up = cross(dir, right);
    const dist = view.dist;
    const f = (h / 2) / TAN_HALF;
    const cx = w / 2, cyc = h / 2;
    const tgt = [view.tx, view.ty, view.tz];
    const list = [];
    for (const t of tris) {
      // 旋转到相机坐标系：x=right, y=up, z=dir（+z 朝相机）
      const proj = [];
      let zsum = 0, ok = true;
      for (let k = 0; k < 3; k++) {
        const x = t.p[k * 3] - tgt[0], y = t.p[k * 3 + 1] - tgt[1], z = t.p[k * 3 + 2] - tgt[2];
        const vx = x * right[0] + y * right[1] + z * right[2];
        const vy = x * up[0] + y * up[1] + z * up[2];
        const vz = x * dir[0] + y * dir[1] + z * dir[2];
        const d = dist - vz; // 到相机平面距离
        if (d < 0.06) { ok = false; break; }
        const s = f / d;
        proj.push(cx + vx * s, cyc - vy * s);
        zsum += d;
      }
      if (!ok) continue;
      const nx = t.n[0] * right[0] + t.n[1] * right[1] + t.n[2] * right[2];
      const ny = t.n[0] * up[0] + t.n[1] * up[1] + t.n[2] * up[2];
      const nz = t.n[0] * dir[0] + t.n[1] * dir[1] + t.n[2] * dir[2];
      const d = nx * L[0] + ny * L[1] + nz * L[2];
      const sh = 0.34 + 0.66 * (d >= 0 ? d : -d * 0.28);
      list.push({ z: zsum / 3, proj, r: Math.min(255, Math.round(204 * sh + 26)), g: Math.min(255, Math.round(212 * sh + 26)), b: Math.min(255, Math.round(226 * sh + 28)) });
    }
    list.sort((a, b) => b.z - a.z);
    for (const t of list) {
      const [x0, y0, x1, y1, x2, y2] = t.proj;
      ctx.beginPath();
      ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.lineTo(x2, y2); ctx.closePath();
      const fill = `rgb(${t.r},${t.g},${t.b})`;
      ctx.fillStyle = fill;
      ctx.fill();
      if (wire) { ctx.strokeStyle = 'rgba(58,74,94,.55)'; ctx.lineWidth = Math.max(0.6, w / 1400); ctx.stroke(); }
      else { ctx.strokeStyle = fill; ctx.lineWidth = 0.6; ctx.stroke(); }
    }
  }
  return { engine: 'canvas2d', draw, setWire(v) { wire = !!v; }, destroy() {} };
}

/* ---------------- 对外入口 ---------------- */
export function createViewer3D(container, model, opts = {}) {
  const canvas = document.createElement('canvas');
  canvas.className = 'pv3d-canvas';
  canvas.tabIndex = 0;
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', `3D 模型预览：${opts.label || '零件'}。拖动旋转，滚轮缩放，右键或 Shift 拖动平移，双击复位。`);
  container.innerHTML = '';
  container.appendChild(canvas);

  const geo = opts.geo || buildGeometry(model);
  if (!geo) {
    container.innerHTML = '<div class="pv-empty">该模型没有可显示的三角网格</div>';
    return { destroy() {}, resize() {}, reset() {}, setAutoRotate() {}, setWireframe() {}, engine: 'none', stats: null };
  }

  const glr = createGLRenderer(canvas, geo);
  const renderer = glr || create2DRenderer(canvas, geo);
  canvas.dataset.engine = renderer.engine;
  canvas.dataset.tris = String(geo.tris);

  let dpr = 1;
  function fit() {
    const rect = container.getBoundingClientRect();
    const w = Math.max(80, Math.round(rect.width || 320));
    const h = Math.max(80, Math.round(rect.height || 220));
    dpr = Math.min(2, window.devicePixelRatio || 1);
    const cw = Math.round(w * dpr), ch = Math.round(h * dpr);
    if (canvas.width !== cw || canvas.height !== ch) {
      canvas.width = cw; canvas.height = ch;
      canvas.style.width = w + 'px'; canvas.style.height = h + 'px';
    }
  }
  fit();

  let wire = false;
  let autoRotate = false;
  const orbit = createOrbit(canvas, (cur) => renderer.draw(cur));

  const ro = typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => { if (canvas.isConnected) { fit(); renderer.draw(orbit.cur); } })
    : null;
  if (ro) ro.observe(container);
  const onWinResize = () => { fit(); renderer.draw(orbit.cur); };
  window.addEventListener('resize', onWinResize);

  // 首帧：若布局尚未完成再补一帧
  orbit.redraw();
  requestAnimationFrame(() => { if (canvas.isConnected) { fit(); orbit.redraw(); } });
  if (autoRotate) orbit.setAutoRotate(true);

  const api = {
    engine: renderer.engine,
    stats: { tris: geo.tris, lineVerts: geo.lineVerts, meshes: geo.meshes, dims: geo.dims },
    setWireframe(v) { wire = !!v; renderer.setWire(v); orbit.wake(); },
    setAutoRotate(v) { autoRotate = !!v; orbit.setAutoRotate(autoRotate); },
    reset() { orbit.reset(); },
    resize() { fit(); renderer.draw(orbit.cur); },
    destroy() {
      try { orbit.destroy(); } catch { /* ignore */ }
      if (ro) ro.disconnect();
      window.removeEventListener('resize', onWinResize);
      try { renderer.destroy(); } catch { /* ignore */ }
      container.innerHTML = '';
    },
  };
  container.__pvViewer = api;
  return api;
}

export { buildGeometry };
