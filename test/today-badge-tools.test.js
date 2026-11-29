'use strict';

process.env.APE_STORE = 'memory';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { test } = require('node:test');
const { cacheReport, resetApeMemory } = require('../lib/ape');
const { navHtml } = require('../lib/chrome');
const { renderApeRoute } = require('../lib/ape-page');
const { parseTokenRef } = require('../lib/token-ref');
const { renderBadge, renderBadgePage, formatGradeDate } = require('../lib/badge');
const { BOOKMARKLET, renderToolsPage } = require('../lib/tools');
const { renderTodayCard, todaySvg } = require('../lib/og');
const { renderUpdatesPage } = require('../lib/updates');
const {
  etDate,
  qualificationError,
  whyFromReceipt,
  pickCandidate,
  loadGradeOfDay,
  renderTodayHtml,
  resetTodayMemory,
} = require('../lib/today');

const ROOT = path.join(__dirname, '..');
const DAY = Date.parse('2026-11-29T17:00:00Z');

const CHECKS = [
  ['honeypot', 'Can it be sold?', 'pass', 'No honeypot or cannot-sell flag.'],
  ['mintable', 'Mint authority', 'pass', 'Mint authority is off.'],
  ['owner', 'Owner renounced', 'fail', 'Owner is still set.'],
  ['tax', 'Buy / sell tax', 'pass', 'Buy 0% · sell 0%.'],
  ['liquidity', 'Liquidity', 'pass', 'Best pool is at least $10,000.'],
  ['lp', 'LP locked or burned', 'pass', 'At least half the LP is locked or burned.'],
  ['holders', 'Top 10 holders', 'pass', 'Top 10 hold 12%.'],
  ['age', 'Pool age', 'pass', 'Pool is older than 24 hours.'],
  ['dump', '24h change', 'pass', '24h change is 1%.'],
];

function addr(n) {
  return '0x' + String(n).padStart(40, 'a');
}

function report(n, now, extra) {
  return Object.assign({
    ok: true,
    chain: 'eth',
    chainName: 'Ethereum',
    address: addr(n),
    symbol: 'T' + n,
    name: 'Token ' + n,
    letter: 'A',
    score: 93,
    unknown: 0,
    unverified: '',
    checks: CHECKS.map(([id, label, status, detail]) => ({ id, label, status, detail })),
    verdicts: ['An owner wallet is still on the record.'],
    liquidityUsd: 250000,
    thinPool: false,
    priceFromCg: false,
    priceUnchecked: false,
    rejectedPools: 0,
    updatedAt: new Date(now).toISOString(),
  }, extra || {});
}

function mockRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    status(code) { this.statusCode = code; return this; },
    send(payload) { this.body = payload; return this; },
    json(payload) { this.body = payload; return this; },
    end() { return this; },
  };
}

test('eastern time day rolls at midnight New York', () => {
  assert.equal(etDate(Date.parse('2026-11-29T04:30:00Z')), '2026-11-28');
  assert.equal(etDate(Date.parse('2026-11-29T05:30:00Z')), '2026-11-29');
  assert.equal(etDate(Date.parse('2026-03-08T06:30:00Z')), '2026-03-08');
});

test('only a complete fresh receipt qualifies', () => {
  const good = report(1, DAY);
  assert.equal(qualificationError(good, DAY), '');
  assert.equal(qualificationError(report(1, DAY, { unverified: 'Unverified: 1 check unknown', unknown: 1 }), DAY), 'unverified');
  const unknownCheck = report(1, DAY);
  unknownCheck.checks = unknownCheck.checks.map((row) => row.id === 'tax' ? Object.assign({}, row, { status: 'unknown' }) : row);
  assert.equal(qualificationError(unknownCheck, DAY), 'incomplete');
  assert.equal(qualificationError(report(1, DAY, { thinPool: true }), DAY), 'suspect');
  assert.equal(qualificationError(report(1, DAY, { priceFromCg: true }), DAY), 'suspect');
  assert.equal(qualificationError(report(1, DAY, { priceUnchecked: true }), DAY), 'suspect');
  assert.equal(qualificationError(report(1, DAY, { rejectedPools: 2 }), DAY), 'suspect');
  assert.equal(qualificationError(report(1, DAY, { name: 'Unknown token' }), DAY), 'suspect');
  assert.equal(qualificationError(report(1, DAY, { liquidityUsd: null }), DAY), 'incomplete');
  assert.equal(qualificationError(report(1, DAY, { updatedAt: new Date(DAY - 7 * 60 * 60 * 1000).toISOString() }), DAY), 'stale');
  assert.equal(qualificationError(report(1, DAY, { updatedAt: '' }), DAY), 'stale');
  assert.equal(qualificationError(report(1, DAY, { updatedAt: new Date(DAY - 5 * 60 * 60 * 1000).toISOString() }), DAY), '');
});

