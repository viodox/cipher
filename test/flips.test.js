'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { test } = require('node:test');
const { checkToken, resetApeMemory } = require('../lib/ape');
const { navHtml } = require('../lib/chrome');
const { renderFlipsCard } = require('../lib/og');
const { renderUpdatesPage } = require('../lib/updates');
const {
  TOKEN_CAP,
  LOG_CAP,
  noteFlip,
  listFlips,
  planFlip,
  trimSpan,
  peekToken,
  resetFlipsMemory,
  renderFlipsHtml,
  renderFlipsPage,
  flipDirection,
} = require('../lib/flips');

const ROOT = path.join(__dirname, '..');

function addr(n) {
  return '0x' + String(n).padStart(40, '0');
}

function receipt(n, letter, extra) {
  return Object.assign({
    chain: 'eth',
    address: addr(n),
    symbol: 'T' + n,
    name: 'Token ' + n,
    coinId: 'token-' + n,
    letter,
    score: letter === 'A+' ? 100 : 20,
    checks: [{ id: 'liquidity', status: 'pass' }],
    liquidityUsd: 10000,
    priceUsd: 1,
  }, extra || {});
}

function memoryMode() {
  process.env.APE_STORE = 'memory';
  resetFlipsMemory();
}

test('a new grade is stored and the same letter does not become a flip', async () => {
  memoryMode();
  let fetches = 0;
  const real = global.fetch;
  global.fetch = async () => { fetches += 1; throw new Error('no upstream'); };
  try {
    const first = await noteFlip(receipt(1, 'A+', {
      checks: [{ id: 'tax', status: 'unknown' }],
      liquidityUsd: 313000,
      priceUsd: 1,
    }), Date.UTC(2026, 10, 27));
    assert.equal(first.action, 'insert');
    assert.equal(fetches, 0);
    const saved = peekToken('eth', addr(1));
    assert.equal(saved.latest.letter, 'A+');
    assert.equal(saved.first.liq, 313000);
    assert.equal(saved.latest.checks[0].status, 'unknown');
    const again = await noteFlip(receipt(1, 'A+', { liquidityUsd: 1, priceUsd: 0.01 }), Date.UTC(2026, 10, 28));
    assert.equal(again.action, 'skip');
    assert.equal(peekToken('eth', addr(1)).latest.at, Date.UTC(2026, 10, 27));
    assert.equal(peekToken('eth', addr(1)).latest.liq, 313000);
    assert.equal((await listFlips()).length, 0);
  } finally {
    global.fetch = real;
  }
});

