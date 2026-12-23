/**
 * 核价引擎：机加工（CNC 铣/车）与钣金（激光/冲压/折弯/焊接/铆接/表面处理）成本模型
 *
 * 口径（与参考站 FMSX 成本口径对齐，客户价另行加成）：
 *   · 材料费 = 毛坯质量 × 材料单价 × (1 + 损耗率)；材料按采购原价过手，不加管理费与利润
 *   · 加工费 = Σ(工序工时 × 设备费率) × 定额校准系数；设备费率含折旧/水电/刀具/操作工工资
 *   · 外协（表面处理/热处理）：整批计费，不足最低收费按最低收费，再摊到单件
 *   · 管理费 = 加工费 × 管理费率（只对加工费）
 *   · 利润不进入成本：客户价 = 单件成本 × 客户系数（默认 1.30），再计增值税
 *   · 成本区间 = 单件成本 × (1 ± (基准残差 12% + 资料不完整度 uncertainty))，宽度 > 45% 提示人工复核
 *   · 工艺路线比较：只换设备与装夹，不换工艺方法
 *
 * 产出：成本明细、工序列表（切削/辅助/合计/费率/成本）、工艺路线对比、批量价格、区间/置信度、待确认项
 */
import { MATERIALS, MACHINING, priceWithMarket } from './materials.js';

const r2 = (x) => Math.round(x * 100) / 100;
const r4 = (x) => Math.round(x * 10000) / 10000;
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));

export const QUOTE_DEFAULTS = {
  material: '45#钢',
  qty: 10,
  mode: 'auto',
  tolerance: 'IT9',
  roughness: 'Ra3.2',
  surface: [],
  heat: '无',
  blankMarginMM: null,
  manualMaterialPrice: null,
  includeTax: true,
  // 钣金/焊接附加项
  weldType: '氩弧焊',
  weldLength: 0,   // mm
  weldPoints: 0,   // 点焊点
  rivetCount: 0,   // 压铆/拉铆
  tapCount: null,  // 攻丝孔数（null → 图纸识别）
  drillHoleCount: 0,
  assemblyMin: 0,
  bendsOverride: null,
  thicknessOverride: null,
  holeCountOverride: null,
  qtyList: [1, 10, 50, 100, 500],
};

const TOL_FACTOR = { IT7: 1.4, IT8: 1.18, IT9: 1.0, IT10: 0.92, IT12: 0.85 };
const RA_FACTOR = { 'Ra0.8': 1.25, 'Ra1.6': 1.12, 'Ra3.2': 1.0, 'Ra6.3': 0.92, 'Ra12.5': 0.85 };

export const SURFACE_LIST = ['无', '喷砂', '喷塑', '阳极氧化', '电镀锌', '镀镍', '发黑', '钝化', '抛光'];
export const HEAT_LIST = ['无', '调质', '淬火', '渗碳', '氮化', '高频淬火', '正火', '退火'];
export const TOL_LIST = Object.keys(TOL_FACTOR);
export const RA_LIST = Object.keys(RA_FACTOR);

function machineRate(rates, key) {
  return (rates.machine[key] && rates.machine[key].rate) || 0;
}
function machineName(rates, key) {
  return (rates.machine[key] && rates.machine[key].name) || key;
}

/** 表面处理 / 热处理（整批计费 + 最低收费 → 单价摊到单件） */
function surfaceAndHeat({ rates, surface = [], heat = '无', areaM2, massKg, qty }) {
  const minCharge = Number(rates.overhead.outsourceMinOrder) || 0;
  const items = [];
  let cost = 0;
  const add = (name, basisText, unitAmt) => {
    if (!(unitAmt > 0)) return;
    let batch = unitAmt * qty;
    let minApplied = false;
    if (minCharge > 0 && batch < minCharge) { batch = minCharge; minApplied = true; }
    const per = batch / Math.max(1, qty);
    cost += per;
    items.push({
      name,
      unitAmt: r2(unitAmt),
      batch: r2(batch),
      amount: per,
      minApplied,
      detail: `${basisText} → 整批 ${qty} 件 ¥${r2(unitAmt * qty)}${minApplied ? `，不足最低收费 ¥${minCharge} 按最低计` : ''}，单件 ¥${r2(per)}`,
    });
  };
  for (const s of surface) {
    if (!s || s === '无') continue;
    const def = rates.surface[s];
    if (!def) continue;
    const perKg = /kg/.test(def.unit || '');
    add(s, perKg ? `按质量 ${r2(massKg)} kg × ${def.price} 元/kg` : `按表面积 ${r4(areaM2)} m² × ${def.price} 元/m²`,
      def.price * (perKg ? massKg : areaM2));
  }
  if (heat && heat !== '无') {
    const key = '热处理-' + heat;
    const def = rates.surface[key];
    if (def) add('热处理：' + heat, `按质量 ${r2(massKg)} kg × ${def.price} 元/kg`, def.price * massKg);
  }
  return { cost, items };
}

/** 把外协行插到包装/检验之前，并按 10 的步长重排序号 */
function finalizeOps(ops, items) {
  if (items.length) {
    let idx = ops.findIndex((o) => o.key === 'packaging');
    if (idx < 0) idx = ops.length;
    const ext = items.map((it, i) => ({
      key: 'external-' + i,
      name: `表面处理：${it.name}（外协）`,
      machine: '外协',
      cut: 0, aux: 0, min: 0,
      rate: null,
      cost: it.amount,
      basis: 'outsource',
      external: true,
      note: it.detail,
    }));
    ops.splice(idx, 0, ...ext);
  }
  ops.forEach((o, i) => { o.seq = (i + 1) * 10; });
  return ops;
}

/* ============ 机加工 ============ */

