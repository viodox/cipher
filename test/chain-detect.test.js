'use strict';

const assert = require('assert');
const { describe, test, beforeEach, afterEach } = require('node:test');
const { decideChain, detectEvmChain, resetChainDetectMemory } = require('../lib/chain-detect');
const { checkToken, resetApeMemory } = require('../lib/ape');

const ADDR = '0xede6a93741f2466decfd709158e235fbfaf001a1';

function pair(chainId, usd) {
  return { chainId, liquidity: { usd } };
}

describe('evm chain detection', { concurrency: 1 }, () => {
  const prev = {};
  beforeEach(() => {
    prev.APE_STORE = process.env.APE_STORE;
    prev.KV_REST_API_URL = process.env.KV_REST_API_URL;
    prev.KV_REST_API_TOKEN = process.env.KV_REST_API_TOKEN;
    process.env.APE_STORE = 'memory';
    delete process.env.KV_REST_API_URL;
    delete process.env.KV_REST_API_TOKEN;
    resetChainDetectMemory();
  });
  afterEach(() => {
    resetChainDetectMemory();
    delete global.fetch;
    if (prev.APE_STORE == null) delete process.env.APE_STORE;
    else process.env.APE_STORE = prev.APE_STORE;
    if (prev.KV_REST_API_URL == null) delete process.env.KV_REST_API_URL;
    else process.env.KV_REST_API_URL = prev.KV_REST_API_URL;
    if (prev.KV_REST_API_TOKEN == null) delete process.env.KV_REST_API_TOKEN;
    else process.env.KV_REST_API_TOKEN = prev.KV_REST_API_TOKEN;
  });

  test('one chain, or five times the next, wins; a close pair stays blank', () => {
    assert.equal(decideChain([]), '');
    assert.equal(decideChain([pair('polygon', 999999)]), '');
    assert.equal(decideChain([pair('base', 0)]), 'base');
    assert.equal(decideChain([pair('ethereum', 100), pair('base', 20)]), 'eth');
    assert.equal(decideChain([pair('arbitrum', 100), pair('bsc', 21)]), '');
    assert.equal(decideChain([pair('ethereum', 0), pair('base', 0)]), '');
    assert.equal(decideChain([pair('ethereum', 5), pair('base', 0), pair('solana', 999999)]), 'eth');
    const summed = decideChain([
      pair('ethereum', 30),
      pair('ethereum', 70),
      pair('base', 20),
    ]);
    assert.equal(summed, 'eth');
  });

  test('timeouts are not cached, a DexScreener hit is', async () => {
    let dexCalls = 0;
    global.fetch = async (url) => {
      const href = String(url);
      if (href.includes('dexscreener.com')) {
        dexCalls += 1;
        if (dexCalls === 1) return { ok: false, status: 0, text: async () => '' };
        return { ok: true, status: 200, text: async () => JSON.stringify({ pairs: [pair('base', 12)] }) };
      }
      return { ok: false, status: 0, text: async () => '' };
    };
    assert.equal(await detectEvmChain(ADDR), '');
    assert.equal(await detectEvmChain(ADDR.toUpperCase()), 'base');
    assert.equal(dexCalls, 2);
    assert.equal(await detectEvmChain(ADDR), 'base');
    assert.equal(dexCalls, 2);
    assert.equal(await detectEvmChain('not-an-address'), '');
    assert.equal(dexCalls, 2);
  });

  function json(status, body) {
    return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
  }

  test('an empty DexScreener list uses the one GeckoTerminal network that has the token', async () => {
    const urls = [];
    global.fetch = async (url) => {
      const href = String(url);
      urls.push(href);
      if (href.includes('dexscreener.com')) return json(200, { pairs: [] });
      if (href.includes('/networks/eth/tokens/')) {
        return json(200, { data: { attributes: { address: ADDR, symbol: 'LUCIA', name: 'Lucia', total_reserve_in_usd: '97' } } });
      }
      if (href.includes('geckoterminal.com')) return json(404, { errors: [] });
      throw new Error('goplus should wait until gecko misses ' + href);
    };
    assert.equal(await detectEvmChain(ADDR), 'eth');
    assert.equal(urls.some((href) => href.includes('gopluslabs.io')), false);
    const before = urls.length;
    assert.equal(await detectEvmChain(ADDR), 'eth');
    assert.equal(urls.length, before);
  });

  test('GoPlus is used only when DexScreener and GeckoTerminal are empty, and only a single chain wins', async () => {
    const urls = [];
    global.fetch = async (url) => {
      const href = String(url);
      urls.push(href);
      if (href.includes('dexscreener.com')) return json(200, { pairs: null });
      if (href.includes('geckoterminal.com')) return json(404, {});
      if (href.includes('/token_security/1?')) {
        return json(200, { code: 1, result: { [ADDR]: { token_name: 'Lucia', token_symbol: 'LUCIA' } } });
      }
      if (href.includes('gopluslabs.io')) return json(200, { code: 1, result: {} });
      return json(500, {});
    };
    assert.equal(await detectEvmChain(ADDR), 'eth');
    assert.ok(urls.filter((href) => href.includes('geckoterminal.com')).length >= 4);
    assert.ok(urls.some((href) => href.includes('/token_security/1?')));
    assert.ok(urls.some((href) => href.includes('/token_security/8453?')));
  });

  test('two close GeckoTerminal hits and two GoPlus hits stay unresolved', async () => {
    global.fetch = async (url) => {
      const href = String(url);
      if (href.includes('dexscreener.com')) return json(200, { pairs: [] });
      if (href.includes('/networks/eth/tokens/')) {
        return json(200, { data: { attributes: { symbol: 'LUCIA', total_reserve_in_usd: '100' } } });
      }
      if (href.includes('/networks/base/tokens/')) {
        return json(200, { data: { attributes: { symbol: 'LUCIA', total_reserve_in_usd: '80' } } });
      }
      if (href.includes('geckoterminal.com')) return json(404, {});
      throw new Error('goplus should not run when gecko already disagrees');
    };
    assert.equal(await detectEvmChain(ADDR), '');

    resetChainDetectMemory();
    global.fetch = async (url) => {
      const href = String(url);
      if (href.includes('dexscreener.com')) return json(200, { pairs: [] });
      if (href.includes('geckoterminal.com')) return json(404, {});
      if (href.includes('/token_security/1?') || href.includes('/token_security/56?')) {
        return json(200, { code: 1, result: { [ADDR]: { token_symbol: 'LUCIA' } } });
      }
      return json(200, { code: 1, result: {} });
    };
    assert.equal(await detectEvmChain(ADDR), '');
  });

  test('a token with no DexScreener pair still gets a letter, and unknowns block A+', async () => {
    resetApeMemory();
    global.fetch = async (url) => {
      const href = String(url);
      if (href.includes('coingecko.com')) return json(404, { error: 'missing' });
      if (href.includes('gopluslabs.io')) return json(200, { code: 1, result: {} });
      if (href.includes('dexscreener.com')) return json(200, { pairs: null });
      if (href.includes('geckoterminal.com')) return json(200, { data: [] });
      return json(404, {});
    };
    const report = await checkToken('eth', ADDR);
    assert.equal(report.ok, true);
    assert.ok(report.letter);
    assert.notEqual(report.letter, 'A+');
    assert.ok(report.checks.some((row) => row.status === 'unknown'));
  });
});
