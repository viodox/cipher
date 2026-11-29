'use strict';

const { fetchJson } = require('./http-util');
const { kvConfig } = require('./alerts-ready');
const { proxyCoinGeckoJson } = require('./coingecko');
const { normalizeChain, chainFromDex, canonicalAddress, validAddress } = require('./chains');
const { gradeFacts, presentGrade } = require('./grade');
const { distinctTicker } = require('../universe');
const { noteFlip } = require('./flips');
const { resetReceiptIndex, syncReceiptIndex } = require('./receipt-index');
const { pingIndexNow, shouldNotifyIndexNow } = require('./indexnow');

const REPORT_TTL_SEC = 6 * 60 * 60;
const META_TTL_SEC = 48 * 60 * 60;
const DAY_TTL_SEC = 3 * 24 * 60 * 60;
const FETCH_MS = 4000;

const CG_PLATFORM = {
  eth: 'ethereum',
  bsc: 'binance-smart-chain',
  base: 'base',
  arb: 'arbitrum-one',
  sol: 'solana',
};

const GT_NETWORK = {
  eth: 'eth',
  bsc: 'bsc',
  base: 'base',
  arb: 'arbitrum',
  sol: 'solana',
};

// Dust pools are ignored once any pool has real liquidity. A price more than
// this far from the lower median (or from CoinGecko) is a bad quote, not a
// better market. $CLAUDIA was $74 from a Meteora pool while the deep SOL
// pools were near $0.0075.
const TINY_LIQ_USD = 1000;
const THIN_LIQ_USD = 10000;
const PRICE_RATIO = 5;

const BURN = new Set([
  '0x0000000000000000000000000000000000000000',
  '0x000000000000000000000000000000000000dead',
]);

const EXCHANGES = [
  ['COINBASE', /coinbase/i],
  ['BINANCE.US', /binance/i],
  ['KRAKEN', /kraken/i],
  ['CRYPTO.COM', /crypto\.com/i],
  ['ROBINHOOD', /robinhood/i],
];

const memory = {
  reports: new Map(),
  meta: new Map(),
  days: new Map(),
  recent: [],
};

function resetApeMemory() {
  memory.reports.clear();
  memory.meta.clear();
  memory.days.clear();
  memory.recent = [];
  resetReceiptIndex();
}

function useRedis() {
  if (process.env.APE_STORE === 'memory') return false;
  return Boolean(kvConfig());
}

function asNum(value) {
  if (value == null || value === '') return null;
  const n = typeof value === 'number' ? value : parseFloat(value);
  return Number.isFinite(n) ? n : null;
}

function triFlag(value) {
  if (value == null || value === '') return null;
  if (value === '0' || value === 0 || value === false) return false;
  if (value === '1' || value === 1 || value === true) return true;
  return null;
}

function taxPercent(value) {
  const n = asNum(value);
  if (n == null || n < 0) return null;
  if (n <= 1) return Math.round(n * 1000) / 10;
  return Math.round(n * 10) / 10;
}

function shareOf(value) {
  const n = asNum(value);
  if (n == null || n < 0) return null;
  return n <= 1 ? n : n / 100;
}

function dayStamp(ms) {
  const date = new Date(ms == null ? Date.now() : ms);
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return '' + y + m + d;
}

function memberOf(chain, address) {
  return chain + ':' + address;
}

function busyResult(res) {
  if (!res) return false;
  if (res.status === 429 || res.status === 402) return true;
  const blob = res.json && (res.json.message || res.json.msg || res.json.error || '');
  return /rate|too many|limit/i.test(String(blob));
}

function goplusToken(json, address) {
  const map = json && json.result;
  if (!map || typeof map !== 'object' || Array.isArray(map)) return null;
  if (map[address]) return map[address];
  const lower = String(address).toLowerCase();
  const key = Object.keys(map).find((item) => item.toLowerCase() === lower);
  return key ? map[key] : null;
}

function pairsFor(json, chain) {
  const pairs = json && Array.isArray(json.pairs) ? json.pairs : [];
  return pairs.filter((pair) => {
    const found = chainFromDex(pair && pair.chainId);
    return found && found.slug === chain.slug;
  });
}