function buildMachining({ features, input, rates, mat, matPrice, route = 'standard' }) {
  const M = rates.machine;
  const T = rates.time;
  const oh = rates.overhead;
  const mc = MACHINING[mat.mrr] || MACHINING.steel;
  const qty = input.qty;

  const size = (features.bbox && features.bbox.size ? features.bbox.size.slice() : [100, 60, 20]).sort((a, b) => b - a);
  const [L, W, H] = size;
  const vol = Math.max(1, Number(features.volume) || L * W * H * 0.7);
  const area = Math.max(1, Number(features.area) || 2 * (L * W + L * H + W * H));
  const margin = (input.blankMarginMM != null && input.blankMarginMM !== '' && Number.isFinite(Number(input.blankMarginMM)))
    ? Number(input.blankMarginMM) : Number(rates.cnc.blankMarginMM ?? 2);
  const bx = L + 2 * margin, by = W + 2 * margin, bz = H + 2 * margin;
  const blockVol = bx * by * bz;
  const bboxVol = L * W * H;
  const nearNetFactor = Number(rates.cnc.nearNetFactor ?? 1.3);
  const nearNetThreshold = Number(rates.cnc.nearNetThreshold ?? 3);
  const nearNet = blockVol > vol * nearNetThreshold;
  const blankVol = nearNet ? vol * nearNetFactor : blockVol;
  const blankMass = (blankVol * mat.density) / 1e6;
  const scrap = Number(oh.scrap) || 0;
  const materialCost = blankMass * matPrice * (1 + scrap);
  const removalCm3 = Math.max(0.01, (blankVol - vol) / 1000);
  const faceRemovalCm3 = nearNet ? 0 : Math.max(0, (blockVol - bboxVol) / 1000);
  const pocketCm3 = nearNet ? removalCm3 : Math.max(0, removalCm3 - faceRemovalCm3);

  const tolF = TOL_FACTOR[input.tolerance] || 1;
  const raF = RA_FACTOR[input.roughness] || 1;
  const holes = features.holes || [];
  const holeCount = input.holeCountOverride != null
    ? Math.max(0, Math.floor(Number(input.holeCountOverride) || 0))
    : Math.max(0, Number(features.holeCount) || 0);
  const holeLenGeom = holes.reduce((s, h) => s + (h.count || 0) * (h.depth || Math.min(H, 10)), 0);
  const holeLen = holeLenGeom > 0 ? holeLenGeom : holeCount * Math.min(H, 10);
  const tapCount = (input.tapCount != null && input.tapCount !== '')
    ? Math.max(0, Math.floor(Number(input.tapCount) || 0))
    : Math.max(0, Number(features.tapCount) || 0);
  const axes = new Set(holes.map((h) => h.axis || 'z'));
  if (!axes.size) axes.add('z');
  const baseSetups = clamp(1 + axes.size, 2, 4);
  const rotational = L > 0 && Math.abs(W - H) / L < 0.12;

  const baseCfg = { mill: 'cnc_mill', roughMill: 'cnc_mill', finishMill: 'cnc_mill', drillKey: 'cnc_mill', roughF: 1, finishF: 1, drillF: 1, extraSetups: 0 };
  const cfgs = {
    standard: baseCfg,
    rough_manual: { ...baseCfg, roughMill: 'manual_mill', roughF: 1.6, extraSetups: 1 },
    all_manual: { ...baseCfg, mill: 'manual_mill', roughMill: 'manual_mill', finishMill: 'manual_mill', drillKey: 'drill', roughF: 1.6, finishF: 1.7, drillF: 1.4 },
    turn: { ...baseCfg, roughMill: 'cnc_lathe', roughF: mc.rough / Math.max(1, mc.turn) },
  };
  const c = cfgs[route] || baseCfg;
  const setups = baseSetups + c.extraSetups;

  // 切削时间（按几何 × 材料组切削参数）
  const A6 = 2 * (bx * by + bx * bz + by * bz);
  const faceRate = mc.face || mc.finish || 9000;
  const faceCut = A6 / faceRate;
  const perimeter = 2 * (L + W);
  const ap = mc.ap || 6;
  const feed = mc.feed || 500;
  const passes = Math.max(1, Math.ceil(H / ap));
  const contourBase = (perimeter * passes) / feed;
  const pocketBase = pocketCm3 > 0.5 ? pocketCm3 / mc.rough : 0;
  const finishAreaFactor = Number(rates.cnc.finishAreaFactor ?? 0.25);
  const finishCut = ((area * finishAreaFactor) / mc.finish) * tolF * raF;
  const drillBase = holeLen / mc.drill;
  const grindCm2 = (L * W) / 100;
  const doGrind = tolF >= 1 || raF >= 1;

  const ops = [];
  const timeOp = (o) => {
    const cut = o.cut || 0;
    const aux = o.aux || 0;
    const rate = o.rate == null ? null : o.rate;
    return {
      cut, aux, min: cut + aux, rate, cost: rate != null ? ((cut + aux) / 60) * rate : (o.cost || 0),
      basis: 'time', note: '', ...o,
    };
  };

  // 10 编程/调机（每单一次，摊到 qty 件）
  const progMin = Number(T.programmingMin) || 0;
  const progRate = Number(T.programmingRate) || 0;
  ops.push(timeOp({
    key: 'programming', name: '编程 / 调机（每单一次）', machine: '—',
    aux: progMin / qty, rate: progRate, amortized: true,
    note: `编程 ${progMin} min × ${progRate} 元/h，摊到 ${qty} 件`,
  }));

  // 15 装夹找正
  const setupMin = Number(T.seeUpMin) + Math.max(0, setups - 1) * Number(T.clampingMin);
  ops.push(timeOp({
    key: 'setup', name: `装夹找正（${setups} 次）`, machine: machineName(rates, c.mill),
    aux: setupMin / qty, rate: machineRate(rates, c.mill), amortized: true,
    note: `首次装夹/找正 ${T.seeUpMin} min + 换面 ${setups - 1} × ${T.clampingMin} min，摊到 ${qty} 件`,
  }));

  // 20 备料
  const sawMin = clamp((Number(T.sawMinBase) || 0) + (bx * by) / 25000, 1.5, 12);
  ops.push(timeOp({
    key: 'saw', name: nearNet ? '备料 / 锯切（近净料）' : '备料 / 锯切（方料）', machine: machineName(rates, 'saw'),
    aux: sawMin, rate: machineRate(rates, 'saw'),
    note: nearNet
      ? `方块料 ${r2(bx)}×${r2(by)}×${r2(bz)} 体积是零件的 ${r2(blockVol / vol)} 倍（> ${nearNetThreshold}），改近净料：零件体积 × ${nearNetFactor} ≈ ${r2(blankVol / 1000)} cm³，${r2(blankMass)} kg`
      : `毛坯 ${r2(bx)} × ${r2(by)} × ${r2(bz)} mm 方料（每面留 ${margin} mm），${r2(blankMass)} kg`,
  }));

  // 30 铣六面
  const roughRate = machineRate(rates, c.roughMill);
  const roughText = c.roughF !== 1 ? ` × ${c.roughF}（低速设备）` : '';
  ops.push(timeOp({
    key: 'face', name: '铣六面', machine: machineName(rates, c.roughMill),
    cut: faceCut * c.roughF, aux: Number(T.faceAuxMin), rate: roughRate,
    note: `六面 ${Math.round(A6)} mm² ÷ ${Math.round(faceRate)} mm²/min（Ø50 面铣刀，按 Vc / fz 推导）${roughText}`,
  }));

  // 40 铣外形轮廓与清角
  ops.push(timeOp({
    key: 'contour', name: '铣外形轮廓与清角', machine: machineName(rates, c.roughMill),
    cut: contourBase * c.roughF, aux: Number(T.finishAuxMin), rate: roughRate,
    note: `轮廓周长 ${r2(perimeter)} mm × ${passes} 刀（切深 ${ap} mm）÷ 进给 ${feed} mm/min${roughText}`,
  }));

  // 50 钻孔
  if (holeCount > 0 || holeLen > 0) {
    ops.push(timeOp({
      key: 'drill', name: `钻 ${holeCount || '?'} 孔`, machine: machineName(rates, c.drillKey),
      cut: drillBase * c.drillF,
      aux: Number(T.drillAuxMinBase) + holeCount * Number(T.drillAuxPerHole),
      rate: machineRate(rates, c.drillKey),
      note: `${holeCount} 孔、总孔深 ${Math.round(holeLen)} mm ÷ 进给 ${mc.drill} mm/min${c.drillF !== 1 ? ` × ${c.drillF}` : ''}；辅助 = 定位/换刀 ${T.drillAuxMinBase} min + 每孔 ${T.drillAuxPerHole} min`,
    }));
  }

  // 60 粗掏内腔/台阶与贯通槽
  if (pocketBase > 0.0001) {
    ops.push(timeOp({
      key: 'pocket', name: '粗掏内腔 / 台阶与贯通槽', machine: machineName(rates, c.roughMill),
      cut: pocketBase * c.roughF, aux: Number(T.finishAuxMin), rate: roughRate,
      note: `去除余量 ${r2(pocketCm3)} cm³（${nearNet ? '近净料' : '方料'}）÷ MRR ${mc.rough} cm³/min${roughText}`,
    }));
  }

  // 70 精加工（型面 / 配合面）
  ops.push(timeOp({
    key: 'finish', name: '精加工（型面 / 配合面）', machine: machineName(rates, c.finishMill),
    cut: finishCut * c.finishF, aux: Number(T.finishAuxMin), rate: machineRate(rates, c.finishMill),
    note: `需精加工面积 ${Math.round(area * finishAreaFactor)} mm²（${Math.round(finishAreaFactor * 100)}% 表面积）÷ ${mc.finish} mm²/min × 公差 ${input.tolerance}(${tolF}) × 粗糙度 ${input.roughness}(${raF})${c.finishF !== 1 ? ` × ${c.finishF}` : ''}`,
  }));

  // 80 磨平面（默认补磨；公差与粗糙度都放松时不做）
  if (doGrind) {
    ops.push(timeOp({
      key: 'grind', name: `磨平面（${r2(grindCm2)} cm²）`, machine: machineName(rates, 'grinder'),
      cut: grindCm2 * Number(T.grindMinPerCm2), aux: Number(T.grindAuxMin), rate: machineRate(rates, 'grinder'),
      note: `最大平面 ${r2(L)}×${r2(W)} = ${r2(grindCm2)} cm² × ${T.grindMinPerCm2} min/cm²（基准面/配合面，按 ${input.tolerance} / ${input.roughness} 补磨）`,
    }));
  }

  // 85 攻丝
  if (tapCount > 0) {
    ops.push(timeOp({
      key: 'tap', name: '攻丝', machine: '钳工 / 攻丝机',
      cut: tapCount * Number(T.tapMinPerHole), aux: 0, rate: Number(T.tapRate),
      note: `${tapCount} 孔 × ${T.tapMinPerHole} min（含换丝锥/退刀），${T.tapRate} 元/h`,
    }));
  }

  // 90 去毛刺
  const deburr = clamp(Number(T.deburrMinBase) + holeCount * 0.08, 3, 25);
  ops.push(timeOp({
    key: 'deburr', name: '去毛刺、倒钝、清洗', machine: machineName(rates, 'assembly'),
    aux: deburr, rate: machineRate(rates, 'assembly'),
    note: `基础 ${T.deburrMinBase} min + ${holeCount} 孔 × 0.08 min`,
  }));

  // 95 检验
  ops.push(timeOp({
    key: 'inspect', name: '检验：关键尺寸 / 孔位', machine: machineName(rates, 'inspection'),
    aux: Number(T.inspectMinBase) * (0.8 + 0.2 * tolF), rate: machineRate(rates, 'inspection'),
    note: `按 ${input.tolerance} / ${input.roughness} 抽检（基准 ${T.inspectMinBase} min × ${r2(0.8 + 0.2 * tolF)}）`,
  }));

  // 100 清洗包装
  ops.push(timeOp({
    key: 'packaging', name: '清洗、吹干、包装', machine: machineName(rates, 'assembly'),
    aux: Number(T.packagingMinBase), rate: machineRate(rates, 'assembly'),
    note: `${T.packagingMinBase} min/件`,
  }));

  const areaM2 = area / 1e6;
  const surf = surfaceAndHeat({ rates, surface: input.surface || [], heat: input.heat, areaM2, massKg: blankMass, qty });
  const opsFinal = finalizeOps(ops, surf.items);

  const materialDetail = {
    blankMode: nearNet ? 'nearNet' : 'block',
    dims: [bx, by, bz],
    blankDesc: nearNet ? `近净料（零件体积 × ${nearNetFactor}）` : `${r2(bx)} × ${r2(by)} × ${r2(bz)} 方料`,
    blockVolCm3: r2(blockVol / 1000),
    blankVolCm3: r2(blankVol / 1000),
    blankMass: r2(blankMass),
    removalCm3: r2(removalCm3),
    pocketCm3: r2(pocketCm3),
    price: matPrice,
    scrap,
    text: `毛坯 ${r2(blankVol / 1000)} cm³ × 密度 ${mat.density} g/cm³ = ${r2(blankMass)} kg，${matPrice} 元/kg，含损耗 ${Math.round(scrap * 100)}%`,
  };

  return {
    mode: 'cnc',
    route,
    materialCost,
    materialDetail,
    ops: opsFinal,
    surfaceItems: surf.items,
    surfaceCost: surf.cost,
    params: {
      tolF, raF, margin, bx, by, bz,
      blockVolCm3: r2(blockVol / 1000),
      nearNet,
      nearNetFactor,
      blankVolCm3: r2(blankVol / 1000),
      blankMass: r2(blankMass),
      removalCm3: r2(removalCm3),
      pocketCm3: r2(pocketCm3),
      setups,
      rotational,
      holeCount,
      holeLen: r2(holeLen),
      tapCount,
      faceCut: r2(faceCut * c.roughF),
      contourCut: r2(contourBase * c.roughF),
      pocketCut: r2(pocketBase * c.roughF),
      finishCut: r2(finishCut * c.finishF),
      drillCut: r2(drillBase * c.drillF),
      grindCm2: r2(grindCm2),
      doGrind,
      passes,
      perimeter: r2(perimeter),
      roughF: c.roughF,
      finishF: c.finishF,
      drillF: c.drillF,
      mc: { rough: mc.rough, face: faceRate, feed, ap, finish: mc.finish, drill: mc.drill, label: mc.label },
    },
  };
}

