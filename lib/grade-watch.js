'use strict';

// Optional grade-letter watches. Hidden unless RESEND_API_KEY and ALERTS_FROM
// are set (and, on Vercel, Upstash). A check page can ask for an email. We
// send a confirmation with a signed link. After that click, a letter change
// from noteFlip enqueues one alert and tries to send it without blocking the
// grade. The existing daily cron drains anything still queued.
//
// Upstash (free tier, capped):
//   watch:v1:s          hash id -> packed row (email, contract, status, letter)
//   watch:v1:e          hash email-hash -> ids, max 5
//   watch:v1:t          hash chain:address -> ids, max 20
//   watch:v1:q          list of flip events, max 30, no email addresses
//   watch:v1:d:YYYYMMDD send counter, max 40/day, expires in 2 days
//   watch:v1:rl:*       hourly try counters, hashed ip or email, expire in 1 hour

const crypto = require('crypto');
const { esc } = require('./http-util');
const { kvConfig } = require('./alerts-ready');
const { redisCmd } = require('./store');
const { normalizeChain, canonicalAddress, validAddress } = require('./chains');

const SITE = 'https://www.ciphersignal.xyz';
const SUBS = 'watch:v1:s';
const EMAILS = 'watch:v1:e';
const TOKENS = 'watch:v1:t';
const QUEUE = 'watch:v1:q';
const CONFIRM_MSG = 'Check that inbox for a confirmation link. Nothing is watched until you open it.';
const LETTERS = new Set(['A+', 'A', 'A-', 'B+', 'B', 'B-', 'C+', 'C', 'C-', 'D+', 'D', 'D-', 'F']);

const DEFAULT_CAPS = {
  total: 100,
  perEmail: 5,
  perToken: 20,
  perDay: 40,
  perIp: 6,
  perEmailHour: 3,
  confirmMs: 48 * 60 * 60 * 1000,
  keepMs: 180 * 24 * 60 * 60 * 1000,
  resendMs: 60 * 1000,
  queue: 30,
};

let capOverride = null;
let inflight = Promise.resolve();
const mem = {
  subs: new Map(),
  emails: new Map(),
  tokens: new Map(),
  queue: [],
  day: new Map(),
  rates: new Map(),
  sending: new Set(),
};

function caps() {
  return Object.assign({}, DEFAULT_CAPS, capOverride || {});
}

function setWatchCapsForTests(next) {
  capOverride = next && typeof next === 'object' ? next : null;
}

function resetGradeWatchMemory() {
  mem.subs.clear();
  mem.emails.clear();
  mem.tokens.clear();
  mem.queue = [];
  mem.day.clear();
  mem.rates.clear();
  mem.sending.clear();
  capOverride = null;
  inflight = Promise.resolve();
}

function clearWatchRates() {
  mem.rates.clear();
  mem.day.clear();
}

function watchAlertsEnabled() {
  if (!process.env.RESEND_API_KEY || !String(process.env.ALERTS_FROM || '').trim()) return false;
  if (process.env.VERCEL && !kvConfig() && process.env.GRADE_WATCH_STORE !== 'memory') return false;
  return true;
}

function useMemory() {
  if (process.env.GRADE_WATCH_STORE === 'redis') return false;
  if (process.env.GRADE_WATCH_STORE === 'memory' || process.env.APE_STORE === 'memory') return true;
  return !kvConfig();
}

function hash(prefix, value) {
  return crypto.createHash('sha256').update(prefix + '\n' + String(value)).digest('hex').slice(0, 20);
}

function watchId(email, chain, address) {
  return hash('watch', email + '\n' + chain + '\n' + address);
}

function emailKey(email) {
  return hash('email', email);
}

function ipKey(ip) {
  return hash('ip', ip);
}

function signingKey() {
  const material = process.env.KV_REST_API_TOKEN
    || process.env.UPSTASH_REDIS_REST_TOKEN
    || process.env.RESEND_API_KEY
    || '';
  return crypto.createHash('sha256').update('cipher-grade-watch-v1\n' + material).digest();
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (left.length !== right.length || left.length === 0) return false;
  return crypto.timingSafeEqual(left, right);
}

function signWatchToken(purpose, id, exp) {
  const body = String(purpose) + '.' + String(id) + '.' + String(exp);
  const sig = crypto.createHmac('sha256', signingKey()).update(body).digest('base64url');
  return body + '.' + sig;
}