function lpMajorityLocked(holders) {
  if (!Array.isArray(holders) || !holders.length) return null;
  let locked = 0;
  let total = 0;
  let any = false;
  holders.forEach((row) => {
    const share = shareOf(row && row.percent);
    if (share == null) return;
    any = true;
    total += share;
    const addr = String((row && row.address) || '').toLowerCase();
    const lockedFlag = triFlag(row && row.is_locked) === true || BURN.has(addr);
    if (lockedFlag) locked += share;
  });
  if (!any || total <= 0) return null;
  return locked / total >= 0.5;
}

function top10Pct(holders) {
  if (!Array.isArray(holders) || !holders.length) return null;
  let total = 0;
  let any = false;
  holders.slice(0, 10).forEach((row) => {
    const share = shareOf(row && row.percent);
    if (share == null) return;
    any = true;
    total += share;
  });
  if (!any) return null;
  return Math.round(total * 1000) / 10;
}

function medianPrice(values) {
  const nums = values.filter((n) => n > 0).sort((a, b) => a - b);
  if (!nums.length) return null;
  // Lower median. Averaging $0.007 and $74 produces a reference that keeps
  // the bad quote and drops the real one.
  return nums[Math.floor((nums.length - 1) / 2)];
}

function priceDeviates(price, reference) {
  if (price == null || reference == null || price <= 0 || reference <= 0) return false;
  const hi = Math.max(price, reference);
  const lo = Math.min(price, reference);
  return hi / lo > PRICE_RATIO;
}

function sameAddress(chain, left, right) {
  if (!left || !right) return false;
  return canonicalAddress(chain, left).toLowerCase() === canonicalAddress(chain, right).toLowerCase();
}

function candidatePairs(pairs, chain, address) {
  const list = Array.isArray(pairs) ? pairs : [];
  if (!address) return list;
  const matched = list.filter((pair) => pair && pair.baseToken && sameAddress(chain, pair.baseToken.address, address));
  if (matched.length) return matched;
  // Older fixtures omit the base address. Keep those, but never a pair whose
  // base is a different token (sENA must not be priced or named as ENA).
  return list.filter((pair) => !(pair && pair.baseToken && pair.baseToken.address));
}

function selectPool(pairs, chain, address, coingeckoPrice) {
  const priced = candidatePairs(pairs, chain, address).map((pair) => ({
    pair,
    price: asNum(pair && pair.priceUsd),
    liq: asNum(pair && pair.liquidity && pair.liquidity.usd) || 0,
  })).filter((row) => row.price != null && row.price > 0);
  const liquid = priced.filter((row) => row.liq >= TINY_LIQ_USD);
  const pool = liquid.length ? liquid : priced;
  const mid = medianPrice(pool.map((row) => row.price));
  let sane = pool.filter((row) => !priceDeviates(row.price, mid));
  if (coingeckoPrice != null && sane.some((row) => !priceDeviates(row.price, coingeckoPrice))) {
    sane = sane.filter((row) => !priceDeviates(row.price, coingeckoPrice));
  }
  if (!sane.length) sane = pool.slice();
  sane.sort((a, b) => b.liq - a.liq);
  const best = sane[0] || null;
  return {
    pair: best ? best.pair : null,
    price: best ? best.price : null,
    liquidity: best ? best.liq : null,
    thin: !best || best.liq < THIN_LIQ_USD,
    rejected: Math.max(0, pool.length - sane.length),
    unchecked: sane.length < 2,
  };
}

function createdMs(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'string' && value.indexOf('-') !== -1) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  const raw = asNum(value);
  if (raw == null) return null;
  return raw < 1e12 ? raw * 1000 : raw;
}

