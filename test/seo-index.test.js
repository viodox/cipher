'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { describe, test, beforeEach, afterEach } = require('node:test');
const { gradeFacts } = require('../lib/grade');
const { renderGrade, renderApeRoute } = require('../lib/ape-page');
const { renderScanPage } = require('../lib/pages');
const { renderCoinHtml } = require('../lib/coin');
const { renderHomeHtml } = require('../lib/boot');
const { checkToken, resetApeMemory } = require('../lib/ape');
const { classify } = require('../lib/traffic');
const {
  SCORED_CHECK_IDS,
  LIQUIDITY_FLOOR_USD,
  receiptIndexable,
  gradeRobots,
  webApplicationJsonLd,
} = require('../lib/indexable');
const {
  KEY_FILENAME,
  indexNowPayload,
  pingIndexNow,
  shouldNotifyIndexNow,
} = require('../lib/indexnow');
const {
  RECEIPT_SITEMAP_CAP,
  resetReceiptIndex,
  syncReceiptIndex,
  listIndexableReceipts,
  receiptSitemapXml,
  buildReceiptSitemap,
} = require('../lib/receipt-index');

const ROOT = path.join(__dirname, '..');
const PEPE = '0x6982508145454ce325ddbe47a25d4ec3d2311933';
const CLEAN = {
  honeypot: false,
  mintable: false,
  ownerRenounced: true,
  buyTax: 0,
  sellTax: 0,
  liquidityUsd: 5e6,
  lpLockedOrBurned: true,
  top10Pct: 20,
  ageHours: 400,
  change24h: -2,
};

function addr(n) {
  return '0x' + Number(n).toString(16).padStart(40, '0');
}

function scoredReport(overrides) {
  const facts = Object.assign({}, CLEAN, overrides && overrides.facts);
  const address = (overrides && overrides.address) || PEPE;
  const grade = gradeFacts(facts, 'eth|' + address);
  return Object.assign({
    chain: 'eth',
    chainName: 'Ethereum',
    address,
    symbol: 'PEPE',
    name: 'Pepe',
    liquidityUsd: facts.liquidityUsd,
    score: grade.score,
    letter: grade.letter,
    unknown: grade.unknown,
    unverified: grade.unverified,
    autoF: grade.autoF,
    checks: grade.checks,
    verdicts: grade.verdicts,
    exchanges: [],
    priceUsd: 0.00001,
    logo: '',
  }, overrides && overrides.report);
}

function jsonResponse(status, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, text: async () => text, json: async () => JSON.parse(text) };
}

function goplus(mintable, address) {
  const id = address || PEPE;
  return {
    code: 1,
    result: {
      [id]: {
        token_name: 'Pepe',
        token_symbol: 'PEPE',
        is_honeypot: '0',
        cannot_sell_all: '0',
        is_mintable: mintable,
        owner_address: '0x0000000000000000000000000000000000000000',
        buy_tax: '0',
        sell_tax: '0',
        holders: [{ percent: '0.12' }],
        lp_holders: [{ address: '0x000000000000000000000000000000000000dead', percent: '0.6', is_locked: '1' }],
        dex: [{ liquidity: '15000000' }],
      },
    },
  };
}

function dex(address) {
  const id = address || PEPE;
  return {
    pairs: [{
      chainId: 'ethereum',
      baseToken: { address: id, symbol: 'PEPE', name: 'Pepe' },
      priceUsd: '0.000007',
      priceChange: { h24: -1.2 },
      liquidity: { usd: 15000000 },
      pairCreatedAt: 1681492871000,
    }],
  };
}

function mockRes() {
  return {
    statusCode: 0,
    headers: {},
    body: null,
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    status(code) { this.statusCode = code; return this; },
    send(payload) { this.body = payload; return this; },
    json(payload) { this.body = payload; return this; },
    end() { return this; },
  };
}

