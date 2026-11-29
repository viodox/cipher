'use strict';

const assert = require('assert');
const { describe, test, beforeEach, afterEach } = require('node:test');
const { resetApeMemory, checkToken, cacheReport } = require('../lib/ape');
const { clearProxyCache, pauseCoinGeckoFor } = require('../lib/coingecko');
const { resetFreshBudget, FRESH_PER_10_MIN } = require('../lib/fresh-budget');
const { publicGrade, gradeApiResult, renderGradeEmbed, renderGradeDocs, DISCLAIMER } = require('../lib/grade-api');
const { renderToolsPage } = require('../lib/tools');
const { renderBadgePage } = require('../lib/badge');

const PEPE = '0x6982508145454ce325ddbe47a25d4ec3d2311933';
const CHECK_IDS = ['honeypot', 'mintable', 'owner', 'tax', 'liquidity', 'lp', 'holders', 'age', 'dump'];

function addr(n) {
  return '0x' + Number(n).toString(16).padStart(40, '0');
}

function checks(unknownId) {
  const labels = {
    honeypot: 'Can it be sold?',
    mintable: 'Mint authority',
    owner: 'Owner renounced',
    tax: 'Buy / sell tax',
    liquidity: 'Liquidity',
    lp: 'LP locked or burned',
    holders: 'Top 10 holders',
    age: 'Pool age',
    dump: '24h change',
  };
  return CHECK_IDS.map((id) => ({
    id,
    label: labels[id],
    status: id === unknownId ? 'unknown' : 'pass',
    detail: id === unknownId ? 'Missing on this pass.' : 'Ok.',
  }));
}

function req(method, query, headers) {
  return { method, query, headers: headers || {} };
}

function jsonResponse(status, body) {
  const text = JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, text: async () => text };
}

function tokenBody() {
  return {
    token_name: 'Pepe',
    token_symbol: 'PEPE',
    is_honeypot: '0',
    cannot_sell_all: '0',
    is_mintable: '0',
    owner_address: '0x0000000000000000000000000000000000000000',
    buy_tax: '0',
    sell_tax: '0',
    holders: [{ percent: '0.12' }],
    lp_holders: [{ address: '0x000000000000000000000000000000000000dead', percent: '0.8', is_locked: '1' }],
    dex: [{ liquidity: '15000000' }],
  };
}

function dexBody() {
  return {
    pairs: [{
      chainId: 'ethereum',
      baseToken: { symbol: 'PEPE', name: 'Pepe' },
      priceUsd: '0.000007',
      priceChange: { h24: 1.2 },
      liquidity: { usd: 15000000 },
      pairCreatedAt: 1681492871000,
    }],
  };
}

function installFetch() {
  const calls = [];
  global.fetch = async (url) => {
    const href = String(url);
    calls.push(href);
    if (href.includes('gopluslabs.io')) {
      const match = href.match(/contract_addresses=([^&]+)/);
      const address = decodeURIComponent(match[1]);
      return jsonResponse(200, { code: 1, result: { [address.toLowerCase()]: tokenBody(), [address]: tokenBody() } });
    }
    if (href.includes('dexscreener.com')) return jsonResponse(200, dexBody());
    if (href.includes('geckoterminal.com')) return jsonResponse(200, { data: [] });
    throw new Error('unexpected fetch ' + href);
  };
  return calls;
}