test('a letter change keeps the first receipt for liquidity and price', async () => {
  memoryMode();
  const address = addr(2);
  await noteFlip(receipt(2, 'A+', {
    symbol: 'SAMPLE',
    name: 'Sample',
    coinId: 'sample-coin',
    checks: [{ id: 'tax', status: 'unknown' }],
    liquidityUsd: 313000,
    priceUsd: 1,
  }), Date.UTC(2026, 10, 27));
  await noteFlip(receipt(2, 'F', {
    symbol: 'SAMPLE',
    name: 'Sample',
    coinId: 'sample-coin',
    checks: [{ id: 'liquidity', status: 'fail' }],
    liquidityUsd: 1900,
    priceUsd: 0.0003,
  }), Date.UTC(2026, 10, 29));
  await noteFlip(receipt(2, 'C', {
    symbol: 'SAMPLE',
    name: 'Sample',
    coinId: 'sample-coin',
    checks: [{ id: 'liquidity', status: 'pass' }],
    liquidityUsd: 5000,
    priceUsd: 0.01,
  }), Date.UTC(2026, 10, 29, 6));

  const rows = await listFlips();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].then.letter, 'F');
  assert.equal(rows[0].now.letter, 'C');
  assert.equal(rows[0].first.liq, 313000);
  assert.equal(rows[0].first.px, 1);
  assert.equal(rows[1].then.letter, 'A+');
  assert.equal(rows[1].now.letter, 'F');
  assert.equal(flipDirection('A+', 'F'), 'down');
  assert.equal(flipDirection('F', 'C'), 'up');

  const html = renderFlipsHtml(rows, {});
  assert.match(html, /\$SAMPLE/);
  assert.match(html, />A\+</);
  assert.match(html, />F</);
  assert.match(html, /27 Nov 2026/);
  assert.match(html, /29 Nov 2026/);
  assert.match(html, /incomplete check/);
  assert.match(html, /earlier receipt/);
  assert.match(html, /\$313\.0K → \$1\.9K \(-99\.39%\)/);
  assert.match(html, /-99\.97%/);
  assert.match(html, new RegExp('rel="nofollow" href="/check/eth/' + address + '"'));
  assert.match(html, /href="\/coin\/sample-coin"/);
  assert.match(html, /liquidity since first/);
  assert.match(html, /price since first/);
  assert.match(html, /Grades are snapshots from public data, not audits or financial advice/);
  assert.match(html, /not a price-call scorecard/i);
  assert.match(html, /Not a prediction/);
  assert.equal(html.includes('predicted'), false);
  assert.equal(/buy signal|sell signal|price target|guaranteed/i.test(html), false);
  assert.match(html, /<title>Grade Flips — Ape Check grade changes — CIPHER<\/title>/);
  assert.match(html, /name="description" content="Tokens whose Ape Check grade later changed/);
  assert.match(html, /rel="canonical" href="https:\/\/www\.ciphersignal\.xyz\/flips"/);
  assert.match(html, /property="og:image" content="https:\/\/www\.ciphersignal\.xyz\/og\/flips\.png"/);
  assert.match(html, /property="og:title"/);
  assert.match(html, /name="twitter:card" content="summary_large_image"/);
  assert.match(html, /content="index, follow"/);
  assert.match(html, /href="\/flips" class="active"/);

  const down = renderFlipsHtml(rows, { dir: 'down' });
  assert.match(down, /flipped down/);
  assert.match(down, /content="noindex, follow"/);
  assert.match(down, /rel="canonical" href="https:\/\/www\.ciphersignal\.xyz\/flips"/);
  assert.equal(down.includes('>C<'), false);
  const up = renderFlipsHtml(rows, { dir: 'up' });
  assert.match(up, />C</);
  assert.equal(up.includes('>A+<'), false);
});

test('filters, a missing coin id, and the empty board', async () => {
  memoryMode();
  await noteFlip(receipt(3, 'B', { symbol: 'DOWN', coinId: '' }), 1000);
  await noteFlip(receipt(3, 'D', { symbol: 'DOWN', coinId: '' }), 2000);
  await noteFlip(receipt(4, 'D', { symbol: 'UP', coinId: 'up-coin' }), 3000);
  await noteFlip(receipt(4, 'A', { symbol: 'UP', coinId: 'up-coin' }), 4000);
  const rows = await listFlips();
  const down = renderFlipsHtml(rows, { dir: 'down' });
  assert.match(down, /\$DOWN/);
  assert.equal(down.includes('$UP'), false);
  assert.equal(down.includes('/coin/'), false);
  const up = renderFlipsHtml(rows, { dir: 'up' });
  assert.match(up, /\$UP/);
  assert.match(up, /href="\/coin\/up-coin"/);
  assert.equal(up.includes('$DOWN'), false);

  resetFlipsMemory();
  const empty = await renderFlipsPage({});
  assert.equal(empty.status, 200);
  assert.match(empty.html, /No grade changes are recorded yet/);
  assert.match(empty.html, /href="\/check"/);
  assert.match(empty.html, /Grades are snapshots from public data, not audits or financial advice/);
  assert.equal(empty.html.includes('LUCIA'), false);
  assert.equal(empty.html.includes('$313'), false);
  assert.match(empty.html, /flipped down/);
  assert.match(empty.html, /flipped up/);
  const none = renderFlipsHtml([{ then: { letter: 'A', at: 1, checks: [] }, now: { letter: 'F', at: 2, checks: [] }, first: { letter: 'A', at: 1 }, chain: 'eth', address: addr(9), symbol: 'ONLY' }], { dir: 'up' });
  assert.match(none, /No rows in this filter/);
});