function factsFromFeeds(chain, goplus, dexJson, now, address) {
  const token = goplus || {};
  const sol = chain.kind === 'sol';
  const pairs = pairsFor(dexJson, chain);
  const selected = selectPool(pairs, chain, address, null);
  const best = selected.pair;
  const sources = [];
  if (goplus) sources.push('GoPlus');
  if (pairs.length) sources.push('DexScreener');

  let honeypot = null;
  if (sol) honeypot = triFlag(token.non_transferable);
  else {
    const flagged = triFlag(token.is_honeypot);
    const cannot = triFlag(token.cannot_sell_all);
    if (flagged === true || cannot === true) honeypot = true;
    else if (flagged === false || cannot === false) honeypot = false;
  }

  let mintable = null;
  if (sol) mintable = token.mintable ? triFlag(token.mintable.status) : null;
  else mintable = triFlag(token.is_mintable);

  let ownerRenounced = null;
  if (!sol && token.owner_address != null) {
    const owner = String(token.owner_address);
    ownerRenounced = owner === '' || /^0x0{40}$/i.test(owner);
  }

  let buyTax = sol ? null : taxPercent(token.buy_tax);
  let sellTax = sol ? null : taxPercent(token.sell_tax);
  if (sol && token.transfer_fee) sellTax = taxPercent(token.transfer_fee.current_fee_rate);

  let liquidityUsd = selected.liquidity;
  if (liquidityUsd == null && Array.isArray(token.dex)) {
    token.dex.forEach((row) => {
      const n = asNum(row && row.liquidity);
      if (n == null) return;
      liquidityUsd = liquidityUsd == null ? n : Math.max(liquidityUsd, n);
    });
  }

  let created = null;
  pairs.forEach((pair) => {
    if (address && pair && pair.baseToken && pair.baseToken.address && !sameAddress(chain, pair.baseToken.address, address)) return;
    const ms = createdMs(pair && pair.pairCreatedAt);
    if (ms == null) return;
    if (created == null || ms < created) created = ms;
  });
  const ageHours = created == null ? null : ((now || Date.now()) - created) / 3600000;
  const change24h = best && best.priceChange ? asNum(best.priceChange.h24) : null;
  const priceUsd = selected.price;
  const meta = token.metadata || {};
  const base = (best && best.baseToken) || {};
  const rawSymbol = distinctTicker(base.symbol, base.name) || base.symbol || token.token_symbol || meta.symbol || '';
  const symbol = String(rawSymbol).replace(/^\$/, '').slice(0, 16);
  const name = String(base.name || token.token_name || meta.name || '').slice(0, 80);
  const logo = (best && best.info && best.info.imageUrl) || '';

  return {
    sources,
    symbol,
    name,
    priceUsd,
    logo,
    thinPool: selected.thin && selected.pair != null,
    rejectedPools: selected.rejected,
    // A deep pool can stand without a CoinGecko call. A thin one cannot:
    // there is no second quote to compare it with.
    priceUnchecked: !!(selected.thin && selected.price != null),
    facts: {
      honeypot,
      mintable,
      ownerRenounced,
      buyTax,
      sellTax,
      liquidityUsd,
      lpLockedOrBurned: lpMajorityLocked(token.lp_holders),
      top10Pct: top10Pct(token.holders),
      ageHours,
      change24h,
    },
  };
}

function matchExchanges(tickers) {
  const names = [];
  (Array.isArray(tickers) ? tickers : []).forEach((row) => {
    const market = row && row.market ? (row.market.name || row.market.identifier || '') : '';
    EXCHANGES.forEach(([label, pattern]) => {
      if (pattern.test(String(market)) && names.indexOf(label) === -1) names.push(label);
    });
  });
  return names;
}

