'use strict';

const assert = require('assert');
const { describe, test, beforeEach, afterEach } = require('node:test');
const { resetApeMemory, cacheReport } = require('../lib/ape');
const { resetFreshBudget } = require('../lib/fresh-budget');
const { resetFlipsMemory } = require('../lib/flips');
const { resetTodayMemory } = require('../lib/today');
const { renderToolsPage } = require('../lib/tools');
const { resetChainDetectMemory } = require('../lib/chain-detect');
const {
  resetTelegramState,
  setTelegramTransport,
  secretKind,
  handleTelegram,
  handleTelegramSetup,
  receiptHtml,
  gradeCaption,
  findRefs,
  previousLine,
} = require('../lib/telegram');

const PEPE = '0x6982508145454ce325ddbe47a25d4ec3d2311933';
const CHECK_IDS = ['honeypot', 'mintable', 'owner', 'tax', 'liquidity', 'lp', 'holders', 'age', 'dump'];

function checks(failId) {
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
    status: id === failId ? 'fail' : 'pass',
    detail: 'Ok.',
  }));
}

function report(address, score, failId) {
  return {
    ok: true,
    chain: 'eth',
    chainName: 'Ethereum',
    address,
    symbol: 'PEPE',
    name: 'Pepe',
    score,
    letter: 'A+',
    checks: checks(failId),
    liquidityUsd: 250000,
    thinPool: false,
    priceFromCg: false,
    rejectedPools: 0,
    updatedAt: new Date().toISOString(),
    sources: ['GoPlus', 'DexScreener'],
    priceUsd: 0.000007,
  };
}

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

function dm(text, id) {
  return {
    message: {
      message_id: 1,
      chat: { id: id || 10, type: 'private' },
      from: { id: id || 10, is_bot: false },
      text,
    },
  };
}

function group(text, userId) {
  return {
    message: {
      message_id: 2,
      chat: { id: -100, type: 'supergroup' },
      from: { id: userId || 20, is_bot: false },
      text,
    },
  };
}

