/**
 * 金属行情：读取 data/prices.json（由 GitHub Actions 每个交易日更新）
 * 该文件由 scripts/update-prices.mjs 生成：上期所主力合约收盘（东财接口 + 上期所官网交叉校验）
 */
import { INDEX_LABELS, INDEX_REF } from './materials.js';

let cache = null;

export async function loadMarket(url = './data/prices.json') {
  if (cache) return cache;
  try {
    const res = await fetch(url + '?t=' + Date.now(), { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const j = await res.json();
    cache = normalizeMarket(j);
  } catch (e) {
    cache = { ok: false, error: String(e.message || e), quotes: {}, date: null, updatedAt: null, sources: {} };
  }
  return cache;
}

export function normalizeMarket(j) {
  const quotes = {};
  const src = j.quotes || {};
  for (const k of Object.keys(src)) {
    const q = src[k];
    if (q && Number.isFinite(q.price)) {
      const ref = INDEX_REF[k];
      quotes[k] = {
        key: k,
        name: INDEX_LABELS[k] || k,
        price: q.price,
        changePct: q.changePct ?? null,
        ref: ref || null,
        vsRefPct: ref ? +(((q.price / ref) - 1) * 100).toFixed(2) : null,
        check: q.check || null,
      };
    }
  }
  return {
    ok: !!(j && Object.keys(quotes).length),
    date: j.trade_date || null,
    updatedAt: j.updated_at || null,
    quotes,
    sources: j.sources || {},
    raw: j,
  };
}