function publicLogo(url) {
  const value = String(url || '');
  if (/^https:\/\/([a-z0-9-]+\.)*coingecko\.com\//i.test(value)) return value;
  if (/^https:\/\/cdn\.dexscreener\.com\//i.test(value)) return value;
  return '';
}

async function redisPipeline(commands) {
  const cfg = kvConfig();
  if (!cfg) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 2500);
  try {
    const res = await fetch(cfg.url.replace(/\/$/, '') + '/pipeline', {
      method: 'POST',
      signal: ctrl.signal,
      headers: {
        authorization: 'Bearer ' + cfg.token,
        'content-type': 'application/json',
      },
      body: JSON.stringify(commands),
    });
    if (!res.ok) return null;
    const json = await res.json();
    if (!Array.isArray(json)) return null;
    return json.map((row) => (row && Object.prototype.hasOwnProperty.call(row, 'result') ? row.result : null));
  } catch (err) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function compactOf(report) {
  return {
    chain: report.chain,
    chainName: report.chainName,
    address: report.address,
    symbol: report.symbol,
    name: report.name,
    letter: report.letter,
    score: report.score,
    unknown: report.unknown || 0,
  };
}

function rememberLocal(report) {
  const member = memberOf(report.chain, report.address);
  const compact = compactOf(report);
  memory.reports.set(member, { value: report, exp: Date.now() + REPORT_TTL_SEC * 1000 });
  memory.meta.set(member, compact);
  const day = dayStamp();
  if (!memory.days.has(day)) memory.days.set(day, new Map());
  memory.days.get(day).set(member, report.score);
  memory.recent = [compact].concat(memory.recent.filter((row) => memberOf(row.chain, row.address) !== member)).slice(0, 40);
  return compact;
}

async function remember(report) {
  // Cap first, then snapshot. A blank receipt must not be stored as A+.
  const shown = presentGrade(report);
  if (shown && shown !== report) {
    report.letter = shown.letter;
    report.score = shown.score;
    report.unknown = shown.unknown || 0;
    report.unverified = shown.unverified || '';
  }
  const compact = rememberLocal(report);
  if (useRedis()) {
    const member = memberOf(report.chain, report.address);
    const day = 'checks:day:' + dayStamp();
    await redisPipeline([
      ['SET', 'check:' + member, JSON.stringify(report), 'EX', String(REPORT_TTL_SEC)],
      ['SET', 'checkmeta:' + member, JSON.stringify(compact), 'EX', String(META_TTL_SEC)],
      ['ZADD', day, String(report.score), member],
      ['EXPIRE', day, String(DAY_TTL_SEC)],
      ['LPUSH', 'checks:recent', JSON.stringify(compact)],
      ['LTRIM', 'checks:recent', '0', '39'],
    ]);
  }
  // The letter, score, and checks are already on this receipt. No extra upstream call.
  let flip = { action: 'skip' };
  try { flip = await noteFlip(report) || flip; }
  catch (err) { /* the grade is already stored */ }
  try {
    const sync = await syncReceiptIndex(report);
    if (shouldNotifyIndexNow(sync, flip)) {
      const pending = pingIndexNow(sync.url);
      if (pending && typeof pending.catch === 'function') pending.catch(() => {});
    }
  } catch (err) { /* the grade is already stored */ }
}

async function touchBoard(report) {
  rememberLocal(Object.assign({}, report, { cached: true }));
  if (!useRedis()) return;
  const member = memberOf(report.chain, report.address);
  const day = 'checks:day:' + dayStamp();
  await redisPipeline([
    ['ZADD', day, String(report.score), member],
    ['EXPIRE', day, String(DAY_TTL_SEC)],
    ['LPUSH', 'checks:recent', JSON.stringify(compactOf(report))],
    ['LTRIM', 'checks:recent', '0', '39'],
  ]);
}

async function readCached(chain, address) {
  if (process.env.APE_CACHE === '0') return null;
  const member = memberOf(chain.slug, address);
  if (useRedis()) {
    const rows = await redisPipeline([['GET', 'check:' + member]]);
    const raw = rows && rows[0];
    if (raw) {
      try {
        const report = JSON.parse(raw);
        report.cached = true;
        return report;
      } catch (err) { /* fall through */ }
    }
  }
  const hit = memory.reports.get(member);
  if (!hit || Date.now() > hit.exp) return null;
  return Object.assign({}, hit.value, { cached: true });
}

function withTimeout(promise, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ ok: false, status: 0, json: null, error: 'timeout' }), ms);
    Promise.resolve(promise).then((value) => {
      clearTimeout(timer);
      resolve(value);
    }, () => {
      clearTimeout(timer);
      resolve({ ok: false, status: 0, json: null, error: 'timeout' });
    });
  });
}

