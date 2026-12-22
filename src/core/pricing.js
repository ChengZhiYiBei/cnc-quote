/**
 * 核价引擎：机加工（CNC 铣/车）与钣金（激光/冲压/折弯/焊接/铆接/表面处理）成本模型
 * 产出：成本明细、工序列表、工艺路线对比、批量价格、区间/置信度、待确认项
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

function discountFactor(qty, table) {
  let f = 1;
  for (const row of table || []) if (qty >= row.qty) f = row.factor;
  return f;
}
function perPart(amount, qty) { return amount / Math.max(1, qty); }

function machineRate(rates, key) {
  return (rates.machine[key] && rates.machine[key].rate) || 0;
}

/** 表面处理/热处理费用（返回 {cost, items[]}） */
function surfaceAndHeat({ rates, mat, surface = [], heat = '无', areaM2, massKg }) {
  const items = [];
  let cost = 0;
  for (const s of surface) {
    if (!s || s === '无') continue;
    const def = rates.surface[s];
    if (!def) continue;
    const isPerKg = /kg/.test(def.unit || '');
    const qty = isPerKg ? massKg : areaM2;
    const amt = def.price * qty;
    cost += amt;
    items.push({ name: s, detail: isPerKg ? `按质量 ${r2(massKg)} kg × ${def.price} 元/kg` : `按表面积 ${r4(areaM2)} m² × ${def.price} 元/m²`, amount: amt });
  }
  if (heat && heat !== '无') {
    const key = '热处理-' + heat;
    const def = rates.surface[key];
    if (def) {
      const amt = def.price * massKg;
      cost += amt;
      items.push({ name: '热处理：' + heat, detail: `按质量 ${r2(massKg)} kg × ${def.price} 元/kg`, amount: amt });
    }
  }
  return { cost, items };
}

/* ============ 机加工 ============ */