function verifyWatchToken(token, purpose, now) {
  const parts = String(token || '').split('.');
  if (parts.length !== 4 || parts[0] !== purpose) return null;
  if (!/^[a-f0-9]{20}$/.test(parts[1])) return null;
  if (!/^\d{1,13}$/.test(parts[2])) return null;
  const exp = Number(parts[2]);
  if (!Number.isFinite(exp) || exp <= now) return null;
  const body = parts[0] + '.' + parts[1] + '.' + parts[2];
  const expected = crypto.createHmac('sha256', signingKey()).update(body).digest('base64url');
  if (!safeEqual(expected, parts[3])) return null;
  return { id: parts[1], exp };
}

function normalizeWatchEmail(value) {
  const email = String(value || '').trim().toLowerCase();
  if (email.length < 6 || email.length > 254) return '';
  if (email.includes('|') || /\s/.test(email)) return '';
  const at = email.indexOf('@');
  if (at <= 0 || at !== email.lastIndexOf('@')) return '';
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  if (local.length > 64 || domain.length > 253) return '';
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return '';
  if (!/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(local)) return '';
  if (!/^[a-z0-9.-]+$/.test(domain) || domain.includes('..')) return '';
  const labels = domain.split('.');
  if (labels.length < 2) return '';
  if (labels.some((label) => !label || label.length > 63 || label.startsWith('-') || label.endsWith('-'))) return '';
  if (!/^[a-z]{2,}$/.test(labels[labels.length - 1])) return '';
  return email;
}

function cleanLetter(value) {
  const letter = String(value || '').trim().toUpperCase();
  return LETTERS.has(letter) ? letter : '';
}

function cleanSymbol(value) {
  return String(value || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 16);
}

function parseContract(chainInput, addressInput) {
  const chain = normalizeChain(chainInput);
  if (!chain) return null;
  const address = canonicalAddress(chain, addressInput);
  if (!validAddress(chain, address)) return null;
  return { chain: chain.slug, address };
}

function logSafe(code, status) {
  if (status) console.error('grade watch', code, status);
  else console.error('grade watch', code);
}

function mapFor(key) {
  if (key === SUBS) return mem.subs;
  if (key === EMAILS) return mem.emails;
  if (key === TOKENS) return mem.tokens;
  return null;
}

async function kv(args) {
  const res = await redisCmd(args);
  if (!res.ok) {
    const error = new Error('storage');
    error.status = res.status || 502;
    throw error;
  }
  return res.result;
}

async function hget(key, field) {
  if (useMemory()) {
    const map = mapFor(key);
    return map && map.has(field) ? map.get(field) : null;
  }
  const result = await kv(['HGET', key, field]);
  return result == null || result === '' ? null : result;
}

async function hset(key, field, value) {
  if (useMemory()) {
    mapFor(key).set(field, String(value));
    return 1;
  }
  return kv(['HSET', key, field, String(value)]);
}

async function hdel(key, field) {
  if (useMemory()) {
    mapFor(key).delete(field);
    return 1;
  }
  return kv(['HDEL', key, field]);
}

async function hlenSubs() {
  if (useMemory()) return mem.subs.size;
  return Number(await kv(['HLEN', SUBS])) || 0;
}

async function hgetallSubs() {
  if (useMemory()) {
    const out = [];
    mem.subs.forEach((value, field) => {
      out.push(field, value);
    });
    return out;
  }
  const result = await kv(['HGETALL', SUBS]);
  return Array.isArray(result) ? result : [];
}

function pack(row) {
  return [
    'v1',
    row.email,
    row.status === 'c' ? 'c' : 'p',
    row.chain,
    row.address,
    row.letter || '',
    row.created || 0,
    row.exp || 0,
    row.symbol || '',
    row.lastMail || 0,
  ].join('|');
}

function unpack(id, raw) {
  const parts = String(raw || '').split('|');
  if (parts.length < 10 || parts[0] !== 'v1') return null;
  if (!normalizeWatchEmail(parts[1])) return null;
  const chain = parts[3];
  const address = parts[4];
  if (!parseContract(chain, address)) return null;
  return {
    id,
    email: parts[1],
    status: parts[2] === 'c' ? 'c' : 'p',
    chain,
    address,
    letter: cleanLetter(parts[5]),
    created: Number(parts[6]) || 0,
    exp: Number(parts[7]) || 0,
    symbol: cleanSymbol(parts[8]),
    lastMail: Number(parts[9]) || 0,
  };
}

async function loadRow(id) {
  const raw = await hget(SUBS, id);
  if (!raw) return null;
  return unpack(id, raw);
}

async function saveRow(row) {
  await hset(SUBS, row.id, pack(row));
}

