/**
 * 材料数据库
 * price: 基准价（元/kg，含税，2026-12 华东地区参考中位价，可在界面/费率表修改）
 * index: 行情联动品种（cu 沪铜 / al 沪铝 / zn 沪锌 / ni 沪镍 / ss 不锈钢 / rebar 螺纹钢 / hc 热卷 / wr 线材）
 * weight: 行情联动权重（0~1，其余部分视为加工费/流通费/固定价）
 * mrr: 切削加工性分组（决定切削参数）
 */
export const MATERIALS = {
  // ---- 碳钢 ----
  '45#钢':     { density: 7.85, price: 6.5,  index: 'rebar', weight: 0.55, mrr: 'steel',   group: '碳钢',   weldable: true,  note: '调质/正火另计' },
  'Q235':      { density: 7.85, price: 5.6,  index: 'rebar', weight: 0.55, mrr: 'steel',   group: '碳钢',   weldable: true },
  'Q355':      { density: 7.85, price: 6.2,  index: 'rebar', weight: 0.55, mrr: 'steel',   group: '碳钢',   weldable: true },
  '20#钢':     { density: 7.85, price: 6.3,  index: 'rebar', weight: 0.55, mrr: 'steel',   group: '碳钢',   weldable: true },
  '冷轧板SPCC': { density: 7.85, price: 6.0,  index: 'hc',    weight: 0.55, mrr: 'steel',   group: '碳钢',   weldable: true,  note: '钣金常用' },
  '镀锌板SGCC': { density: 7.85, price: 6.8,  index: 'hc',    weight: 0.55, mrr: 'steel',   group: '碳钢',   weldable: true,  note: '钣金常用' },
  '40Cr':      { density: 7.85, price: 7.8,  index: 'rebar', weight: 0.5,  mrr: 'steel',   group: '合金钢', weldable: true },
  '42CrMo':    { density: 7.85, price: 9.5,  index: 'rebar', weight: 0.45, mrr: 'steel',   group: '合金钢', weldable: true },
  '65Mn':      { density: 7.85, price: 8.5,  index: 'rebar', weight: 0.45, mrr: 'steel',   group: '合金钢', weldable: true },
  '20CrMnTi':  { density: 7.85, price: 8.6,  index: 'rebar', weight: 0.45, mrr: 'steel',   group: '合金钢', weldable: true },
  '40Crmo':    { density: 7.85, price: 9.5,  index: 'rebar', weight: 0.45, mrr: 'steel',   group: '合金钢', weldable: true, note: '与42CrMo相近' },
  'Cr12MoV':   { density: 7.85, price: 32,   index: 'rebar', weight: 0.2,  mrr: 'steel',   group: '模具钢', weldable: false },
  'GCr15':     { density: 7.81, price: 12,   index: 'rebar', weight: 0.3,  mrr: 'steel',   group: '轴承钢', weldable: false },
  'HT200':     { density: 7.2,  price: 5.5,  index: 'rebar', weight: 0.5,  mrr: 'steel',   group: '铸铁',   weldable: false },
  'QT450':     { density: 7.1,  price: 6.5,  index: 'rebar', weight: 0.5,  mrr: 'steel',   group: '铸铁',   weldable: false },
  // ---- 不锈钢 ----
  '304':       { density: 7.93, price: 22,   index: 'ss',    weight: 0.72, mrr: 'ss',      group: '不锈钢', weldable: true },
  '304不锈钢板': { density: 7.93, price: 22,   index: 'ss',    weight: 0.72, mrr: 'ss',      group: '不锈钢', weldable: true, note: '钣金用' },
  '316L':      { density: 7.98, price: 30,   index: 'ss',    weight: 0.55, mrr: 'ss',      group: '不锈钢', weldable: true, mix: { ni: 0.22 } },
  '201':       { density: 7.93, price: 14,   index: 'ss',    weight: 0.65, mrr: 'ss',      group: '不锈钢', weldable: true },
  // ---- 铝合金 ----
  '6061-T6':   { density: 2.70, price: 26,   index: 'al',    weight: 0.85, mrr: 'alu',     group: '铝合金', weldable: true },
  '6061铝板':  { density: 2.70, price: 26,   index: 'al',    weight: 0.85, mrr: 'alu',     group: '铝合金', weldable: true, note: '钣金用' },
  '5052铝板':  { density: 2.68, price: 24,   index: 'al',    weight: 0.85, mrr: 'alu',     group: '铝合金', weldable: true, note: '钣金用' },
  '7075-T6':   { density: 2.81, price: 34,   index: 'al',    weight: 0.8,  mrr: 'alu',     group: '铝合金', weldable: false },
  '2A12':      { density: 2.78, price: 32,   index: 'al',    weight: 0.8,  mrr: 'alu',     group: '铝合金', weldable: true },
  // ---- 铜及铜合金 ----
  'H62黄铜':   { density: 8.5,  price: 62,   index: 'cu',    weight: 0.85, mrr: 'copper',  group: '铜合金', weldable: true },
  'T2紫铜':    { density: 8.96, price: 78,   index: 'cu',    weight: 0.85, mrr: 'copper',  group: '铜合金', weldable: true },
  'ZCuSn10':   { density: 8.8,  price: 75,   index: 'cu',    weight: 0.6,  mrr: 'copper',  group: '铜合金', weldable: true, mix: { sn: 0.12 } },
  // ---- 钛 / 工程塑料 ----
  'TC4':       { density: 4.51, price: 320,  index: null,    weight: 0,    mrr: 'ti',      group: '钛合金', weldable: true },
  'POM':       { density: 1.41, price: 18,   index: null,    weight: 0,    mrr: 'plastic', group: '工程塑料', weldable: false },
  '尼龙PA6':   { density: 1.15, price: 25,   index: null,    weight: 0,    mrr: 'plastic', group: '工程塑料', weldable: false },
  'ABS':       { density: 1.05, price: 12,   index: null,    weight: 0,    mrr: 'plastic', group: '工程塑料', weldable: false },
  'PMMA亚克力': { density: 1.19, price: 20,   index: null,    weight: 0,    mrr: 'plastic', group: '工程塑料', weldable: false },
  '电木':      { density: 1.40, price: 22,   index: null,    weight: 0,    mrr: 'plastic', group: '工程塑料', weldable: false },
};