function buildMachining({ features, input, rates, mat, matPrice, route = 'standard' }) {
  const machine = rates.machine, T = rates.time;
  const mc = MACHINING[mat.mrr] || MACHINING.steel;
  const qty = Math.max(1, input.qty);
  const size = features.bbox ? features.bbox.size.slice() : [100, 60, 20];
  size.sort((a, b) => b - a); // [长, 宽, 高]
  const [L, W, H] = size;
  const vol = features.volume || 0;
  const area = features.area || 0;
  const margin = input.blankMarginMM != null && input.blankMarginMM !== '' ? Number(input.blankMarginMM) : rates.cnc.blankMarginMM;
  const bx = L + 2 * margin, by = W + 2 * margin, bz = H + 2 * margin;
  const blankVol = bx * by * bz;
  const blankMass = blankVol * mat.density / 1e6; // kg
  const scrap = rates.overhead.scrap;
  const materialCost = blankMass * matPrice * (1 + scrap);
  const removalCm3 = Math.max(0.01, (blankVol - vol) / 1000);
  const tolF = TOL_FACTOR[input.tolerance] || 1.0;
  const raF = RA_FACTOR[input.roughness] || 1.0;

  const holeCount = input.holeCountOverride != null && input.holeCountOverride !== '' ? Number(input.holeCountOverride) : (features.holeCount || 0);
  const holeLen = (features.holes || []).reduce((s, h) => s + h.count * (h.depth || Math.min(H, 10)), 0);
  const tapCount = input.tapCount != null && input.tapCount !== '' ? Number(input.tapCount) : (features.tapCount || 0);
  const axes = new Set((features.holes || []).map((h) => h.axis));
  const setups = clamp(1 + (axes.size || 1), 2, 4);

  // 时间（单件机动/辅助，min）
  const roughMin = removalCm3 / mc.rough;
  const finishMin = (area / mc.finish) * tolF * raF;
  const drillMin = (holeLen / mc.drill + holeCount * 0.3) * (route === 'economy' ? 1.25 : 1);
  const deburrMin = clamp(T.deburrMinBase + holeCount * 0.08, 3, 25);
  const inspectMin = T.inspectMinBase * (0.8 + 0.2 * tolF);
  const sawMin = clamp(T.sawMinBase + (bx * by) / 25000, 1.5, 12);
  const setupTotalMin = T.seeUpMin + (setups - 1) * T.clampingMin;
  const progMin = T.programmingMin;

  // 路线：费率与时间系数
  let roughKey = 'cnc_mill', roughTimeF = 1;
  let drillKey = 'cnc_mill';
  let finishKey = 'cnc_mill';
  let noteRoute = '';
  const rotational = L > 0 && Math.abs(W - H) / L < 0.12;
  if (route === 'economy') {
    roughKey = 'manual_mill'; roughTimeF = 1.6; drillKey = 'drill';
    noteRoute = '普铣粗加工（时间×1.6）+ 台钻钻孔 + CNC 精加工；设备费率低但占用工期更长、一致性略差';
  } else if (route === 'turn') {
    roughKey = 'cnc_lathe'; roughTimeF = mc.rough / mc.turn; finishKey = 'cnc_mill'; drillKey = 'cnc_mill';
    noteRoute = '车削开粗（回转体）+ 加工中心精加工/铣扁钻孔；适合轴/套类';
  }

  const ops = [];
  let seq = 5;
  // 编程（每单一次）
  const progCostTotal = (progMin / 60) * T.programmingRate;
  ops.push({
    seq: seq++, name: '编程/调机（每单一次）', machine: '—', min: r2(perPart(progMin, qty)), rate: T.programmingRate,
    cost: r2(perPart(progCostTotal, qty)), amortized: true,
    note: `编程 ${progMin} min × ${T.programmingRate} 元/h，摊到 ${qty} 件`,
  });
  // 装夹找正（每单 setups 次）
  const setupRate = machineRate(rates, finishKey);
  const setupCostTotal = (setupTotalMin / 60) * setupRate;
  ops.push({
    seq: seq++, name: `装夹找正（${setups} 次）`, machine: machine[finishKey].name, min: r2(perPart(setupTotalMin, qty)), rate: setupRate,
    cost: r2(perPart(setupCostTotal, qty)), amortized: true,
    note: `首次装夹找正 ${T.seeUpMin} min + 换面 ${setups - 1}×${T.clampingMin} min，摊到 ${qty} 件`,
  });
  // 备料
  ops.push({
    seq: seq++, name: '备料/锯切', machine: machine.saw.name, min: r2(sawMin),
    rate: machineRate(rates, 'saw'), cost: r2((sawMin / 60) * machineRate(rates, 'saw')),
    note: `毛坯 ${r2(bx)}×${r2(by)}×${r2(bz)} mm（单边余量 ${margin} mm），${r2(blankMass)} kg`,
  });
  // 粗加工
  const roughRate = machineRate(rates, roughKey);
  const roughTime = roughMin * roughTimeF;
  ops.push({
    seq: seq++, name: route === 'turn' ? '粗加工（车削开粗）' : (route === 'economy' ? '粗加工（普铣：面铣/侧铣/挖槽）' : '粗加工（面铣/侧铣/挖槽）'),
    machine: machine[roughKey].name, min: r2(roughTime), rate: roughRate, cost: r2((roughTime / 60) * roughRate),
    note: `去除余量 ${r2(removalCm3)} cm³，MRR ${mc.rough} cm³/min（${mc.label}）${roughTimeF !== 1 ? '，时间系数 ×' + roughTimeF : ''}`,
  });
  // 精加工
  const finishTime = finishMin;
  const finishRate = machineRate(rates, finishKey);
  ops.push({
    seq: seq++, name: '精加工（型面/轮廓/配合面）', machine: machine[finishKey].name, min: r2(finishTime), rate: finishRate,
    cost: r2((finishTime / 60) * finishRate),
    note: `精加工面积 ${Math.round(area)} mm² ÷ ${mc.finish} mm²/min × 公差系数 ${tolF} × 粗糙度系数 ${raF}`,
  });
  // 钻孔
  const drillRate = machineRate(rates, drillKey);
  if (holeCount > 0 || holeLen > 0) {
    ops.push({
      seq: seq++, name: '钻孔', machine: machine[drillKey].name, min: r2(drillMin), rate: drillRate,
      cost: r2((drillMin / 60) * drillRate),
      note: `${holeCount} 孔，总孔深 ${Math.round(holeLen)} mm ÷ 进给 ${mc.drill} mm/min + 位置辅助 ${holeCount}×0.3 min`,
    });
  }
  // 攻丝
  if (tapCount > 0) {
    const tapCost = tapCount * rates.rivet.tapPerHole;
    ops.push({
      seq: seq++, name: '攻丝', machine: '钳工/攻丝机', min: r2(tapCount * 0.8 / 60), rate: rates.rivet.tapPerHole * 60,
      cost: r2(tapCost), note: `${tapCount} 孔 × ${rates.rivet.tapPerHole} 元/孔`,
    });
  }
  // 去毛刺
  ops.push({
    seq: seq++, name: '去毛刺/倒钝/清洗', machine: '钳工', min: r2(deburrMin),
    rate: machineRate(rates, 'assembly'), cost: r2((deburrMin / 60) * machineRate(rates, 'assembly')),
    note: `基础 ${T.deburrMinBase} min + 孔数 ${holeCount}×0.08 min`,
  });
  // 检验
  ops.push({
    seq: seq++, name: '检验', machine: '检验', min: r2(inspectMin),
    rate: machineRate(rates, 'inspection'), cost: r2((inspectMin / 60) * machineRate(rates, 'inspection')),
    note: `按 ${input.tolerance || 'IT9'} / ${input.roughness || 'Ra3.2'} 抽检`,
  });

  const opCost = ops.reduce((s, o) => s + o.cost, 0);
  const areaM2 = area / 1e6;
  const sur = surfaceAndHeat({ rates, mat, surface: input.surface, heat: input.heat, areaM2, massKg: blankMass });

  return {
    mode: 'cnc',
    route,
    materialCost,
    materialDetail: {
      blankDesc: `${r2(bx)} × ${r2(by)} × ${r2(bz)} mm 方料（包围盒 ${r2(L)}×${r2(W)}×${r2(H)} + 单边余量 ${margin} mm）`,
      blankMass,
      removalCm3,
      price: matPrice,
      scrap,
      text: `毛坯 ${Math.round(blankVol / 1000)} cm³ × 密度 ${mat.density} g/cm³ = ${r2(blankMass)} kg × ${matPrice} 元/kg × (1+${Math.round(scrap * 100)}% 损耗)`,
    },
    ops,
    opCost,
    surfaceCost: sur.cost,
    surfaceItems: sur.items,
    rental: null,
    params: { tolF, raF, mc, setups, rotational, noteRoute, blankMass },
  };
}