/* ============ 钣金 ============ */

function buildSheet({ features, input, rates, mat, matPrice, route = 'laser' }) {
  const M = rates.machine;
  const T = rates.time;
  const oh = rates.overhead;
  const qty = input.qty;
  const s = features.sheet || {};
  const t = (input.thicknessOverride != null && input.thicknessOverride !== '')
    ? Number(input.thicknessOverride)
    : ((s.thickness || 0) || 1.5);
  const flatArea = s.flatArea || (features.volume ? features.volume / t : 0) || 0;
  const cutLength = s.cutLength || 0;
  const pierceCount = s.pierceCount || 0;
  const bendCount = (input.bendsOverride != null && input.bendsOverride !== '')
    ? Number(input.bendsOverride) : (s.bendCount || 0);
  const tapCount = (input.tapCount != null && input.tapCount !== '')
    ? Number(input.tapCount) : (features.tapCount || 0);
  const util = Number(rates.sheet.utilization) || 0.8;
  const recover = Number(rates.sheet.scrapRecover) || 0;
  const mass = (flatArea * t * mat.density) / 1e6;
  const purchasedMass = mass / util;
  const materialGross = purchasedMass * matPrice * (1 + (Number(oh.scrap) || 0));
  const materialRecover = (purchasedMass - mass) * matPrice * recover;
  const materialCost = Math.max(0, materialGross - materialRecover);

  const ops = [];
  let tier = null;

  if (route === 'punch') {
    const punch = rates.punch;
    tier = punch.tiers.find((x) => t <= (x.ton === 16 ? 1.5 : x.ton === 60 ? 3 : 8)) || punch.tiers[punch.tiers.length - 1];
    const strokes = pierceCount + 1;
    const strokeCost = strokes * tier.perStroke;
    const diePerPart = punch.diesCost / Math.max(1, qty);
    ops.push({
      key: 'punch', name: `冲压成形（${tier.ton}T 冲床，${strokes} 冲次）`, machine: '冲床',
      cut: 0, aux: strokes * 0.05, min: strokes * 0.05, rate: null, cost: strokeCost, basis: 'formula',
      note: `每冲次 ${tier.perStroke} 元（${tier.ton}T 档）× ${strokes} 次（冲孔/内轮廓 + 外形落料）`,
    });
    ops.push({
      key: 'die', name: '冲压模具摊销', machine: '—',
      cut: 0, aux: 0, min: 0, rate: null, cost: diePerPart, basis: 'formula', amortized: true,
      note: `模具 ${punch.diesCost} 元 ÷ ${qty} 件${qty < punch.diesMinQty ? `（批量 < ${punch.diesMinQty}，模具摊销不经济，本路线不适用）` : ''}`,
    });
  } else {
    const laser = rates.laser;
    const isSS = mat.group === '不锈钢';
    const isAlu = mat.group === '铝合金';
    const perMM = isSS ? laser.ssPerMM : isAlu ? laser.aluPerMM : laser.steelPerMM;
    const perMeter = t * perMM;
    const pierceUnit = laser.pierce + laser.pierceThickPerMM * t;
    const calc = (cutLength / 1000) * perMeter + pierceCount * pierceUnit;
    const laserCost = Math.max(calc, laser.minCharge);
    ops.push({
      key: 'laser', name: '激光切割', machine: machineName(rates, 'laser'),
      cut: cutLength / laser.speedMMPerMin, aux: Number(laser.loadAuxMin) || 0,
      min: cutLength / laser.speedMMPerMin + (Number(laser.loadAuxMin) || 0), rate: null, cost: laserCost, basis: 'formula',
      note: `切割 ${Math.round(cutLength)} mm × ${r2(perMeter)} 元/m（板厚 ${t} mm × ${perMM} 元/m·mm）+ 穿孔 ${pierceCount} × ${r2(pierceUnit)} 元${laserCost > calc ? `；最低收费 ${laser.minCharge} 元` : ''}`,
    });
  }

  if (bendCount > 0) {
    const bendCharge = Math.max(bendCount * rates.bend.perBend, rates.bend.minCharge);
    ops.push({
      key: 'bend', name: `数控折弯（${bendCount} 刀）`, machine: '数控折弯机',
      cut: bendCount * (Number(rates.bend.bendMinPerBend) || 0.4), aux: 0,
      min: bendCount * (Number(rates.bend.bendMinPerBend) || 0.4), rate: null, cost: bendCharge, basis: 'formula',
      note: `${bendCount} 刀 × ${rates.bend.perBend} 元/刀（最低 ${rates.bend.minCharge} 元）`,
    });
    ops.push({
      key: 'bendSetup', name: '折弯编程 / 调模（每单）', machine: '—',
      cut: 0, aux: (Number(rates.bend.bendSetupMin) || 0) / Math.max(1, qty), min: (Number(rates.bend.bendSetupMin) || 0) / Math.max(1, qty),
      rate: null, cost: rates.bend.setupCharge / Math.max(1, qty), basis: 'formula', amortized: true,
      note: `${rates.bend.setupCharge} 元/单 ÷ ${qty} 件`,
    });
  }

  // 焊接
  if (input.weldType && (Number(input.weldLength) > 0 || Number(input.weldPoints) > 0)) {
    let cost = 0, detail = '';
    if (input.weldType === '点焊') {
      const n = Number(input.weldPoints) || Math.round((Number(input.weldLength) || 0) / 50);
      cost = n * rates.weld.spotPerPoint;
      detail = `点焊 ${n} 点 × ${rates.weld.spotPerPoint} 元/点`;
    } else if (input.weldType === '激光焊') {
      const m = (Number(input.weldLength) || 0) / 1000;
      cost = m * rates.weld.laserPerM;
      detail = `激光焊 ${r2(m)} m × ${rates.weld.laserPerM} 元/m`;
    } else {
      const m = (Number(input.weldLength) || 0) / 1000;
      cost = m * rates.weld.arcPerM;
      detail = `${input.weldType} ${r2(m)} m × ${rates.weld.arcPerM} 元/m`;
    }
    if (cost < rates.weld.minCharge) detail += `（不足最低 ${rates.weld.minCharge} 元按最低计）`;
    cost = Math.max(cost, rates.weld.minCharge);
    ops.push({ key: 'weld', name: `焊接（${input.weldType}）`, machine: '焊工', cut: 0, aux: 0, min: 0, rate: null, cost, basis: 'formula', note: detail });
  }
  const rivetCount = Number(input.rivetCount) || 0;
  if (rivetCount > 0) {
    ops.push({ key: 'rivet', name: '压铆 / 拉铆', machine: '钳工', cut: 0, aux: 0, min: 0, rate: null, cost: rivetCount * rates.rivet.perItem, basis: 'formula', note: `${rivetCount} 个 × ${rates.rivet.perItem} 元/个` });
  }
  if (tapCount > 0) {
    ops.push({
      key: 'tap', name: '攻丝', machine: '钳工 / 攻丝机',
      cut: tapCount * (Number(T.tapMinPerHole) || 1), aux: 0, min: tapCount * (Number(T.tapMinPerHole) || 1),
      rate: Number(T.tapRate) || 60, cost: 0, basis: 'time',
      note: `${tapCount} 孔 × ${T.tapMinPerHole} min（含换丝锥/退刀），${T.tapRate} 元/h`,
    });
    const last = ops[ops.length - 1];
    last.cost = (last.min / 60) * last.rate;
  }
  const drillHoleCount = Number(input.drillHoleCount) || 0;
  if (drillHoleCount > 0) {
    ops.push({ key: 'drillExtra', name: '钻孔（额外）', machine: '钻床', cut: 0, aux: 0, min: 0, rate: null, cost: drillHoleCount * rates.rivet.drillPerHole, basis: 'formula', note: `${drillHoleCount} 孔 × ${rates.rivet.drillPerHole} 元/孔` });
  }
  const assemblyMin = Number(input.assemblyMin) || 0;
  if (assemblyMin > 0) {
    const rate = machineRate(rates, 'assembly');
    ops.push({
      key: 'assembly', name: '组装', machine: machineName(rates, 'assembly'),
      cut: 0, aux: assemblyMin, min: assemblyMin, rate, cost: (assemblyMin / 60) * rate, basis: 'time',
      note: `${assemblyMin} min × ${rate} 元/h`,
    });
  }
  // 去毛刺 / 检验 / 包装
  const deburr = clamp((Number(T.deburrMinBase) || 6) + bendCount * 0.5 + pierceCount * 0.05, 3, 25);
  ops.push({
    key: 'deburr', name: '去毛刺、倒钝', machine: machineName(rates, 'assembly'),
    cut: 0, aux: deburr, min: deburr, rate: machineRate(rates, 'assembly'), cost: (deburr / 60) * machineRate(rates, 'assembly'), basis: 'time',
    note: `基础 ${T.deburrMinBase} min + 折弯 ${bendCount} 刀 × 0.5 + 穿孔 ${pierceCount} × 0.05 min`,
  });
  const inspectMin = Number(T.inspectMinBase) || 5;
  ops.push({
    key: 'inspect', name: '检验', machine: machineName(rates, 'inspection'),
    cut: 0, aux: inspectMin, min: inspectMin, rate: machineRate(rates, 'inspection'),
    cost: (inspectMin / 60) * machineRate(rates, 'inspection'), basis: 'time',
    note: `按 ${input.tolerance || 'IT9'} / ${input.roughness || 'Ra3.2'} 抽检`,
  });
  const packMin = Number(T.packagingMinBase) || 2;
  ops.push({
    key: 'packaging', name: '清洗、吹干、包装', machine: machineName(rates, 'assembly'),
    cut: 0, aux: packMin, min: packMin, rate: machineRate(rates, 'assembly'),
    cost: (packMin / 60) * machineRate(rates, 'assembly'), basis: 'time',
    note: `${packMin} min/件`,
  });

  const areaM2 = features.area > 0 ? features.area / 1e6 : (2 * flatArea) / 1e6;
  const surf = surfaceAndHeat({ rates, surface: input.surface || [], heat: input.heat, areaM2, massKg: mass, qty });
  const opsFinal = finalizeOps(ops, surf.items);

  return {
    mode: 'sheet',
    route,
    materialCost,
    materialDetail: {
      thickness: t,
      flatArea,
      mass,
      purchasedMass,
      util,
      recover,
      price: matPrice,
      text: `展开面积 ${Math.round(flatArea)} mm² × 板厚 ${t} mm × 密度 ${mat.density} g/cm³ = ${r2(mass)} kg；利用率 ${Math.round(util * 100)}% → 采购 ${r2(purchasedMass)} kg × ${matPrice} 元/kg × (1+${Math.round((Number(oh.scrap) || 0) * 100)}%) − 边角料回收抵扣`,
    },
    ops: opsFinal,
    surfaceItems: surf.items,
    surfaceCost: surf.cost,
    params: {
      thickness: t, flatArea, mass: r2(mass), cutLength, pierceCount, bendCount, tapCount,
      tier: tier ? tier.ton : null,
    },
  };
}