/** 常见材料写法别名 → 标准名 */
export const MATERIAL_ALIASES = [
  [/45\s*#?\s*(钢|号钢)?/, '45#钢'],
  [/45\s*钢/, '45#钢'],
  [/Q235/i, 'Q235'],
  [/Q355/i, 'Q355'],
  [/20\s*#?\s*钢/, '20#钢'],
  [/SPCC/i, '冷轧板SPCC'],
  [/SGCC|镀锌板/i, '镀锌板SGCC'],
  [/40\s*Cr\b(?!.*Mo)/i, '40Cr'],
  [/42CrMo/i, '42CrMo'],
  [/65Mn/i, '65Mn'],
  [/20CrMnTi/i, '20CrMnTi'],
  [/Cr12MoV?/i, 'Cr12MoV'],
  [/GCr15/i, 'GCr15'],
  [/316L/i, '316L'],
  [/304/, '304'],
  [/SUS\s*201|201/i, '201'],
  [/6061/i, '6061-T6'],
  [/5052/i, '5052铝板'],
  [/7075/i, '7075-T6'],
  [/2A12/i, '2A12'],
  [/H62|黄铜/i, 'H62黄铜'],
  [/T2|紫铜/i, 'T2紫铜'],
  [/ZCuSn10|锡青铜/i, 'ZCuSn10'],
  [/TC4|钛合金/i, 'TC4'],
  [/POM|赛钢/i, 'POM'],
  [/PA6|尼龙/i, '尼龙PA6'],
  [/ABS/i, 'ABS'],
  [/PMMA|亚克力/i, 'PMMA亚克力'],
  [/电木|酚醛/i, '电木'],
];

/** 行情品种 → 中文名 */
export const INDEX_LABELS = {
  cu: '沪铜主连',
  al: '沪铝主连',
  zn: '沪锌主连',
  ni: '沪镍主连',
  pb: '沪铅主连',
  sn: '沪锡主连',
  ss: '不锈钢主连',
  rebar: '螺纹钢主连',
  hc: '热卷主连',
  wr: '线材主连',
  au: '沪金主连',
  ag: '沪银主连',
};

export function findMaterialByName(text) {
  if (!text) return null;
  for (const [re, name] of MATERIAL_ALIASES) {
    if (re.test(text)) return name;
  }
  return null;
}

/**
 * 切削参数（按 mrr 分组）
 *  - rough  : 粗加工体积去除率 cm³/min（Ø16 立铣刀侧铣/开槽，约 30% 机床效率）
 *  - face   : 面铣有效去除率 mm²/min（Ø50 面铣刀：n=1000·Vc/(π·D)，vf=fz·z·n，×切宽 50 mm × 0.3 效率）
 *  - feed   : 轮廓侧铣进给 mm/min（Ø16 立铣刀，粗加工侧吃刀量全刀宽）
 *  - ap     : 粗加工轴向切深 mm（决定轮廓走刀层数）
 *  - finish : 精加工有效去除率 mm²/min（Ø16/Ø12 立铣刀精铣）
 *  - drill  : 钻孔进给 mm/min（Ø6 钻头，钢件 f≈0.1 mm/r × n≈800 r/min）
 *  - turn   : 车削体积去除率 cm³/min
 * 例：45 钢 Vc=150 m/min、D=50、z=6、fz=0.15 → n≈955 r/min、vf≈860 mm/min，
 *     去除率 860×50≈4.3 万 mm²/min，取 0.3 效率 ≈ 13,800 mm²/min。
 */
export const MACHINING = {
  steel:   { rough: 26, face: 13800, feed: 480,  ap: 8,  finish: 9000,  drill: 80,  turn: 45,   label: '钢' },
  ss:      { rough: 15, face: 5200,  feed: 260,  ap: 5,  finish: 5500,  drill: 45,  turn: 28,   label: '不锈钢' },
  alu:     { rough: 55, face: 40000, feed: 1500, ap: 12, finish: 20000, drill: 220, turn: 120,  label: '铝合金' },
  copper:  { rough: 40, face: 14000, feed: 700,  ap: 8,  finish: 14000, drill: 150, turn: 90,   label: '铜' },
  ti:      { rough: 9,  face: 3000,  feed: 180,  ap: 3,  finish: 4000,  drill: 30,  turn: 18,   label: '钛合金' },
  plastic: { rough: 80, face: 38000, feed: 1600, ap: 10, finish: 30000, drill: 300, turn: 150,  label: '塑料' },
};

/** 行情基准（与 materials.price 基准价同一时点：2026-12-22 收盘，元/吨） */
export const INDEX_REF = {
  cu: 91810, al: 19295, zn: 23865, ni: 114510, pb: 15635, sn: 323890,
  ss: 13725, rebar: 2943, hc: 3108, wr: 3278,
};

/** 行情联动后的材料单价（元/kg） */
export function priceWithMarket(name, market, manualPrice) {
  if (manualPrice !== null && manualPrice !== undefined && manualPrice !== '' && Number.isFinite(Number(manualPrice))) {
    return { price: Number(manualPrice), source: '手动覆盖', raw: Number(manualPrice) };
  }
  const mat = MATERIALS[name];
  if (!mat) return { price: 0, source: '未知材料', raw: 0 };
  let factor = 1;
  const detail = [];
  const add = (idxKey, w) => {
    if (!w) return;
    const now = market && market.quotes && market.quotes[idxKey] && market.quotes[idxKey].price;
    const ref = INDEX_REF[idxKey];
    if (!now || !ref) return;
    factor += w * (now / ref - 1);
    detail.push(`${idxKey} ${now}/${ref}`);
  };
  add(mat.index, mat.weight);
  if (mat.mix) for (const k of Object.keys(mat.mix)) add(k, mat.mix[k]);
  if (detail.length) return { price: +(mat.price * factor).toFixed(2), source: '行情联动（' + detail.join('，') + '）', raw: mat.price };
  return { price: mat.price, source: '基准价', raw: mat.price };
}