/* ============ 钣金 ============ */

function buildSheet({ features, input, rates, mat, matPrice, route = 'laser' }) {
  const qty = Math.max(1, input.qty);
  const s = features.sheet || {};
  const t = input.thicknessOverride != null && input.thicknessOverride !== '' ? Number(input.thicknessOverride) : (s.thickness || 0) || 1.5;
  const flatArea = s.flatArea || (features.volume ? features.volume / t : 0) || 0;
  const cutLength = s.cutLength || 0;
  const pierceCount = s.pierceCount || 0;
  const bendCount = input.bendsOverride != null && input.bendsOverride !== '' ? Number(input.bendsOverride) : (s.bendCount || 0);
  const tapCount = input.tapCount != null && input.tapCount !== '' ? Number(input.tapCount) : (features.tapCount || 0);
  const oh = rates.overhead;
  const util = rates.sheet.utilization;
  const recover = rates.sheet.scrapRecover;
  const mass = (flatArea * t * mat.density) / 1e6; // kg
  const purchasedMass = mass / util;
  const materialGross = purchasedMass * matPrice * (1 + oh.scrap);
  const materialRecover = (purchasedMass - mass) * matPrice * recover;
  const materialCost = Math.max(0, materialGross - materialRecover);

  const ops = [];
  let seq = 5;
  const opsCost = {};

  if (route === 'punch') {
    // 冲压：按冲次计费 + 模具摊销
    const punch = rates.punch;
    const tier = punch.tiers.find((x) => t <= (x.ton === 16 ? 1.5 : x.ton === 60 ? 3 : 8)) || punch.tiers[punch.tiers.length - 1];
    const strokes = pierceCount + 1; // 孔/内轮廓 + 外形落料（估算）
    const strokeCost = strokes * tier.perStroke;
    const dieTotal = punch.diesCost;
    const diePerPart = perPart(dieTotal, qty);
    ops.push({
      seq: seq++, name: `冲压（${tier.ton}T 冲床，${strokes} 冲次）`, machine: '冲床', min: r2(strokes * 0.25 / 60), rate: tier.perStroke * 60,
      cost: r2(strokeCost), note: `每冲次 ${tier.perStroke} 元（${tier.ton}T 档）× ${strokes} 次（冲穿刺孔 + 外形落料）`,
    });
    ops.push({
      seq: seq++, name: '模具摊销', machine: '—', min: 0, rate: 0, cost: r2(diePerPart), amortized: true,
      note: `模具 ${dieTotal} 元 ÷ ${qty} 件${qty < punch.diesMinQty ? '（批量 < ' + punch.diesMinQty + '，建议改用激光切割）' : ''}`,
    });
    opsCost.punch = strokeCost;
    seq = 20;
  } else {
    // 激光切割：按延米 + 穿孔
    const laser = rates.laser;
    const isSS = mat.group === '不锈钢';
    const isAlu = mat.group === '铝合金';
    const perMM = isSS ? laser.ssPerMM : isAlu ? laser.aluPerMM : laser.steelPerMM;
    const perMeter = t * perMM;
    const cutCost = (cutLength / 1000) * perMeter;
    const pierceUnit = laser.pierce + laser.pierceThickPerMM * t;
    const pierceCost = pierceCount * pierceUnit;
    let laserCost = cutCost + pierceCost;
    const timeBased = (cutLength / laser.speedMMPerMin / 60) * machineRate(rates, 'laser');
    laserCost = Math.max(perMeter > 0 ? cutCost + pierceCost : timeBased, laser.minCharge);
    ops.push({
      seq: seq++, name: '激光切割', machine: '激光切割机', min: r2(cutLength / laser.speedMMPerMin),
      rate: laser.speedMMPerMin ? r2((laserCost / (cutLength / laser.speedMMPerMin / 60 || 1))) : 0,
      cost: r2(laserCost),
      note: `切割 ${Math.round(cutLength)} mm × ${r2(perMeter)} 元/m（板厚 ${t} mm × ${perMM} 元/m·mm）+ 穿孔 ${pierceCount}×${r2(pierceUnit)} 元；最低收费 ${laser.minCharge} 元`,
      detail: { timeBased: r2(timeBased) },
    });
    seq = 20;
  }

  // 折弯
  if (bendCount > 0) {
    const bendCharge = Math.max(bendCount * rates.bend.perBend, rates.bend.minCharge);
    const setupPer = perPart(rates.bend.setupCharge, qty);
    ops.push({
      seq: seq++, name: `数控折弯（${bendCount} 刀）`, machine: '数控折弯机', min: r2(bendCount * 0.4),
      rate: r2(rates.bend.perBend / (0.4 / 60)), cost: r2(bendCharge),
      note: `${bendCount} 刀 × ${rates.bend.perBend} 元/刀（最低 ${rates.bend.minCharge} 元）`,
    });
    ops.push({
      seq: seq++, name: '折弯编程/调模（每单）', machine: '—', min: 0, rate: 0, cost: r2(setupPer), amortized: true,
      note: `${rates.bend.setupCharge} 元/单 ÷ ${qty} 件`,
    });
  }

  // 焊接
  const w = { cost: 0, detail: '' };
  if (input.weldType && (Number(input.weldLength) > 0 || Number(input.weldPoints) > 0)) {
    if (input.weldType === '点焊') {
      const n = Number(input.weldPoints) || Math.round((Number(input.weldLength) || 0) / 50);
      w.cost = n * rates.weld.spotPerPoint;
      w.detail = `点焊 ${n} 点 × ${rates.weld.spotPerPoint} 元/点`;
    } else if (input.weldType === '激光焊') {
      const m = (Number(input.weldLength) || 0) / 1000;
      w.cost = m * rates.weld.laserPerM;
      w.detail = `激光焊 ${r2(m)} m × ${rates.weld.laserPerM} 元/m`;
    } else {
      const m = (Number(input.weldLength) || 0) / 1000;
      w.cost = m * rates.weld.arcPerM;
      w.detail = `${input.weldType} ${r2(m)} m × ${rates.weld.arcPerM} 元/m`;
    }
    w.cost = Math.max(w.cost, rates.weld.minCharge);
    ops.push({ seq: seq++, name: `焊接（${input.weldType}）`, machine: '焊工', min: 0, rate: 0, cost: r2(w.cost), note: w.detail + `（最低 ${rates.weld.minCharge} 元）` });
  }
  // 铆接/压铆/拉铆
  const rivetCount = Number(input.rivetCount) || 0;
  if (rivetCount > 0) {
    ops.push({ seq: seq++, name: '压铆/拉铆', machine: '钳工', min: 0, rate: 0, cost: r2(rivetCount * rates.rivet.perItem), note: `${rivetCount} 个 × ${rates.rivet.perItem} 元/个` });
  }
  // 攻丝
  if (tapCount > 0) {
    ops.push({ seq: seq++, name: '攻丝', machine: '钳工/攻丝机', min: 0, rate: 0, cost: r2(tapCount * rates.rivet.tapPerHole), note: `${tapCount} 孔 × ${rates.rivet.tapPerHole} 元/孔` });
  }
  // 单独打孔
  const drillHoleCount = Number(input.drillHoleCount) || 0;
  if (drillHoleCount > 0) {
    ops.push({ seq: seq++, name: '钻孔（额外）', machine: '钻床', min: 0, rate: 0, cost: r2(drillHoleCount * rates.rivet.drillPerHole), note: `${drillHoleCount} 孔 × ${rates.rivet.drillPerHole} 元/孔` });
  }
  // 组装
  const assemblyMin = Number(input.assemblyMin) || 0;
  if (assemblyMin > 0) {
    const assemblyCost = (assemblyMin / 60) * machineRate(rates, 'assembly');
    ops.push({ seq: seq++, name: '组装', machine: '钳工/组装', min: assemblyMin, rate: machineRate(rates, 'assembly'), cost: r2(assemblyCost), note: `${assemblyMin} min × ${machineRate(rates, 'assembly')} 元/h` });
  }
  // 检验
  const inspectMin = rates.time.inspectMinBase;
  ops.push({
    seq: seq++, name: '检验/包装', machine: '检验', min: inspectMin, rate: machineRate(rates, 'inspection'),
    cost: r2((inspectMin / 60) * machineRate(rates, 'inspection')),
    note: `按 ${input.tolerance || 'IT9'} 抽检`,
  });

  const opCost = ops.reduce((s, o) => s + o.cost, 0);
  const areaM2 = features.area > 0 ? features.area / 1e6 : (2 * flatArea) / 1e6;
  const sur = surfaceAndHeat({ rates, mat, surface: input.surface, heat: input.heat, areaM2, massKg: mass });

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
      text: `展开面积 ${Math.round(flatArea)} mm² × 板厚 ${t} mm × 密度 ${mat.density} g/cm³ = ${r2(mass)} kg；利用率 ${Math.round(util * 100)}% → 采购 ${r2(purchasedMass)} kg × ${matPrice} 元/kg × (1+${Math.round(oh.scrap * 100)}%) − 边角料回收抵扣`,
    },
    ops,
    opCost,
    surfaceCost: sur.cost,
    surfaceItems: sur.items,
    params: { thickness: t, flatArea, mass, cutLength, pierceCount, bendCount, tapCount, weld: w },
  };
}