/* ============ 置信度 / 待确认项 / 假设 ============ */

function assessConfidence({ features, input, mode }) {
  let unc = 0.08;
  const hasDrawing = !!(features.drawing && (features.drawing.matches || []).length);
  if (!hasDrawing) unc += 0.10;
  if (!features.has3d) unc += 0.06;
  if (mode === 'sheet') {
    if (!features.hasDxf) unc += 0.08;
    if (!(features.sheet && features.sheet.thickness)) unc += 0.05;
    if (!(features.sheet && features.sheet.bendCount)) unc += 0.04;
    if (!(features.sheet && features.sheet.pierceCount)) unc += 0.02;
  } else {
    if (!(features.holeCount > 0)) unc += 0.04;
    if ((features.holes || []).every((h) => !h.depth)) unc += 0.02;
    if (!(features.volume > 0)) unc += 0.10;
  }
  const u = clamp(unc, 0.05, 0.45);
  return { uncertainty: r4(u), confidence: r2(1 - u) };
}

function buildGaps({ features, input, mode, built, rates }) {
  const gaps = [];
  const hasDrawing = !!(features.drawing && (features.drawing.matches || []).length);
  if (!features.drawing) gaps.push('未提供 2D 图纸：公差、粗糙度、螺纹、热处理与表面处理按左侧参数或默认值，正式报价请附图纸复核');
  else if (!hasDrawing) gaps.push('2D 图纸未识别到文字标注：材料 / 公差 / 表面处理等按左侧参数');
  if (mode === 'cnc') {
    const p = built.params;
    if (p.nearNet) gaps.push(`毛坯：方块料体积 > 零件体积 × ${rates.cnc.nearNetThreshold}，自动改按近净料（零件体积 × ${rates.cnc.nearNetFactor}）计价；改毛坯形态（锻件 / 型材）不在本模型范围`);
    if (!(p.holeCount > 0)) gaps.push('孔系：模型里没有识别到孔；若实际有孔请在高级参数补孔数，或检查 3D 是否带孔');
    if (!(p.tapCount > 0)) gaps.push('螺纹 / 攻丝：未识别到螺纹特征，攻丝未计入（图纸有 M 螺纹时请在高级参数填攻丝孔数）');
    gaps.push('工艺路线：只比较设备分配与装夹次数，线切割、改毛坯、外协整件不在比较范围');
  } else {
    if (!features.hasDxf) gaps.push('钣金无 DXF 展开图：切割长度与穿孔数按 3D 投影估算，折弯次数按识别结果，建议补 DXF 展开图');
    if (!features.bbox) gaps.push('缺 3D 模型：板厚与展开面积按 DXF 估算');
    gaps.push(`冲压模具按通用参考价 ${rates.punch.diesCost} 元；批量 < ${rates.punch.diesMinQty} 件时冲压不适用`);
  }
  if (/IT7|IT8/.test(input.tolerance || '') || /Ra0.8|Ra1.6/.test(input.roughness || '')) {
    gaps.push(`高精度（${input.tolerance} / ${input.roughness}）：精加工与磨削按系数放大，建议实测复核`);
  }
  return gaps;
}

