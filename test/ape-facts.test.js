'use strict';

const assert = require('assert');
const { test } = require('node:test');
const { normalizeChain } = require('../lib/chains');
const { factsFromFeeds, checkToken, resetApeMemory, selectPool, pairsFromGt } = require('../lib/ape');
const { gradeFacts } = require('../lib/grade');
const { renderApeCard, apeSvg } = require('../lib/og');
const { renderApeRoute } = require('../lib/ape-page');

const PEPE = '0x6982508145454ce325ddbe47a25d4ec3d2311933';

function pepeGoPlus(overrides) {
  return Object.assign({
    token_name: 'Pepe',
    token_symbol: 'PEPE',
    is_honeypot: '0',
    cannot_sell_all: '0',
    is_mintable: '0',
    owner_address: '0x0000000000000000000000000000000000000000',
    buy_tax: '0',
    sell_tax: '0',
    holders: [{ percent: '0.12' }, { percent: '0.08' }],
    lp_holders: [
      { address: '0x6982508145454ce325ddbe47a25d4ec3d2311933', percent: '0.993', is_locked: '0' },
      { address: '0x000000000000000000000000000000000000dead', percent: '0.00009', is_locked: '1' },
    ],
    dex: [{ liquidity: '15700000' }],
  }, overrides || {});
}

function pepeDex() {
  return {
    pairs: [{
      chainId: 'ethereum',
      baseToken: { symbol: 'PEPE', name: 'Pepe' },
      priceUsd: '0.000007',
      priceChange: { h24: -1.59 },
      liquidity: { usd: 15000000 },
      pairCreatedAt: 1681492871000,
    }],
  };
}

test('a PEPE-like receipt loses points only for unlocked LP and stays at B or better', () => {
  const parsed = factsFromFeeds(normalizeChain('eth'), pepeGoPlus(), pepeDex(), Date.now());
  assert.equal(parsed.facts.honeypot, false);
  assert.equal(parsed.facts.lpLockedOrBurned, false);
  assert.equal(parsed.facts.buyTax, 0);
  assert.ok(parsed.facts.liquidityUsd > 10000);
  assert.ok(parsed.facts.ageHours > 24);
  const grade = gradeFacts(parsed.facts, 'eth|' + PEPE);
  assert.equal(grade.score, 85);
  assert.equal(grade.letter, 'B');
  assert.equal(grade.verdicts.join(' ').toLowerCase().includes('scam'), false);
});

test('a mispriced deep pool does not set the quote, and sENA is not named ENA', () => {
  const claudia = '2j5SaS7xy776qCBpyPQbZjyQSAtKiFgrwjfErthnW2ZM';
  const parsed = factsFromFeeds(normalizeChain('sol'), {
    token_symbol: 'CLAUDIA',
    token_name: 'Claudia',
  }, {
    pairs: [
      { chainId: 'solana', baseToken: { address: claudia, symbol: 'CLAUDIA', name: 'Claudia' }, priceUsd: '74.30', liquidity: { usd: 12385005 }, priceChange: { h24: 0.34 } },
      { chainId: 'solana', baseToken: { address: claudia, symbol: 'CLAUDIA', name: 'Claudia' }, priceUsd: '0.007479', liquidity: { usd: 406453 }, priceChange: { h24: 3.48 } },
      { chainId: 'solana', baseToken: { address: claudia, symbol: 'CLAUDIA', name: 'Claudia' }, priceUsd: '0.007478', liquidity: { usd: 207556 }, priceChange: { h24: 3.5 } },
      { chainId: 'solana', baseToken: { address: 'ELON111111111111111111111111111111111111111', symbol: 'ELON', name: 'Dogelon' }, priceUsd: '0.00000001', liquidity: { usd: 99999999 } },
    ],
  }, Date.now(), claudia);
  assert.ok(Math.abs(parsed.priceUsd - 0.007479) < 0.000001);
  assert.equal(parsed.facts.change24h, 3.48);
  assert.equal(parsed.facts.liquidityUsd, 406453);
  assert.ok(parsed.rejectedPools >= 1);
  assert.equal(parsed.thinPool, false);

  const sena = '0x8be3460a480c80728a8c4d7a5d5303c85ba7b3b9';
  const ena = '0x57e114b691db790c35207b2e685d4a43181e6061';
  const staked = factsFromFeeds(normalizeChain('eth'), {
    token_symbol: 'sENA',
    token_name: 'Staked ENA',
  }, {
    pairs: [
      { chainId: 'ethereum', baseToken: { address: ena, symbol: 'ENA', name: 'ENA' }, quoteToken: { address: sena, symbol: 'sENA' }, priceUsd: '0.101', liquidity: { usd: 5000000 }, priceChange: { h24: 1 } },
      { chainId: 'ethereum', baseToken: { address: sena, symbol: 'ENA', name: 'sENA' }, priceUsd: '0.1035', liquidity: { usd: 1653468 }, priceChange: { h24: 0.4 } },
    ],
  }, Date.now(), sena);
  assert.match(staked.symbol, /sena/i);
  assert.notEqual(staked.symbol.toUpperCase(), 'ENA');
  assert.ok(Math.abs(staked.priceUsd - 0.1035) < 0.000001);

  const thin = selectPool([
    { baseToken: { address: sena, symbol: 'sENA', name: 'sENA' }, priceUsd: '0.1', liquidity: { usd: 400 } },
  ], normalizeChain('eth'), sena, null);
  assert.equal(thin.thin, true);
  assert.equal(thin.price, 0.1);
});