async function readIds(key, field) {
  const raw = await hget(key, field);
  if (!raw) return [];
  return String(raw).split(',').filter((id) => /^[a-f0-9]{20}$/.test(id));
}

async function liveIds(key, field) {
  const ids = await readIds(key, field);
  const live = [];
  for (const id of ids) {
    if (await loadRow(id)) live.push(id);
  }
  if (live.length !== ids.length) await writeIds(key, field, live);
  return live;
}

async function writeIds(key, field, ids) {
  if (!ids.length) {
    await hdel(key, field);
    return;
  }
  await hset(key, field, ids.join(','));
}

async function deleteRow(row) {
  await hdel(SUBS, row.id);
  const emailIds = (await readIds(EMAILS, emailKey(row.email))).filter((id) => id !== row.id);
  await writeIds(EMAILS, emailKey(row.email), emailIds);
  const member = row.chain + ':' + row.address;
  const tokenIds = (await readIds(TOKENS, member)).filter((id) => id !== row.id);
  await writeIds(TOKENS, member, tokenIds);
}

async function sweepExpired(now) {
  const flat = await hgetallSubs();
  const rows = [];
  for (let i = 0; i < flat.length; i += 2) {
    const row = unpack(flat[i], flat[i + 1]);
    if (row) rows.push(row);
  }
  for (const row of rows) {
    if (row.exp && row.exp <= now) await deleteRow(row);
  }
}

async function rateLimited(bucket, max, now) {
  const windowMs = 60 * 60 * 1000;
  if (useMemory()) {
    const prev = (mem.rates.get(bucket) || []).filter((stamp) => now - stamp < windowMs);
    if (prev.length >= max) {
      mem.rates.set(bucket, prev);
      return true;
    }
    prev.push(now);
    mem.rates.set(bucket, prev);
    return false;
  }
  const key = 'watch:v1:rl:' + bucket;
  await kv(['SET', key, '0', 'EX', '3600', 'NX']);
  const count = Number(await kv(['INCR', key]));
  return count > max;
}

function dayStamp(now) {
  return new Date(now).toISOString().slice(0, 10).replace(/-/g, '');
}

async function takeSendSlot(now) {
  const limit = caps().perDay;
  const stamp = dayStamp(now);
  if (useMemory()) {
    const next = (mem.day.get(stamp) || 0) + 1;
    mem.day.set(stamp, next);
    return next <= limit;
  }
  const key = 'watch:v1:d:' + stamp;
  await kv(['SET', key, '0', 'EX', '172800', 'NX']);
  const count = Number(await kv(['INCR', key]));
  return count <= limit;
}

function resendRoot() {
  return (process.env.RESEND_API_URL || 'https://api.resend.com/emails').replace(/\/$/, '');
}

async function postResend(url, payload, idempotencyKey) {
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      signal: AbortSignal.timeout(4000),
      headers: {
        authorization: 'Bearer ' + process.env.RESEND_API_KEY,
        'content-type': 'application/json',
        'Idempotency-Key': String(idempotencyKey || '').slice(0, 256),
      },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    logSafe('send');
    return { ok: false, status: 0 };
  }
  if (!res.ok) {
    logSafe('rejected', res.status);
    return { ok: false, status: res.status };
  }
  return { ok: true, status: res.status };
}

function confirmLink(token) {
  return SITE + '/api/alerts?action=watch-confirm&token=' + encodeURIComponent(token);
}

function unsubLink(token) {
  return SITE + '/api/alerts/unsubscribe?list=watch&token=' + encodeURIComponent(token) + '&confirm=1';
}

function listHeaders(unsub) {
  return {
    'List-Unsubscribe': '<' + unsub + '>',
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
  };
}

function mailHtml(heading, paragraphs, links) {
  const copy = paragraphs.map((line) => '<p style="margin:0 0 12px">' + esc(line) + '</p>').join('');
  const actions = links.map((link) => (
    '<p style="margin:0 0 12px"><a href="' + esc(link.href) + '" style="color:#0b3a82">' + esc(link.label) + '</a></p>'
  )).join('');
  return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>' + esc(heading) + '</title></head>'
    + '<body style="margin:0;background:#ffffff;color:#102033;font-family:Georgia,ui-sans-serif,sans-serif;font-size:16px;line-height:1.5">'
    + '<div style="max-width:560px;margin:0 auto;padding:24px">'
    + '<h1 style="font-size:20px;line-height:1.3;margin:0 0 12px">' + esc(heading) + '</h1>'
    + copy + actions
    + '<p style="margin:16px 0 0">CIPHER — ' + esc(SITE) + '<br>Not financial advice.</p>'
    + '</div></body></html>';
}

