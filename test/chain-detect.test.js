'use strict';

const assert = require('assert');
const { describe, test, beforeEach, afterEach } = require('node:test');
const { decideChain, detectEvmChain, resetChainDetectMemory } = require('../lib/chain-detect');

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

  test('a successful lookup is cached and a failed lookup is not', async () => {
    let calls = 0;
    global.fetch = async () => {
      calls += 1;
      if (calls === 1) return { ok: false, status: 500, text: async () => '' };
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ pairs: [pair('base', 12)] }),
      };
    };
    assert.equal(await detectEvmChain(ADDR), '');
    assert.equal(await detectEvmChain(ADDR.toUpperCase()), 'base');
    assert.equal(calls, 2);
    assert.equal(await detectEvmChain(ADDR), 'base');
    assert.equal(calls, 2);
    assert.equal(await detectEvmChain('not-an-address'), '');
    assert.equal(calls, 2);
  });
});