async function fetchCoinGecko(chain, address) {
  const platform = CG_PLATFORM[chain.slug];
  if (!platform) return null;
  const result = await withTimeout(proxyCoinGeckoJson('coins/' + platform + '/contract/' + address, {
    localization: 'false',
    tickers: 'true',
    market_data: 'true',
    community_data: 'false',
    developer_data: 'false',
    sparkline: 'false',
  }), FETCH_MS);
  if (!result || !result.ok || !result.json) return null;
  return result.json;
}

function applyCoinGecko(parsed, coin) {
  if (!coin) return;
  parsed.sources.push('CoinGecko');
  if (coin.symbol) parsed.symbol = String(coin.symbol).toUpperCase().slice(0, 16);
  if (coin.name) parsed.name = String(coin.name).slice(0, 80);
  const image = coin.image && (coin.image.large || coin.image.small || coin.image.thumb);
  if (image) parsed.logo = image;
  const price = coin.market_data && coin.market_data.current_price && coin.market_data.current_price.usd;
  const cgPrice = asNum(price);
  if (cgPrice != null && (parsed.priceUsd == null || priceDeviates(parsed.priceUsd, cgPrice))) {
    if (parsed.priceUsd != null) parsed.priceFromCg = true;
    parsed.priceUsd = cgPrice;
  }
  const change = coin.market_data && coin.market_data.price_change_percentage_24h;
  if ((parsed.priceFromCg || parsed.facts.change24h == null) && asNum(change) != null) parsed.facts.change24h = asNum(change);
  parsed.exchanges = matchExchanges(coin.tickers);
  parsed.coinId = coin.id || '';
}

function feedsCoverQuote(chain, address, goplus, dex) {
  const token = goplusToken(goplus && goplus.json, address);
  const parsed = factsFromFeeds(chain, token, dex && dex.json, Date.now(), address);
  const named = String(parsed.name || parsed.symbol || '').trim().length > 0;
  // A thin pool is not enough to skip CoinGecko. A deep quote, or several
  // that already agree, is.
  return named && parsed.priceUsd != null && !parsed.priceUnchecked;
}

function pairsFromGt(json, chain, address) {
  const rows = json && Array.isArray(json.data) ? json.data : [];
  const included = new Map();
  (Array.isArray(json && json.included) ? json.included : []).forEach((item) => {
    if (item && item.id) included.set(item.id, item);
  });
  const out = [];
  rows.forEach((pool) => {
    if (!pool || !pool.attributes) return;
    const rel = pool.relationships || {};
    const baseRef = rel.base_token && rel.base_token.data;
    const token = baseRef && included.get(baseRef.id);
    const attrs = (token && token.attributes) || {};
    const baseAddr = attrs.address || (baseRef ? String(baseRef.id).split('_').slice(1).join('_') : '');
    if (!baseAddr || (address && !sameAddress(chain, baseAddr, address))) return;
    const quote = pool.attributes;
    const dexRel = rel.dex && rel.dex.data;
    out.push({
      chainId: chain.slug,
      dexId: (dexRel && dexRel.id) || 'geckoterminal',
      baseToken: {
        address: baseAddr,
        symbol: attrs.symbol || '',
        name: attrs.name || String(quote.name || '').split('/')[0],
      },
      priceUsd: quote.base_token_price_usd,
      liquidity: { usd: quote.reserve_in_usd },
      volume: { h24: quote.volume_usd && quote.volume_usd.h24 },
      priceChange: { h24: quote.price_change_percentage && quote.price_change_percentage.h24 },
      pairCreatedAt: quote.pool_created_at,
      info: { imageUrl: attrs.image_url || '' },
    });
  });
  return out;
}

function mergeDex(chain, address, dex, gt) {
  const dexPairs = dex && dex.json && Array.isArray(dex.json.pairs) ? dex.json.pairs : [];
  return { pairs: dexPairs.concat(pairsFromGt(gt && gt.json, chain, address)) };
}

async function fetchGtPools(chain, address) {
  const network = GT_NETWORK[chain.slug];
  if (!network || !address) return { ok: false, status: 0, json: null };
  // DexScreener does not list PancakeSwap Infinity. GeckoTerminal does, under
  // pancakeswap-infinity-clmm. One extra public call, ignored when it fails.
  const url = 'https://api.geckoterminal.com/api/v2/networks/' + network + '/tokens/'
    + encodeURIComponent(address) + '/pools?include=base_token&page=1';
  return fetchJson(url, FETCH_MS);
}