function contractLabel(row) {
  const symbol = row.symbol ? '$' + row.symbol : '';
  const where = row.chain + ' ' + row.address;
  return symbol ? symbol + ' (' + where + ')' : where;
}

function confirmMessage(row, now) {
  const confirm = confirmLink(signWatchToken('c', row.id, now + caps().confirmMs));
  const unsub = unsubLink(signWatchToken('u', row.id, now + 400 * 24 * 60 * 60 * 1000));
  const label = contractLabel(row);
  const text = [
    'Confirm this CIPHER grade watch.',
    '',
    'After you confirm, we email you when the grade letter changes for ' + label + '.',
    'Nothing is watched until you open the link. It expires in 48 hours.',
    '',
    'Confirm: ' + confirm,
    '',
    'If you did not ask for this, ignore it, or unsubscribe:',
    unsub,
    '',
    'This is not a newsletter. The only later email is a grade letter change.',
    'CIPHER — ' + SITE,
    'Not financial advice.',
  ].join('\n');
  const html = mailHtml('Confirm this CIPHER grade watch', [
    'After you confirm, we email you when the grade letter changes for ' + label + '.',
    'Nothing is watched until you open the link. It expires in 48 hours.',
    'If you did not ask for this, ignore it. This is not a newsletter.',
  ], [
    { href: confirm, label: 'Confirm this grade watch' },
    { href: unsub, label: 'Unsubscribe' },
  ]);
  return {
    to: row.email,
    subject: 'Confirm your CIPHER grade watch',
    text,
    html,
    headers: listHeaders(unsub),
  };
}

function alertMessage(row, item, now) {
  const unsub = unsubLink(signWatchToken('u', row.id, Math.max(Number(row.exp) || 0, now + caps().keepMs)));
  const symbol = item.s ? '$' + item.s : (row.symbol ? '$' + row.symbol : 'This contract');
  const url = SITE + '/check/' + encodeURIComponent(item.c) + '/' + encodeURIComponent(item.a);
  const line = symbol + ' on ' + item.c + ' changed from ' + item.t + ' to ' + item.n + '.';
  const text = [
    line,
    '',
    url,
    '',
    'You asked for an email when this grade letter changes. This is that email.',
    'Unsubscribe (one click): ' + unsub,
    '',
    'CIPHER — ' + SITE,
    'Not financial advice.',
  ].join('\n');
  const html = mailHtml('CIPHER grade letter changed', [
    line,
    'You asked for an email when this grade letter changes. This is that email.',
  ], [
    { href: url, label: 'Open the grade' },
    { href: unsub, label: 'Unsubscribe' },
  ]);
  return {
    to: row.email,
    subject: 'CIPHER grade changed: ' + symbol + ' ' + item.t + ' to ' + item.n,
    text,
    html,
    headers: listHeaders(unsub),
  };
}

async function sendMessages(messages, idempotencyKey) {
  if (!messages.length) return { ok: true, status: 200 };
  const from = String(process.env.ALERTS_FROM || '').trim();
  const payload = messages.map((message) => ({
    from,
    to: [message.to],
    subject: message.subject,
    text: message.text,
    html: message.html,
    headers: message.headers,
  }));
  if (payload.length === 1) return postResend(resendRoot(), payload[0], idempotencyKey);
  const root = resendRoot();
  const url = root.endsWith('/emails') ? root + '/batch' : root + '/batch';
  return postResend(url, payload, idempotencyKey);
}

async function sendConfirm(row, now) {
  if (!(await takeSendSlot(now))) return { ok: false, status: 429 };
  const message = confirmMessage(row, now);
  return sendMessages([message], 'grade-confirm/' + row.id + '/' + now);
}

function clientIp(req) {
  const headers = (req && req.headers) || {};
  const forwarded = headers['x-forwarded-for'] || headers['X-Forwarded-For'] || '';
  const first = String(Array.isArray(forwarded) ? forwarded[0] : forwarded).split(',')[0].trim();
  if (first) return first.slice(0, 80);
  const remote = req && req.socket && req.socket.remoteAddress;
  return remote ? String(remote).slice(0, 80) : 'local';
}

function readJsonBody(req) {
  if (req && req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return Promise.resolve(req.body);
  if (req && typeof req.body === 'string') {
    try { return Promise.resolve(JSON.parse(req.body)); }
    catch (err) { return Promise.resolve({ _invalid: true }); }
  }
  if (!req || typeof req.on !== 'function') return Promise.resolve({});
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 4000) {
        finish({ _invalid: true });
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (size > 4000) return finish({ _invalid: true });
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return finish({});
      try { finish(JSON.parse(raw)); }
      catch (err) { finish({ _invalid: true }); }
    });
    req.on('error', () => finish({ _invalid: true }));
  });
}