/* ============ 组合 → 报价 ============ */

function composePrice({ materialCost, opCost, surfaceCost, rates, qty }) {
  const oh = rates.overhead;
  const direct = materialCost + opCost + surfaceCost;
  const management = direct * oh.management;
  const profit = (direct + management) * oh.profit;
  let unit = direct + management + profit + oh.packaging;
  let smallBatch = false;
  if (qty <= oh.smallBatchMin && oh.smallBatchMarkup) { unit *= 1 + oh.smallBatchMarkup; smallBatch = true; }
  const disc = discountFactor(qty, oh.batchDiscount);
  unit *= disc;
  let total = unit * qty;
  let minApplied = false;
  if (total < oh.minOrder) { total = oh.minOrder; unit = total / qty; minApplied = true; }
  const taxFactor = 1 + oh.tax;
  return {
    direct, management, profit, packaging: oh.packaging, smallBatch, discount: disc, minApplied,
    unitExclTax: unit, unitInclTax: unit * taxFactor,
    totalExclTax: total, totalInclTax: total * taxFactor,
    taxAmount: total * oh.tax * (1),
  };
}

export function resolveMode(features, input) {
  if (input.mode === 'cnc' || input.mode === 'sheet') return input.mode;
  if (!features) return 'cnc';
  if (features.mode === 'sheet') return 'sheet';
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

  let built;
  if (mode === 'sheet') built = buildSheet({ features, input: q, rates, mat, matPrice: pm.price, route: routeMode || 'laser' });
  else built = buildMachining({ features, input: q, rates, mat, matPrice: pm.price, route: routeMode || 'standard' });

  const price = composePrice({ materialCost: built.materialCost, opCost: built.opCost, surfaceCost: built.surfaceCost, rates, qty: q.qty });

  // 成本明细
  const breakdown = [];
  breakdown.push({ group: '材料', name: `${matName} 材料费`, detail: built.materialDetail.text, amount: r2(built.materialCost) });
  for (const op of built.ops) breakdown.push({ group: '加工', name: op.name, detail: op.note, amount: r2(op.cost), op: true });
  if (built.surfaceCost > 0) for (const it of built.surfaceItems) breakdown.push({ group: '表面/热处理', name: it.name, detail: it.detail, amount: r2(it.amount) });
  breakdown.push({ group: '管理费', name: `管理费 ${Math.round(rates.overhead.management * 100)}%`, detail: `（材料+加工+表面）× ${rates.overhead.management}`, amount: r2(price.management) });
  breakdown.push({ group: '利润', name: `利润 ${Math.round(rates.overhead.profit * 100)}%`, detail: `（直接成本+管理费）× ${rates.overhead.profit}`, amount: r2(price.profit) });
  breakdown.push({ group: '包装', name: '包装/运费', detail: '按件计', amount: r2(price.packaging) });
  if (price.smallBatch) breakdown.push({ group: '小批量', name: `小批量加价 ${Math.round(rates.overhead.smallBatchMarkup * 100)}%`, detail: `数量 ≤ ${rates.overhead.smallBatchMin}`, amount: null });
  if (price.discount !== 1) breakdown.push({ group: '批量', name: `批量折扣 ×${price.discount}`, detail: `数量 ${q.qty}`, amount: null });
  breakdown.push({ group: '税', name: `增值税 ${Math.round(rates.overhead.tax * 100)}%`, detail: price.minApplied ? `已触达最低起订金额 ${rates.overhead.minOrder} 元` : '按未税价计', amount: r2(price.taxAmount) });

  // 置信度与待确认
  const assess = assessConfidence({ features, input: q, mode, built, rates });
  const baseUnit = q.includeTax === false ? price.unitExclTax : price.unitInclTax;
  const low = baseUnit * (1 - assess.uncertainty);
  const high = baseUnit * (1 + assess.uncertainty);

  return {
    ok: true,
    mode,
    route: built.route,
    qty: q.qty,
    material: { name: matName, price: pm.price, priceSource: pm.source, density: mat.density, group: mat.group, mrr: mat.mrr, index: mat.index, weight: mat.weight },
    input: q,
    price: {
      unit: r2(baseUnit),
      unitExclTax: r2(price.unitExclTax),
      unitInclTax: r2(price.unitInclTax),
      total: r2(q.includeTax === false ? price.totalExclTax : price.totalInclTax),
      totalExclTax: r2(price.totalExclTax),
      totalInclTax: r2(price.totalInclTax),
      low: r2(low), high: r2(high), widthPct: Math.round(assess.uncertainty * 2 * 100),
      confidence: assess.confidence, uncertainty: assess.uncertainty,
      minApplied: price.minApplied, smallBatch: price.smallBatch, discount: price.discount,
      includeTax: q.includeTax !== false,
    },
    breakdown,
    ops: built.ops,
    materialDetail: built.materialDetail,
    params: built.params,
    surface: built.surfaceItems,
    assumptions: buildAssumptions({ features, input: q, mode, built, rates, mat }),
    gaps: assess.gaps,
    notes: features.notes || [],
  };
}

