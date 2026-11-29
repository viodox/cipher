'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { describe, test, before, after } = require('node:test');

process.env.RESEND_API_KEY = 're_test_key';
process.env.ALERTS_FROM = 'CIPHER <onboarding@resend.dev>';
process.env.RESEND_API_URL = 'https://resend.test/emails';
process.env.GRADE_WATCH_STORE = 'memory';
process.env.APE_STORE = 'memory';
delete process.env.VERCEL;
delete process.env.KV_REST_API_URL;
delete process.env.KV_REST_API_TOKEN;
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;
delete process.env.RESEND_FROM;

const watch = require('../lib/grade-watch');
const { renderGrade } = require('../lib/ape-page');
const { noteFlip, resetFlipsMemory, peekToken } = require('../lib/flips');
const { server } = require('../server');

const NOW = Date.UTC(2026, 10, 29, 15);
const sent = [];

function evm(n) {
  return '0x' + String(n).padStart(40, '0');
}

function receipt(address, letter) {
  return {
    chain: 'eth',
    address,
    symbol: 'PEPE',
    name: 'Pepe',
    letter,
    score: letter === 'F' ? 10 : 85,
    checks: [{ id: 'liquidity', status: 'pass' }],
    liquidityUsd: 10000,
    priceUsd: 0.00001,
  };
}

function gradeReport(address) {
  return {
    chain: 'eth',
    chainName: 'Ethereum',
    address: address || evm(1),
    symbol: 'PEPE',
    name: 'Pepe',
    score: 85,
    letter: 'B',
    priceUsd: 0.00001,
    logo: '',
    verdicts: ['Clean enough.'],
    checks: [],
    exchanges: [],
  };
}

function installFetch() {
  global.fetch = async (url, opts) => {
    const href = String(url);
    if (href.startsWith('https://resend.test/')) {
      sent.push({
        url: href,
        headers: opts.headers,
        body: JSON.parse(opts.body),
      });
      return { ok: true, status: 200, text: async () => '{"id":"email_test"}' };
    }
    return { ok: true, status: 200, text: async () => '{}', json: async () => ({}) };
  };
}

function tokenFromLine(text, prefix) {
  const line = String(text || '').split('\n').find((row) => row.startsWith(prefix));
  assert.ok(line, prefix);
  const urlText = line.startsWith('http') ? line.trim() : line.slice(prefix.length).trim();
  return new URL(urlText).searchParams.get('token');
}

function fresh() {
  watch.resetGradeWatchMemory();
  resetFlipsMemory();
  sent.length = 0;
  installFetch();
}

function input(address, email, extra) {
  return Object.assign({
    email: email || 'person@example.com',
    chain: 'eth',
    address: address || evm(1),
    letter: 'B',
    symbol: 'PEPE',
    company: '',
  }, extra || {});
}