async function createGradeWatch(input, opts) {
  const now = opts && Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
  if (!watchAlertsEnabled()) {
    return { status: 200, body: { ok: true, ready: false, stored: false, message: 'Grade watches are off.' } };
  }
  if (!input || input._invalid) {
    return { status: 400, body: { ok: false, stored: false, error: 'Enter an email and a contract.' } };
  }
  if (String(input.company || '').trim()) {
    return { status: 200, body: { ok: true, ready: true, stored: false, message: CONFIRM_MSG } };
  }
  const email = normalizeWatchEmail(input.email);
  const contract = parseContract(input.chain, input.address);
  if (!email) return { status: 400, body: { ok: false, stored: false, error: 'Enter a valid email.' } };
  if (!contract) return { status: 400, body: { ok: false, stored: false, error: 'Open a graded contract and try again.' } };
  const ip = opts && opts.ip ? String(opts.ip) : 'local';
  if (await rateLimited('i:' + ipKey(ip), caps().perIp, now)) {
    return { status: 429, body: { ok: false, stored: false, error: 'Too many tries from this network. Wait and try again.' } };
  }
  if (await rateLimited('e:' + emailKey(email), caps().perEmailHour, now)) {
    return { status: 429, body: { ok: false, stored: false, error: 'Too many tries for this email. Wait and try again.' } };
  }

  try {
    await sweepExpired(now);
    const id = watchId(email, contract.chain, contract.address);
    const existing = await loadRow(id);
    if (existing && existing.status === 'c' && existing.exp > now) {
      return { status: 200, body: { ok: true, ready: true, stored: false, message: CONFIRM_MSG } };
    }
    if (existing && existing.status === 'p' && now - Number(existing.lastMail || 0) < caps().resendMs) {
      return { status: 200, body: { ok: true, ready: true, stored: true, message: CONFIRM_MSG } };
    }
    if (!existing) {
      if (await hlenSubs() >= caps().total) {
        return { status: 429, body: { ok: false, stored: false, error: 'Grade watches are full right now. Nothing was saved.' } };
      }
      const owned = await liveIds(EMAILS, emailKey(email));
      if (owned.length >= caps().perEmail) {
        return { status: 429, body: { ok: false, stored: false, error: 'That email cannot take another watch right now.' } };
      }
      const watching = await liveIds(TOKENS, contract.chain + ':' + contract.address);
      if (watching.length >= caps().perToken) {
        return { status: 429, body: { ok: false, stored: false, error: 'This contract has too many watches right now. Nothing was saved.' } };
      }
    }
    const row = {
      id,
      email,
      status: 'p',
      chain: contract.chain,
      address: contract.address,
      letter: cleanLetter(input.letter),
      created: existing ? existing.created : now,
      exp: now + caps().confirmMs,
      symbol: cleanSymbol(input.symbol) || (existing && existing.symbol) || '',
      lastMail: now,
    };
    if (!existing) {
      const owned = await readIds(EMAILS, emailKey(email));
      owned.push(id);
      await writeIds(EMAILS, emailKey(email), owned);
      const watching = await readIds(TOKENS, contract.chain + ':' + contract.address);
      watching.push(id);
      await writeIds(TOKENS, contract.chain + ':' + contract.address, watching);
    }
    await saveRow(row);
    let mailed = { ok: false, status: 0 };
    try {
      mailed = await sendConfirm(row, now);
    } catch (err) {
      mailed = { ok: false, status: err && err.status };
      logSafe('send', mailed.status);
    }
    if (!mailed.ok) {
      await deleteRow(row);
      return {
        status: 200,
        body: { ok: true, ready: true, stored: false, emailed: false, message: 'The confirmation email could not be sent. Nothing was saved.' },
      };
    }
    return { status: 200, body: { ok: true, ready: true, stored: true, emailed: true, message: CONFIRM_MSG } };
  } catch (err) {
    logSafe('store', err && err.status);
    return { status: 502, body: { ok: false, stored: false, error: 'Storage failed. Nothing was saved.' } };
  }
}