function buildAssumptions({ features, input, mode, built, rates, mat }) {
  const a = [];
  if (mode === 'cnc') {
    const margin = input.blankMarginMM != null && input.blankMarginMM !== '' ? Number(input.blankMarginMM) : rates.cnc.blankMarginMM;
    a.push(`毛坯按包围盒单边 +${margin} mm 方料计，材料损耗 ${Math.round(rates.overhead.scrap * 100)}%`);
    a.push(`切削参数按「${built.params.mc.label}」组：粗加工 ${built.params.mc.rough} cm³/min、精加工 ${built.params.mc.finish} mm²/min、钻孔进给 ${built.params.mc.drill} mm/min`);
    a.push(`公差 ${input.tolerance}（时间系数 ${built.params.tolF}）、粗糙度 ${input.roughness}（系数 ${built.params.raF}）；装夹 ${built.params.setups} 次`);
    if (built.params.noteRoute) a.push('工艺路线：' + built.params.noteRoute);
  } else {
    const p = built.params;
    a.push(`展开面积 ${Math.round(p.flatArea)} mm²、板厚 ${p.thickness} mm、材料利用率 ${Math.round(rates.sheet.utilization * 100)}%、边角料回收抵扣 ${Math.round(rates.sheet.scrapRecover * 100)}%`);
    a.push(`激光切割按 元/m = 板厚 × 系数（碳钢 ${rates.laser.steelPerMM} / 不锈钢 ${rates.laser.ssPerMM} / 铝 ${rates.laser.aluPerMm || rates.laser.aluPerMM}），穿孔 ${rates.laser.pierce} 元/孔 + 板厚附加，最低 ${rates.laser.minCharge} 元`);
    a.push(`折弯 ${p.bendCount} 刀 × ${rates.bend.perBend} 元/刀，最低 ${rates.bend.minCharge} 元 + 每单调模 ${rates.bend.setupCharge} 元`);
    if (input.weldType && (input.weldLength > 0 || input.weldPoints > 0)) a.push(`焊接：${input.weldType}`);
  }
  a.push(`管理费 ${Math.round(rates.overhead.management * 100)}%、利润 ${Math.round(rates.overhead.profit * 100)}%、增值税 ${Math.round(rates.overhead.tax * 100)}%、最低起订 ${rates.overhead.minOrder} 元`);
  return a;
}