test('geckoterminal infinity pools join the quote only for this token', () => {
  const addr = '0x7ec43cf65f1663f820427c62a5780b8f2e25593a';
  const pairs = pairsFromGt({
    data: [{
      attributes: {
        name: 'LAB / USDT',
        base_token_price_usd: '0.02',
        reserve_in_usd: '250000',
        volume_usd: { h24: '1000' },
        price_change_percentage: { h24: '4' },
        pool_created_at: '2026-11-01T00:00:00Z',
      },
      relationships: {
        base_token: { data: { id: 'bsc_' + addr, type: 'token' } },
        dex: { data: { id: 'pancakeswap-infinity-clmm', type: 'dex' } },
      },
    }],
    included: [{
      id: 'bsc_' + addr,
      attributes: { address: addr, symbol: 'LAB', name: 'LAB' },
    }],
  }, normalizeChain('bsc'), addr);
  assert.equal(pairs.length, 1);
  assert.equal(pairs[0].dexId, 'pancakeswap-infinity-clmm');
  assert.equal(pairs[0].priceUsd, '0.02');
  assert.equal(pairs[0].liquidity.usd, '250000');
});

test('a blank receipt is not an A+ on the page, the hall, or the share card', async () => {
  process.env.APE_STORE = 'memory';
  resetApeMemory();
  const address = '8RR17XBRY8v9tA9vuuFwrFyFEK5Z5X55Yj7AfEjv7RzL';
  const realFetch = global.fetch;
  global.fetch = async (url) => {
    const target = String(url);
    const body = target.includes('gopluslabs.io')
      ? { code: 1, result: { [address]: {
        token_name: 'TheTrumpToken',
        token_symbol: 'GREAT',
        non_transferable: '0',
        mintable: { status: '0' },
        holders: [{ percent: '0.03' }, { percent: '0.02' }],
      } } }
      : target.includes('dexscreener.com')
        ? { pairs: [{
          chainId: 'solana',
          baseToken: { address: address, symbol: 'GREAT', name: 'TheTrumpToken' },
          priceUsd: '0.01',
          priceChange: { h24: -0.08 },
          liquidity: { usd: 50000 },
          pairCreatedAt: Date.now() - 10 * 24 * 3600 * 1000,
        }] }
        : { data: [] };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    const report = await checkToken('sol', address);
    assert.equal(report.ok, true);
    assert.notEqual(report.letter, 'A+');
    assert.ok(report.score < 100);
    assert.match(report.unverified, /Unverified: \d+ checks unknown/);
    const page = await renderApeRoute('ape', { chain: 'sol', address: address });
    assert.match(page.html, /Unverified: \d+ checks unknown/);
    assert.equal(page.html.includes('>A+</div>'), false);
    const hall = await renderApeRoute('hall', {});
    assert.match(hall.html, /Unverified: \d+ checks unknown/);
    assert.match(hall.html, new RegExp('>' + report.letter + '<'));
    const svg = apeSvg(report);
    assert.match(svg, /Unverified: \d+ checks unknown/);
    assert.match(svg, new RegExp('>' + report.letter + '<'));
    const png = renderApeCard(report, '');
    assert.equal(png.slice(0, 4).toString('hex'), '89504e47');
  } finally {
    global.fetch = realFetch;
    resetApeMemory();
  }
});

test('a honeypot flag is an automatic F', () => {
  const parsed = factsFromFeeds(normalizeChain('eth'), pepeGoPlus({ is_honeypot: '1' }), pepeDex(), Date.now());
  const grade = gradeFacts(parsed.facts, 'seed');
  assert.equal(grade.letter, 'F');
  assert.equal(grade.autoF, true);
});

test('a cached check does not call GoPlus again', async () => {
  process.env.APE_STORE = 'memory';
  resetApeMemory();
  let goplusHits = 0;
  const realFetch = global.fetch;
  global.fetch = async (url) => {
    const target = String(url);
    if (target.includes('gopluslabs.io')) goplusHits += 1;
    const body = target.includes('gopluslabs.io')
      ? { code: 1, result: { [PEPE]: pepeGoPlus() } }
      : target.includes('dexscreener.com')
        ? pepeDex()
        : { id: 'pepe', symbol: 'pepe', name: 'Pepe', image: {}, market_data: { current_price: { usd: 0.000007 } }, tickers: [] };
    const text = JSON.stringify(body);
    return { ok: true, status: 200, text: async () => text };
  };
  try {
    const first = await checkToken('eth', PEPE);
    const second = await checkToken('eth', PEPE);
    assert.equal(first.ok, true);
    assert.equal(first.letter, 'B');
    assert.equal(second.cached, true);
    assert.equal(second.letter, first.letter);
    assert.equal(goplusHits, 1);
    const png = renderApeCard(first, '');
    assert.ok(Buffer.isBuffer(png));
    assert.ok(png.length > 1000);
  } finally {
    global.fetch = realFetch;
    resetApeMemory();
  }
});