function page(status, message) {
  const html = '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>CIPHER grade watch</title>'
    + '<meta name="robots" content="noindex"><meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<style>body{margin:0;min-height:100vh;background:#060810;color:#e4eef8;font-family:ui-monospace,monospace;font-size:16.5px;line-height:1.6;display:flex;align-items:center;justify-content:center}a{color:#00e5ff}h1{font-size:20px;color:#00e5ff;letter-spacing:.08em}</style>'
    + '</head><body><div style="max-width:32rem;padding:2rem"><h1>CIPHER</h1><p>'
    + esc(message) + '</p><p><a href="/check">ape check</a></p></div></body></html>';
  return { status, html };
}

async function confirmGradeWatch(token, nowMs) {
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  if (!watchAlertsEnabled()) return page(200, 'Grade watches are off. Nothing was changed.');
  const verified = verifyWatchToken(token, 'c', now);
  if (!verified) return page(400, 'That confirmation link is not valid, or it has expired.');
  try {
    const row = await loadRow(verified.id);
    if (!row || (row.exp && row.exp <= now)) {
      if (row) await deleteRow(row);
      return page(404, 'That confirmation link has expired. Open the check page and enter the email again.');
    }
    if (row.status !== 'c') {
      row.status = 'c';
      row.exp = now + caps().keepMs;
      await saveRow(row);
    }
    const name = row.symbol ? '$' + row.symbol : 'this contract';
    return page(200, 'You are watching ' + name + '. We email you when the grade letter changes. Every email has a one-click unsubscribe.');
  } catch (err) {
    logSafe('confirm', err && err.status);
    return page(502, 'Could not save that confirmation. Try the link again in a minute.');
  }
}

async function unsubscribeGradeWatch(token, nowMs) {
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  if (!watchAlertsEnabled()) return page(200, 'Grade watches are off. Nothing was changed.');
  const verified = verifyWatchToken(token, 'u', now);
  if (!verified) return page(400, 'That unsubscribe link is not valid.');
  try {
    const row = await loadRow(verified.id);
    if (row) await deleteRow(row);
    return page(200, 'You are unsubscribed. This grade watch will not email again.');
  } catch (err) {
    logSafe('unsub', err && err.status);
    return page(502, 'Could not update that watch. Try again in a minute.');
  }
}

function packEvent(item) {
  return JSON.stringify({
    c: item.c,
    a: item.a,
    s: item.s || '',
    t: item.t,
    n: item.n,
    at: item.at || 0,
  });
}

function unpackEvent(raw) {
  try {
    const item = JSON.parse(raw);
    const contract = parseContract(item && item.c, item && item.a);
    const thenLetter = cleanLetter(item && item.t);
    const nowLetter = cleanLetter(item && item.n);
    if (!contract || !thenLetter || !nowLetter || thenLetter === nowLetter) return null;
    return {
      c: contract.chain,
      a: contract.address,
      s: cleanSymbol(item.s),
      t: thenLetter,
      n: nowLetter,
      at: Number(item.at) || 0,
      raw,
    };
  } catch (err) {
    return null;
  }
}

function compactEvent(event) {
  if (!event || !event.then || !event.now) return null;
  const contract = parseContract(event.chain, event.address);
  const thenLetter = cleanLetter(event.then.letter);
  const nowLetter = cleanLetter(event.now.letter);
  if (!contract || !thenLetter || !nowLetter || thenLetter === nowLetter) return null;
  const at = Number(event.now.at != null ? event.now.at : event.then.at);
  return {
    c: contract.chain,
    a: contract.address,
    s: cleanSymbol(event.symbol),
    t: thenLetter,
    n: nowLetter,
    at: Number.isFinite(at) ? at : 0,
  };
}

async function readQueue() {
  if (useMemory()) return mem.queue.slice();
  const result = await kv(['LRANGE', QUEUE, '0', '-1']);
  return Array.isArray(result) ? result : [];
}

async function pushQueue(item) {
  const raw = packEvent(item);
  const max = caps().queue;
  const current = await readQueue();
  if (current.indexOf(raw) !== -1) return;
  if (useMemory()) {
    mem.queue.push(raw);
    while (mem.queue.length > max) mem.queue.shift();
    return;
  }
  await kv(['RPUSH', QUEUE, raw]);
  await kv(['LTRIM', QUEUE, String(-max), '-1']);
}

async function removeQueued(raw) {
  if (useMemory()) {
    const index = mem.queue.indexOf(raw);
    if (index >= 0) mem.queue.splice(index, 1);
    return;
  }
  await kv(['LREM', QUEUE, '1', raw]);
}