async function loadFeeds(chain, address) {
  const goplusUrl = chain.kind === 'sol'
    ? 'https://api.gopluslabs.io/api/v1/solana/token_security?contract_addresses=' + encodeURIComponent(address)
    : 'https://api.gopluslabs.io/api/v1/token_security/' + chain.goplus + '?contract_addresses=' + address;
  const dexUrl = 'https://api.dexscreener.com/latest/dex/tokens/' + encodeURIComponent(address);
  const [goplus, dex, gt] = await Promise.all([
    fetchJson(goplusUrl, FETCH_MS),
    fetchJson(dexUrl, FETCH_MS),
    fetchGtPools(chain, address),
  ]);
  const merged = { json: mergeDex(chain, address, dex, gt) };
  // DexScreener and GoPlus already carry the name and price for almost every
  // graded contract. Skip CoinGecko unless one of those is missing, and still
  // grade from the other feeds when CoinGecko is down.
  let coin = null;
  // A busy GoPlus or DexScreener response already ends the grade. Don't spend
  // a CoinGecko call that assemble() will throw away.
  if (!busyResult(goplus) && !busyResult(dex) && !feedsCoverQuote(chain, address, goplus, merged)) {
    coin = await fetchCoinGecko(chain, address);
  }
  return { goplus, dex, gt, coin };
}

function assemble(chain, address, feeds) {
  if (busyResult(feeds.goplus) || busyResult(feeds.dex)) {
    return { ok: false, busy: true, status: 429, error: 'busy try again', chain: chain.slug, address };
  }
  const token = goplusToken(feeds.goplus && feeds.goplus.json, address);
  const parsed = factsFromFeeds(chain, token, mergeDex(chain, address, feeds.dex, feeds.gt), Date.now(), address);
  applyCoinGecko(parsed, feeds.coin);
  if (!parsed.sources.length) {
    const answered = [feeds.goplus, feeds.dex, feeds.gt].some((res) => res && res.ok && res.json);
    if (!answered) {
      return {
        ok: false,
        status: 502,
        error: 'scanners are unavailable — try again in a minute',
        chain: chain.slug,
        address,
      };
    }
  }
  const graded = gradeFacts(parsed.facts, chain.slug + '|' + address);
  const symbol = parsed.symbol
    ? parsed.symbol.toUpperCase()
    : (address.slice(0, 4) + '…' + address.slice(-4));
  return {
    ok: true,
    status: 200,
    cached: false,
    chain: chain.slug,
    chainName: chain.name,
    address,
    symbol,
    name: parsed.name || 'Unknown token',
    priceUsd: parsed.priceUsd,
    logo: publicLogo(parsed.logo),
    coinId: parsed.coinId || '',
    score: graded.score,
    letter: graded.letter,
    unknown: graded.unknown,
    unverified: graded.unverified,
    autoF: graded.autoF,
    checks: graded.checks,
    verdicts: graded.verdicts,
    thinPool: !!parsed.thinPool,
    rejectedPools: parsed.rejectedPools || 0,
    priceFromCg: !!parsed.priceFromCg,
    exchanges: parsed.exchanges || [],
    liquidityUsd: parsed.facts.liquidityUsd,
    buyTax: parsed.facts.buyTax,
    sellTax: parsed.facts.sellTax,
    top10Pct: parsed.facts.top10Pct,
    ageHours: parsed.facts.ageHours,
    change24h: parsed.facts.change24h,
    sources: parsed.sources,
    updatedAt: new Date().toISOString(),
  };
}

