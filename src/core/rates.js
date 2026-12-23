/**
 * 默认费率表（行业示例值，华东地区、含税口径的常见中位区间；用户可编辑/导入自家费率表）
 * 金额单位：元；时间单位：min
 */
export const DEFAULT_RATES = {
  meta: {
    title: 'CNC/钣金 行业示例费率表',
    region: '华东',
    version: '2027.01',
    note: '示例费率仅供参考，请按自有设备费率与历史报价校准',
  },
  machine: {
    cnc_mill:   { name: '加工中心 VMC',        rate: 85 },
    cnc_lathe:  { name: '数控车床',            rate: 65 },
    manual_mill:{ name: '立式铣床/普铣',        rate: 52 },
    manual_lathe:{ name: '普通车床',           rate: 50 },
    grinder:    { name: '平面磨床',            rate: 90 },
    wire_edm:   { name: '线切割',              rate: 70 },
    edm:        { name: '电火花',              rate: 90 },
    saw:        { name: '带锯床（备料）',      rate: 40 },
    drill:      { name: '摇臂钻/台钻',         rate: 35 },
    laser:      { name: '激光切割（按小时）',  rate: 60 },
    bending:    { name: '数控折弯（按小时）',  rate: 60 },
    punch:      { name: '冲床',                rate: 45 },
    welder:     { name: '焊工（按小时）',      rate: 55 },
    assembly:   { name: '钳工/组装（按小时）', rate: 40 },
    inspection: { name: '检验（按小时）',      rate: 45 },
  },
  time: {
    seeUpMin: 8,        // 首次装夹/找正
    clampingMin: 3,     // 换面装夹
    programmingMin: 8,  // 编程（每单摊）
    programmingRate: 120,
    faceAuxMin: 2,      // 铣六面 辅助（对刀/换刀/测量）
    finishAuxMin: 2,    // 外形/内腔/精铣 辅助
    drillAuxMinBase: 1.5, // 钻孔 辅助基础（定位/换刀）
    drillAuxPerHole: 0.3, // 每孔 辅助
    deburrMinBase: 6,
    inspectMinBase: 5,
    sawMinBase: 2,
    grindMinPerCm2: 0.12, // 平面磨削 单面 min/cm²
    grindAuxMin: 1.2,     // 磨床 装夹/修砂轮/测量
    packagingMinBase: 2,  // 清洗吹干包装
    tapMinPerHole: 1,     // 攻丝 机时 min/孔（M3~M8，含换丝锥/退刀）
    tapRate: 60,          // 攻丝 元/h
    finishDefaultRa: 'Ra3.2',
  },
  laser: {
    // 按延米：元/m = 板厚(mm) × 系数；穿孔费 元/个；最低收费
    steelPerMM: 1.5,
    ssPerMM: 2.5,
    aluPerMM: 1.8,
    pierce: 0.8,
    pierceThickPerMM: 0.12,
    minCharge: 15,
    // 按小时估算能力：切割速度参考 mm/min（板厚≤3mm 碳钢）
    speedMMPerMin: 5000,
    loadAuxMin: 0.5,    // 上下料/对焦 辅助 min/件
  },
  bend: {
    perBend: 1.0,      // 元/刀（含取放）
    setupCharge: 12,   // 每单编程调试
    minCharge: 10,
    bendMinPerBend: 0.4, // 折弯机时 min/刀
    bendSetupMin: 3,     // 每单调模 min
  },
  punch: {
    // 冲床吨位阶梯：元/冲次
    tiers: [
      { ton: 16, perStroke: 0.06 },
      { ton: 60, perStroke: 0.15 },
      { ton: 200, perStroke: 0.5 },
    ],
    defaultTon: 60,
    diesCost: 6000,     // 冲压模具参考（元/套），按批量摊销
    diesMinQty: 100,    // 小于此数量建议激光（模具不摊）
  },
  weld: {
    spotPerPoint: 0.5,   // 点焊 元/点
    arcPerM: 18,         // 氩弧焊/二保焊 元/m
    laserPerM: 45,       // 激光焊 元/m
    minCharge: 8,
  },
  rivet: {
    perItem: 0.8,        // 压铆/拉铆 元/个
    tapPerHole: 1.0,     // 攻丝 元/孔（M3~M8）
    tapBigHole: 2.5,     // ≥M10
    drillPerHole: 0.6,   // 单独打孔 元/孔（钣金）
  },
  surface: {
    '喷砂':     { price: 6,  unit: '元/m²' },
    '喷塑':     { price: 18, unit: '元/m²' },
    '阳极氧化': { price: 12, unit: '元/m²' },
    '电镀锌':   { price: 8,  unit: '元/m²' },
    '镀镍':     { price: 15, unit: '元/m²' },
    '发黑':     { price: 3,  unit: '元/m²' },
    '钝化':     { price: 4,  unit: '元/m²' },
    '抛光':     { price: 15, unit: '元/m²' },
    '热处理-调质': { price: 2.5, unit: '元/kg' },
    '热处理-淬火': { price: 3.5, unit: '元/kg' },
    '热处理-渗碳': { price: 4.5, unit: '元/kg' },
    '热处理-氮化': { price: 5.0, unit: '元/kg' },
  },
  overhead: {
    management: 0.15,      // 管理费（只对加工费）
    customerFactor: 1.30,  // 客户系数（成本 × 系数 = 客户价，利润不单独进成本）
    calibration: 0.83,     // 定额校准系数（历史报价残差校准：工时定额 × 0.83）
    outsourceMinOrder: 45, // 外协最低收费（元/单）
    tax: 0.13,             // 增值税
    scrap: 0.05,           // 材料损耗
    packaging: 0,          // 包装/运费（元/件，0 = 不做单列）
    minOrder: 80,          // 最低起订金额（未税客户价整单）
    rangeHalf: 0.12,       // 成本区间基准半宽（历史定额残差 ±12%，再叠加资料不完整度 ±uncertainty）
    reviewWidthPct: 45,    // 区间宽度超过此值 → 建议人工复核
  },
  sheet: {
    utilization: 0.8,   // 板材利用率
    scrapRecover: 0.25, // 边角料回收占材料成本比例（抵扣）
    bendAllowanceK: 0.33, // 中性层系数 K（展开估算用，可选）
  },
  cnc: {
    blankMarginMM: 2,    // 毛坯单边余量
    clampingAccounts: 1,
    nearNetThreshold: 3, // 方块料体积 > 零件体积 × 3 时改近净料
    nearNetFactor: 1.3,  // 近净料体积 = 零件体积 × 1.3
    finishAreaFactor: 0.25, // 需精加工的表面积占比
  },
};

