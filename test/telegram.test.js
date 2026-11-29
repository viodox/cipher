'use strict';

const assert = require('assert');
const { describe, test, beforeEach, afterEach } = require('node:test');
const { resetApeMemory, cacheReport } = require('../lib/ape');
const { resetFreshBudget } = require('../lib/fresh-budget');
const { resetFlipsMemory } = require('../lib/flips');
const { resetTodayMemory } = require('../lib/today');
const { renderToolsPage } = require('../lib/tools');
const {
  resetTelegramState,
  setTelegramTransport,
  secretKind,
  handleTelegram,
  handleTelegramSetup,
  receiptHtml,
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
    const sent = calls.find((row) => row.method === 'sendMessage');
    assert.ok(sent);
    assert.match(sent.payload.text, /A\+/);
    assert.match(sent.payload.text, /Not financial advice/);
    assert.match(sent.payload.text, /A letter is a snapshot/);
    assert.equal(sent.payload.reply_markup.inline_keyboard[0][0].url, 'https://www.ciphersignal.xyz/check/eth/' + PEPE);
  });

  test('a private 0x asks for the chain, and the button returns the cached receipt', async () => {
    await cacheReport(report(PEPE, 100));
    const asked = await post(dm(PEPE));
    assert.equal(asked.statusCode, 200);
    assert.equal(fetches.length, 0);
    assert.match(calls[0].payload.text, /Which chain/);
    const buttons = calls[0].payload.reply_markup.inline_keyboard.flat().map((item) => item.text);
    assert.deepEqual(buttons, ['Ethereum', 'BSC', 'Base', 'Arbitrum']);

    calls.length = 0;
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
    const receipt = calls.find((row) => row.method === 'sendMessage');
    assert.match(receipt.payload.text, /A\+/);
    assert.match(receipt.payload.text, /Not financial advice/);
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
    const prompt = calls.find((row) => row.method === 'sendMessage');
    assert.match(prompt.payload.text, /first contract/i);
    const buttons = JSON.stringify(prompt.payload.reply_markup);
    assert.match(buttons, new RegExp(PEPE));
    assert.equal(buttons.includes(other), false);
    assert.equal(fetches.length, 0);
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
    const receipt = calls.find((row) => row.method === 'sendMessage');
    assert.match(receipt.payload.text, /B-/);
    assert.match(receipt.payload.text, /Previously A\+/);
    assert.match(receipt.payload.text, /Not financial advice/);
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
    const edited = calls.find((row) => row.method === 'editMessageText');
    assert.ok(edited);
    assert.match(edited.payload.text, /Not financial advice/);
    assert.match(edited.payload.text, /A letter is a snapshot/);
    assert.match(edited.payload.text, /pass sell/);
    assert.equal(edited.payload.text.toLowerCase().includes('looks good'), false);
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
});