function assessConfidence({ features, input, mode, built, rates }) {
  let unc = 0.08;
  const gaps = [];
  const hasDrawing = features.hasDxf || (features.drawing && features.drawing.matches && features.drawing.matches.length > 0);
  if (!hasDrawing) { unc += 0.10; gaps.push('未提供 2D 图纸：公差 / 粗糙度 / 螺纹 / 表面处理按输入默认值计，未注要求可能与实际不符'); }
  if (!features.has3d) { unc += 0.06; gaps.push('未提供 3D 模型：体积与特征由 2D 图纸推算'); }
  if (mode === 'sheet') {
    if (!features.hasDxf) { unc += 0.08; gaps.push('无 DXF 展开图：切割长度按包围盒 + 孔周长估算（偏下限）'); }
    if (!features.sheet.thickness && !(input.thicknessOverride > 0)) { unc += 0.05; gaps.push('板厚未识别：按 1.5 mm 计算，请手动填写板厚'); }
    if (!features.sheet.bendCount && !(input.bendsOverride > 0)) { unc += 0.04; gaps.push('折弯数量未识别：如实际有折弯，请在“折弯刀数”中填写'); }
    if (!features.sheet.pierceCount) { unc += 0.02; gaps.push('穿孔/孔数未识别（按 0 计）'); }
  } else {
    if (!features.holeCount) { unc += 0.04; gaps.push('未识别到孔特征：如零件有孔或螺纹，请补充 2D 图纸或手动填写孔数'); }
    if (features.holes && features.holes.some((h) => !h.depth)) { unc += 0.02; gaps.push('部分孔深度未知：按最小外形尺寸估算'); }
    if (!features.volume) { unc += 0.10; gaps.push('零件体积未知：无法计算材料去除量，粗加工时间按包围盒估算'); }
  }
  if (input.surface && input.surface.length && !built.surfaceItems.length) { unc += 0.03; gaps.push('所选表面处理在费率表中无对应项，未计入'); }
  if (built.materialDetail && built.materialDetail.price == null) { unc += 0.05; gaps.push('材料单价未知'); }
  unc = clamp(unc, 0.05, 0.45);
  return { uncertainty: +unc.toFixed(3), confidence: +(1 - unc).toFixed(2), gaps };
}