async function dueWatchers(item, now) {
  const member = item.c + ':' + item.a;
  const ids = await readIds(TOKENS, member);
  const due = [];
  const live = [];
  for (const id of ids) {
    const row = await loadRow(id);
    if (!row) continue;
    if (row.exp && row.exp <= now) {
      await deleteRow(row);
      continue;
    }
    live.push(id);
    if (row.status !== 'c' || row.letter === item.n) continue;
    if (!normalizeWatchEmail(row.email)) continue;
    due.push(row);
  }
  if (live.length !== ids.length) await writeIds(TOKENS, member, live);
  return due;
}

async function enqueueEvent(item, now) {
  const due = await dueWatchers(item, now);
  if (!due.length) return false;
  await pushQueue(item);
  return true;
}

async function deliverEvent(item, now) {
  const key = item.c + ':' + item.a + ':' + item.at + ':' + item.n;
  if (mem.sending.has(key)) return { sent: 0, kept: true };
  mem.sending.add(key);
  try {
    const due = await dueWatchers(item, now);
    const raw = packEvent(item);
    if (!due.length) {
      await removeQueued(raw);
      return { sent: 0, kept: false };
    }
    const room = [];
    for (const row of due) {
      if (!(await takeSendSlot(now))) break;
      room.push(row);
    }
    if (!room.length) return { sent: 0, kept: true };
    const messages = room.map((row) => alertMessage(row, item, now));
    const idempotencyKey = room.length === 1
      ? 'grade-alert/' + room[0].id + '/' + item.at + '/' + item.n
      : 'batch-grade-alert/' + item.c + '/' + item.a + '/' + item.at + '/' + item.n + '/'
        + crypto.createHash('sha256').update(room.map((row) => row.id).sort().join(',')).digest('hex').slice(0, 16);
    const mailed = await sendMessages(messages, idempotencyKey);
    if (!mailed.ok) return { sent: 0, kept: true };
    for (const row of room) {
      row.letter = item.n;
      row.lastMail = now;
      await saveRow(row);
    }
    if (room.length === due.length) await removeQueued(raw);
    return { sent: room.length, kept: room.length !== due.length };
  } catch (err) {
    logSafe('deliver', err && err.status);
    return { sent: 0, kept: true };
  } finally {
    mem.sending.delete(key);
  }
}

function armWaitUntil(promise) {
  try {
    const holder = globalThis[Symbol.for('@vercel/request-context')];
    const ctx = holder && typeof holder.get === 'function' ? holder.get() : holder;
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(promise);
      return true;
    }
  } catch (err) {
    return false;
  }
  return false;
}

function trackSend(promise) {
  const job = Promise.resolve(promise).catch(() => {});
  inflight = inflight.then(() => job);
  armWaitUntil(job);
  return job;
}

function flushGradeSends() {
  return inflight;
}

async function onGradeFlip(event, nowMs) {
  if (!watchAlertsEnabled()) return { queued: false };
  const item = compactEvent(event);
  if (!item) return { queued: false };
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  let queued = false;
  try {
    queued = await enqueueEvent(item, now);
  } catch (err) {
    logSafe('enqueue', err && err.status);
    return { queued: false };
  }
  if (!queued) return { queued: false };
  trackSend(deliverEvent(item, now));
  return { queued: true };
}

async function drainGradeWatches(nowMs) {
  if (!watchAlertsEnabled()) return { ran: false, sent: 0, left: 0 };
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  let sent = 0;
  try {
    await sweepExpired(now);
    const queued = await readQueue();
    for (let i = 0; i < queued.length && i < 3; i += 1) {
      const item = unpackEvent(queued[i]);
      if (!item) {
        await removeQueued(queued[i]);
        continue;
      }
      const result = await deliverEvent(item, now);
      sent += result.sent || 0;
      if (result.kept) break;
    }
    const left = (await readQueue()).length;
    return { ran: true, sent, left };
  } catch (err) {
    logSafe('drain', err && err.status);
    return { ran: true, sent, left: 0 };
  }
}

async function handleWatchPost(req, opts) {
  let input;
  try { input = await readJsonBody(req); }
  catch (err) { input = { _invalid: true }; }
  const now = opts && Number.isFinite(Number(opts.now)) ? Number(opts.now) : undefined;
  return createGradeWatch(input, { ip: clientIp(req), now });
}

async function handleWatchConfirm(token, nowMs) {
  return confirmGradeWatch(token, nowMs);
}