/** 深拷贝默认费率 */
export function cloneRates(r) {
  return JSON.parse(JSON.stringify(r || DEFAULT_RATES));
}

/** 将嵌套对象压平成 [{path, value, desc}]，用于表格编辑与 CSV */
export function flattenRates(rates) {
  const rows = [];
  const walk = (obj, prefix) => {
    for (const k of Object.keys(obj)) {
      const v = obj[k];
      const p = prefix ? `${prefix}.${k}` : k;
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        walk(v, p);
      } else if (Array.isArray(v)) {
        rows.push({ path: p, value: JSON.stringify(v), desc: '' });
      } else {
        rows.push({ path: p, value: v, desc: '' });
      }
    }
  };
  walk(rates, '');
  return rows;
}

/** 从压平数组合并回对象（只接受已存在的路径，防止注入） */
export function applyFlat(rates, rows) {
  const out = cloneRates(rates);
  for (const { path, value } of rows) {
    const parts = path.split('.');
    let cur = out;
    let ok = true;
    for (let i = 0; i < parts.length - 1; i++) {
      if (cur[parts[i]] && typeof cur[parts[i]] === 'object') cur = cur[parts[i]];
      else { ok = false; break; }
    }
    if (!ok || !(parts[parts.length - 1] in cur)) continue;
    const old = cur[parts[parts.length - 1]];
    if (typeof old === 'number') {
      const n = Number(value);
      if (Number.isFinite(n)) cur[parts[parts.length - 1]] = n;
    } else if (typeof old === 'string') {
      cur[parts[parts.length - 1]] = String(value);
    } else if (typeof old === 'boolean') {
      cur[parts[parts.length - 1]] = /^(1|true|yes|是)$/i.test(String(value));
    } else if (Array.isArray(old)) {
      try {
        const parsed = JSON.parse(String(value));
        if (Array.isArray(parsed)) cur[parts[parts.length - 1]] = parsed;
      } catch { /* 忽略非法 JSON，保留原值 */ }
    } else {
      cur[parts[parts.length - 1]] = value;
    }
  }
  return out;
}

/** 导出 CSV（path,value） */
export function ratesToCSV(rates) {
  const rows = flattenRates(rates);
  const esc = (s) => {
    s = String(s ?? '');
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  return 'path,value\n' + rows.map((r) => `${esc(r.path)},${esc(r.value)}`).join('\n') + '\n';
}

/** 解析 CSV（path,value）→ 合并 */
export function ratesFromCSV(text, baseRates) {
  const lines = text.replace(/\r/g, '').split('\n').filter((l) => l.trim() && !/^path\s*,/i.test(l));
  const rows = [];
  for (const line of lines) {
    // 简易 CSV 解析（支持引号）
    const cells = [];
    let cur = '', inQ = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (inQ) {
        if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
        else if (ch === '"') inQ = false;
        else cur += ch;
      } else if (ch === '"') inQ = true;
      else if (ch === ',') { cells.push(cur); cur = ''; }
      else cur += ch;
    }
    cells.push(cur);
    if (cells.length >= 2) rows.push({ path: cells[0].trim(), value: cells.slice(1).join(',').trim() });
  }
  return applyFlat(baseRates, rows);
}
