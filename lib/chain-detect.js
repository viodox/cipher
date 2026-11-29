'use strict';

// One DexScreener token lookup for a bare 0x address. The result is a chain
// slug when one supported EVM chain has the pairs, or at least five times the
// liquidity of the next. Anything else is left blank so the bot can ask.
// A successful lookup is cached for ten minutes. A failed lookup is not.

const { kvConfig } = require('./alerts-ready');
const { redisCmd } = require('./store');
const { fetchJson } = require('./http-util');
const { chainFromDex } = require('./chains');

const TTL_SEC = 10 * 60;
const DOMINANCE = 5;
const memory = new Map();

function resetChainDetectMemory() {
  memory.clear();
}

function cacheKey(address) {
  return 'tg:chaindetect:' + String(address || '').toLowerCase();
}

function pairLiquidity(pair) {
  const n = pair && pair.liquidity && Number(pair.liquidity.usd);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function decideChain(pairs) {
  const totals = new Map();
  (Array.isArray(pairs) ? pairs : []).forEach((pair) => {
    const chain = chainFromDex(pair && pair.chainId);
    if (!chain || chain.kind !== 'evm') return;
    const row = totals.get(chain.slug) || { slug: chain.slug, liq: 0, pairs: 0 };
    row.liq += pairLiquidity(pair);
    row.pairs += 1;
    totals.set(chain.slug, row);
  });
  const rows = [...totals.values()].filter((row) => row.pairs > 0);
  rows.sort((a, b) => (b.liq - a.liq) || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  if (!rows.length) return '';
  if (rows.length === 1) return rows[0].slug;
  const top = rows[0];
  const next = rows[1];
  if (next.liq <= 0 && top.liq > 0) return top.slug;
  if (top.liq > 0 && top.liq >= next.liq * DOMINANCE) return top.slug;
  return '';
}

async function readCached(address) {
  const key = cacheKey(address);
  if (process.env.APE_STORE === 'memory' || !kvConfig()) {
    const row = memory.get(key);
    if (!row || Date.now() > row.exp) return null;
    return row.value;
  }
  const got = await redisCmd(['GET', key]);
  if (!got.ok || got.result == null || got.result === '') return null;
  return String(got.result);
}

async function writeCached(address, value) {
  const key = cacheKey(address);
  const stored = value || '-';
  if (process.env.APE_STORE === 'memory' || !kvConfig()) {
    memory.set(key, { value: stored, exp: Date.now() + TTL_SEC * 1000 });
    return;
  }
  await redisCmd(['SET', key, stored, 'EX', String(TTL_SEC)]);
}

async function detectEvmChain(address) {
  const raw = String(address || '').trim().toLowerCase();
  if (!/^0x[a-f0-9]{40}$/.test(raw)) return '';
  try {
    const cached = await readCached(raw);
    if (cached != null) return cached === '-' ? '' : cached;
  } catch (err) { /* look it up */ }
  let json = null;
  try {
    const res = await fetchJson('https://api.dexscreener.com/latest/dex/tokens/' + encodeURIComponent(raw), 4000);
    if (!res || !res.ok || !res.json) return '';
    json = res.json;
  } catch (err) {
    return '';
  }
  const chain = decideChain(json && json.pairs) || '';
  try { await writeCached(raw, chain); }
  catch (err) { /* the decision still stands for this request */ }
  return chain;
}

module.exports = {
  TTL_SEC,
  DOMINANCE,
  decideChain,
  detectEvmChain,
  resetChainDetectMemory,
};