async function handleWatchUnsubscribe(req, token, confirm, nowMs) {
  const method = String((req && req.method) || 'GET').toUpperCase();
  if (method !== 'POST' && !confirm) {
    const safe = encodeURIComponent(String(token || ''));
    const html = '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>Unsubscribe — CIPHER</title>'
      + '<meta name="robots" content="noindex"><meta name="viewport" content="width=device-width,initial-scale=1">'
      + '<style>body{margin:0;min-height:100vh;background:#060810;color:#e4eef8;font-family:ui-monospace,monospace;font-size:16.5px;line-height:1.6;display:flex;align-items:center;justify-content:center}button{font:inherit;background:#00e5ff;color:#041018;border:0;padding:8px 14px;border-radius:4px;cursor:pointer}</style>'
      + '</head><body><form method="post" action="/api/alerts/unsubscribe?list=watch&amp;confirm=1&amp;token=' + safe + '">'
      + '<p>Stop grade-letter emails for this CIPHER watch.</p><button type="submit">unsubscribe</button></form></body></html>';
    return { status: 200, html };
  }
  return unsubscribeGradeWatch(token, nowMs);
}

function gradeWatchFormHtml(report) {
  if (!watchAlertsEnabled()) return '';
  const contract = report && parseContract(report.chain, report.address);
  if (!contract) return '';
  const letter = cleanLetter(report.letter);
  const symbol = cleanSymbol(report.symbol);
  return '<section class="card" id="grade-watch"><style>#grade-watch form{display:flex;flex-wrap:wrap;gap:8px;align-items:end}#grade-watch input[type=email]{flex:1;min-width:220px;background:var(--bg);border:1px solid var(--border2);color:var(--text);font-family:\'Share Tech Mono\',monospace;font-size:16.5px;padding:10px 12px;border-radius:4px}#grade-watch button{font-family:Orbitron,monospace;font-size:13px;letter-spacing:.1em;text-transform:uppercase;background:var(--accent);color:var(--on-accent);border:0;border-radius:4px;padding:10px 14px;cursor:pointer;font-weight:700}#grade-watch .form-note,#grade-watch-status{flex-basis:100%;margin:0}</style><h2>watch this grade</h2>'
    + '<p class="hint">Email me when this letter changes. We send a confirmation first. Nothing is watched until you open that link. No account and no marketing.</p>'
    + '<form id="grade-watch-form" action="/api/alerts?action=watch" method="post">'
    + '<div class="hp" aria-hidden="true"><label>company <input type="text" name="company" tabindex="-1" autocomplete="off"></label></div>'
    + '<input type="hidden" name="chain" value="' + esc(contract.chain) + '">'
    + '<input type="hidden" name="address" value="' + esc(contract.address) + '">'
    + '<input type="hidden" name="letter" value="' + esc(letter) + '">'
    + '<input type="hidden" name="symbol" value="' + esc(symbol) + '">'
    + '<label class="alert-field">email <input type="email" name="email" required maxlength="254" autocomplete="email" placeholder="you@example.com" aria-label="email"></label>'
    + '<button type="submit">email me</button>'
    + '<p class="form-note">We store the email address, this chain, and this contract, plus whether you confirmed and the last letter we emailed. We use that only to send the confirmation and a letter-change note. One-click unsubscribe is in every email. A confirmation expires in 48 hours. A confirmed watch expires in 180 days. Tries are counted for an hour as a hash of the network and of the email, not the raw address. The email is not written to server logs. <a href="/privacy.html#grade-watch">Privacy</a>. Not financial advice.</p>'
    + '<p id="grade-watch-status" role="status"></p></form>'
    + '<script>(function(){var form=document.getElementById("grade-watch-form");if(!form)return;form.addEventListener("submit",function(ev){ev.preventDefault();var status=document.getElementById("grade-watch-status");status.textContent="Sending the confirmation…";var body={email:form.email.value,chain:form.chain.value,address:form.address.value,letter:form.letter.value,symbol:form.symbol.value,company:form.company?form.company.value:""};fetch("/api/alerts?action=watch",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)}).then(function(res){return res.json();}).then(function(data){status.textContent=(data&&(data.message||data.error))||"Done."}).catch(function(){status.textContent="Could not reach CIPHER. Nothing was saved."});});})();</script></section>';
}

module.exports = {
  watchAlertsEnabled,
  gradeWatchFormHtml,
  normalizeWatchEmail,
  signWatchToken,
  verifyWatchToken,
  createGradeWatch,
  confirmGradeWatch,
  unsubscribeGradeWatch,
  onGradeFlip,
  drainGradeWatches,
  flushGradeSends,
  resetGradeWatchMemory,
  clearWatchRates,
  setWatchCapsForTests,
  handleWatchPost,
  handleWatchConfirm,
  handleWatchUnsubscribe,
  DEFAULT_CAPS,
};