test('the why line uses receipt fields and no extra number', () => {
  const why = whyFromReceipt(report(1, DAY));
  assert.match(why, /An owner wallet is still on the record/);
  assert.match(why, /Failed on this receipt: Owner renounced \(Owner is still set\)/);
  assert.match(why, /Liquidity on the receipt is \$250\.0K/);
  assert.equal(why.includes('93'), false);
  assert.equal(/buy|moon|guarantee/i.test(why), false);
});

test('the daily pick is deterministic and skips the last 14 days', async () => {
  resetTodayMemory();
  const pool = [1, 2, 3, 4, 5].map((n) => report(n, DAY));
  const left = pickCandidate(pool, '2026-11-29', new Set(), DAY);
  const right = pickCandidate(pool.slice().reverse(), '2026-11-29', new Set(), DAY);
  assert.equal(left.address, right.address);

  const day1 = await loadGradeOfDay({ now: DAY, reports: pool.slice().reverse() });
  const locked = await loadGradeOfDay({ now: DAY, reports: [] });
  assert.equal(locked.pick.address, day1.pick.address);
  assert.equal(locked.pick.letter, 'A');
  assert.equal(locked.pick.score, 93);

  const now2 = DAY + 86400000;
  const day2 = await loadGradeOfDay({
    now: now2,
    reports: [1, 2, 3, 4, 5].map((n) => report(n, now2)),
  });
  assert.notEqual(day2.pick.address, day1.pick.address);
  const page = renderTodayHtml(day2);
  assert.match(page, /<title>Grade of the Day<\/title>/);
  assert.match(page, /Not financial advice/);
  assert.match(page, new RegExp(day1.pick.symbol));
  assert.match(page, /2026-11-29/);
  assert.match(page, /Owner renounced/);
  assert.match(page, /score 93\/100/);
  assert.match(page, /\$250\.0K/);

  const now3 = now2 + 86400000;
  const day3 = await loadGradeOfDay({
    now: now3,
    reports: [day1.pick.address, day2.pick.address].map((address, index) => report(index + 1, now3, { address })),
  });
  assert.equal(day3.pick, null);
  assert.equal(day3.reason, 'repeat');
  const empty = renderTodayHtml(day3);
  assert.match(empty, /<title>Grade of the Day<\/title>/);
  assert.match(empty, /last 14 Eastern Time days/);
  assert.match(empty, /Not financial advice/);
  assert.equal(empty.includes('class="grade-hero"'), false);

  const later = DAY + 15 * 86400000;
  const again = await loadGradeOfDay({
    now: later,
    reports: [report(1, later, { address: day1.pick.address }), report(2, later, { address: day2.pick.address })],
  });
  assert.equal(again.pick.address, day1.pick.address);
  resetTodayMemory();
});

test('an empty cache says so and does not invent a token', async () => {
  resetTodayMemory();
  const model = await loadGradeOfDay({ now: DAY, reports: [report(1, DAY - 7 * 60 * 60 * 1000)] });
  assert.equal(model.pick, null);
  assert.equal(model.reason, 'none');
  const html = renderTodayHtml(model);
  assert.match(html, /No qualifying token today/);
  assert.match(html, /no Unverified line/);
  assert.equal(html.includes('$T1'), false);
  const svg = todaySvg(model);
  assert.match(svg, /GRADE OF THE DAY/);
  assert.match(svg, /No complete grade today/);
  assert.match(svg, /Not financial advice/);
  const png = renderTodayCard(model);
  assert.equal(png[0], 0x89);
  assert.ok(png.length > 1000);
  resetTodayMemory();
});

test('grade of the day reads the grade cache and does not fetch', async () => {
  resetApeMemory();
  resetTodayMemory();
  const real = global.fetch;
  let calls = 0;
  global.fetch = () => { calls += 1; throw new Error('no upstream'); };
  try {
    const now = Date.now();
    await cacheReport(report(4, now));
    await cacheReport(report(5, now, { thinPool: true }));
    const unverified = report(6, now);
    unverified.checks = unverified.checks.map((row) => (
      row.id === 'mintable' ? Object.assign({}, row, { status: 'unknown', detail: 'Mint status was not in the feed.' }) : row
    ));
    await cacheReport(unverified);
    const model = await loadGradeOfDay({ now });
    assert.equal(calls, 0);
    assert.equal(model.pick.address, addr(4));
    assert.match(model.pick.why, /Liquidity on the receipt is \$250\.0K/);
    const card = todaySvg(model);
    assert.match(card, /\$T4/);
    assert.match(card, /GRADE OF THE DAY/);
    assert.match(card, /Not financial advice/);
    const line = card.match(/<text x="72" y="530"[^>]*>([^<]*)</);
    assert.ok(line && line[1].length <= 78);
    const png = renderTodayCard(model);
    assert.equal(png[0], 0x89);
    resetApeMemory();
    const again = await loadGradeOfDay({ now, reports: [] });
    assert.equal(again.pick.address, addr(4));
    assert.equal(calls, 0);
  } finally {
    global.fetch = real;
    resetApeMemory();
    resetTodayMemory();
  }
});