describe('grade letter watches', { concurrency: 1 }, () => {
  let port = 0;

  before(async () => {
    installFetch();
    port = await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve(server.address().port));
    });
  });

  after(() => {
    delete global.fetch;
    server.close();
  });

  test('the form stays hidden when the Resend key or from address is missing', () => {
    fresh();
    const key = process.env.RESEND_API_KEY;
    const from = process.env.ALERTS_FROM;
    delete process.env.RESEND_API_KEY;
    const hidden = renderGrade(gradeReport()).html;
    process.env.RESEND_API_KEY = key;
    delete process.env.ALERTS_FROM;
    const hiddenFrom = renderGrade(gradeReport()).html;
    process.env.ALERTS_FROM = from;
    const store = process.env.GRADE_WATCH_STORE;
    delete process.env.GRADE_WATCH_STORE;
    process.env.VERCEL = '1';
    const hiddenVercel = renderGrade(gradeReport()).html;
    delete process.env.VERCEL;
    process.env.GRADE_WATCH_STORE = store;
    assert.equal(hidden.includes('id="grade-watch"'), false);
    assert.equal(hiddenFrom.includes('id="grade-watch"'), false);
    assert.equal(hiddenVercel.includes('id="grade-watch"'), false);
    assert.match(hidden, /grade-letter/);
    assert.match(hidden, />receipt</);
    const shown = renderGrade(gradeReport()).html;
    const receiptAt = shown.indexOf('>receipt<');
    const watchAt = shown.indexOf('id="grade-watch"');
    assert.ok(receiptAt > 0 && watchAt > receiptAt);
    assert.match(shown, /Nothing is watched until you open that link/);
    assert.match(shown, /not written to server logs/);
    assert.match(shown, /href="\/privacy.html#grade-watch"/);
    assert.equal(/newsletter/i.test(shown.slice(watchAt)), false);
  });

  test('a missing key answers calmly and does not store or send', async () => {
    fresh();
    const key = process.env.RESEND_API_KEY;
    delete process.env.RESEND_API_KEY;
    const result = await watch.createGradeWatch(input(), { now: NOW, ip: '192.0.2.10' });
    const drained = await watch.drainGradeWatches(NOW);
    process.env.RESEND_API_KEY = key;
    assert.equal(result.status, 200);
    assert.equal(result.body.ready, false);
    assert.equal(result.body.stored, false);
    assert.equal(sent.length, 0);
    assert.equal(drained.ran, false);
  });

  test('rejects unusable emails and a contract that is not a grade', async () => {
    fresh();
    for (const email of ['nope', 'a@b', 'a@b.c', 'user@localhost', 'a|b@example.com', 'person@example.com\nbcc']) {
      const result = await watch.createGradeWatch(input(evm(1), email), { now: NOW, ip: '192.0.2.11' });
      assert.equal(result.status, 400, email);
      assert.equal(result.body.stored, false);
    }
    const bad = await watch.createGradeWatch(input('nope'), { now: NOW, ip: '192.0.2.11' });
    assert.equal(bad.status, 400);
    assert.equal(sent.length, 0);
    assert.equal(watch.normalizeWatchEmail('Person@Example.com'), 'person@example.com');
  });

  test('a honeypot submission stores nothing and sends nothing', async () => {
    fresh();
    const result = await watch.createGradeWatch(input(evm(1), 'person@example.com', { company: 'acme' }), { now: NOW, ip: '192.0.2.12' });
    assert.equal(result.body.stored, false);
    assert.equal(sent.length, 0);
  });

  test('confirmation is double opt-in, signed, and carries one-click unsubscribe', async () => {
    fresh();
    const address = ('0x' + 'ab'.repeat(20)).toUpperCase();
    const canonical = address.toLowerCase();
    await noteFlip(receipt(canonical, 'B'), NOW - 10);
    const created = await watch.createGradeWatch(input(address), { now: NOW, ip: '192.0.2.13' });
    assert.equal(created.body.stored, true);
    assert.equal(created.body.emailed, true);
    assert.equal(sent.length, 1);
    const mail = sent[0];
    assert.equal(mail.body.from, 'CIPHER <onboarding@resend.dev>');
    assert.deepEqual(mail.body.to, ['person@example.com']);
    assert.equal(mail.headers['Idempotency-Key'].startsWith('grade-confirm/'), true);
    assert.equal(mail.body.headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
    assert.match(mail.body.headers['List-Unsubscribe'], /^<https:\/\/www\.ciphersignal\.xyz\/api\/alerts\/unsubscribe\?/);
    assert.match(mail.body.text, /Nothing is watched until you open the link/);
    assert.match(mail.body.html, /<html lang="en">/);
    assert.equal(mail.body.html.includes('person@example.com'), false);
    assert.match(mail.body.text, /not a newsletter/i);
    const confirm = tokenFromLine(mail.body.text, 'Confirm: ');
    const tampered = confirm.slice(0, -1) + (confirm.endsWith('a') ? 'b' : 'a');
    const rejected = await watch.confirmGradeWatch(tampered, NOW + 1000);
    assert.equal(rejected.status, 400);
    const expired = await watch.confirmGradeWatch(confirm, NOW + watch.DEFAULT_CAPS.confirmMs);
    assert.equal(expired.status, 400);
    const pendingFlip = await noteFlip(receipt(canonical, 'F'), NOW + 2000);
    assert.equal(pendingFlip.action, 'change');
    await watch.flushGradeSends();
    assert.equal(sent.length, 1);

    const ok = await watch.confirmGradeWatch(confirm, NOW + 1000);
    assert.equal(ok.status, 200);
    assert.match(ok.html, /You are watching \$PEPE/);
    assert.match(ok.html, /noindex/);
    const again = await noteFlip(receipt(canonical, 'C'), NOW + 3000);
    assert.equal(again.action, 'change');
    await watch.flushGradeSends();
    assert.equal(sent.length, 2);
    const alert = sent[1];
    assert.match(alert.body.subject, /PEPE/);
    assert.match(alert.body.subject, /F to C/);
    assert.match(alert.body.text, /changed from F to C/);
    assert.match(alert.body.text, /https:\/\/www\.ciphersignal\.xyz\/check\/eth\//);
    assert.equal(alert.body.headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
    assert.equal(alert.headers['Idempotency-Key'].startsWith('grade-alert/'), true);
    assert.equal(alert.url, 'https://resend.test/emails');
    const repeat = await noteFlip(receipt(canonical, 'C'), NOW + 4000);
    assert.equal(repeat.action, 'skip');
    await watch.flushGradeSends();
    assert.equal(sent.length, 2);
  });

  test('unsubscribe is one click and a later flip does not email', async () => {
    fresh();
    await watch.createGradeWatch(input(evm(8)), { now: NOW, ip: '192.0.2.14' });
    const confirm = tokenFromLine(sent[0].body.text, 'Confirm: ');
    const unsub = tokenFromLine(sent[0].body.text, 'https://www.ciphersignal.xyz/api/alerts/unsubscribe');
    const preview = await watch.handleWatchUnsubscribe({ method: 'GET' }, unsub, false, NOW + 1000);
    assert.equal(preview.status, 200);
    assert.match(preview.html, /unsubscribe/);
    await watch.confirmGradeWatch(confirm, NOW + 1000);
    await noteFlip(receipt(evm(8), 'B'), NOW);
    const removed = await watch.handleWatchUnsubscribe({ method: 'POST' }, unsub, false, NOW + 2000);
    assert.equal(removed.status, 200);
    assert.match(removed.html, /unsubscribed/i);
    await noteFlip(receipt(evm(8), 'F'), NOW + 5000);
    await watch.flushGradeSends();
    assert.equal(sent.filter((row) => /grade changed/i.test(row.body.subject)).length, 0);
  });

  test('hourly limits apply per network and per email', async () => {
    fresh();
    watch.setWatchCapsForTests({ perIp: 2, perEmailHour: 2, perDay: 40 });
    const first = await watch.createGradeWatch(input(evm(9), 'one@example.com'), { now: NOW, ip: '198.51.100.8' });
    const second = await watch.createGradeWatch(input(evm(10), 'two@example.com'), { now: NOW, ip: '198.51.100.8' });
    const third = await watch.createGradeWatch(input(evm(11), 'three@example.com'), { now: NOW, ip: '198.51.100.8' });
    assert.equal(first.body.stored, true);
    assert.equal(second.body.stored, true);
    assert.equal(third.status, 429);
    assert.match(third.body.error, /network/);
    assert.equal(third.body.error.includes('@'), false);
    const emailOk = await watch.createGradeWatch(input(evm(12), 'one@example.com'), { now: NOW + 1000, ip: '203.0.113.8' });
    const emailCap = await watch.createGradeWatch(input(evm(13), 'one@example.com'), { now: NOW + 2000, ip: '203.0.113.9' });
    assert.equal(emailOk.body.stored, true);
    assert.equal(emailCap.status, 429);
    assert.match(emailCap.body.error, /email/);
  });

  test('hard caps stop extra watches per email, per contract, and overall', async () => {
    fresh();
    watch.setWatchCapsForTests({ total: 1, perIp: 20, perEmailHour: 20, perDay: 40 });
    const only = await watch.createGradeWatch(input(evm(19), 'full@example.com'), { now: NOW, ip: '192.0.2.39' });
    const overflow = await watch.createGradeWatch(input(evm(18), 'more@example.com'), { now: NOW, ip: '192.0.2.39' });
    assert.equal(only.body.stored, true);
    assert.equal(overflow.status, 429);
    assert.match(overflow.body.error, /full/);
    fresh();
    watch.setWatchCapsForTests({ perEmail: 2, perToken: 2, total: 10, perIp: 20, perEmailHour: 20, perDay: 40 });
    const a = await watch.createGradeWatch(input(evm(20), 'cap@example.com'), { now: NOW, ip: '192.0.2.40' });
    const b = await watch.createGradeWatch(input(evm(21), 'cap@example.com'), { now: NOW, ip: '192.0.2.40' });
    const c = await watch.createGradeWatch(input(evm(22), 'cap@example.com'), { now: NOW, ip: '192.0.2.40' });
    assert.equal(a.body.stored, true);
    assert.equal(b.body.stored, true);
    assert.equal(c.status, 429);
    assert.equal(c.body.stored, false);
    const tokenA = await watch.createGradeWatch(input(evm(30), 't1@example.com'), { now: NOW, ip: '192.0.2.41' });
    const tokenB = await watch.createGradeWatch(input(evm(30), 't2@example.com'), { now: NOW, ip: '192.0.2.41' });
    const tokenC = await watch.createGradeWatch(input(evm(30), 't3@example.com'), { now: NOW, ip: '192.0.2.41' });
    assert.equal(tokenA.body.stored, true);
    assert.equal(tokenB.body.stored, true);
    assert.equal(tokenC.status, 429);
    assert.match(tokenC.body.error, /contract/);
  });

  test('the daily send cap leaves the rest queued for the existing cron drain', async () => {
    fresh();
    watch.setWatchCapsForTests({ perDay: 10, perIp: 20, perEmailHour: 20 });
    await watch.createGradeWatch(input(evm(40), 'a@example.com'), { now: NOW, ip: '192.0.2.50' });
    await watch.confirmGradeWatch(tokenFromLine(sent[0].body.text, 'Confirm: '), NOW + 10);
    await watch.createGradeWatch(input(evm(40), 'b@example.com'), { now: NOW, ip: '192.0.2.50' });
    await watch.confirmGradeWatch(tokenFromLine(sent[1].body.text, 'Confirm: '), NOW + 10);
    watch.clearWatchRates();
    watch.setWatchCapsForTests({ perDay: 1, perIp: 20, perEmailHour: 20 });
    await noteFlip(receipt(evm(40), 'B'), NOW);
    const changed = await noteFlip(receipt(evm(40), 'F'), NOW + 50);
    assert.equal(changed.action, 'change');
    await watch.flushGradeSends();
    const alerts = sent.filter((row) => /grade changed/i.test(row.body.subject));
    assert.equal(alerts.length, 1);
    assert.equal(Array.isArray(alerts[0].body), false);
    const held = await watch.drainGradeWatches(NOW + 50);
    assert.equal(held.left, 1);
    assert.equal(sent.filter((row) => /grade changed/i.test(row.body.subject)).length, 1);
    watch.clearWatchRates();
    watch.setWatchCapsForTests({ perDay: 10, perIp: 20, perEmailHour: 20 });
    const drained = await watch.drainGradeWatches(NOW + 50);
    assert.equal(drained.sent, 1);
    assert.equal(drained.left, 0);
    assert.equal(sent.filter((row) => /grade changed/i.test(row.body.subject)).length, 2);
  });

  test('two confirmed watches on one flip go out as one batch', async () => {
    fresh();
    await watch.createGradeWatch(input(evm(41), 'a@example.com'), { now: NOW, ip: '192.0.2.51' });
    await watch.confirmGradeWatch(tokenFromLine(sent[0].body.text, 'Confirm: '), NOW + 10);
    await watch.createGradeWatch(input(evm(41), 'b@example.com'), { now: NOW, ip: '192.0.2.52' });
    await watch.confirmGradeWatch(tokenFromLine(sent[1].body.text, 'Confirm: '), NOW + 10);
    await noteFlip(receipt(evm(41), 'B'), NOW);
    await noteFlip(receipt(evm(41), 'D'), NOW + 80);
    await watch.flushGradeSends();
    const batch = sent.find((row) => row.url.endsWith('/batch'));
    assert.ok(batch);
    assert.equal(batch.body.length, 2);
    assert.equal(batch.headers['Idempotency-Key'].startsWith('batch-grade-alert/'), true);
    assert.equal(batch.body.every((row) => row.headers['List-Unsubscribe-Post'] === 'List-Unsubscribe=One-Click'), true);
    assert.equal(JSON.stringify(batch.body).includes('a@example.com') && JSON.stringify(batch.body).includes('b@example.com'), true);
  });

  test('a flip enqueues without waiting on the mailer, and a send failure still records the grade', async () => {
    fresh();
    await watch.createGradeWatch(input(evm(42)), { now: NOW, ip: '192.0.2.60' });
    await watch.confirmGradeWatch(tokenFromLine(sent[0].body.text, 'Confirm: '), NOW + 10);
    await noteFlip(receipt(evm(42), 'B'), NOW);
    await watch.flushGradeSends();
    let release = () => {};
    global.fetch = (url, opts) => {
      const body = JSON.parse(opts.body);
      sent.push({ url: String(url), headers: opts.headers, body });
      if (!String(url).includes('resend.test')) return Promise.resolve({ ok: true, status: 200, text: async () => '{}' });
      return new Promise((resolve) => {
        release = () => resolve({ ok: true, status: 200 });
      });
    };
    const raced = await Promise.race([
      noteFlip(receipt(evm(42), 'F'), NOW + 90),
      new Promise((_, reject) => setTimeout(() => reject(new Error('blocked')), 400)),
    ]);
    assert.equal(raced.action, 'change');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(sent.some((row) => row.body && /grade changed/i.test(row.body.subject || '')), true);
    release();
    await watch.flushGradeSends();

    fresh();
    await watch.createGradeWatch(input(evm(43)), { now: NOW, ip: '192.0.2.61' });
    await watch.confirmGradeWatch(tokenFromLine(sent[0].body.text, 'Confirm: '), NOW + 10);
    await noteFlip(receipt(evm(43), 'B'), NOW);
    const lines = [];
    const orig = console.error;
    console.error = (...args) => lines.push(args.map(String).join(' '));
    global.fetch = async () => { throw new Error('down person@example.com'); };
    try {
      const plan = await noteFlip(receipt(evm(43), 'F'), NOW + 120);
      await watch.flushGradeSends();
      assert.equal(plan.action, 'change');
      assert.equal(peekToken('eth', evm(43)).latest.letter, 'F');
      assert.equal(lines.join('\n').includes('person@example.com'), false);
      assert.equal(lines.some((line) => line.includes('grade watch')), true);
    } finally {
      console.error = orig;
      installFetch();
    }
  });

  test('the platform waitUntil hook receives the send', async () => {
    fresh();
    await watch.createGradeWatch(input(evm(44)), { now: NOW, ip: '192.0.2.70' });
    await watch.confirmGradeWatch(tokenFromLine(sent[0].body.text, 'Confirm: '), NOW + 10);
    await noteFlip(receipt(evm(44), 'B'), NOW);
    const symbol = Symbol.for('@vercel/request-context');
    const previous = globalThis[symbol];
    let waited = null;
    globalThis[symbol] = { get() { return { waitUntil(promise) { waited = promise; } }; } };
    try {
      await noteFlip(receipt(evm(44), 'A'), NOW + 30);
      assert.ok(waited);
      await waited;
      assert.equal(sent.some((row) => /B to A/.test(row.body.subject || '')), true);
    } finally {
      if (previous === undefined) delete globalThis[symbol];
      else globalThis[symbol] = previous;
    }
  });

  test('failed confirmation is not kept and is not logged with the email', async () => {
    fresh();
    const lines = [];
    const orig = console.error;
    console.error = (...args) => lines.push(args.map(String).join(' '));
    global.fetch = async () => { throw new Error('smtp person@example.com'); };
    try {
      const failed = await watch.createGradeWatch(input(evm(45)), { now: NOW, ip: '192.0.2.80' });
      assert.equal(failed.body.stored, false);
      assert.equal(failed.body.emailed, false);
      assert.equal(lines.join('\n').includes('person@example.com'), false);
    } finally {
      console.error = orig;
      installFetch();
    }
    const retry = await watch.createGradeWatch(input(evm(45)), { now: NOW + 1000, ip: '192.0.2.80' });
    assert.equal(retry.body.emailed, true);
  });

  test('the privacy note says what is stored', () => {
    const privacy = fs.readFileSync(path.join(__dirname, '..', 'privacy.html'), 'utf8');
    const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
    assert.match(privacy, /id="grade-watch"/);
    assert.match(privacy, /email address is not written to server logs/);
    assert.match(privacy, /one-click unsubscribe/);
    assert.match(privacy, /48 hours/);
    assert.match(privacy, /180 days/);
    assert.match(readme, /ALERTS_FROM/);
    assert.match(readme, /RESEND_API_KEY/);
  });

  test('the alerts function accepts a watch, a confirm, and a one-click unsubscribe', async () => {
    fresh();
    const handler = require('../api/alerts');
    function mockRes() {
      return {
        statusCode: 0,
        headers: {},
        body: null,
        setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
        status(code) { this.statusCode = code; return this; },
        json(payload) { this.body = payload; },
        send(payload) { this.body = payload; },
      };
    }
    const createdRes = mockRes();
    await handler({
      method: 'POST',
      url: '/api/alerts?action=watch',
      query: { action: 'watch' },
      headers: { 'x-forwarded-for': '203.0.113.20' },
      body: input(evm(50)),
    }, createdRes);
    assert.equal(createdRes.statusCode, 200);
    assert.equal(createdRes.body.stored, true);
    const confirm = tokenFromLine(sent[0].body.text, 'Confirm: ');
    const confirmRes = mockRes();
    await handler({
      method: 'GET',
      url: '/api/alerts?action=watch-confirm&token=' + encodeURIComponent(confirm),
      query: { action: 'watch-confirm', token: confirm },
      headers: {},
    }, confirmRes);
    assert.equal(confirmRes.statusCode, 200);
    assert.match(confirmRes.body, /You are watching/);
    const unsub = tokenFromLine(sent[0].body.text, 'https://www.ciphersignal.xyz/api/alerts/unsubscribe');
    const unsubRes = mockRes();
    await handler({
      method: 'POST',
      url: '/api/alerts/unsubscribe?list=watch&token=' + encodeURIComponent(unsub),
      query: { action: 'unsubscribe', list: 'watch', token: unsub },
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'List-Unsubscribe=One-Click',
    }, unsubRes);
    assert.equal(unsubRes.statusCode, 200);
    assert.match(unsubRes.body, /unsubscribed/i);
    assert.equal(unsubRes.headers['cache-control'], 'no-store');
  });

  test('the local server exposes the same watch routes', async () => {
    fresh();
    const body = JSON.stringify(input(evm(60), 'local@example.com'));
    const posted = await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path: '/api/alerts?action=watch',
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'x-forwarded-for': '192.0.2.90' },
      }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
      });
      req.on('error', reject);
      req.end(body);
    });
    assert.equal(posted.status, 200);
    assert.equal(posted.json.stored, true);
    const confirm = tokenFromLine(sent[0].body.text, 'Confirm: ');
    const page = await new Promise((resolve, reject) => {
      http.get('http://127.0.0.1:' + port + '/api/alerts?action=watch-confirm&token=' + encodeURIComponent(confirm), (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, html: Buffer.concat(chunks).toString('utf8') }));
      }).on('error', reject);
    });
    assert.equal(page.status, 200);
    assert.match(page.html, /You are watching/);
  });

  test('Upstash commands stay compact and the queue does not hold emails', async () => {
    fresh();
    process.env.GRADE_WATCH_STORE = 'redis';
    process.env.KV_REST_API_URL = 'https://kv.test';
    process.env.KV_REST_API_TOKEN = 'test-token';
    const db = { hash: {}, str: {}, list: {} };
    function apply(cmd) {
      const op = cmd[0];
      if (op === 'HGET') {
        const hash = db.hash[cmd[1]] || {};
        return Object.prototype.hasOwnProperty.call(hash, cmd[2]) ? hash[cmd[2]] : null;
      }
      if (op === 'HSET') {
        db.hash[cmd[1]] = db.hash[cmd[1]] || {};
        db.hash[cmd[1]][cmd[2]] = cmd[3];
        return 1;
      }
      if (op === 'HDEL') {
        if (db.hash[cmd[1]]) delete db.hash[cmd[1]][cmd[2]];
        return 1;
      }
      if (op === 'HLEN') return Object.keys(db.hash[cmd[1]] || {}).length;
      if (op === 'HGETALL') {
        const hash = db.hash[cmd[1]] || {};
        const out = [];
        Object.keys(hash).forEach((field) => out.push(field, hash[field]));
        return out;
      }
      if (op === 'SET') {
        if (cmd.includes('NX') && Object.prototype.hasOwnProperty.call(db.str, cmd[1])) return null;
        db.str[cmd[1]] = cmd[2];
        return 'OK';
      }
      if (op === 'INCR') {
        db.str[cmd[1]] = String((Number(db.str[cmd[1]]) || 0) + 1);
        return Number(db.str[cmd[1]]);
      }
      if (op === 'RPUSH') {
        db.list[cmd[1]] = db.list[cmd[1]] || [];
        db.list[cmd[1]].push(cmd[2]);
        return db.list[cmd[1]].length;
      }
      if (op === 'LRANGE') {
        const list = db.list[cmd[1]] || [];
        return list.slice();
      }
      if (op === 'LTRIM') return 'OK';
      if (op === 'LREM') {
        const list = db.list[cmd[1]] || [];
        const index = list.indexOf(cmd[3]);
        if (index >= 0) list.splice(index, 1);
        return index >= 0 ? 1 : 0;
      }
      throw new Error('unhandled redis ' + op);
    }
    global.fetch = async (url, opts) => {
      const href = String(url);
      if (href === 'https://kv.test') {
        const cmd = JSON.parse(opts.body);
        assert.equal(String(opts.headers.authorization || '').startsWith('Bearer '), true);
        return { ok: true, status: 200, text: async () => JSON.stringify({ result: apply(cmd) }) };
      }
      if (href.startsWith('https://resend.test/')) {
        sent.push({ url: href, headers: opts.headers, body: JSON.parse(opts.body) });
        return { ok: true, status: 200, text: async () => '{"id":"email_test"}' };
      }
      return { ok: true, status: 200, text: async () => '{}', json: async () => ({}) };
    };
    try {
      const created = await watch.createGradeWatch(input(evm(70), 'redis@example.com'), { now: NOW, ip: '192.0.2.100' });
      assert.equal(created.body.stored, true);
      const confirm = tokenFromLine(sent[0].body.text, 'Confirm: ');
      const page = await watch.confirmGradeWatch(confirm, NOW + 10);
      assert.equal(page.status, 200);
      await noteFlip(receipt(evm(70), 'B'), NOW);
      await noteFlip(receipt(evm(70), 'F'), NOW + 25);
      await watch.flushGradeSends();
      const queued = db.list['watch:v1:q'] || [];
      assert.equal(queued.some((row) => String(row).includes('@')), false);
      assert.equal(sent.some((row) => /grade changed/i.test(row.body.subject || '')), true);
      const stored = Object.values(db.hash['watch:v1:s'] || {}).join('\n');
      assert.match(stored, /redis@example.com/);
      assert.equal(Object.keys(db.hash['watch:v1:e'] || {}).some((field) => field.includes('@')), false);
    } finally {
      process.env.GRADE_WATCH_STORE = 'memory';
      delete process.env.KV_REST_API_URL;
      delete process.env.KV_REST_API_TOKEN;
      installFetch();
    }
  });
});