describe('search indexing', { concurrency: 1 }, () => {
  beforeEach(() => {
    resetApeMemory();
    resetReceiptIndex();
    process.env.APE_STORE = 'memory';
  });

  afterEach(() => {
    resetApeMemory();
    resetReceiptIndex();
    delete process.env.APE_STORE;
    delete process.env.APE_CACHE;
    delete process.env.INDEXNOW_KEY;
    delete process.env.KV_REST_API_URL;
    delete process.env.KV_REST_API_TOKEN;
    delete global.fetch;
  });

  test('a receipt is indexable only when every check ran, the name is real, and liquidity clears the floor', () => {
    const full = scoredReport();
    assert.deepEqual(full.checks.map((row) => row.id), SCORED_CHECK_IDS);
    assert.equal(full.unverified, '');
    assert.equal(receiptIndexable(full), true);
    assert.equal(gradeRobots(full), 'index, follow');
    assert.equal(LIQUIDITY_FLOOR_USD, 10000);

    const exact = scoredReport({ facts: { liquidityUsd: 10000 } });
    assert.equal(receiptIndexable(exact), true);
    const thin = scoredReport({ facts: { liquidityUsd: 9999 } });
    assert.equal(thin.checks.find((row) => row.id === 'liquidity').status, 'fail');
    assert.equal(receiptIndexable(thin), false);
    assert.equal(gradeRobots(thin), 'noindex, nofollow');

    const unknown = scoredReport({ facts: { ownerRenounced: null } });
    assert.match(unknown.unverified, /Unverified: 1 check unknown/);
    assert.equal(receiptIndexable(unknown), false);

    const unnamed = scoredReport({ report: { name: 'Unknown token' } });
    assert.equal(receiptIndexable(unnamed), false);
    const clipped = scoredReport({ report: { symbol: 'abcd…wxyz' } });
    assert.equal(receiptIndexable(clipped), false);
    const addressName = scoredReport({ report: { name: PEPE, symbol: 'PEPE' } });
    assert.equal(receiptIndexable(addressName), false);

    const honeypot = scoredReport({ facts: { honeypot: true } });
    assert.equal(honeypot.letter, 'F');
    assert.equal(receiptIndexable(honeypot), true);

    const empty = renderGrade({
      chain: 'eth',
      chainName: 'Ethereum',
      address: PEPE,
      symbol: 'PEPE',
      name: 'Pepe',
      letter: 'B',
      score: 80,
      liquidityUsd: 1e7,
      verdicts: ['Clean enough.'],
      checks: [],
      exchanges: [],
    }).html;
    assert.match(empty, /noindex, nofollow/);
    assert.equal(empty.includes('WebApplication'), false);
  });

  test('qualifying grade pages are indexable and thin ones stay noindex, without app markup', () => {
    const yes = renderGrade(scoredReport()).html;
    assert.match(yes, /<meta name="robots" content="index, follow">/);
    assert.match(yes, new RegExp('rel="canonical" href="https://www\\.ciphersignal\\.xyz/check/eth/' + PEPE + '"'));
    assert.equal(yes.includes('WebApplication'), false);
    assert.equal(yes.includes('noindex'), false);

    const no = renderGrade(scoredReport({ facts: { liquidityUsd: 500 } })).html;
    assert.match(no, /<meta name="robots" content="noindex, nofollow">/);
    assert.equal(no.includes('WebApplication'), false);
  });

  test('WebApplication JSON-LD is on the home page and the check form only', async () => {
    const home = renderHomeHtml(null);
    assert.equal(home.split('WebApplication').length - 1, 1);
    assert.match(home, /"@type":"WebApplication"/);
    assert.match(home, /"price":"0"/);
    assert.equal(home.includes('aggregateRating'), false);
    assert.equal(webApplicationJsonLd().includes('WebApplication'), true);

    const form = await renderApeRoute('check', {});
    assert.equal(form.status, 200);
    assert.equal(form.html.split('WebApplication').length - 1, 1);
    assert.match(form.html, /rel="canonical" href="https:\/\/www\.ciphersignal\.xyz\/check"/);

    const hall = await renderApeRoute('hall', {});
    const shame = await renderApeRoute('shame', {});
    assert.equal(hall.html.includes('WebApplication'), false);
    assert.equal(shame.html.includes('WebApplication'), false);

    const scan = renderScanPage({
      stamp: 'CLEAN',
      symbol: 'PEPE',
      name: 'Pepe',
      chain: 'eth',
      chainName: 'Ethereum',
      address: PEPE,
      buyTax: 0,
      sellTax: 0,
      liquidityUsd: 1000,
      riskScore: 10,
      reasons: [],
      sources: ['GoPlus'],
      checks: {},
      updatedAt: '2026-11-18T00:00:00.000Z',
    });
    assert.match(scan, /noindex, nofollow/);
    assert.equal(scan.includes('WebApplication'), false);

    const coin = renderCoinHtml({
      ok: true,
      coin: {
        id: 'vine',
        symbol: 'VINE',
        name: 'Vine',
        image: '',
        description: 'A coin.',
        price: 0.04,
        change24h: 1,
        marketCap: 1000,
        volume: 100,
        rank: 4,
        scans: [],
      },
    }).html;
    assert.equal(coin.includes('WebApplication'), false);
  });

  test('learn articles publish a canonical URL', () => {
    const pages = [
      ['how-to-use-cipher.html', 'https://www.ciphersignal.xyz/how-to-use-cipher.html'],
      ['how-to-spot-rug-pulls.html', 'https://www.ciphersignal.xyz/how-to-spot-rug-pulls.html'],
      ['what-are-meme-coins.html', 'https://www.ciphersignal.xyz/what-are-meme-coins.html'],
      ['learn/index.html', 'https://www.ciphersignal.xyz/learn/'],
    ];
    pages.forEach(([file, href]) => {
      const html = fs.readFileSync(path.join(ROOT, file), 'utf8');
      assert.match(html, new RegExp('<link rel="canonical" href="' + href.replace(/[.]/g, '\\.') + '">'));
    });
  });

  test('the receipt sitemap keeps the newest qualifying URLs and drops the rest', async () => {
    const total = RECEIPT_SITEMAP_CAP + 5;
    for (let i = 1; i <= total; i += 1) {
      const sync = await syncReceiptIndex(scoredReport({ address: addr(i), report: { symbol: 'T' + i, name: 'Token ' + i } }));
      assert.equal(sync.indexable, true, addr(i));
      assert.equal(sync.added, true);
    }
    let rows = await listIndexableReceipts();
    assert.equal(rows.length, RECEIPT_SITEMAP_CAP);
    assert.equal(rows[0].path, '/check/eth/' + addr(total));
    assert.equal(rows.some((row) => row.path === '/check/eth/' + addr(1)), false);
    assert.equal(rows.some((row) => row.path === '/check/eth/' + addr(5)), false);
    assert.equal(rows.some((row) => row.path === '/check/eth/' + addr(6)), true);

    const again = await syncReceiptIndex(scoredReport({ address: addr(total) }));
    assert.equal(again.added, false);
    const thin = await syncReceiptIndex(scoredReport({ address: addr(total), facts: { liquidityUsd: 100 } }));
    assert.equal(thin.indexable, false);
    assert.equal(thin.removed, true);

    rows = await listIndexableReceipts();
    assert.equal(rows.length, RECEIPT_SITEMAP_CAP - 1);
    const paths = rows.map((row) => row.path);
    assert.equal(paths.includes('/check/eth/' + addr(1)), false);
    assert.equal(paths.includes('/check/eth/' + addr(total)), false);
    assert.equal(paths[0], '/check/eth/' + addr(total - 1));

    const xml = receiptSitemapXml(rows.concat([
      { path: '/scan/eth/' + PEPE, at: Date.now() },
      { path: '/og/check/eth/' + PEPE + '.png', at: Date.now() },
      { path: '/check/eth/not-an-address', at: Date.now() },
    ]));
    assert.equal(xml.includes('/scan/'), false);
    assert.equal(xml.includes('/og/'), false);
    assert.equal(xml.includes('not-an-address'), false);
    assert.equal(xml.split('<loc>').length - 1, RECEIPT_SITEMAP_CAP - 1);
    assert.match(xml, /<lastmod>\d{4}-\d{2}-\d{2}<\/lastmod>/);

    const built = await buildReceiptSitemap();
    assert.equal(built.includes('/check/eth/' + addr(1)), false);
    assert.equal(built.includes('/check/eth/' + addr(total)), false);
    assert.match(built, new RegExp('/check/eth/' + addr(total - 1)));

    const site = require('../api/site');
    const res = mockRes();
    await site({ query: { page: 'sitemap-receipts' }, headers: {} }, res);
    assert.equal(res.statusCode, 200);
    assert.match(res.headers['content-type'], /xml/);
    assert.equal(res.body.includes('/scan/'), false);
    assert.match(res.body, new RegExp('/check/eth/' + addr(total - 1)));
  });

  test('an empty receipt index is an empty urlset', async () => {
    const xml = await buildReceiptSitemap();
    assert.match(xml, /<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">/);
    assert.equal(xml.includes('<loc>'), false);
    const staticMap = fs.readFileSync(path.join(ROOT, 'sitemap.xml'), 'utf8');
    assert.equal(staticMap.includes('sitemapindex'), false);
    assert.equal(staticMap.includes('/check/eth/'), false);
    assert.equal(staticMap.includes('/scan/'), false);
  });

  test('indexnow pings a new qualifying receipt and a later grade flip, and does not block', async () => {
    const keyFile = fs.readFileSync(path.join(ROOT, KEY_FILENAME));
    assert.equal(keyFile.toString('utf8'), 'aaa8d8739b14d72aa65b5d2574093346');
    const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
    assert.match(readme, /INDEXNOW_KEY/);
    assert.match(readme, /indexnow-key\.txt/);

    assert.equal(shouldNotifyIndexNow({ indexable: true, added: true, url: '/check/eth/' + PEPE }, { action: 'insert' }), true);
    assert.equal(shouldNotifyIndexNow({ indexable: true, added: false, url: '/check/eth/' + PEPE }, { action: 'change' }), true);
    assert.equal(shouldNotifyIndexNow({ indexable: true, added: false, url: '/check/eth/' + PEPE }, { action: 'skip' }), false);
    assert.equal(shouldNotifyIndexNow({ indexable: false, added: false, url: '/check/eth/' + PEPE }, { action: 'change' }), false);
    assert.equal(shouldNotifyIndexNow({ indexable: true, added: true, uncertain: true, url: '/check/eth/' + PEPE }, { action: 'insert' }), false);

    const payload = indexNowPayload(['/check/eth/' + PEPE, '/scan/eth/' + PEPE], 'aaa8d8739b14d72aa65b5d2574093346');
    assert.deepEqual(payload.urlList, ['https://www.ciphersignal.xyz/check/eth/' + PEPE]);
    assert.equal(payload.host, 'www.ciphersignal.xyz');
    assert.equal(payload.keyLocation, 'https://www.ciphersignal.xyz/indexnow-key.txt');
    assert.equal(indexNowPayload(['/scan/eth/' + PEPE], 'aaa8d8739b14d72aa65b5d2574093346'), null);

    const skipped = await pingIndexNow('/check/eth/' + PEPE);
    assert.equal(skipped.skipped, true);

    process.env.INDEXNOW_KEY = 'aaa8d8739b14d72aa65b5d2574093346';
    const pings = [];
    let mintable = '0';
    global.fetch = async (url, opts) => {
      const href = String(url);
      if (href.includes('api.indexnow.org')) {
        pings.push(JSON.parse(opts.body));
        return jsonResponse(200, {});
      }
      if (href.includes('gopluslabs.io')) return jsonResponse(200, goplus(mintable));
      if (href.includes('dexscreener.com')) return jsonResponse(200, dex());
      return jsonResponse(200, {});
    };

    const first = await checkToken('eth', PEPE);
    assert.equal(first.ok, true);
    assert.equal(first.symbol, 'PEPE');
    assert.equal(receiptIndexable(first), true);
    assert.equal(pings.length, 1);
    assert.deepEqual(pings[0].urlList, ['https://www.ciphersignal.xyz/check/eth/' + PEPE]);

    const cached = await checkToken('eth', PEPE);
    assert.equal(cached.cached, true);
    assert.equal(pings.length, 1);

    process.env.APE_CACHE = '0';
    mintable = '1';
    const flipped = await checkToken('eth', PEPE);
    assert.equal(flipped.cached, false);
    assert.notEqual(flipped.letter, first.letter);
    assert.equal(receiptIndexable(flipped), true);
    assert.equal(pings.length, 2);

    const same = await checkToken('eth', PEPE);
    assert.equal(same.letter, flipped.letter);
    assert.equal(pings.length, 2);

    let releaseHung = () => {};
    const hung = new Promise((resolve) => {
      releaseHung = () => resolve(jsonResponse(200, {}));
    });
    global.fetch = async (url) => {
      const href = String(url);
      if (href.includes('api.indexnow.org')) return hung;
      if (href.includes('gopluslabs.io')) return jsonResponse(200, goplus('0', addr(9)));
      if (href.includes('dexscreener.com')) return jsonResponse(200, dex(addr(9)));
      return jsonResponse(200, {});
    };
    resetApeMemory();
    const raced = await Promise.race([
      checkToken('eth', addr(9)),
      new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 300)),
    ]);
    releaseHung();
    assert.equal(raced.timeout, undefined);
    assert.equal(raced.ok, true);
    assert.equal(receiptIndexable(raced), true);

    global.fetch = async (url) => {
      const href = String(url);
      if (href.includes('api.indexnow.org')) throw new Error('indexnow down');
      if (href.includes('gopluslabs.io')) return jsonResponse(200, goplus('0'));
      if (href.includes('dexscreener.com')) return jsonResponse(200, dex());
      return jsonResponse(200, {});
    };
    const survived = await checkToken('eth', PEPE);
    assert.equal(survived.ok, true);

    resetApeMemory();
    global.fetch = async (url) => {
      const href = String(url);
      if (href.includes('api.indexnow.org')) {
        pings.push({ bad: true });
        return jsonResponse(200, {});
      }
      if (href.includes('gopluslabs.io')) {
        return jsonResponse(200, {
          code: 1,
          result: { [PEPE]: { token_name: '', token_symbol: '', is_honeypot: '0' } },
        });
      }
      return jsonResponse(200, { pairs: [] });
    };
    const before = pings.length;
    const incomplete = await checkToken('eth', PEPE);
    assert.equal(incomplete.ok, true);
    assert.equal(receiptIndexable(incomplete), false);
    assert.equal(pings.length, before);
    const xml = await buildReceiptSitemap();
    assert.equal(xml.includes(PEPE), false);
  });

  test('the redis receipt index stores qualifying members and drops the rest', async () => {
    delete process.env.APE_STORE;
    process.env.KV_REST_API_URL = 'https://kv.test';
    process.env.KV_REST_API_TOKEN = 'tok';
    const z = new Map();
    global.fetch = async (url, opts) => {
      const href = String(url);
      if (!href.endsWith('/pipeline')) return jsonResponse(500, {});
      const commands = JSON.parse(opts.body);
      const results = commands.map((cmd) => {
        if (cmd[0] === 'ZADD') {
          const existed = z.has(cmd[3]);
          z.set(cmd[3], Number(cmd[2]));
          return { result: existed ? 0 : 1 };
        }
        if (cmd[0] === 'ZCARD') return { result: z.size };
        if (cmd[0] === 'ZREM') return { result: z.delete(cmd[2]) ? 1 : 0 };
        if (cmd[0] === 'ZREMRANGEBYRANK') {
          const ranked = [...z.entries()].sort((a, b) => a[1] - b[1]);
          const end = Number(cmd[3]);
          ranked.slice(0, end + 1).forEach(([member]) => z.delete(member));
          return { result: 1 };
        }
        if (cmd[0] === 'ZRANGE') {
          const ranked = [...z.entries()].sort((a, b) => b[1] - a[1]);
          const flat = [];
          ranked.slice(0, Number(cmd[8])).forEach(([member, score]) => {
            flat.push(member, String(score));
          });
          return { result: flat };
        }
        return { result: null };
      });
      return jsonResponse(200, results);
    };

    const first = await syncReceiptIndex(scoredReport());
    assert.equal(first.added, true);
    assert.equal(first.uncertain, false);
    const repeat = await syncReceiptIndex(scoredReport());
    assert.equal(repeat.added, false);
    const rows = await listIndexableReceipts();
    assert.deepEqual(rows.map((row) => row.path), ['/check/eth/' + PEPE]);

    const dropped = await syncReceiptIndex(scoredReport({ facts: { liquidityUsd: 10 } }));
    assert.equal(dropped.indexable, false);
    assert.equal(dropped.removed, true);
    assert.deepEqual(await listIndexableReceipts(), []);

    for (let i = 1; i <= RECEIPT_SITEMAP_CAP + 1; i += 1) {
      await syncReceiptIndex(scoredReport({
        address: addr(i),
        report: { symbol: 'T' + i, name: 'Token ' + i },
      }));
    }
    assert.equal(z.size, RECEIPT_SITEMAP_CAP);
    assert.equal(z.has('eth:' + addr(1)), false);
    assert.equal(z.has('eth:' + addr(2)), true);
    const newest = await listIndexableReceipts();
    assert.equal(newest.length, RECEIPT_SITEMAP_CAP);
    assert.equal(newest[0].path, '/check/eth/' + addr(RECEIPT_SITEMAP_CAP + 1));

    global.fetch = async () => jsonResponse(500, {});
    const uncertain = await syncReceiptIndex(scoredReport({ address: addr(3) }));
    assert.equal(uncertain.uncertain, true);
    assert.equal(uncertain.added, false);
  });

  test('Googlebot, Bingbot, and Google-InspectionTool are not denied or cache-only', () => {
    const agents = [
      'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
      'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
      'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 7_0 like Mac OS X) AppleWebKit/537.51.1 (KHTML, like Gecko) Version/7.0 Mobile/11A465 Safari/9537.53 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)',
      'Mozilla/5.0 (compatible; Google-InspectionTool/1.0;)',
      'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.7258.127 Mobile Safari/537.36 (compatible; Google-InspectionTool/1.0;)',
    ];
    for (const kind of ['coin', 'check', 'scan', 'og', 'coingecko']) {
      for (const country of ['CN', 'SG', 'HK', 'US', '']) {
        for (const ua of agents) {
          const decision = classify({
            headers: { 'user-agent': ua, 'x-vercel-ip-country': country },
          }, kind);
          assert.equal(decision.deny, false, ua + ' ' + country + ' ' + kind);
          assert.equal(decision.allowUpstream, true, ua + ' ' + country + ' ' + kind);
          assert.equal(decision.bot, true, ua);
          assert.equal(decision.suspicious, undefined, ua + ' ' + country);
        }
      }
    }
  });
});