function buildAssumptions({ features, input, mode, built, rates, materialDetail, totals, price, mat }) {
  const a = [];
  const oh = rates.overhead;
  const T = rates.time;
  if (mode === 'cnc') {
    const p = built.params;
    const ratio = p.bx * p.by * p.bz / Math.max(1, features.volume || 1);
    a.push(p.nearNet
      ? `毛坯：方块料 ${p.bx}×${p.by}×${p.bz} mm 体积是零件的 ${r2(ratio)} 倍（> ${rates.cnc.nearNetThreshold} 倍），自动改按近净料计价：零件体积 × ${rates.cnc.nearNetFactor} ≈ ${r2(materialDetail.blankVolCm3)} cm³；损耗 ${Math.round(oh.scrap * 100)}%。`
      : `毛坯：包围盒每面留 ${p.margin} mm 余量 → ${p.bx}×${p.by}×${p.bz} mm 方料（${r2(materialDetail.blankVolCm3)} cm³）；材料损耗 ${Math.round(oh.scrap * 100)}%；材料按采购原价过手，不加管理费与利润。`);
    a.push(`切削参数（${p.mc.label}）：粗铣体积去除率 ${p.mc.rough} cm³/min；面铣 ${p.mc.face} mm²/min（Ø50 面铣刀，按 Vc / fz 推导）；轮廓进给 ${p.mc.feed} mm/min、切深 ${p.mc.ap} mm（共 ${p.passes} 刀）；精铣 ${p.mc.finish} mm²/min，仅计 ${Math.round((rates.cnc.finishAreaFactor ?? 0.25) * 100)}% 表面积；钻孔 ${p.mc.drill} mm/min。`);
    a.push(`工时：切削时间按几何特征计算；辅助时间逐项定额（首次装夹/找正 ${T.seeUpMin} min、换面 ${T.clampingMin} min/次、对刀/换刀 2~2.5 min、去毛刺、检验、包装）；本件装夹 ${p.setups} 次。`);
    a.push(`精度：${input.tolerance} → 公差系数 ×${p.tolF}；${input.roughness} → 粗糙度系数 ×${p.raF}；${p.doGrind ? '按最大平面自动补磨平面工序（基准面 / 配合面）' : '公差与粗糙度较松，未计磨平面'}。`);
  } else {
    const p = built.params;
    a.push(`钣金：展开面积 ${Math.round(p.flatArea)} mm²、板厚 ${p.thickness} mm、切割长度 ${Math.round(p.cutLength)} mm、穿孔 ${p.pierceCount} 处、折弯 ${p.bendCount} 刀${p.tapCount ? `、攻丝 ${p.tapCount} 孔` : ''}${features.hasDxf ? '（来自 DXF 展开图）' : '（无 DXF，按 3D 投影估算）'}。`);
    a.push(`材料：按板材利用率 ${Math.round((rates.sheet.utilization || 0.8) * 100)}% 折算采购量，边角料按 ${Math.round((rates.sheet.scrapRecover || 0) * 100)}% 回收抵扣；激光切割按延米 × 板厚系数 + 穿孔计费（最低 ${rates.laser.minCharge} 元）。`);
    a.push(`冲压：按冲床吨位阶梯的冲次单价 + 模具 ${rates.punch.diesCost} 元摊到批量；折弯按刀计费（最低 ${rates.bend.minCharge} 元）+ 每单调模费。`);
  }
  a.push(`费率：设备费率含折旧、水电、刀具/耗材与操作工工资，不含管理费与利润；综合费率按各工序工时加权，再乘定额校准系数 ${oh.calibration}（来自历史报价残差校准，可在费率表修改）。`);
  a.push(`加成：管理费 = 加工费 × ${Math.round(oh.management * 100)}%（只对加工费）；利润不单独进入成本——客户价 = 单件成本 × 客户系数 ${oh.customerFactor}；增值税 ${Math.round(oh.tax * 100)}%（整单未税客户价低于 ${oh.minOrder} 元按 ${oh.minOrder} 元起订）；外协按整批计费，最低 ${oh.outsourceMinOrder} 元/单。`);
  a.push(`成本区间 = 单件成本 × (1 ± 区间半宽)：基准残差 ±${Math.round(Number(oh.rangeHalf ?? 0.12) * 100)}%（来自历史定额残差，中位偏差 16.8%）+ 资料不完整度 ±${Math.round((price.uncertainty || 0) * 100)}%；本件区间宽度 ${price.widthPct}%，超过 ${oh.reviewWidthPct}% 时提示人工复核。`);
  return a;
}