test('the log and the token index stay capped', async () => {
  memoryMode();
  assert.equal(trimSpan(TOKEN_CAP), null);
  assert.deepEqual(trimSpan(TOKEN_CAP + 1), { start: 0, end: 0 });
  for (let i = 0; i < LOG_CAP + 1; i += 1) {
    await noteFlip(receipt(i, 'A+'), i * 2);
    await noteFlip(receipt(i, 'F'), i * 2 + 1);
  }
  const rows = await listFlips();
  assert.equal(rows.length, LOG_CAP);
  assert.equal(rows[0].address, addr(LOG_CAP));
  assert.equal(rows.some((row) => row.address === addr(0)), false);

  resetFlipsMemory();
  for (let i = 0; i < TOKEN_CAP + 1; i += 1) {
    await noteFlip(receipt(i, 'B'), 1000 + i);
  }
  assert.equal(peekToken('eth', addr(0)), null);
  assert.ok(peekToken('eth', addr(TOKEN_CAP)));
});

test('commands for a repeat are a read, and a change does not call CoinGecko', async () => {
  const prev = {
    APE_STORE: process.env.APE_STORE,
    KV_REST_API_URL: process.env.KV_REST_API_URL,
    KV_REST_API_TOKEN: process.env.KV_REST_API_TOKEN,
  };
  delete process.env.APE_STORE;
  process.env.KV_REST_API_URL = 'https://kv.test';
  process.env.KV_REST_API_TOKEN = 'test-token';
  resetFlipsMemory();
  const calls = [];
  let stored = null;
  const real = global.fetch;
  global.fetch = async (url, opts) => {
    const href = String(url);
    calls.push(href + ' ' + opts.body);
    assert.equal(href.includes('coingecko'), false);
    const command = JSON.parse(opts.body);
    if (href.endsWith('/pipeline')) {
      const set = command.find((row) => row[0] === 'SET');
      if (set) stored = set[2];
      const results = command.map((row) => ({ result: row[0] === 'ZCARD' ? 1 : 'OK' }));
      return { ok: true, status: 200, json: async () => results, text: async () => JSON.stringify(results) };
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ result: stored }),
      json: async () => ({ result: stored }),
    };
  };
  try {
    const snap = receipt(7, 'A+', { liquidityUsd: 10, priceUsd: 2 });
    const inserted = await noteFlip(snap, 10);
    assert.equal(inserted.action, 'insert');
    assert.deepEqual(inserted.commands.map((row) => row[0]), ['SET', 'ZADD', 'ZCARD']);
    const same = await noteFlip(receipt(7, 'A+', { liquidityUsd: 1, priceUsd: 1 }), 20);
    assert.equal(same.action, 'skip');
    assert.equal(calls.length, 3);
    assert.equal(calls[2].includes('/pipeline'), false);
    const changed = await noteFlip(receipt(7, 'F', { liquidityUsd: 1, priceUsd: 0.5 }), 30);
    assert.equal(changed.action, 'change');
    assert.deepEqual(changed.commands.map((row) => row[0]), ['SET', 'ZADD', 'LPUSH', 'LTRIM']);
    assert.equal(calls.some((row) => row.includes('coingecko')), false);
    const listed = await listFlips();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].then.letter, 'A+');
    assert.equal(listed[0].now.letter, 'F');
    assert.equal(listed[0].first.liq, 10);
  } finally {
    global.fetch = real;
    Object.keys(prev).forEach((key) => {
      if (prev[key] == null) delete process.env[key];
      else process.env[key] = prev[key];
    });
    resetFlipsMemory();
  }
});

