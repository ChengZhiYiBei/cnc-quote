#!/usr/bin/env node
/**
 * 更新 data/prices.json：上期所主力合约行情
 *   · 行情价：东方财富逐合约接口 push2.eastmoney.com/api/qt/stock/get（沪铜主连等 12 个主连）
 *   · 交叉校验：上海期货交易所官网日线 kx<日期>.dat（主力 = 当日持仓量最大的合约收盘价）
 * 用法：node scripts/update-prices.mjs
 */
import { writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'data', 'prices.json');

const INSTRUMENTS = [
  { key: 'cu',    name: '沪铜主连',   em: 'cum', shfe: 'cu', scale: 1 },
  { key: 'al',    name: '沪铝主连',   em: 'alm', shfe: 'al', scale: 1 },
  { key: 'zn',    name: '沪锌主连',   em: 'znm', shfe: 'zn', scale: 1 },
  { key: 'ni',    name: '沪镍主连',   em: 'nim', shfe: 'ni', scale: 1 },
  { key: 'pb',    name: '沪铅主连',   em: 'pbm', shfe: 'pb', scale: 1 },
  { key: 'sn',    name: '沪锡主连',   em: 'snm', shfe: 'sn', scale: 1 },
  { key: 'ss',    name: '不锈钢主连', em: 'ssm', shfe: 'ss', scale: 1 },
  { key: 'rebar', name: '螺纹钢主连', em: 'rbm', shfe: 'rb', scale: 1 },
  { key: 'hc',    name: '热卷主连',   em: 'hcm', shfe: 'hc', scale: 1 },
  { key: 'wr',    name: '线材主连',   em: 'wrm', shfe: 'wr', scale: 1 },
  { key: 'au',    name: '沪金主连',   em: 'aum', shfe: 'au', scale: 0.01 }, // 东财接口为 元/克×100
  { key: 'ag',    name: '沪银主连',   em: 'agm', shfe: 'ag', scale: 1 },
];

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shanghaiDate = (d = new Date()) => new Date(d.getTime() + 8 * 3600e3).toISOString().slice(0, 10);

async function fetchJson(url, headers, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return JSON.parse(await res.text());
    } catch (e) {
      lastErr = e;
      await sleep(700 + i * 800);
    }
  }
  throw lastErr;
}

async function fetchEastmoney() {
  const out = {};
  const headers = { 'User-Agent': UA, Referer: 'https://quote.eastmoney.com/' };
  for (const it of INSTRUMENTS) {
    const url = `https://push2.eastmoney.com/api/qt/stock/get?secid=113.${it.em}&fields=f43,f58,f60,f170`;
    try {
      const j = await fetchJson(url, headers);
      const d = j && j.data;
      const last = Number(d && d.f43);
      if (!d || !Number.isFinite(last) || last <= 0) { console.warn(`[em] ${it.key} 无有效价格`); continue; }
      out[it.key] = {
        name: it.name,
        emCode: it.em,
        emName: d.f58 || it.name,
        price: +(last * it.scale).toFixed(2),
        changePct: Number.isFinite(Number(d.f170)) ? +(Number(d.f170) / 100).toFixed(2) : null,
      };
    } catch (e) {
      console.warn(`[em] ${it.key} 失败：${e.message}`);
    }
    await sleep(120);
  }
  return out;
}

/** 上期所官网日线：从今天往前找最近一个已结算（有收盘价）的交易日，各品种取持仓量最大的合约为“主力” */
async function fetchShfeMain() {
  const now = Date.now();
  const headers = { 'User-Agent': UA, Referer: 'https://www.shfe.com.cn/' };
  for (let back = 0; back <= 10; back++) {
    const d = shanghaiDate(new Date(now - back * 86400e3)).replace(/-/g, '');
    const url = `https://www.shfe.com.cn/data/tradedata/future/dailydata/kx${d}.dat`;
    let j;
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
      if (!res.ok) { await sleep(150); continue; }
      j = JSON.parse(await res.text());
    } catch { await sleep(150); continue; }
    const rows = (j && j.o_curinstrument) || [];
    const groups = {};
    for (const r of rows) {
      const g = String(r.PRODUCTGROUPID || '');
      const close = Number(r.CLOSEPRICE);
      if (!g || !Number.isFinite(close) || close <= 0) continue;
      const oi = Number(r.OPENINTEREST) || 0;
      const cur = groups[g];
      if (!cur || oi > cur.oi) {
        const month = String(r.DELIVERYMONTH || '');
        groups[g] = { close, oi, month, contract: g + month };
      }
    }
    if (!Object.keys(groups).length) continue; // 当天盘中文件无收盘价，继续往前找
    const out = {};
    for (const it of INSTRUMENTS) {
      const g = groups[it.shfe];
      if (g) out[it.key] = g;
    }
    if (Object.keys(out).length) return { date: `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`, contracts: out };
  }
  return { date: null, contracts: {} };
}

async function main() {
  const em = await fetchEastmoney();
  if (!Object.keys(em).length) {
    console.error('东方财富行情全部失败，保留原 data/prices.json');
    process.exit(1);
  }
  let shfe = { date: null, contracts: {} };
  try { shfe = await fetchShfeMain(); } catch (e) { console.warn('SHFE 校验数据失败：' + e.message); }

  const quotes = {};
  for (const it of INSTRUMENTS) {
    const q = em[it.key];
    if (!q) continue;
    const entry = { ...q };
    const chk = shfe.contracts[it.key];
    if (chk && chk.close > 0) {
      entry.check = {
        source: '上期所官网日线',
        shfeDate: shfe.date,
        shfeContract: chk.contract,
        shfeClose: chk.close,
        diffPct: +((q.price / chk.close - 1) * 100).toFixed(2),
      };
    }
    quotes[it.key] = entry;
  }

  const doc = {
    schema: 'cnc-quote/prices@1',
    trade_date: shanghaiDate(),
    updated_at: new Date().toISOString(),
    sources: {
      quote: 'https://push2.eastmoney.com/api/qt/stock/get（secid=113.<代码>，沪铜/沪铝/…/沪银主连）',
      crosscheck: 'https://www.shfe.com.cn/data/tradedata/future/dailydata/kx<YYYYMMDD>.dat（上期所每日行情，主力=持仓量最大合约）',
    },
    shfe_date: shfe.date,
    quotes,
  };
  await mkdir(path.dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(doc, null, 2) + '\n', 'utf8');
  const checked = Object.values(quotes).filter((q) => q.check).length;
  console.log(`已更新 ${OUT}：${Object.keys(quotes).length} 个主连，其中 ${checked} 个经上期所官网校验（校验日 ${shfe.date || '无'}）`);
}

main().catch((e) => { console.error(e); process.exit(1); });