describe('telegram grade bot', { concurrency: 1 }, () => {
  const prev = {};
  let calls;
  let fetches;

  beforeEach(() => {
    ['APE_STORE', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_WEBHOOK_SECRET', 'TELEGRAM_BOT_USERNAME', 'TELEGRAM_DELETE_MS', 'KV_REST_API_URL', 'KV_REST_API_TOKEN', 'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'].forEach((key) => {
      prev[key] = process.env[key];
    });
    process.env.APE_STORE = 'memory';
    process.env.TELEGRAM_BOT_TOKEN = 'test-token';
    process.env.TELEGRAM_WEBHOOK_SECRET = 'hook-secret';
    process.env.TELEGRAM_BOT_USERNAME = 'ciphergradebot';
    process.env.TELEGRAM_DELETE_MS = '0';
    delete process.env.KV_REST_API_URL;
    delete process.env.KV_REST_API_TOKEN;
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
    resetApeMemory();
    resetFreshBudget();
    resetFlipsMemory();
    resetTodayMemory();
    resetTelegramState();
    resetChainDetectMemory();
    calls = [];
    fetches = [];
    setTelegramTransport(async (method, payload) => {
      calls.push({ method, payload });
      if (method === 'getChatMember') {
        const status = payload.user_id === 77 ? 'administrator' : 'member';
        return { ok: true, result: { status } };
      }
      if (method === 'setWebhook') {
        assert.equal(JSON.stringify(payload).includes('test-token'), false);
        return { ok: true, description: 'ok' };
      }
      return { ok: true, result: { message_id: calls.length } };
    });
    global.fetch = async (url) => {
      fetches.push(String(url));
      throw new Error('unexpected fetch ' + url);
    };
  });

  afterEach(() => {
    delete global.fetch;
    resetTelegramState();
    resetApeMemory();
    resetFreshBudget();
    resetFlipsMemory();
    resetTodayMemory();
    resetChainDetectMemory();
    Object.keys(prev).forEach((key) => {
      if (prev[key] == null) delete process.env[key];
      else process.env[key] = prev[key];
    });
  });

  async function post(update, secret) {
    const res = mockRes();
    await handleTelegram({
      method: 'POST',
      headers: { 'x-telegram-bot-api-secret-token': secret == null ? 'hook-secret' : secret },
      body: update,
    }, res);
    return res;
  }

  test('missing env is a disabled 503 and a bad secret is 401', async () => {
    delete process.env.TELEGRAM_BOT_TOKEN;
    const disabled = mockRes();
    await handleTelegram({ method: 'POST', headers: {}, body: dm('/start') }, disabled);
    assert.equal(disabled.statusCode, 503);
    assert.equal(disabled.body.error, 'telegram_disabled');
    assert.equal(calls.length, 0);

    process.env.TELEGRAM_BOT_TOKEN = 'test-token';
    const denied = await post(dm('/start'), 'nope');
    assert.equal(denied.statusCode, 401);
    assert.equal(denied.body.error, 'unauthorized');
    assert.equal(calls.length, 0);

    const scan = require('../api/scan');
    const viaScan = mockRes();
    await scan({
      method: 'POST',
      query: { mode: 'telegram' },
      headers: {},
      body: dm('/start'),
    }, viaScan);
    assert.equal(viaScan.statusCode, 401);
  });

  test('setup requires the webhook secret and does not echo the token', async () => {
    const open = mockRes();
    await handleTelegramSetup({ method: 'POST', headers: {}, body: {} }, open);
    assert.equal(open.statusCode, 401);
    const ok = mockRes();
    await handleTelegramSetup({
      method: 'POST',
      headers: { 'x-telegram-setup-secret': 'hook-secret' },
      body: {},
    }, ok);
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.body.ok, true);
    assert.equal(JSON.stringify(ok.body).includes('test-token'), false);
    assert.equal(JSON.stringify(ok.body).includes('hook-secret'), false);
    assert.equal(calls[0].method, 'setWebhook');
    assert.equal(calls[0].payload.url, 'https://www.ciphersignal.xyz/api/telegram');
    assert.deepEqual(calls[0].payload.allowed_updates, ['message', 'callback_query', 'my_chat_member']);
  });

  test('/start includes the pitch and the NFA line', async () => {
    const res = await post(dm('/start'));
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.ok, true);
    assert.equal(calls.length, 1);
    assert.match(calls[0].payload.text, /Not financial advice/);
    assert.match(calls[0].payload.text, /A letter is a snapshot/);
    assert.equal(calls[0].payload.reply_markup.inline_keyboard[0][0].text, 'Open Ape Check');
    assert.equal(calls[0].payload.reply_markup.inline_keyboard[0][0].url, 'https://www.ciphersignal.xyz/check');
  });

  test('a group stays quiet on a bare address and answers /grade from cache', async () => {
    await cacheReport(report(PEPE, 100));
    const quiet = await post(group(PEPE));
    assert.equal(quiet.statusCode, 200);
    assert.equal(calls.length, 0);
    assert.equal(fetches.length, 0);

    const other = await post(group('/grade@someotherbot ' + PEPE));
    assert.equal(other.statusCode, 200);
    assert.equal(calls.length, 0);

    const graded = await post(group('/grade https://www.ciphersignal.xyz/check/eth/' + PEPE));
    assert.equal(graded.statusCode, 200);
    assert.equal(fetches.length, 0);
    const sent = calls.find((row) => row.method === 'sendPhoto');
    assert.ok(sent);
    assert.match(sent.payload.caption, /A\+/);
    assert.match(sent.payload.caption, /\$PEPE/);
    assert.match(sent.payload.caption, /Ethereum/);
    assert.match(sent.payload.caption, /Not financial advice/);
    assert.match(sent.payload.caption, /A letter is a snapshot/);
    assert.ok(sent.payload.caption.length <= 1024);
    assert.match(sent.payload.photo, /\/og\/check\/eth\//);
    assert.equal(sent.payload.reply_markup.inline_keyboard[0][0].text, 'Open receipt');
    assert.equal(sent.payload.reply_markup.inline_keyboard[0][0].url, 'https://www.ciphersignal.xyz/check/eth/' + PEPE);
    assert.equal(sent.payload.reply_markup.inline_keyboard[0][1].text, 'Share');
    assert.equal(sent.payload.reply_markup.inline_keyboard[1][0].text, 'Grade another');
  });

  test('a private 0x asks for the chain, and the button returns the cached receipt', async () => {
    const asked = await post(dm(PEPE));
    assert.equal(asked.statusCode, 200);
    assert.match(calls[0].payload.text, /Which chain/);
    assert.equal(calls.some((row) => row.method === 'sendPhoto'), false);
    const buttons = calls[0].payload.reply_markup.inline_keyboard.flat().map((item) => item.text);
    assert.deepEqual(buttons, ['Ethereum', 'BSC', 'Base', 'Arbitrum']);

    calls.length = 0;
    fetches.length = 0;
    await cacheReport(report(PEPE, 100));
    const picked = await post({
      callback_query: {
        id: 'cb1',
        from: { id: 10, is_bot: false },
        data: 'eth:' + PEPE,
        message: { chat: { id: 10, type: 'private' } },
      },
    });
    assert.equal(picked.statusCode, 200);
    assert.equal(fetches.length, 0);
    assert.equal(calls[0].method, 'answerCallbackQuery');
    assert.equal(fetches.length, 0);
    const receipt = calls.find((row) => row.method === 'sendPhoto');
    assert.match(receipt.payload.caption, /A\+/);
    assert.match(receipt.payload.caption, /Not financial advice/);
  });

  test('a seed phrase is not echoed, and the warning is deleted', async () => {
    const seed = 'apple beach cabin dance eagle fruit grain honey ivory juice knife lemon';
    assert.equal(secretKind(seed), 'seed');
    const key = 'ab'.repeat(32);
    assert.equal(secretKind(key), 'key');
    const res = await post(dm(seed));
    assert.equal(res.statusCode, 200);
    const blob = JSON.stringify(calls);
    assert.equal(blob.includes('apple'), false);
    assert.equal(blob.includes('lemon'), false);
    assert.match(calls[0].payload.text, /Never paste a seed phrase/);
    assert.equal(calls[1].method, 'deleteMessage');

    calls.length = 0;
    await post(dm(key));
    assert.equal(JSON.stringify(calls).includes(key), false);
    assert.match(calls[0].payload.text, /private key/);
  });

  test('other bots, unknown commands, and extra addresses stay small', async () => {
    await cacheReport(report(PEPE, 100));
    const bot = await post({
      message: {
        chat: { id: 10, type: 'private' },
        from: { id: 99, is_bot: true },
        text: '/grade ' + PEPE,
      },
    });
    assert.equal(bot.statusCode, 200);
    assert.equal(calls.length, 0);

    await post(dm('/nope'));
    assert.equal(calls.length, 1);
    assert.match(calls[0].payload.text, /Try \/grade/);
    assert.equal(calls[0].payload.text.split('\n').length < 4, true);

    calls.length = 0;
    const other = '0x' + 'ab'.repeat(20);
    await cacheReport(report(other, 90, 'owner'));
    await post(dm('/grade ' + PEPE + ' ' + other));
    const photo = calls.find((row) => row.method === 'sendPhoto');
    assert.match(photo.payload.caption, /first contract/i);
    assert.match(photo.payload.photo, new RegExp('/og/check/eth/' + PEPE));
    assert.equal(photo.payload.photo.includes(other), false);
  });

  test('/today reads the grade cache and does not fetch', async () => {
    await cacheReport(report(PEPE, 100));
    const res = await post(dm('/today'));
    assert.equal(res.statusCode, 200);
    assert.equal(fetches.length, 0);
    const sent = calls.find((row) => row.method === 'sendMessage');
    assert.match(sent.payload.text, /A\+/);
    assert.match(sent.payload.text, /Grade of the Day/);
    assert.match(sent.payload.text, /Not financial advice/);
    assert.equal(sent.payload.text.toLowerCase().includes('buy'), false);
  });

  test('a letter change on /flips is one line, and only admins toggle autograde', async () => {
    await cacheReport(report(PEPE, 100));
    await cacheReport(report(PEPE, 80, 'owner'));
    const line = previousLine({ letter: 'B-', chain: 'eth', address: PEPE, checks: checks('owner'), score: 80 }, {
      first: { letter: 'A+', at: Date.parse('2026-11-01T15:00:00Z') },
      latest: { letter: 'B-', at: Date.now() },
    });
    assert.match(line, /Previously A\+/);
    const html = receiptHtml(report(PEPE, 80, 'owner'), { previous: line });
    assert.match(html, /Not financial advice/);
    assert.match(html, /Previously A\+/);
    assert.match(html, /fail owner/);

    const member = await post(group('/autograde on', 12));
    assert.equal(member.statusCode, 200);
    assert.match(calls.find((row) => row.method === 'sendMessage').payload.text, /admin/);

    calls.length = 0;
    await post(group('/autograde on', 77));
    assert.match(calls.find((row) => row.method === 'sendMessage').payload.text, /Autograde is on/);
    calls.length = 0;
    const graded = await post(group('https://www.ciphersignal.xyz/check/eth/' + PEPE, 31));
    assert.equal(fetches.length, 0);
    const receipt = calls.find((row) => row.method === 'sendPhoto');
    assert.match(receipt.payload.caption, /B-/);
    assert.match(receipt.payload.caption, /Previously A\+/);
    assert.match(receipt.payload.caption, /Not financial advice/);
    assert.ok(receipt.payload.caption.length <= 1024);
    assert.equal(graded.statusCode, 200);
  });

  test('a cache miss says Grading and then edits in the receipt', async () => {
    const body = {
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
    global.fetch = async (url) => {
      const href = String(url);
      fetches.push(href);
      const json = (status, payload) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(payload) });
      if (href.includes('gopluslabs.io')) return json(200, { code: 1, result: { [PEPE]: body } });
      if (href.includes('dexscreener.com')) {
        return json(200, { pairs: [{ chainId: 'ethereum', baseToken: { symbol: 'PEPE', name: 'Pepe' }, priceUsd: '0.000007', priceChange: { h24: 1 }, liquidity: { usd: 15000000 }, pairCreatedAt: 1681492871000 }] });
      }
      if (href.includes('geckoterminal.com')) return json(200, { data: [] });
      if (href.includes('api.telegram.org')) throw new Error('token url should not be fetched');
      return json(429, { error: 'paused' });
    };
    const res = await post(dm('/grade https://www.ciphersignal.xyz/check/eth/' + PEPE));
    assert.equal(res.statusCode, 200);
    assert.equal(calls[0].method, 'sendMessage');
    assert.equal(calls[0].payload.text, 'Grading…');
    const photo = calls.find((row) => row.method === 'sendPhoto');
    assert.ok(photo);
    assert.match(photo.payload.caption, /Not financial advice/);
    assert.match(photo.payload.caption, /A letter is a snapshot/);
    assert.match(photo.payload.photo, /\/og\/check\/eth\//);
    assert.equal(photo.payload.caption.toLowerCase().includes('looks good'), false);
    assert.ok(photo.payload.caption.length <= 1024);
    assert.ok(calls.some((row) => row.method === 'deleteMessage'));
  });

  test('the tools page names the bot without inventing a username', () => {
    delete process.env.TELEGRAM_BOT_USERNAME;
    const hidden = renderToolsPage();
    assert.match(hidden.html, /Grade in Telegram/);
    assert.match(hidden.html, /Not financial advice/);
    assert.equal(hidden.html.includes('t.me/cipher'), false);
    assert.match(hidden.html, /Bookmarklet/);

    process.env.TELEGRAM_BOT_USERNAME = 'ciphergradebot';
    const shown = renderToolsPage();
    assert.match(shown.html, /https:\/\/t\.me\/ciphergradebot/);
    assert.match(shown.html, /start=eth_YOUR_ADDRESS/);
    assert.match(shown.html, /Not financial advice/);
  });

  test('an explicit chain word is honored on either side and skips the prompt', async () => {
    const addr = '0xede6a93741f2466decfd709158e235fbfaf001a1';
    const mint = 'So11111111111111111111111111111111111111112';
    assert.equal(findRefs('eth ' + addr)[0].chain, 'eth');
    assert.equal(findRefs('eth ' + addr)[0].needsChain, false);
    assert.equal(findRefs(addr + ' ethereum')[0].chain, 'eth');
    assert.equal(findRefs('bnb ' + addr)[0].chain, 'bsc');
    assert.equal(findRefs(addr + ' arbitrum')[0].chain, 'arb');
    assert.equal(findRefs('base: ' + addr)[0].chain, 'base');
    assert.equal(findRefs(mint)[0].chain, 'sol');
    assert.equal(findRefs(mint)[0].needsChain, false);
    assert.equal(findRefs('solana ' + mint)[0].chain, 'sol');
    assert.equal(findRefs(mint + ' sol')[0].chain, 'sol');

    await cacheReport(report(addr, 100));
    await cacheReport(Object.assign(report(addr, 100), { chain: 'base', chainName: 'Base' }));
    const res = await post(dm('/grade eth ' + addr));
    assert.equal(res.statusCode, 200);
    assert.equal(fetches.length, 0);
    assert.equal(calls.some((row) => /Which chain/.test(row.payload.text || '')), false);
    const photo = calls.find((row) => row.method === 'sendPhoto');
    assert.match(photo.payload.caption, /Ethereum/);
    assert.equal(/Detected on/.test(photo.payload.caption), false);
    assert.match(photo.payload.photo, /\/og\/check\/eth\//);

    calls.length = 0;
    await post(dm('/check ' + addr + ' base'));
    const base = calls.find((row) => row.method === 'sendPhoto');
    assert.match(base.payload.photo, /\/og\/check\/base\//);
    assert.equal(fetches.length, 0);

    calls.length = 0;
    await cacheReport(Object.assign(report(mint, 100), { chain: 'sol', chainName: 'Solana', address: mint }));
    await post(dm(mint));
    const sol = calls.find((row) => row.method === 'sendPhoto');
    assert.match(sol.payload.photo, /\/og\/check\/sol\//);
    assert.equal(calls.some((row) => /Which chain/.test(row.payload.text || '')), false);
  });

  test('a bare 0x is graded on the dominant chain and asks only when it is ambiguous', async () => {
    const addr = '0xede6a93741f2466decfd709158e235fbfaf001a1';
    let pairs = [
      { chainId: 'ethereum', liquidity: { usd: 50000 } },
      { chainId: 'base', liquidity: { usd: 1000 } },
    ];
    global.fetch = async (url) => {
      const href = String(url);
      fetches.push(href);
      const json = (status, payload) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(payload) });
      if (href.includes('dexscreener.com')) return json(200, { pairs });
      if (href.includes('gopluslabs.io')) {
        return json(200, { code: 1, result: { [addr]: {
          token_name: 'Sample', token_symbol: 'SMP', is_honeypot: '0', cannot_sell_all: '0', is_mintable: '0',
          owner_address: '0x0000000000000000000000000000000000000000', buy_tax: '0', sell_tax: '0',
          holders: [{ percent: '0.1' }],
          lp_holders: [{ address: '0x000000000000000000000000000000000000dead', percent: '0.8', is_locked: '1' }],
          dex: [{ liquidity: '50000' }],
        } } });
      }
      if (href.includes('geckoterminal.com')) return json(200, { data: [] });
      return json(429, { error: 'paused' });
    };
    const graded = await post(dm('/grade ' + addr));
    assert.equal(graded.statusCode, 200);
    assert.equal(calls.some((row) => /Which chain/.test(row.payload.text || '')), false);
    const photo = calls.find((row) => row.method === 'sendPhoto');
    assert.match(photo.payload.caption, /Detected on Ethereum/);
    assert.match(photo.payload.caption, /Not financial advice/);
    assert.match(photo.payload.photo, /\/og\/check\/eth\//);
    assert.ok(photo.payload.caption.length <= 1024);
    const after = fetches.length;
    calls.length = 0;
    await post(dm(addr));
    assert.equal(fetches.length, after);
    assert.equal(calls.some((row) => /Which chain/.test(row.payload.text || '')), false);

    resetChainDetectMemory();
    resetApeMemory();
    calls.length = 0;
    fetches.length = 0;
    pairs = [
      { chainId: 'ethereum', liquidity: { usd: 100 } },
      { chainId: 'base', liquidity: { usd: 80 } },
    ];
    const ambiguous = await post(dm(addr));
    assert.equal(ambiguous.statusCode, 200);
    assert.match(calls[0].payload.text, /Which chain/);
    assert.equal(calls.some((row) => row.method === 'sendPhoto'), false);
    assert.equal(fetches.some((href) => href.includes('gopluslabs.io')), false);
  });

  test('DexScreener with no pairs uses GeckoTerminal, and a split stays on the buttons', async () => {
    const addr = '0xede6a93741f2466decfd709158e235fbfaf001a1';
    const lucia = {
      token_name: 'Lucia',
      token_symbol: 'LUCIA',
      is_honeypot: '0',
      cannot_sell_all: '0',
      is_mintable: '0',
      owner_address: '0x0000000000000000000000000000000000000000',
      buy_tax: '0',
      sell_tax: '0',
      holders: [{ percent: '0.2' }],
      lp_holders: [{ address: '0x000000000000000000000000000000000000dead', percent: '0.6', is_locked: '1' }],
    };
    let split = false;
    global.fetch = async (url) => {
      const href = String(url);
      fetches.push(href);
      const json = (status, payload) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(payload) });
      if (href.includes('dexscreener.com')) return json(200, { pairs: [] });
      if (href.includes('/pools')) return json(200, { data: [] });
      if (href.includes('/networks/eth/tokens/')) {
        return json(200, { data: { attributes: { address: addr, symbol: 'LUCIA', name: 'Lucia', total_reserve_in_usd: split ? '100' : '97' } } });
      }
      if (split && href.includes('/networks/base/tokens/')) {
        return json(200, { data: { attributes: { address: addr, symbol: 'LUCIA', name: 'Lucia', total_reserve_in_usd: '90' } } });
      }
      if (href.includes('geckoterminal.com')) return json(404, {});
      if (href.includes('gopluslabs.io')) return json(200, { code: 1, result: { [addr]: lucia } });
      return json(404, {});
    };
    const graded = await post(dm('/grade ' + addr));
    assert.equal(graded.statusCode, 200);
    assert.equal(calls.some((row) => /Which chain/.test(row.payload.text || '')), false);
    const photo = calls.find((row) => row.method === 'sendPhoto');
    assert.match(photo.payload.caption, /Detected on Ethereum/);
    assert.match(photo.payload.caption, /Not financial advice/);
    assert.notEqual(photo.payload.caption.match(/<b>([^<]+)<\/b>/)[1], 'A+');

    resetChainDetectMemory();
    resetApeMemory();
    resetFreshBudget();
    calls.length = 0;
    fetches.length = 0;
    split = true;
    const ambiguous = await post(dm(addr));
    assert.equal(ambiguous.statusCode, 200);
    assert.match(calls[0].payload.text, /Which chain/);
    assert.equal(calls.some((row) => row.method === 'sendPhoto'), false);
  });

  test('an existing receipt picks the chain when DexScreener, Gecko, and GoPlus are empty', async () => {
    const addr = '0xede6a93741f2466decfd709158e235fbfaf001a1';
    await cacheReport(Object.assign(report(addr, 80, 'owner'), { symbol: 'LUCIA', name: 'Lucia' }));
    global.fetch = async (url) => {
      const href = String(url);
      fetches.push(href);
      const json = (status, payload) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(payload) });
      if (href.includes('dexscreener.com')) return json(200, { pairs: [] });
      if (href.includes('geckoterminal.com')) return json(404, {});
      if (href.includes('gopluslabs.io')) return json(200, { code: 1, result: {} });
      return json(404, {});
    };
    const res = await post(dm('/grade ' + addr));
    assert.equal(res.statusCode, 200);
    assert.equal(calls.some((row) => /Which chain/.test(row.payload.text || '')), false);
    const photo = calls.find((row) => row.method === 'sendPhoto');
    assert.match(photo.payload.photo, new RegExp('/og/check/eth/' + addr));
    assert.match(photo.payload.caption, /Ethereum/);
    assert.match(photo.payload.caption, /Not financial advice/);
  });

  test('a failed card falls back to the text receipt, and Grade another asks for a paste', async () => {
    setTelegramTransport(async (method, payload) => {
      calls.push({ method, payload });
      if (method === 'sendPhoto') return { ok: false };
      return { ok: true, result: { message_id: 4 } };
    });
    await cacheReport(report(PEPE, 100));
    const res = await post(dm('/grade https://www.ciphersignal.xyz/check/eth/' + PEPE));
    assert.equal(res.statusCode, 200);
    const text = calls.find((row) => row.method === 'sendMessage' && row.payload.parse_mode === 'HTML');
    assert.ok(text);
    assert.match(text.payload.text, /pass sell/);
    assert.match(text.payload.text, /Not financial advice/);
    assert.equal(text.payload.reply_markup.inline_keyboard[0][0].text, 'Open receipt');

    calls.length = 0;
    const again = await post({
      callback_query: {
        id: 'again-1',
        data: 'again',
        from: { id: 10, is_bot: false },
        message: { chat: { id: 10, type: 'private' } },
      },
    });
    assert.equal(again.statusCode, 200);
    assert.match(calls.find((row) => row.method === 'sendMessage').payload.text, /Paste a contract/);
  });

  test('the short caption keeps an unknown line and stays within Telegram’s limit', () => {
    const unknown = checks(null).map((row) => row.id === 'tax' ? Object.assign({}, row, { status: 'unknown' }) : row);
    const caption = gradeCaption({
      letter: 'A+',
      score: 100,
      chain: 'eth',
      chainName: 'Ethereum',
      address: PEPE,
      symbol: 'PEPE',
      name: 'Pepe',
      checks: unknown,
      updatedAt: new Date().toISOString(),
    }, { detected: 'Ethereum', note: 'x'.repeat(2000) });
    assert.match(caption, /Unverified: 1 check unknown/);
    assert.match(caption, /Detected on Ethereum/);
    assert.match(caption, /Not financial advice. A letter is a snapshot./);
    assert.ok(caption.length <= 1024);
    assert.equal(caption.includes('<b>A+</b>'), false);
    const clean = gradeCaption(report(PEPE, 100), {});
    assert.equal(clean.includes('Unverified'), false);
    assert.match(clean, /<b>A\+<\/b>/);
  });
});
