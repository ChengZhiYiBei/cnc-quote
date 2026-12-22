/**
 * 图纸文本解析：PDF 文字抽取 + 关键工程信息正则识别
 * 说明：图纸识别仅用于“参数预填/提示”，最终以人工复核为准。
 */
import { findMaterialByName, MATERIALS } from '../materials.js';

const TREATMENTS = [
  ['喷塑', /喷塑|喷粉|粉末喷涂|静电喷涂/],
  ['喷砂', /喷砂|喷丸/],
  ['阳极氧化', /阳极氧化|本色氧化|硬质氧化/],
  ['电镀锌', /电镀锌|镀锌|彩锌|蓝白锌/],
  ['镀镍', /镀镍/],
  ['发黑', /发黑|氧化发黑/],
  ['钝化', /钝化/],
  ['抛光', /抛光/],
  ['拉丝', /拉丝/],
];

const HEATS = [
  ['调质', /调质/],
  ['淬火', /淬火/],
  ['渗碳', /渗碳/],
  ['氮化', /氮化|渗氮/],
  ['高频淬火', /高频淬火/],
  ['正火', /正火/],
  ['退火', /退火/],
];

export function extractDrawingInfo(text) {
  const t = String(text || '').replace(/\u00a0/g, ' ');
  const info = { rawLength: t.length, text: t.slice(0, 6000), matches: [] };
  if (!t.trim()) return info;
  const push = (field, value, snippet) => {
    if (value === undefined || value === null || value === '') return;
    info[field] = value;
    info.matches.push({ field, value, snippet: String(snippet).slice(0, 60) });
  };

  // 材料
  for (const [re, name] of [
    [/SUS\s*304L?/i, '304'], [/SUS\s*316L?/i, '316L'], [/SUS\s*201/i, '201'],
    [/6061[\s-]*T?6?/i, '6061-T6'], [/7075[\s-]*T?6?/i, '7075-T6'], [/5052/i, '5052铝板'],
    [/Q235/i, 'Q235'], [/Q355/i, 'Q355'],
    [/45\s*#?\s*钢?/g, '45#钢'],
    [/40\s*Cr\b/i, '40Cr'], [/42CrMo/i, '42CrMo'], [/20CrMnTi/i, '20CrMnTi'], [/65Mn/i, '65Mn'],
    [/Cr12MoV/i, 'Cr12MoV'], [/GCr15/i, 'GCr15'],
    [/H62/i, 'H62黄铜'], [/T2\s*紫铜|紫铜/i, 'T2紫铜'], [/TC4/i, 'TC4'],
    [/POM/i, 'POM'], [/尼龙|PA6/i, '尼龙PA6'], [/ABS/i, 'ABS'],
  ]) {
    const m = re.exec(t);
    if (m) { push('material', name, m[0]); break; }
  }
  if (!info.material) {
    const nm = findMaterialByName(t);
    if (nm) push('material', nm, nm);
  }

  // 表面粗糙度
  const raAll = [...t.matchAll(/Ra\s*([0-9]+(?:\.[0-9]+)?)/gi)].map((m) => parseFloat(m[1])).filter((n) => n > 0 && n <= 25);
  if (raAll.length) {
    const min = Math.min(...raAll);
    push('roughness', 'Ra' + (Number.isInteger(min) ? min.toFixed(1) : min), 'Ra ' + min);
  }
  // 公差
  const it = [...t.matchAll(/IT\s*([5-9]|1[0-3])/gi)].map((m) => parseInt(m[1], 10));
  if (it.length) push('tolerance', 'IT' + Math.min(...it), 'IT' + Math.min(...it));
  else {
    const gb = /GB\/?T?\s*1804\s*[-—]?\s*([mcfv])/i.exec(t);
    if (gb) push('tolerance', 'GB/T1804-' + gb[1].toLowerCase(), gb[0]);
    else {
      const pm = /±\s*([0-9]*\.?[0-9]+)/.exec(t);
      if (pm) push('tolerance', '±' + pm[1], pm[0]);
    }
  }
  const fits = [...new Set([...t.matchAll(/\b([HhGgFfKkMmNnPp])([5-9])\b/g)].map((m) => m[1] + m[2]))];
  if (fits.length) push('fits', fits.join(' '), fits.join(' '));

  // 螺纹
  const thr = [...t.matchAll(/\bM(\d+(?:\.\d+)?(?:\s*[×xX*]\s*\d+(?:\.\d+)?)?)\b/g)].map((m) => 'M' + m[1].replace(/\s+/g, ''));
  if (thr.length) {
    const uniq = [...new Set(thr)];
    push('threads', uniq, uniq.join(' '));
  }
  // 螺纹组：4-M6 / 4×M8 等
  const sizes = { 'M3': 1, 'M4': 1, 'M5': 1, 'M6': 1, 'M8': 1, 'M10': 1, 'M12': 1, 'M14': 1, 'M16': 1, 'M18': 1, 'M20': 1 };
  const tapGroups = [];
  for (const m of t.matchAll(/(\d+)\s*[-×xX*]\s*M(\d+(?:\.\d+)?)/g)) {
    const n = parseInt(m[1], 10), d = parseFloat(m[2]);
    if (n > 0 && n <= 200 && d >= 2 && d <= 30) tapGroups.push({ count: n, size: 'M' + d });
  }
  if (tapGroups.length) push('tapGroups', tapGroups, tapGroups.map((g) => g.count + '-M' + g.size.slice(1)).join(' '));

  // 板厚 / 厚度
  let th = null;
  for (const re of [/(?:厚度|板厚)\s*[:：=]?\s*([0-9]+(?:\.[0-9]+)?)/, /\bt\s*[:=]\s*([0-9]+(?:\.[0-9]+)?)/i, /δ\s*[:=]?\s*([0-9]+(?:\.[0-9]+)?)/, /([0-9]+(?:\.[0-9]+)?)\s*mm\s*(?:厚|板)/]) {
    const m = re.exec(t);
    if (m) { th = parseFloat(m[1]); break; }
  }
  if (th) push('thickness', th, th + 'mm');

  // 数量
  for (const re of [/数量\s*[:：]?\s*([0-9]+)/, /QTY\s*[:：]?\s*([0-9]+)/i, /([0-9]+)\s*(?:件|pcs|PCS|个)/]) {
    const m = re.exec(t);
    if (m) { push('qty', parseInt(m[1], 10), m[0]); break; }
  }

  // 表面处理
  const tr = TREATMENTS.filter(([, re]) => re.test(t)).map(([k]) => k);
  if (tr.length) push('surface', tr, tr.join(' '));
  // 热处理
  const ht = HEATS.filter(([, re]) => re.test(t)).map(([k]) => k);
  if (ht.length) push('heat', ht, ht.join(' '));

  // 备注行
  const notes = t.split(/[\r\n]+/).map((s) => s.trim()).filter((s) => s.length >= 4 && s.length <= 120)
    .filter((s) => /(未注公差|未注圆角|去除毛刺|去毛刺|锐边倒钝|倒钝|表面无划伤|按.?图|严禁|注意|调质硬度|硬度|HRC|HB)/.test(s))
    .slice(0, 6);
  if (notes.length) push('notes', notes, notes[0]);

  return info;
}

/** 浏览器端：用 pdf.js 抽取 PDF 文字（只取文字层） */
export async function extractPdfText(buf) {
  const pdfjs = await import('../../vendor/pdf.min.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = new URL('../../vendor/pdf.worker.min.mjs', import.meta.url).href;
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buf), isEvalSupported: false }).promise;
  const maxPages = Math.min(doc.numPages, 20);
  let out = '';
  for (let i = 1; i <= maxPages; i++) {
    const page = await doc.getPage(i);
    const tc = await page.getTextContent();
    let prevY = null;
    for (const it of tc.items) {
      if (prevY !== null && it.transform && Math.abs(it.transform[5] - prevY) > 4) out += '\n';
      out += it.str;
      if (it.hasEOL) out += '\n';
      prevY = it.transform ? it.transform[5] : null;
    }
    out += '\n';
  }
  return out;
}

export function materialList() {
  return Object.keys(MATERIALS);
}