/* ============ 组合 → 报价 ============ */

export function resolveMode(features, input) {
  if (input && (input.mode === 'cnc' || input.mode === 'sheet')) return input.mode;
  if (features && features.mode === 'sheet') return 'sheet';
  return 'cnc';
}

export function computeQuote({ features, input, rates, market, routeMode, qtyOverride }) {
  const q = { ...QUOTE_DEFAULTS, ...input };
  if (qtyOverride != null) q.qty = qtyOverride;
  q.qty = Math.max(1, Math.floor(Number(q.qty) || 1));
  const mode = resolveMode(features, q);
  const matName = MATERIALS[q.material] ? q.material : '45#钢';
  const mat = MATERIALS[matName];
  const pm = priceWithMarket(matName, market, q.manualMaterialPrice);
  const route = routeMode || (mode === 'sheet' ? 'laser' : 'standard');

  const built = mode === 'sheet'
    ? buildSheet({ features, input: q, rates, mat, matPrice: pm.price, route })
    : buildMachining({ features, input: q, rates, mat, matPrice: pm.price, route });

  // ---- 工时与加工费 ----
  const oh = rates.overhead;
  let cutMin = 0, auxMin = 0, timeCostRaw = 0, formulaCost = 0, timeBasis = 0;
  let outsourceCost = 0;
  for (const o of built.ops) {
    if (o.external) { outsourceCost += o.cost || 0; continue; }
    cutMin += o.cut || 0;
    auxMin += o.aux || 0;
    if (o.basis === 'formula') { formulaCost += o.cost || 0; continue; }
    timeBasis += (o.cut || 0) + (o.aux || 0);
    timeCostRaw += o.cost || 0;
  }
  const totalMin = cutMin + auxMin;
  const cal = Number(oh.calibration ?? 1);
  const opCostRaw = timeCostRaw + formulaCost;
  const opCost = timeCostRaw * cal + formulaCost;
  const blendedRate = timeBasis > 0 ? timeCostRaw / (timeBasis / 60) : 0;
  const effectiveRate = blendedRate * cal;
  const management = opCost * (Number(oh.management) || 0);
  const packaging = Number(oh.packaging) || 0;
  const costUnit = built.materialCost + opCost + built.surfaceCost + management + packaging;

  const factor = Number(oh.customerFactor ?? 1.3);
  const taxRate = Number(oh.tax) || 0;
  const taxF = 1 + taxRate;
  const minOrder = Number(oh.minOrder) || 0;
  let customerExcl = costUnit * factor;
  let minApplied = false;
  if (minOrder > 0 && customerExcl * q.qty < minOrder) {
    customerExcl = minOrder / q.qty;
    minApplied = true;
  }
  const customerIncl = customerExcl * taxF;
  const totalExcl = customerExcl * q.qty;
  const totalIncl = totalExcl * taxF;
  const conf = assessConfidence({ features, input: q, mode });
  // 成本区间：基准残差（历史定额中位偏差 ±12%）+ 资料不完整度 ±unc；资料越齐区间越收窄
  const rangeHalf = Number(oh.rangeHalf ?? 0.12);
  const band = rangeHalf + conf.uncertainty;
  const low = costUnit * Math.max(0.4, 1 - band);
  const high = costUnit * (1 + band);
  const widthPct = costUnit > 0 ? Math.round(((high - low) / costUnit) * 100) : 0;
  const needsReview = widthPct > Number(oh.reviewWidthPct ?? 45);

  const totals = {
    totalMin: r2(totalMin), cutMin: r2(cutMin), auxMin: r2(auxMin),
    timeMin: r2(timeBasis), timeCostRaw: r2(timeCostRaw), formulaCost: r2(formulaCost),
    opCostRaw: r2(opCostRaw), calibration: cal, blendedRate: r2(blendedRate),
    effectiveRate: r2(effectiveRate), opCost: r2(opCost), management: r2(management),
    outsourceCost: r2(outsourceCost),
  };

  const price = {
    unit: r2(q.includeTax === false ? customerExcl : customerIncl),
    unitExclTax: r2(customerExcl),
    unitInclTax: r2(customerIncl),
    total: r2(q.includeTax === false ? totalExcl : totalIncl),
    totalExclTax: r2(totalExcl),
    totalInclTax: r2(totalIncl),
    costUnit: r2(costUnit),
    costTotal: r2(costUnit * q.qty),
    customerFactor: factor,
    taxRate,
    low: r2(low),
    high: r2(high),
    widthPct,
    needsReview,
    reviewWidthPct: Number(oh.reviewWidthPct ?? 45),
    confidence: conf.confidence,
    uncertainty: conf.uncertainty,
    minApplied,
    includeTax: q.includeTax !== false,
    management: r2(management),
    packaging: r2(packaging),
    materialCost: r2(built.materialCost),
    opCost: r2(opCost),
    opCostRaw: r2(opCostRaw),
    surfaceCost: r2(built.surfaceCost),
    taxAmount: r2(customerExcl * taxRate),
  };

  // ---- 成本明细 ----
  const breakdown = [];
  breakdown.push({ group: '材料', name: `${matName} 材料费`, detail: built.materialDetail.text, amount: price.materialCost });

  let opDetail = `单件工时 ${totals.totalMin} min（切削 ${totals.cutMin} + 辅助 ${totals.auxMin}）× 综合费率 ${totals.blendedRate} 元/h × 定额校准 ${cal} = 有效费率 ${totals.effectiveRate} 元/h（设备费率含折旧/水电/刀具/操作工工资，不含管理费与利润）`;
  if (totals.formulaCost > 0) opDetail += `；另含按量计价的冲压/激光/折弯等工序 ¥${totals.formulaCost}`;
  breakdown.push({ group: '加工', name: '加工费', detail: opDetail, amount: price.opCost });

  for (const it of built.surfaceItems) {
    breakdown.push({ group: '外协', name: `外协-${it.name}`, detail: it.detail, amount: r2(it.amount) });
  }
  breakdown.push({
    group: '管理费', name: `管理费 ${Math.round((Number(oh.management) || 0) * 100)}%`,
    detail: `加工费 ¥${r2(opCost)} × ${oh.management}（材料按采购原价过手，不摊管理）`,
    amount: price.management,
  });
  if (price.packaging > 0) breakdown.push({ group: '其他', name: '包装 / 运费', detail: '按件计', amount: price.packaging });
  breakdown.push({
    group: '利润', name: '利润',
    detail: `不计入成本——客户价 = 单件成本 ¥${price.costUnit} × 客户系数 ${factor}`,
    amount: null,
  });
  breakdown.push({
    group: '区间', name: '成本区间',
    detail: `基准残差 ±${Math.round(Number(oh.rangeHalf ?? 0.12) * 100)}% + 资料不确定度 ±${Math.round((price.uncertainty || 0) * 100)}%：¥${price.low} ~ ¥${price.high}/件，宽度 ${widthPct}%${needsReview ? ' → 建议人工复核' : ''}`,
    amount: null,
  });
  breakdown.push({
    group: '税', name: `增值税 ${Math.round(taxRate * 100)}%`,
    detail: `客户价未税 ¥${price.unitExclTax} × ${Math.round(taxRate * 100)}%${minApplied ? `（整单未税价低于最低起订 ¥${minOrder}，按 ¥${minOrder} 计）` : ''}`,
    amount: price.taxAmount,
  });

  const surfaces = (q.surface || []).filter((s) => s && s !== '无');
  if (q.heat && q.heat !== '无') surfaces.push('热处理：' + q.heat);

  const notes = [];
  if (built.materialDetail && built.materialDetail.blankDesc) notes.push(`毛坯：${built.materialDetail.blankDesc}`);
  if (mode === 'cnc' && built.params.rotational) notes.push('回转体特征：切削时间按铣削几何估算，可对比「车削开粗」路线');
  if (minApplied) notes.push(`整单客户价不足最低起订 ¥${minOrder}，已按 ¥${minOrder} 计（单件 ¥${price.unitExclTax} 为摊后价）`);

  const result = {
    ok: true,
    mode,
    route: built.route,
    qty: q.qty,
    material: {
      name: matName, price: pm.price, priceSource: pm.source, density: mat.density,
      group: mat.group, mrr: mat.mrr, index: mat.index, weight: mat.weight,
    },
    input: q,
    price,
    totals,
    breakdown,
    ops: built.ops,
    materialDetail: built.materialDetail,
    params: built.params,
    surface: surfaces,
    assumptions: buildAssumptions({ features, input: q, mode, built, rates, materialDetail: built.materialDetail, totals, price, mat }),
    gaps: buildGaps({ features, input: q, mode, built, rates }),
    notes,
  };
  return result;
}