/* ============ 工艺路线对比 + 批量价格 ============ */

export function quoteWithRoutes({ features, input, rates, market, preferredRoute }) {
  const q = { ...QUOTE_DEFAULTS, ...input };
  const mode = resolveMode(features, q);
  const qty = Math.max(1, Math.floor(Number(q.qty) || 1));
  const routeDefs = mode === 'sheet'
    ? [
        { key: 'laser', name: '激光切割 + 数控折弯' },
        { key: 'punch', name: '冲压成形 + 折弯（含模具摊销）' },
      ]
    : (() => {
        const size = features.bbox ? features.bbox.size.slice().sort((a, b) => b - a) : [100, 60, 20];
        const rotational = size[0] > 0 && Math.abs(size[1] - size[2]) / size[0] < 0.12;
        const list = [
          { key: 'standard', name: '标准：加工中心（VMC）完成铣削 + 钻孔' },
          { key: 'economy', name: '经济：普铣粗加工 + 台钻钻孔 + CNC 精加工' },
        ];
        if (rotational) list.push({ key: 'turn', name: '车削开粗 + 加工中心精加工（回转体）' });
        return list;
      })();

  const routes = [];
  for (const rd of routeDefs) {
    const res = computeQuote({ features, input: q, rates, market, routeMode: rd.key });
    routes.push({
      key: rd.key, name: rd.name,
      unit: res.price.unit, total: res.price.total,
      exclTax: res.price.unitExclTax,
      opCost: r2(res.ops.reduce((s, o) => s + o.cost, 0)),
      materialCost: r2(res.materialDetail.price != null ? (res.breakdown.find((b) => b.group === '材料') || {}).amount : 0),
      note: mode === 'sheet'
        ? (rd.key === 'punch'
            ? `冲次 × 单价 + 模具 ${rates.punch.diesCost} 元摊到 ${qty} 件；批量 ≥ ${rates.punch.diesMinQty} 件更划算`
            : `按延米 ${'板厚×系数'} + 穿孔计；无需模具，适合中小批量`)
        : (res.params.noteRoute || '加工中心一次装夹多面加工，精度与一致性最好'),
    });
  }
  let chosen = routes[0];
  for (const r of routes) if (r.unit < chosen.unit) chosen = r;
  const preferred = preferredRoute ? routes.find((r) => r.key === preferredRoute) : null;
  const autoChosen = chosen;
  if (preferred) chosen = preferred;

  // 批量价格表
  const qtyList = [...new Set((q.qtyList || [1, 10, 50, 100, 500]).concat([qty]))].sort((a, b) => a - b);
  const table = [];
  for (const n of qtyList) {
    const res = computeQuote({ features, input: q, rates, market, routeMode: chosen.key, qtyOverride: n });
    table.push({ qty: n, unit: res.price.unit, total: res.price.total, discount: res.price.discount, minApplied: res.price.minApplied });
  }

  // 主结果用选定路线
  const main = computeQuote({ features, input: q, rates, market, routeMode: chosen.key });
  main.routes = routes;
  main.chosenRoute = chosen.key;
  main.autoRoute = autoChosen.key;
  main.table = table;
  main.routeNote = routes.find((r) => r.key === chosen.key)?.note || '';
  return main;
}