describe('public grade API', { concurrency: 1 }, () => {
  const prev = {};
  beforeEach(() => {
    ['APE_STORE', 'GRADE_API_REFRESH_SECRET', 'KV_REST_API_URL', 'KV_REST_API_TOKEN', 'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'COINGECKO_API_KEY'].forEach((key) => {
      prev[key] = process.env[key];
      delete process.env[key];
    });
    process.env.APE_STORE = 'memory';
    process.env.GRADE_API_REFRESH_SECRET = 'test-secret';
    resetApeMemory();
    resetFreshBudget();
    clearProxyCache();
  });

  afterEach(() => {
    delete global.fetch;
    clearProxyCache();
    resetApeMemory();
    resetFreshBudget();
    Object.keys(prev).forEach((key) => {
      if (prev[key] == null) delete process.env[key];
      else process.env[key] = prev[key];
    });
  });

  test('a cache miss is not_graded and does not grade', async () => {
    const calls = installFetch();
    const result = await gradeApiResult(req('GET', { chain: 'eth', address: PEPE }, { 'x-forwarded-for': '203.0.113.1' }));
    assert.equal(result.status, 404);
    assert.equal(result.json.ok, false);
    assert.equal(result.json.error, 'not_graded');
    assert.equal(result.json.checkUrl, 'https://www.ciphersignal.xyz/check/eth/' + PEPE);
    assert.equal(result.json.disclaimer, DISCLAIMER);
    assert.equal(result.headers['Access-Control-Allow-Origin'], '*');
    assert.equal(calls.length, 0);
  });

  test('an invalid address is refused before any upstream call', async () => {
    const calls = installFetch();
    const bad = await gradeApiResult(req('GET', { chain: 'eth', address: '0x123' }, { 'x-forwarded-for': '203.0.113.2' }));
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error, 'invalid_address');
    assert.equal(bad.json.disclaimer, DISCLAIMER);
    const chain = await gradeApiResult(req('GET', { chain: 'polygon', address: PEPE }, { 'x-forwarded-for': '203.0.113.2' }));
    assert.equal(chain.status, 400);
    assert.equal(chain.json.error, 'unsupported_chain');
    assert.equal(calls.length, 0);
  });

  test('unknown checks stay visible and block A+', () => {
    const url = 'https://www.ciphersignal.xyz/check/eth/' + PEPE;
    const dirty = publicGrade({
      letter: 'A+',
      score: 100,
      chain: 'eth',
      chainName: 'Ethereum',
      address: PEPE,
      symbol: 'PEPE',
      name: 'Pepe',
      checks: checks('tax'),
      sources: ['GoPlus'],
      liquidityUsd: 15000000,
      updatedAt: '2026-11-29T18:00:00.000Z',
    }, url);
    assert.notEqual(dirty.letter, 'A+');
    assert.equal(dirty.checks.find((row) => row.id === 'tax').status, 'unknown');
    assert.equal(dirty.checks.length, 9);
    assert.match(dirty.unverified, /unknown/);
    assert.equal(dirty.disclaimer, DISCLAIMER);
    assert.match(dirty.snapshot, /Unknown checks stay on the receipt/);

    const clean = publicGrade({
      letter: 'A+',
      score: 100,
      chain: 'eth',
      address: PEPE,
      symbol: 'PEPE',
      name: 'Pepe',
      checks: checks(null),
      sources: [],
      updatedAt: '2026-11-29T18:00:00.000Z',
    }, url);
    assert.equal(clean.letter, 'A+');
    assert.equal(clean.unknown, 0);
    assert.equal(clean.checks.some((row) => row.status === 'unknown'), false);
  });

  test('a cached receipt is returned with permalinks and no upstream call', async () => {
    const calls = installFetch();
    await cacheReport({
      ok: true,
      chain: 'eth',
      chainName: 'Ethereum',
      address: PEPE,
      symbol: 'PEPE',
      name: 'Pepe',
      score: 100,
      letter: 'A+',
      checks: checks('mintable'),
      liquidityUsd: 15000000,
      updatedAt: '2026-11-29T18:00:00.000Z',
      sources: ['GoPlus', 'DexScreener'],
      priceUsd: 0.000007,
    });
    const result = await gradeApiResult(req('GET', { chain: 'eth', address: PEPE }, { 'x-forwarded-for': '203.0.113.3' }));
    assert.equal(result.status, 200);
    assert.equal(result.json.ok, true);
    assert.notEqual(result.json.letter, 'A+');
    assert.equal(result.json.checks.find((row) => row.id === 'mintable').status, 'unknown');
    assert.equal(result.json.checkUrl, 'https://www.ciphersignal.xyz/check/eth/' + PEPE);
    assert.equal(result.json.cardUrl, 'https://www.ciphersignal.xyz/og/check/eth/' + PEPE + '.png');
    assert.equal(result.json.disclaimer, DISCLAIMER);
    assert.equal(result.json.cached, true);
    assert.equal(result.json.liquidityUsd, 15000000);
    assert.equal(result.headers['Access-Control-Allow-Origin'], '*');
    assert.equal(calls.length, 0);
  });

  test('a paused CoinGecko quote is marked stale and a pool price is not relabeled', () => {
    pauseCoinGeckoFor(60 * 1000);
    const url = 'https://www.ciphersignal.xyz/check/eth/' + PEPE;
    const fromCg = publicGrade({
      letter: 'B',
      score: 85,
      chain: 'eth',
      address: PEPE,
      checks: checks(null),
      priceUsd: 1,
      priceFromCg: true,
      sources: ['CoinGecko', 'GoPlus'],
      updatedAt: '2026-11-29T18:00:00.000Z',
    }, url);
    assert.equal(fromCg.market.stale, true);
    assert.equal(fromCg.market.coingecko, 'paused');
    assert.equal(fromCg.market.source, 'coingecko');
    assert.equal(fromCg.attribution.text, 'Market data by CoinGecko');
    assert.match(fromCg.attribution.url, /coingecko\.com/);

    const pool = publicGrade({
      letter: 'B',
      score: 85,
      chain: 'eth',
      address: PEPE,
      checks: checks(null),
      priceUsd: 1,
      priceFromCg: false,
      sources: ['GoPlus', 'DexScreener'],
      updatedAt: '2026-11-29T18:00:00.000Z',
    }, url);
    assert.equal(pool.market.source, 'pool');
    assert.equal(pool.market.stale, false);
    assert.equal(pool.market.coingecko, 'paused');
    assert.equal(pool.attribution, undefined);
  });

  test('refresh without a same-origin header or secret is denied and does not grade', async () => {
    const calls = installFetch();
    const denied = await gradeApiResult(req('POST', { chain: 'eth', address: PEPE }, {
      'x-forwarded-for': '203.0.113.4',
      origin: 'https://evil.example',
    }));
    assert.equal(denied.status, 403);
    assert.equal(denied.json.error, 'refresh_forbidden');
    assert.equal(denied.json.disclaimer, DISCLAIMER);
    assert.equal(denied.headers['Access-Control-Allow-Origin'], undefined);
    const sneaky = await gradeApiResult(req('GET', { chain: 'eth', address: PEPE, refresh: '1' }, {
      'x-forwarded-for': '203.0.113.4',
      origin: 'https://evil.example',
    }));
    assert.equal(sneaky.status, 403);
    assert.equal(calls.length, 0);
  });

  test('an allowed refresh grades a miss once, then serves the cache', async () => {
    const calls = installFetch();
    const headers = { 'x-forwarded-for': '203.0.113.5', 'x-grade-refresh-secret': 'test-secret' };
    const first = await gradeApiResult(req('POST', { chain: 'eth', address: PEPE }, headers));
    assert.equal(first.status, 200);
    assert.equal(first.json.ok, true);
    assert.ok(first.json.letter);
    assert.equal(first.json.disclaimer, DISCLAIMER);
    assert.equal(first.json.cached, false);
    assert.equal(first.json.checks.length, 9);
    assert.equal(first.json.checks.some((row) => row.status === 'unknown'), false);
    const graded = calls.length;
    assert.ok(graded > 0);
    const second = await gradeApiResult(req('POST', { chain: 'eth', address: PEPE }, headers));
    assert.equal(second.status, 200);
    assert.equal(second.json.cached, true);
    assert.equal(second.json.letter, first.json.letter);
    assert.equal(calls.length, graded);

    const site = await gradeApiResult(req('GET', { chain: 'eth', address: addr(9), refresh: '1' }, {
      'x-forwarded-for': '203.0.113.5',
      origin: 'https://www.ciphersignal.xyz',
    }));
    assert.equal(site.status, 200);
    assert.equal(site.json.ok, true);
    assert.ok(calls.length > graded);
  });

  test('explicit checkToken refresh can regrade, and the public API does not', async () => {
    const calls = installFetch();
    const first = await checkToken('eth', PEPE);
    assert.equal(first.ok, true);
    const graded = calls.length;
    const cached = await checkToken('eth', PEPE);
    assert.equal(cached.cached, true);
    assert.equal(calls.length, graded);
    const again = await checkToken('eth', PEPE, { refresh: true });
    assert.equal(again.ok, true);
    assert.ok(calls.length > graded);

    resetFreshBudget();
    const beforeApi = calls.length;
    const viaApi = await gradeApiResult(req('POST', { chain: 'eth', address: PEPE }, {
      'x-forwarded-for': '203.0.113.6',
      'x-grade-refresh-secret': 'test-secret',
    }));
    assert.equal(viaApi.status, 200);
    assert.equal(viaApi.json.cached, true);
    assert.equal(calls.length, beforeApi);
  });

  test('the fresh-grade budget returns 429 with Retry-After', async () => {
    const calls = installFetch();
    const headers = { 'x-forwarded-for': '203.0.113.7', 'x-grade-refresh-secret': 'test-secret' };
    for (let i = 1; i <= FRESH_PER_10_MIN; i++) {
      const result = await gradeApiResult(req('POST', { chain: 'eth', address: addr(100 + i) }, headers));
      assert.equal(result.status, 200, 'grade ' + i);
    }
    const blocked = await gradeApiResult(req('POST', { chain: 'eth', address: addr(199) }, headers));
    assert.equal(blocked.status, 429);
    assert.equal(blocked.json.error, 'rate_limited');
    assert.equal(blocked.json.disclaimer, DISCLAIMER);
    assert.ok(Number(blocked.headers['Retry-After']) > 0);
    const before = calls.length;
    const still = await gradeApiResult(req('POST', { chain: 'eth', address: addr(198) }, headers));
    assert.equal(still.status, 429);
    assert.equal(calls.length, before);
  });

  test('a hostile user agent is denied and a read burst is 429', async () => {
    const scan = require('../api/scan');
    const hostile = {
      statusCode: 0,
      headers: {},
      body: null,
      setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
      status(code) { this.statusCode = code; return this; },
      json(payload) { this.body = payload; return this; },
      send(payload) { this.body = payload; return this; },
      end() { return this; },
    };
    await scan({
      method: 'GET',
      query: { mode: 'grade-api', chain: 'eth', address: PEPE },
      headers: { 'user-agent': 'sqlmap/1.7', 'x-forwarded-for': '203.0.113.8' },
    }, hostile);
    assert.equal(hostile.statusCode, 403);

    let last = null;
    for (let i = 0; i < 61; i++) {
      last = await gradeApiResult(req('GET', { chain: 'eth', address: PEPE }, { 'x-forwarded-for': '203.0.113.8' }));
    }
    assert.equal(last.status, 429);
    assert.equal(last.json.scope, 'read');
    assert.equal(last.headers['Retry-After'] != null, true);
  });

  test('the iframe is cache-only and the docs page states the rules', async () => {
    const calls = installFetch();
    const miss = await renderGradeEmbed(req('GET', { chain: 'eth', address: PEPE }, { 'x-forwarded-for': '203.0.113.9' }));
    assert.equal(miss.status, 200);
    assert.match(miss.html, /not graded yet/);
    assert.match(miss.html, /Not financial advice/);
    assert.match(miss.html, /A letter is a snapshot/);
    assert.match(miss.html, new RegExp('/check/eth/' + PEPE));
    assert.equal(miss.headers['Access-Control-Allow-Origin'], '*');
    assert.match(miss.headers['Content-Security-Policy'], /frame-ancestors/);
    assert.equal(calls.length, 0);

    await cacheReport({
      ok: true,
      chain: 'eth',
      chainName: 'Ethereum',
      address: PEPE,
      symbol: 'PEPE',
      name: 'Pepe',
      score: 93,
      letter: 'A',
      checks: checks(null),
      updatedAt: '2026-11-29T18:00:00.000Z',
      sources: ['GoPlus'],
    });
    const hit = await renderGradeEmbed(req('GET', { chain: 'eth', address: PEPE }, { 'x-forwarded-for': '203.0.113.9' }));
    assert.match(hit.html, />A</);
    assert.match(hit.html, /Pepe/);
    assert.match(hit.html, /Not financial advice/);
    assert.match(hit.html, /Open receipt/);
    assert.equal(calls.length, 0);

    const docs = renderGradeDocs();
    assert.match(docs.html, /<title>Grade API<\/title>/);
    assert.match(docs.html, /Not financial advice/);
    assert.match(docs.html, /not_graded/);
    assert.match(docs.html, /GRADE_API_REFRESH_SECRET/);
    assert.match(docs.html, /60 per IP per 10 minutes/);
    assert.match(docs.html, /200 per hour/);
    assert.match(docs.html, /index, follow/);
    assert.match(docs.html, /Market data by CoinGecko|CoinGecko/);

    const tools = renderToolsPage();
    assert.match(tools.html, /Bookmarklet/);
    assert.match(tools.html, /embed\/grade\/eth\/YOUR_ADDRESS/);
    assert.match(tools.html, /href="\/api\/v1"/);
    assert.match(tools.html, /Not financial advice/);
    const badge = renderBadgePage();
    assert.match(badge.html, /YOUR_ADDRESS\.svg/);
    assert.match(badge.html, /embed\/grade\/eth\/YOUR_ADDRESS/);
    assert.match(badge.html, /Not financial advice/);
  });

  test('the scan and site handlers serve the API and the iframe', async () => {
    const scan = require('../api/scan');
    const site = require('../api/site');
    function mockRes() {
      return {
        statusCode: 0,
        headers: {},
        body: null,
        setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
        status(code) { this.statusCode = code; return this; },
        json(payload) { this.body = payload; return this; },
        send(payload) { this.body = payload; return this; },
        end() { return this; },
      };
    }
    const api = mockRes();
    await scan({
      method: 'GET',
      query: { mode: 'grade-api', chain: 'eth', address: PEPE },
      headers: { 'user-agent': 'curl/8.7.1', 'x-forwarded-for': '203.0.113.11' },
    }, api);
    assert.equal(api.statusCode, 404);
    assert.equal(api.body.error, 'not_graded');
    assert.equal(api.headers['access-control-allow-origin'], '*');

    const embed = mockRes();
    await site({
      method: 'GET',
      query: { page: 'grade-embed', chain: 'eth', address: PEPE },
      headers: { 'x-forwarded-for': '203.0.113.12' },
    }, embed);
    assert.equal(embed.statusCode, 200);
    assert.match(embed.body, /not graded yet/);
    assert.match(embed.headers['content-type'], /text\/html/);

    const docs = mockRes();
    await site({ method: 'GET', query: { page: 'grade-docs' }, headers: {} }, docs);
    assert.equal(docs.statusCode, 200);
    assert.match(docs.body, /Grade API/);
    assert.match(docs.body, /Not financial advice/);
  });
});