/* ============ 工艺路线 ============ */

function routeDefinitions({ features, input, rates, mode }) {
  const qty = input.qty;
  if (mode === 'sheet') {
    const minQty = Number(rates.punch.diesMinQty) || 100;
    const punchOk = qty >= minQty;
    return [
      {
        key: 'laser', name: '激光切割 + 数控折弯', base: true, applicable: true,
        note: `按延米 × 板厚系数 + 穿孔计费，无需模具；适合中大批量与快速打样（最低 ${rates.laser.minCharge} 元）`,
      },
      {
        key: 'punch', name: '冲压成形 + 折弯（含模具摊销）', base: false, applicable: punchOk,
        note: `冲次 × 吨位单价 + 模具 ${rates.punch.diesCost} 元摊到 ${qty} 件`,
        caveat: punchOk ? `模具按 ${rates.punch.diesCost} 元参考价摊销；换型/试模时间未单列` : `批量 ${qty} 件 < ${minQty} 件，模具摊销不经济，本路线不适用`,
      },
    ];
  }
  const size = (features.bbox && features.bbox.size ? features.bbox.size.slice() : [100, 60, 20]).sort((a, b) => b - a);
  const rotational = size[0] > 0 && Math.abs(size[1] - size[2]) / size[0] < 0.12;
  const mmRate = (rates.machine.manual_mill && rates.machine.manual_mill.rate) || 0;
  const list = [
    {
      key: 'standard', name: '常规分工序（加工中心 + 磨床 + 钳工/检验）', base: true, applicable: true,
      note: `加工中心完成铣削与孔系，磨床磨平面；精度与一致性最好（加工中心 ${rates.machine.cnc_mill.rate} 元/h）`,
    },
    {
      key: 'rough_manual', name: '粗加工改低速设备', base: false, applicable: true,
      note: `铣六面、铣外形轮廓、粗掏内腔改到立式铣床（${mmRate} 元/h，切削时间 ×1.6），精加工/钻孔回加工中心，多一次装夹`,
      caveat: '前提是立铣有数显定位；若只能划线找正，后道找正时间会被拉长，省下的钱会还回去',
    },
    {
      key: 'all_manual', name: '全部改立式铣床（含孔系）', base: false, applicable: true,
      note: `铣削、钻孔、攻丝全挪到立式铣床（${mmRate} 元/h，铣削 ×1.6~1.7、钻孔 ×1.4），整件只占一台设备`,
      caveat: '前提是这台立铣带数显或数控定位——孔位若只能靠划线找正，工时会被严重低估，这个价不要采信',
    },
  ];
  if (rotational) {
    list.push({
      key: 'turn', name: '车削开粗 + 加工中心精加工（回转体）', base: false, applicable: true,
      note: `回转体先车外圆/端面开粗（数控车 ${rates.machine.cnc_lathe.rate} 元/h），再回加工中心铣扁/钻孔`,
    });
  }
  return list;
}