async function checkToken(chainInput, addressInput, opts) {
  const chain = normalizeChain(chainInput);
  if (!chain) return { ok: false, status: 400, error: 'unsupported chain' };
  const address = canonicalAddress(chain, addressInput);
  if (!validAddress(chain, address)) return { ok: false, status: 400, error: 'invalid address', chain: chain.slug };

  // refresh skips the 6-hour receipt. The public grade API does not pass it:
  // a fresh cache is returned as-is. Callers that do pass it still share the
  // fresh-grade budget before they get here.
  const cached = await readCached(chain, address);
  if (cached && !(opts && opts.refresh)) {
    cached.logo = publicLogo(cached.logo);
    const graded = presentGrade(cached);
    const changed = graded !== cached && (
      graded.letter !== cached.letter
      || graded.score !== cached.score
      || graded.unknown !== cached.unknown
    );
    if (changed) {
      Object.assign(cached, graded);
      await remember(cached);
    } else {
      await touchBoard(cached);
    }
    return cached;
  }

  const report = assemble(chain, address, await loadFeeds(chain, address));
  if (report.ok) await remember(report);
  return report;
}

function parseCompact(raw) {
  if (!raw) return null;
  try {
    const row = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!row || !row.chain || !row.address || !row.letter) return null;
    return row;
  } catch (err) {
    return null;
  }
}

async function listRecent() {
  let rows = [];
  if (useRedis()) {
    const result = await redisPipeline([['LRANGE', 'checks:recent', '0', '24']]);
    const list = result && Array.isArray(result[0]) ? result[0] : [];
    rows = list.map(parseCompact).filter(Boolean);
  }
  if (!rows.length) rows = memory.recent.slice();
  const seen = new Set();
  return rows.filter((row) => {
    const id = memberOf(row.chain, row.address);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  }).slice(0, 12);
}

function takeScores(flat) {
  const out = [];
  if (!Array.isArray(flat)) return out;
  for (let i = 0; i < flat.length; i += 2) {
    const member = flat[i];
    const score = Number(flat[i + 1]);
    if (typeof member === 'string' && Number.isFinite(score)) out.push({ member, score });
  }
  return out;
}

async function loadBoard() {
  const today = dayStamp();
  const yesterday = dayStamp(Date.now() - 86400000);
  const map = new Map();

  function put(member, score, compact) {
    if (map.has(member)) return;
    const row = presentGrade(compact) || compact || memory.meta.get(member) || {};
    map.set(member, {
      chain: row.chain || member.split(':')[0],
      chainName: row.chainName || '',
      address: row.address || member.slice(member.indexOf(':') + 1),
      symbol: row.symbol || '???',
      name: row.name || '',
      letter: row.letter || '',
      score: row.checks ? row.score : score,
      unknown: row.unknown || 0,
    });
  }

  if (useRedis()) {
    const z = await redisPipeline([
      ['ZRANGE', 'checks:day:' + today, '+inf', '-inf', 'BYSCORE', 'REV', 'LIMIT', '0', '80', 'WITHSCORES'],
      ['ZRANGE', 'checks:day:' + yesterday, '+inf', '-inf', 'BYSCORE', 'REV', 'LIMIT', '0', '80', 'WITHSCORES'],
    ]);
    const ranked = takeScores(z && z[0]).concat(takeScores(z && z[1]));
    const missing = ranked.filter((row) => !map.has(row.member));
    const metas = missing.length
      ? await redisPipeline(missing.map((row) => ['GET', 'check:' + row.member]))
      : [];
    const fallback = missing.length
      ? await redisPipeline(missing.map((row) => ['GET', 'checkmeta:' + row.member]))
      : [];
    missing.forEach((row, index) => {
      const full = parseCompact(metas && metas[index]) || parseCompact(fallback && fallback[index]);
      put(row.member, row.score, full);
    });
  }

  [today, yesterday].forEach((day) => {
    const board = memory.days.get(day);
    if (!board) return;
    board.forEach((score, member) => put(member, score, memory.meta.get(member)));
  });

  return [...map.values()];
}

function listMemoryReports() {
  const out = [];
  memory.reports.forEach((hit) => {
    if (!hit || Date.now() > hit.exp || !hit.value) return;
    out.push(Object.assign({}, hit.value, { cached: true }));
  });
  return out;
}

async function readCachedOnly(chainInput, addressInput) {
  const chain = normalizeChain(chainInput);
  if (!chain) return null;
  const address = canonicalAddress(chain, addressInput);
  if (!validAddress(chain, address)) return null;
  return readCached(chain, address);
}

