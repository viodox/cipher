'use strict';

// Pick an EVM chain for a bare 0x address. DexScreener first. If it has no
// pairs, GeckoTerminal's token endpoint on eth, bsc, base, and arbitrum.
// If that is empty too, GoPlus token security on those four chain ids.
// One chain, or a clear liquidity lead, is used. A close call stays blank
// so the bot can ask. A finished decision is cached for ten minutes.
// Timeouts are not cached.

const { kvConfig } = require('./alerts-ready');
const { redisCmd } = require('./store');
const { fetchJson } = require('./http-util');
const { chainFromDex } = require('./chains');

const TTL_SEC = 10 * 60;
const MISS_TTL_SEC = 60;
const DOMINANCE = 5;
const TIMEOUT_MS = 2500;
const memory = new Map();

const NETWORKS = [
  { slug: 'eth', network: 'eth', goplus: '1' },
  { slug: 'bsc', network: 'bsc', goplus: '56' },
  { slug: 'base', network: 'base', goplus: '8453' },
  { slug: 'arb', network: 'arbitrum', goplus: '42161' },
];

function resetChainDetectMemory() {
  memory.clear();
}

function cacheKey(address) {
  // v2 drops a negative answer stored by the DexScreener-only lookup.
  return 'tg:chaindetect:v2:' + String(address || '').toLowerCase();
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

async function writeCached(address, value, ttlSec) {
  const key = cacheKey(address);
  const ttl = Math.max(1, Math.round(Number(ttlSec) || TTL_SEC));
  const stored = value || '-';
  if (process.env.APE_STORE === 'memory' || !kvConfig()) {
    memory.set(key, { value: stored, exp: Date.now() + ttl * 1000 });
    return;
  }
  await redisCmd(['SET', key, stored, 'EX', String(ttl)]);
}

function httpAnswer(res) {
  return !!(res && Number(res.status) > 0);
}

function firstNum(values) {
  for (let i = 0; i < values.length; i += 1) {
    const n = Number(values[i]);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 0;
}

function decideListed(rows) {
  const list = (rows || []).filter((row) => row && row.slug);
  if (!list.length) return '';
  if (list.length === 1) return list[0].slug;
  const sorted = list.slice().sort((a, b) => (b.liq - a.liq) || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  const top = sorted[0];
  const next = sorted[1];
  if (next.liq <= 0 && top.liq > 0) return top.slug;
  if (top.liq > 0 && top.liq >= next.liq * DOMINANCE) return top.slug;
  return '';
}

function geckoHit(res, slug) {
  if (!res || !res.ok || !res.json || !res.json.data) return null;
  const attrs = res.json.data.attributes;
  if (!attrs || typeof attrs !== 'object') return null;
  const named = String(attrs.address || attrs.symbol || attrs.name || '').trim();
  if (!named) return null;
  return {
    slug,
    liq: firstNum([
      attrs.total_reserve_in_usd,
      attrs.reserve_in_usd,
      attrs.market_cap_usd,
      attrs.fdv_usd,
    ]),
  };
}

function goplusReal(json, address) {
  const map = json && json.result;
  if (!map || typeof map !== 'object' || Array.isArray(map)) return false;
  const key = Object.keys(map).find((item) => String(item).toLowerCase() === address);
  const token = key ? map[key] : null;
  if (!token || typeof token !== 'object' || Array.isArray(token)) return false;
  const fields = ['token_name', 'token_symbol', 'is_honeypot', 'owner_address', 'buy_tax', 'sell_tax', 'is_mintable', 'total_supply', 'holders', 'lp_holders', 'dex'];
  return fields.some((field) => {
    const value = token[field];
    if (value == null || value === '') return false;
    if (Array.isArray(value)) return value.length > 0;
    if (typeof value === 'object') return Object.keys(value).length > 0;
    return true;
  });
}

async function finish(address, chain, kind) {
  if (kind === 'skip') return '';
  const ttl = kind === 'miss' ? MISS_TTL_SEC : TTL_SEC;
  try { await writeCached(address, chain || '', ttl); }
  catch (err) { /* the decision still stands for this request */ }
  return chain || '';
}

async function detectEvmChain(address) {
  const raw = String(address || '').trim().toLowerCase();
  if (!/^0x[a-f0-9]{40}$/.test(raw)) return '';
  try {
    const cached = await readCached(raw);
    if (cached != null) return cached === '-' ? '' : cached;
  } catch (err) { /* look it up */ }

  let answered = false;
  try {
    const dex = await fetchJson('https://api.dexscreener.com/latest/dex/tokens/' + encodeURIComponent(raw), TIMEOUT_MS);
    if (httpAnswer(dex)) answered = true;
    const pairs = dex && dex.ok && dex.json && Array.isArray(dex.json.pairs) ? dex.json.pairs : [];
    if (dex && dex.ok && dex.json && pairs.length) {
      const chosen = decideChain(pairs);
      return finish(raw, chosen, chosen ? 'hit' : 'split');
    }
  } catch (err) { /* try the next source */ }

  let gecko = [];
  try {
    const rows = await Promise.all(NETWORKS.map(async (row) => {
      const url = 'https://api.geckoterminal.com/api/v2/networks/' + row.network + '/tokens/' + encodeURIComponent(raw);
      const res = await fetchJson(url, TIMEOUT_MS);
      return { row, res };
    }));
    rows.forEach(({ row, res }) => {
      if (httpAnswer(res)) answered = true;
      const hit = geckoHit(res, row.slug);
      if (hit) gecko.push(hit);
    });
  } catch (err) { gecko = []; }
  if (gecko.length) {
    const chosen = decideListed(gecko);
    return finish(raw, chosen, chosen ? 'hit' : 'split');
  }

  let found = [];
  try {
    const rows = await Promise.all(NETWORKS.map(async (row) => {
      const url = 'https://api.gopluslabs.io/api/v1/token_security/' + row.goplus + '?contract_addresses=' + raw;
      const res = await fetchJson(url, TIMEOUT_MS);
      return { row, res };
    }));
    rows.forEach(({ row, res }) => {
      if (httpAnswer(res)) answered = true;
      if (res && goplusReal(res.json, raw)) found.push(row.slug);
    });
  } catch (err) { found = []; }
  if (found.length === 1) return finish(raw, found[0], 'hit');
  if (found.length > 1) return finish(raw, '', 'split');
  return finish(raw, '', answered ? 'miss' : 'skip');
}

module.exports = {
  TTL_SEC,
  MISS_TTL_SEC,
  TIMEOUT_MS,
  DOMINANCE,
  decideChain,
  decideListed,
  detectEvmChain,
  resetChainDetectMemory,
};