export function quoteWithRoutes({ features, input, rates, market, preferredRoute }) {
  const q = { ...QUOTE_DEFAULTS, ...input };
  q.qty = Math.max(1, Math.floor(Number(q.qty) || 1));
  const mode = resolveMode(features, q);
  const defs = routeDefinitions({ features, input: q, rates, mode });

  const routes = defs.map((d) => {
    let r = null;
    try {
      r = computeQuote({ features, input: q, rates, market, routeMode: d.key });
    } catch (e) {
      r = { ok: false, error: String((e && e.message) || e) };
    }
    const ok = !!(r && r.ok);
    const applicable = d.applicable !== false && ok;
    return {
      key: d.key, name: d.name, base: !!d.base,
      applicable,
      costUnit: applicable ? r.price.costUnit : null,
      unit: applicable ? r.price.unit : null,
      unitExclTax: applicable ? r.price.unitExclTax : null,
      unitInclTax: applicable ? r.price.unitInclTax : null,
      opCost: applicable ? r.price.opCost : null,
      materialCost: applicable ? r.price.materialCost : null,
      totalMin: applicable ? r.totals.totalMin : null,
      cutMin: applicable ? r.totals.cutMin : null,
      auxMin: applicable ? r.totals.auxMin : null,
      setups: applicable && r.params ? (r.params.setups != null ? r.params.setups : null) : null,
      note: d.note || '',
      caveat: d.caveat || '',
      error: applicable ? null : (r && r.error) || (d.caveat || '不适用'),
      deltaAbs: null, deltaPct: null, lowest: false, recommended: false,
    };
  });

  const baseDef = defs.find((d) => d.base) || defs[0];
  const base = routes.find((x) => x.key === baseDef.key) || routes[0];
  for (const x of routes) {
    if (x.applicable && base && base.applicable && base.costUnit > 0 && x.costUnit != null) {
      x.deltaAbs = r2(x.costUnit - base.costUnit);
      x.deltaPct = r2((x.deltaAbs / base.costUnit) * 100);
    }
  }
  let lowest = null;
  for (const x of routes) if (x.applicable && x.costUnit != null && (!lowest || x.costUnit < lowest.costUnit)) lowest = x;
  if (lowest) lowest.lowest = true;

  const autoKey = mode === 'sheet' ? (lowest ? lowest.key : base.key) : base.key;
  const autoRoute = routes.find((x) => x.key === autoKey) || base;
  autoRoute.recommended = true;

  let chosen = autoRoute;
  if (preferredRoute) {
    const pref = routes.find((x) => x.key === preferredRoute && x.applicable && x.costUnit != null);
    if (pref) chosen = pref;
  }

  const main = computeQuote({ features, input: q, rates, market, routeMode: chosen.key });
  main.routes = routes;
  main.chosenRoute = chosen.key;
  main.autoRoute = autoKey;
  main.lowestRoute = lowest ? lowest.key : autoKey;
  main.preferredRoute = preferredRoute && chosen.key === preferredRoute && chosen.key !== autoKey ? preferredRoute : null;
  main.compareNote = mode === 'sheet'
    ? '与基准路线（激光切割 + 数控折弯）对比'
    : '与常规分工序对比';
  main.routeNote = mode === 'sheet'
    ? `激光切割无模具、按延米公式计价；冲压按冲次 + 模具摊销，批量 ≥ ${rates.punch.diesMinQty} 件才适用。自动采用「${autoRoute.name}」。`
    : `切削时间按各设备实际费率计——同一道工序换到低费率设备时，切削时间按系数变长，装夹次数也会变化；只换设备，不换工艺方法（线切割、改毛坯形态、外协整件不在比较范围）。自动采用「${autoRoute.name}」。`;

  const qtys = [...new Set((Array.isArray(q.qtyList) && q.qtyList.length ? q.qtyList : [1, 10, 50, 100, 500]).concat([q.qty]))]
    .map((n) => Math.max(1, Math.floor(Number(n) || 1)))
    .filter((n, i, arr) => arr.indexOf(n) === i)
    .sort((a, b) => a - b);
  main.table = qtys.map((n) => {
    const t = computeQuote({ features, input: q, rates, market, routeMode: chosen.key, qtyOverride: n });
    return {
      qty: n,
      costUnit: t.price.costUnit,
      unit: t.price.unit,
      unitExclTax: t.price.unitExclTax,
      unitInclTax: t.price.unitInclTax,
      total: t.price.total,
      totalExclTax: t.price.totalExclTax,
      totalInclTax: t.price.totalInclTax,
      minApplied: t.price.minApplied,
      current: n === q.qty,
    };
  });
  return main;
}