test('badge svg is the cached grade, or not graded yet, with no fetch', async () => {
  resetApeMemory();
  const real = global.fetch;
  let calls = 0;
  global.fetch = () => { calls += 1; throw new Error('no upstream'); };
  try {
    const missing = await renderBadge('eth', addr(8));
    assert.equal(missing.status, 200);
    assert.match(missing.svg, /not graded yet/);
    assert.match(missing.svg, /CIPHER grade/);
    assert.equal(missing.svg.includes('>A<'), false);
    assert.match(missing.cacheControl, /public, max-age=120/);
    const bad = await renderBadge('nope', 'nope');
    assert.match(bad.svg, /not graded yet/);
    const now = Date.now();
    await cacheReport(report(8, now, { name: 'Sample Token', symbol: 'SAMP' }));
    const hit = await renderBadge('eth', addr(8).toUpperCase());
    assert.match(hit.svg, />A</);
    assert.match(hit.svg, /Sample Token/);
    assert.match(hit.svg, /CIPHER grade/);
    assert.match(hit.svg, new RegExp(formatGradeDate(new Date(now).toISOString()).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(hit.cacheControl, /public, max-age=300, s-maxage=3600/);
    assert.equal(calls, 0);
  } finally {
    global.fetch = real;
    resetApeMemory();
  }
});

test('badge docs and tools explain the embed and the bookmarklet', () => {
  const badge = renderBadgePage();
  assert.match(badge.html, /<title>Grade badge<\/title>/);
  assert.match(badge.html, /not graded yet/);
  assert.match(badge.html, /YOUR_ADDRESS\.svg/);
  assert.match(badge.html, /\[!\[CIPHER grade\]/);
  assert.match(badge.html, /Not financial advice/);
  const tools = renderToolsPage();
  assert.match(tools.html, /<title>Tools<\/title>/);
  assert.match(tools.html, /\/check\?q=/);
  assert.match(tools.html, /encodeURIComponent\(location\.href\)/);
  assert.match(tools.html, /Not financial advice/);
  assert.match(BOOKMARKLET, /^javascript:\(function\(\)\{location\.href='https:\/\/www\.ciphersignal\.xyz\/check\?q='\+encodeURIComponent\(location\.href\);}\)\(\);$/);
  assert.match(tools.html, /CIPHER grade this page/);
});

test('check accepts a token url and refuses anything else without fetching', async () => {
  const real = global.fetch;
  let calls = 0;
  global.fetch = () => { calls += 1; throw new Error('no upstream'); };
  const evm = addr(3);
  try {
    assert.equal(parseTokenRef('https://dexscreener.com/ethereum/' + evm.toUpperCase()).address, evm);
    assert.equal(parseTokenRef('https://www.dexscreener.com/solana/So11111111111111111111111111111111111111112').chain, 'sol');
    assert.equal(parseTokenRef('https://etherscan.io/token/' + evm).chain, 'eth');
    assert.equal(parseTokenRef('https://bscscan.com/address/' + evm).chain, 'bsc');
    assert.equal(parseTokenRef('https://basescan.org/token/' + evm + '#code').chain, 'base');
    assert.equal(parseTokenRef('https://arbiscan.io/address/' + evm).chain, 'arb');
    assert.equal(parseTokenRef('https://solscan.io/token/So11111111111111111111111111111111111111112').chain, 'sol');
    assert.equal(parseTokenRef('https://www.ciphersignal.xyz/check/base/' + evm).chain, 'base');
    assert.equal(parseTokenRef('/check/bsc/' + evm).chain, 'bsc');
    assert.equal(parseTokenRef('"https://dexscreener.com/base/' + evm + '"').chain, 'base');
    assert.equal(parseTokenRef('https://www.geckoterminal.com/eth/tokens/' + evm).chain, 'eth');
    assert.equal(parseTokenRef('https://www.geckoterminal.com/eth/pools/' + evm).ok, false);
    assert.match(parseTokenRef('https://www.geckoterminal.com/eth/pools/' + evm).error, /pool/);
    assert.equal(parseTokenRef('https://user:pass@dexscreener.com/ethereum/' + evm).ok, false);
    assert.equal(parseTokenRef('https://dexscreener.com.evil.test/ethereum/' + evm).ok, false);
    assert.equal(parseTokenRef('javascript:alert(1)').ok, false);
    assert.equal(parseTokenRef('https://dexscreener.com/polygon/' + evm).ok, false);
    assert.equal(parseTokenRef('https://etherscan.io/tx/0x' + 'ab'.repeat(32)).ok, false);
    assert.equal(parseTokenRef(evm).needsChain, true);
    assert.equal(parseTokenRef(evm, 'base').chain, 'base');

    const dex = await renderApeRoute('check', { q: 'https://dexscreener.com/ethereum/' + evm });
    assert.equal(dex.redirect, '/check/eth/' + evm);
    const picked = await renderApeRoute('check', { chain: 'base', address: evm });
    assert.equal(picked.redirect, '/check/base/' + evm);
    const bare = await renderApeRoute('check', { q: evm });
    assert.match(bare.html, /Pick the chain/);
    assert.match(bare.html, new RegExp(evm));
    const bad = await renderApeRoute('check', { q: 'https://evil.example/ethereum/' + evm });
    assert.equal(bad.status, 400);
    assert.match(bad.html, /Nothing was fetched/);
    assert.equal(calls, 0);
  } finally {
    global.fetch = real;
  }
});

test('the pages are linked from nav, footer, and sitemap', () => {
  const nav = navHtml('today');
  assert.match(nav, /href="\/today"/);
  assert.match(nav, /grade of the day/);
  assert.match(nav, /class="active"/);
  const home = fs.readFileSync(path.join(ROOT, 'templates/home.html'), 'utf8');
  const chrome = fs.readFileSync(path.join(ROOT, 'lib/chrome.js'), 'utf8');
  assert.match(home, /href="\/today">grade of the day/);
  assert.match(home, /href="\/badge">grade badge/);
  assert.match(home, /href="\/tools">tools/);
  assert.match(chrome, /href="\/today">grade of the day/);
  assert.match(chrome, /href="\/badge">grade badge/);
  assert.match(chrome, /href="\/tools">tools/);
  const sitemap = fs.readFileSync(path.join(ROOT, 'sitemap.xml'), 'utf8');
  assert.match(sitemap, /<loc>https:\/\/www\.ciphersignal\.xyz\/today<\/loc>/);
  assert.match(sitemap, /<loc>https:\/\/www\.ciphersignal\.xyz\/badge<\/loc>/);
  assert.match(sitemap, /<loc>https:\/\/www\.ciphersignal\.xyz\/tools<\/loc>/);
  const updates = renderUpdatesPage();
  assert.match(updates.html, /href="\/today"/);
  const todaySrc = fs.readFileSync(path.join(ROOT, 'lib/today.js'), 'utf8');
  const badgeSrc = fs.readFileSync(path.join(ROOT, 'lib/badge.js'), 'utf8');
  const toolsSrc = fs.readFileSync(path.join(ROOT, 'lib/tools.js'), 'utf8');
  const refSrc = fs.readFileSync(path.join(ROOT, 'lib/token-ref.js'), 'utf8');
  [todaySrc, badgeSrc, toolsSrc, refSrc].forEach((src) => {
    assert.equal(/checkToken\s*\(|goplus|coingecko|fetch\s*\(/.test(src), false);
  });
});

test('site and scan routes serve today, the badge, and the card', async () => {
  const site = require('../api/site');
  const scan = require('../api/scan');
  const headers = { 'user-agent': 'Mozilla/5.0 (compatible; CipherTest/1.0)' };
  const tools = mockRes();
  await site({ method: 'GET', url: '/api/site?page=tools', query: { page: 'tools' }, headers }, tools);
  assert.equal(tools.statusCode, 200);
  assert.match(tools.body, /Bookmarklet/);
  const svg = mockRes();
  await site({ method: 'GET', url: '/api/site?page=badge-svg', query: { page: 'badge-svg', chain: 'eth', address: addr(1) }, headers }, svg);
  assert.equal(svg.statusCode, 200);
  assert.match(svg.headers['content-type'], /image\/svg\+xml/);
  assert.match(svg.headers['cache-control'], /public/);
  assert.match(svg.body, /not graded yet/);
  const card = mockRes();
  await scan({ method: 'GET', url: '/api/scan?mode=og&kind=today', query: { mode: 'og', kind: 'today' }, headers }, card);
  assert.equal(card.statusCode, 200);
  assert.match(card.headers['content-type'], /image\/png/);
  assert.equal(card.body[0], 0x89);
});