function zsetMembers(flat) {
  if (!Array.isArray(flat)) return [];
  const out = [];
  flat.forEach((item) => {
    if (typeof item !== 'string' || item.indexOf(':') <= 0) return;
    if (item.charAt(0) === '{') return;
    out.push(item);
  });
  return out;
}

function rememberMember(chainSlug, address) {
  const chain = normalizeChain(chainSlug);
  if (!chain) return '';
  return memberOf(chain.slug, canonicalAddress(chain, address));
}

async function listCachedGradeReports() {
  const byMember = new Map();
  function take(report) {
    if (!report || !report.chain || !report.address) return;
    const chain = normalizeChain(report.chain);
    if (!chain) return;
    const address = canonicalAddress(chain, report.address);
    const member = memberOf(chain.slug, address);
    const prev = byMember.get(member);
    const at = Date.parse(report.updatedAt) || 0;
    const prevAt = prev ? (Date.parse(prev.updatedAt) || 0) : -1;
    if (!prev || at >= prevAt) {
      byMember.set(member, Object.assign({}, report, { chain: chain.slug, address, cached: true }));
    }
  }
  listMemoryReports().forEach(take);
  if (useRedis()) {
    const today = dayStamp();
    const yesterday = dayStamp(Date.now() - 86400000);
    const listed = await redisPipeline([
      ['LRANGE', 'checks:recent', '0', '39'],
      ['ZRANGE', 'checks:day:' + today, '+inf', '-inf', 'BYSCORE', 'REV', 'LIMIT', '0', '80', 'WITHSCORES'],
      ['ZRANGE', 'checks:day:' + yesterday, '+inf', '-inf', 'BYSCORE', 'REV', 'LIMIT', '0', '80', 'WITHSCORES'],
    ]);
    const members = [];
    const seen = new Set();
    function addMember(chainSlug, address) {
      const member = rememberMember(chainSlug, address);
      if (!member || seen.has(member) || byMember.has(member)) return;
      seen.add(member);
      members.push(member);
    }
    const recent = listed && Array.isArray(listed[0]) ? listed[0] : [];
    recent.forEach((raw) => {
      const row = parseCompact(raw);
      if (row) addMember(row.chain, row.address);
    });
    zsetMembers(listed && listed[1]).concat(zsetMembers(listed && listed[2])).forEach((member) => {
      const idx = member.indexOf(':');
      addMember(member.slice(0, idx), member.slice(idx + 1));
    });
    if (members.length) {
      const rows = await redisPipeline(members.slice(0, 120).map((member) => ['GET', 'check:' + member]));
      (rows || []).forEach((raw) => {
        if (!raw || typeof raw !== 'string') return;
        try { take(JSON.parse(raw)); } catch (err) { /* skip a bad row */ }
      });
    }
  }
  return [...byMember.values()];
}

async function cacheReport(report) {
  if (!report || !report.chain || !report.address) return null;
  const chain = normalizeChain(report.chain);
  if (!chain) return null;
  const address = canonicalAddress(chain, report.address);
  const copy = Object.assign({}, report, {
    ok: report.ok !== false,
    chain: chain.slug,
    chainName: report.chainName || chain.name,
    address,
  });
  await remember(copy);
  return readCached(chain, address);
}

async function loadRasterLogo(url) {
  const value = publicLogo(url);
  if (!value || /\.webp(\?|$)/i.test(value) || /format=auto/i.test(value)) return '';
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 2000);
  try {
    const res = await fetch(value, { signal: ctrl.signal });
    if (!res.ok) return '';
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 32 || buf.length > 800000) return '';
    const png = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
    const jpg = buf[0] === 0xff && buf[1] === 0xd8;
    if (!png && !jpg) return '';
    return 'data:' + (png ? 'image/png' : 'image/jpeg') + ';base64,' + buf.toString('base64');
  } catch (err) {
    return '';
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  factsFromFeeds,
  selectPool,
  pairsFromGt,
  checkToken,
  listRecent,
  loadBoard,
  loadRasterLogo,
  readCachedOnly,
  listCachedGradeReports,
  cacheReport,
  resetApeMemory,
  matchExchanges,
  publicLogo,
  dayStamp,
};
