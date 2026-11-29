'use strict';

// A grade URL is worth indexing only when the receipt is complete and the
// token is a real market, not a bare address. The page itself stays noindex
// until every line below is true. Nothing here invents a name or a pool.

const { normalizeChain, validAddress } = require('./chains');
const { jsonLdScript } = require('./format');

const SITE = 'https://www.ciphersignal.xyz';

// The nine rows gradeFacts always writes. A receipt is complete only when
// each one came back pass or fail. An unknown row is the Unverified line.
const SCORED_CHECK_IDS = ['honeypot', 'mintable', 'owner', 'tax', 'liquidity', 'lp', 'holders', 'age', 'dump'];

// Same line the receipt already uses for a real pool. Under $10,000 the
// liquidity check fails and the page calls the pool thin.
const LIQUIDITY_FLOOR_USD = 10000;

const PLACEHOLDER_NAME = /^(unknown token|unknown|n\/a|na|\?\?\?)$/i;
const PLACEHOLDER_SYMBOL = /^(\?\?\?|n\/a|na|unknown)$/i;

function realIdentity(report) {
  const symbol = String((report && report.symbol) || '').replace(/^\$/, '').trim();
  const name = String((report && report.name) || '').trim();
  const address = String((report && report.address) || '').trim();
  if (!symbol || !name) return false;
  if (PLACEHOLDER_NAME.test(name) || PLACEHOLDER_SYMBOL.test(symbol)) return false;
  if (symbol.includes('…') || symbol.includes('...')) return false;
  if (address && (symbol.toLowerCase() === address.toLowerCase() || name.toLowerCase() === address.toLowerCase())) return false;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,15}$/.test(symbol)) return false;
  if (!/[A-Za-z]/.test(name)) return false;
  return true;
}

function allChecksScored(report) {
  const checks = report && report.checks;
  if (!Array.isArray(checks) || !checks.length) return false;
  if (Number(report.unknown) > 0) return false;
  if (report.unverified) return false;
  const seen = new Map();
  checks.forEach((row) => {
    if (!row || !row.id) return;
    seen.set(row.id, row.status);
  });
  return SCORED_CHECK_IDS.every((id) => {
    const status = seen.get(id);
    return status === 'pass' || status === 'fail';
  });
}

function liquidityOk(report) {
  const n = Number(report && report.liquidityUsd);
  return Number.isFinite(n) && n >= LIQUIDITY_FLOOR_USD;
}

function receiptIndexable(report) {
  if (!report) return false;
  const chain = normalizeChain(report.chain);
  if (!chain || !validAddress(chain, report.address)) return false;
  return allChecksScored(report) && realIdentity(report) && liquidityOk(report);
}

function receiptPath(report) {
  if (!receiptIndexable(report)) return '';
  const chain = normalizeChain(report.chain);
  return '/check/' + chain.slug + '/' + report.address;
}

function gradeRobots(report) {
  return receiptPath(report) ? 'index, follow' : 'noindex, nofollow';
}

// One application, on the home page and the /check form only.
function webApplicationJsonLd() {
  return jsonLdScript({
    '@context': 'https://schema.org',
    '@type': 'WebApplication',
    '@id': SITE + '/#webapp',
    name: 'CIPHER',
    url: SITE + '/',
    applicationCategory: 'FinanceApplication',
    operatingSystem: 'Any',
    offers: {
      '@type': 'Offer',
      price: '0',
      priceCurrency: 'USD',
    },
    description: 'Free meme coin scanner. CoinGecko meme markets plus live GeckoTerminal and DexScreener pools, including tokens CoinGecko has not listed. Signal scores are formulas, not an AI model. Not financial advice.',
  });
}

module.exports = {
  SITE,
  SCORED_CHECK_IDS,
  LIQUIDITY_FLOOR_USD,
  realIdentity,
  allChecksScored,
  liquidityOk,
  receiptIndexable,
  receiptPath,
  gradeRobots,
  webApplicationJsonLd,
};