test('a fresh Ape Check records the receipt it already graded', async () => {
  memoryMode();
  resetApeMemory();
  const address = '0x6982508145454ce325ddbe47a25d4ec3d2311933';
  const hosts = [];
  const real = global.fetch;
  global.fetch = async (url) => {
    const href = String(url);
    hosts.push(href);
    if (href.includes('gopluslabs.io')) {
      const body = { code: 1, result: { [address]: {
        token_name: 'Pepe',
        token_symbol: 'PEPE',
        is_honeypot: '0',
        cannot_sell_all: '0',
        is_mintable: '0',
        owner_address: '0x0000000000000000000000000000000000000000',
        buy_tax: '0',
        sell_tax: '0',
        holders: [{ percent: '0.2' }],
        lp_holders: [{ address: '0x000000000000000000000000000000000000dead', percent: '0.8', is_locked: '1' }],
        dex: [{ liquidity: '4000' }],
      } } };
      return { ok: true, status: 200, text: async () => JSON.stringify(body) };
    }
    if (href.includes('dexscreener.com')) {
      const body = { pairs: [{
        chainId: 'ethereum',
        baseToken: { symbol: 'PEPE', name: 'Pepe' },
        priceUsd: '0.000007',
        priceChange: { h24: -1 },
        liquidity: { usd: 15000000 },
        pairCreatedAt: 1681492871000,
      }] };
      return { ok: true, status: 200, text: async () => JSON.stringify(body) };
    }
    if (href.includes('geckoterminal.com')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ data: [] }) };
    }
    throw new Error('unexpected ' + href);
  };
  try {
    const report = await checkToken('eth', address);
    assert.equal(report.ok, true);
    const saved = peekToken('eth', address);
    assert.equal(saved.latest.letter, report.letter);
    assert.equal(saved.latest.score, report.score);
    assert.equal(saved.latest.liq, report.liquidityUsd);
    assert.equal(saved.latest.px, report.priceUsd);
    assert.ok(saved.latest.checks.length >= 1);
    assert.equal((await listFlips()).length, 0);
    const stamped = JSON.stringify(saved);
    const again = await checkToken('eth', address);
    assert.equal(again.cached, true);
    assert.equal(JSON.stringify(peekToken('eth', address)), stamped);
    assert.equal(hosts.some((href) => href.includes('coingecko')), false);
    assert.equal(hosts.filter((href) => href.includes('gopluslabs.io')).length, 1);
  } finally {
    global.fetch = real;
    resetApeMemory();
    resetFlipsMemory();
  }
});

test('unknown checks are snapshotted at the capped letter, not A+', async () => {
  memoryMode();
  resetApeMemory();
  const address = '8RR17XBRY8v9tA9vuuFwrFyFEK5Z5X55Yj7AfEjv7RzL';
  const real = global.fetch;
  global.fetch = async (url) => {
    const href = String(url);
    if (href.includes('coingecko')) throw new Error('coingecko');
    const body = href.includes('gopluslabs.io')
      ? { code: 1, result: { [address]: {
        token_name: 'TheTrumpToken',
        token_symbol: 'GREAT',
        non_transferable: '0',
        mintable: { status: '0' },
        holders: [{ percent: '0.03' }, { percent: '0.02' }],
      } } }
      : href.includes('dexscreener.com')
        ? { pairs: [{
          chainId: 'solana',
          baseToken: { address, symbol: 'GREAT', name: 'TheTrumpToken' },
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
    assert.match(report.unverified, /Unverified:/);
    const saved = peekToken('sol', address);
    assert.equal(saved.latest.letter, report.letter);
    assert.equal(saved.latest.score, report.score);
    assert.ok(saved.latest.checks.some((row) => row.status === 'unknown'));
    assert.equal((await listFlips()).length, 0);
  } finally {
    global.fetch = real;
    resetApeMemory();
    resetFlipsMemory();
  }
});

test('the page is in the nav, sitemap, and share card', () => {
  const nav = navHtml('flips');
  assert.match(nav, /href="\/flips"/);
  assert.match(nav, /grade flips/);
  assert.match(nav, /class="active"/);
  const home = fs.readFileSync(path.join(ROOT, 'templates', 'home.html'), 'utf8');
  assert.match(home, /href="\/flips">grade flips/);
  const sitemap = fs.readFileSync(path.join(ROOT, 'sitemap.xml'), 'utf8');
  assert.match(sitemap, /<loc>https:\/\/www\.ciphersignal\.xyz\/flips<\/loc>/);
  const updates = renderUpdatesPage();
  assert.match(updates.html, /href="\/flips"/);
  const empty = renderFlipsCard([]);
  assert.equal(empty[0], 0x89);
  const filled = renderFlipsCard([{ symbol: 'PEPE', then: { letter: 'B' }, now: { letter: 'F' } }]);
  assert.equal(filled[0], 0x89);
  assert.ok(filled.length > 1000);
  const planned = planFlip(null, { chain: 'eth', address: addr(1), letter: 'A+', at: 1, checks: [] });
  assert.equal(planned.record.latest.letter, 'A+');
  assert.equal(JSON.stringify(planned.commands).includes('coingecko'), false);
});
