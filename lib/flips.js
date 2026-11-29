'use strict';

// Grade flips are receipts Ape Check already produced. This file stores that
// letter, score, and checks. It does not score, and it does not call CoinGecko.
//
// Upstash keys (free tier, capped):
//   flip:v1:{chain}:{address}  first and latest snapshot
//   flip:v1:tokens             zset of those tokens, score is the snapshot time, cap 200
//   flip:v1:log                grade-change events, newest first, cap 80

const { esc } = require('./http-util');
const { kvConfig, alertsReady } = require('./alerts-ready');
const { redisCmd, redisPipeline } = require('./store');
const { LETTERS, letterColor } = require('./grade');
const { fmtMoney, fmtPrice } = require('./format');
const { shell, SITE } = require('./chrome');
const { creditShare } = require('./share');

const TOKEN_CAP = 200;
const LOG_CAP = 80;
const TOKEN_INDEX = 'flip:v1:tokens';
const LOG_KEY = 'flip:v1:log';

const CHECK_LABEL = {
  honeypot: 'sell',
  mintable: 'mint',
  owner: 'owner',
  tax: 'tax',
  liquidity: 'liquidity',
  lp: 'lp',
  holders: 'holders',
  age: 'age',
  dump: '24h',
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const TITLE = 'Grade Flips — Ape Check grade changes — CIPHER';
const DESCRIPTION = 'Tokens whose Ape Check grade later changed. Each row is the earlier receipt beside the later letter, plus liquidity and price since the first snapshot. Public data, not a prediction.';

const memory = {
  tokens: new Map(),
  order: [],
  log: [],
};

function resetFlipsMemory() {
  memory.tokens.clear();
  memory.order = [];
  memory.log = [];
}

function useRedis() {
  if (process.env.APE_STORE === 'memory') return false;
  return Boolean(kvConfig());
}

function finite(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function tokenKey(member) {
  return 'flip:v1:' + member;
}

function snapshotFromReport(report, at) {
  if (!report || !report.chain || !report.address || !report.letter) return null;
  const checks = [];
  (Array.isArray(report.checks) ? report.checks : []).forEach((row) => {
    if (!row || checks.length >= 12) return;
    const id = String(row.id || '').slice(0, 24);
    const status = row.status === 'pass' || row.status === 'fail' || row.status === 'unknown' ? row.status : '';
    if (!id || !status) return;
    checks.push({ id, status });
  });
  const coinId = String(report.coinId || '').trim().toLowerCase();
  return {
    chain: String(report.chain).slice(0, 16),
    address: String(report.address).slice(0, 120),
    symbol: String(report.symbol || '').replace(/^\$/, '').slice(0, 16),
    name: String(report.name || '').slice(0, 80),
    coinId: /^[a-z0-9-]{1,80}$/.test(coinId) ? coinId : '',
    letter: String(report.letter).slice(0, 3),
    score: Number.isFinite(Number(report.score)) ? Math.round(Number(report.score)) : null,
    checks,
    liq: finite(report.liquidityUsd),
    px: finite(report.priceUsd),
    at,
  };
}

function planFlip(prev, snap) {
  if (!snap || !snap.chain || !snap.address || !snap.letter) return { action: 'skip' };
  const member = snap.chain + ':' + snap.address;
  const key = tokenKey(member);
  if (!prev || !prev.latest || !prev.latest.letter) {
    const record = { first: clone(snap), latest: clone(snap) };
    return {
      action: 'insert',
      member,
      record,
      commands: [
        ['SET', key, JSON.stringify(record)],
        ['ZADD', TOKEN_INDEX, String(snap.at), member],
        ['ZCARD', TOKEN_INDEX],
      ],
    };
  }
  if (prev.latest.letter === snap.letter) return { action: 'skip', member };
  const first = prev.first && prev.first.letter ? prev.first : prev.latest;
  const record = { first: clone(first), latest: clone(snap) };
  const event = {
    chain: snap.chain,
    address: snap.address,
    symbol: snap.symbol || first.symbol || '',
    name: snap.name || first.name || '',
    coinId: snap.coinId || first.coinId || '',
    then: clone(prev.latest),
    now: clone(snap),
    first: { letter: first.letter, at: first.at, liq: first.liq, px: first.px },
  };
  return {
    action: 'change',
    member,
    record,
    event,
    commands: [
      ['SET', key, JSON.stringify(record)],
      ['ZADD', TOKEN_INDEX, String(snap.at), member],
      ['LPUSH', LOG_KEY, JSON.stringify(event)],
      ['LTRIM', LOG_KEY, '0', String(LOG_CAP - 1)],
    ],
  };
}

function trimSpan(count) {
  const n = Number(count);
  if (!Number.isFinite(n) || n <= TOKEN_CAP) return null;
  return { start: 0, end: n - TOKEN_CAP - 1 };
}

function applyMemory(plan) {
  if (!plan || plan.action === 'skip') return;
  memory.tokens.set(plan.member, plan.record);
  memory.order = memory.order.filter((id) => id !== plan.member);
  memory.order.push(plan.member);
  while (memory.order.length > TOKEN_CAP) {
    const old = memory.order.shift();
    memory.tokens.delete(old);
  }
  if (plan.action === 'change' && plan.event) {
    memory.log.unshift(plan.event);
    if (memory.log.length > LOG_CAP) memory.log.length = LOG_CAP;
  }
}

function parseRecord(raw) {
  try {
    const row = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!row || !row.first || !row.latest || !row.latest.letter) return null;
    return row;
  } catch (err) {
    return null;
  }
}

function parseEvent(raw) {
  try {
    const row = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!row || !row.chain || !row.address || !row.then || !row.now || !row.first) return null;
    if (!row.then.letter || !row.now.letter) return null;
    return row;
  } catch (err) {
    return null;
  }
}

function dedupeEvents(events) {
  const seen = new Set();
  return events.filter((event) => {
    const thenAt = event.then && event.then.at;
    const id = event.chain + ':' + event.address + ':' + event.then.letter + ':' + event.now.letter + ':' + thenAt;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

async function trimTokens(count) {
  const span = trimSpan(count);
  if (!span) return;
  const listed = await redisCmd(['ZRANGE', TOKEN_INDEX, String(span.start), String(span.end)]);
  const members = listed.ok && Array.isArray(listed.result)
    ? listed.result.filter((member) => typeof member === 'string' && member)
    : [];
  const commands = members.map((member) => ['DEL', tokenKey(member)]);
  commands.push(['ZREMRANGEBYRANK', TOKEN_INDEX, String(span.start), String(span.end)]);
  await redisPipeline(commands);
  members.forEach((member) => {
    memory.tokens.delete(member);
    memory.order = memory.order.filter((id) => id !== member);
  });
}

async function noteFlip(report, nowMs) {
  const at = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const snap = snapshotFromReport(report, at);
  if (!snap) return { action: 'skip' };
  const member = snap.chain + ':' + snap.address;
  let prev = null;
  if (useRedis()) {
    const got = await redisCmd(['GET', tokenKey(member)]);
    if (!got.ok) return { action: 'skip', reason: 'redis' };
    if (got.result != null && got.result !== '') {
      prev = parseRecord(got.result);
      if (!prev) return { action: 'skip', reason: 'corrupt' };
    }
  } else {
    prev = memory.tokens.get(member) || null;
  }
  const plan = planFlip(prev, snap);
  if (plan.action === 'skip') return plan;
  applyMemory(plan);
  if (useRedis()) {
    const results = await redisPipeline(plan.commands);
    if (plan.action === 'insert' && results) await trimTokens(results[2]);
  }
  if (plan.action === 'change') await enqueueGradeWatch(plan.event);
  return plan;
}

async function enqueueGradeWatch(event) {
  try {
    await require('./grade-watch').onGradeFlip(event);
  } catch (err) {
    // The letter is already stored. A missed alert stays queued for the daily run.
  }
}

async function listFlips() {
  if (useRedis()) {
    const got = await redisCmd(['LRANGE', LOG_KEY, '0', String(LOG_CAP - 1)]);
    if (got.ok && Array.isArray(got.result)) {
      return dedupeEvents(got.result.map(parseEvent).filter(Boolean));
    }
  }
  return dedupeEvents(memory.log.slice());
}

function peekToken(chain, address) {
  return memory.tokens.get(String(chain) + ':' + String(address)) || null;
}

async function readFlipRecord(chain, address) {
  const member = String(chain || '') + ':' + String(address || '');
  if (useRedis()) {
    const got = await redisCmd(['GET', tokenKey(member)]);
    if (got.ok && got.result != null && got.result !== '') {
      const row = parseRecord(got.result);
      if (row) return row;
    }
  }
  return memory.tokens.get(member) || null;
}

function letterRank(letter) {
  const idx = LETTERS.findIndex((row) => row[1] === letter);
  if (idx >= 0) return LETTERS.length - idx;
  if (letter === 'F') return 0;
  return -1;
}

function flipDirection(thenLetter, nowLetter) {
  const before = letterRank(thenLetter);
  const after = letterRank(nowLetter);
  if (after < before) return 'down';
  if (after > before) return 'up';
  return 'flat';
}

function hasUnknown(checks) {
  return Array.isArray(checks) && checks.some((row) => row && row.status === 'unknown');
}

function unknownNote(event) {
  const thenU = hasUnknown(event.then && event.then.checks);
  const nowU = hasUnknown(event.now && event.now.checks);
  if (thenU && nowU) return 'earlier and later receipts';
  if (thenU) return 'earlier receipt';
  if (nowU) return 'later receipt';
  return '';
}

function failedText(checks) {
  const names = (checks || [])
    .filter((row) => row && row.status === 'fail')
    .map((row) => CHECK_LABEL[row.id] || row.id);
  if (!names.length) return 'no failed checks';
  return 'failed: ' + names.join(', ');
}

function fmtDate(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n)) return '';
  const date = new Date(n);
  return date.getUTCDate() + ' ' + MONTHS[date.getUTCMonth()] + ' ' + date.getUTCFullYear();
}

function pctChange(from, to) {
  const a = Number(from);
  const b = Number(to);
  if (!Number.isFinite(a) || !Number.isFinite(b) || a === 0) return null;
  return ((b - a) / Math.abs(a)) * 100;
}

function fmtChange(n) {
  if (n == null || !Number.isFinite(n)) return 'n/a';
  const sign = n > 0 ? '+' : '';
  return sign + n.toFixed(2) + '%';
}

function spanText(from, to, format) {
  const left = format(from);
  const right = format(to);
  if (left === 'n/a' && right === 'n/a') return 'n/a';
  const pct = fmtChange(pctChange(from, to));
  const body = left + ' → ' + right;
  return pct === 'n/a' ? body : body + ' (' + pct + ')';
}

function directionOf(query) {
  const dir = String((query && query.dir) || '').toLowerCase();
  if (dir === 'down' || dir === 'up') return dir;
  return '';
}

function checkHref(event) {
  return '/check/' + encodeURIComponent(event.chain) + '/' + encodeURIComponent(event.address);
}

function coinHref(id) {
  const value = String(id || '').trim().toLowerCase();
  if (!/^[a-z0-9-]{1,80}$/.test(value)) return '';
  return '/coin/' + value;
}

function symbolText(event) {
  const sym = String(event.symbol || '').replace(/^\$/, '');
  if (sym) return '$' + sym;
  const addr = String(event.address || '');
  if (addr.length <= 10) return addr || 'token';
  return addr.slice(0, 4) + '…' + addr.slice(-4);
}

function pageCss() {
  return `<style>
.flip-chips{display:flex;gap:8px;flex-wrap:wrap;margin:0 0 1rem}
.flip-chips a{font-family:Orbitron,monospace;font-size:13px;letter-spacing:.08em;text-transform:uppercase;text-decoration:none;border:1px solid var(--border2);color:#c9d4e6;padding:8px 12px;border-radius:4px;min-height:44px;display:inline-flex;align-items:center}
.flip-chips a:hover,.flip-chips a.on{color:#00e5ff;border-color:#00e5ff}
.flip-list{display:grid;gap:10px}
.flip-row{background:var(--surface);border:1px solid var(--border2);border-radius:8px;padding:12px 14px}
.flip-top{display:flex;justify-content:space-between;gap:8px;align-items:baseline;flex-wrap:wrap}
.flip-sym{font-family:Orbitron,monospace;font-size:18px;color:#e8eef8;text-decoration:none;letter-spacing:.04em}
.flip-sym:hover{color:#00e5ff}
.flip-sub{color:#c9d4e6;font-size:15px}
.flip-badge{font-family:Orbitron,monospace;font-size:12px;letter-spacing:.06em;text-transform:uppercase;background:#ffb400;color:#041018;border-radius:2px;padding:3px 6px;font-weight:700}
.flip-where{color:#e4eef8;font-size:15px}
.flip-dir{font-family:Orbitron,monospace;font-size:13px;letter-spacing:.08em;text-transform:uppercase}
.flip-dir.down{color:#ff3355}
.flip-dir.up{color:#00ff99}
.flip-grades{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:8px}
.flip-grade{background:#060810;border:1px solid #243050;border-radius:6px;padding:8px 10px}
.flip-k{display:block;font-size:13px;letter-spacing:.12em;text-transform:uppercase;color:#a8b8d4;font-weight:400}
.flip-letter{font-family:Orbitron,monospace;font-size:32px;font-weight:700;line-height:1.1}
.flip-date{color:#e4eef8;font-size:16px}
.flip-fail{color:#c9d4e6;font-size:15px;line-height:1.45;margin-top:4px}
.flip-metrics{display:grid;gap:4px;margin-top:8px;color:#e4eef8;font-size:16.5px;line-height:1.5}
.flip-metrics b{font-weight:400;color:#a8b8d4;letter-spacing:.08em;text-transform:uppercase;font-size:12px;margin-right:6px}
.flip-links{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}
.flip-empty{background:var(--surface);border:1px solid var(--border2);border-radius:8px;padding:1rem 1.1rem;color:#e4eef8;font-size:16.5px;line-height:1.65}
.flip-empty p{margin:0 0 .7rem}
.flip-empty p:last-child{margin:0}
.flip-note{margin-top:1rem;color:#c9d4e6;font-size:16px;line-height:1.6}
.flip-first{margin-top:8px;color:#c9d4e6;font-size:15px}
@media(max-width:600px){.flip-grades{grid-template-columns:1fr}}
</style>`;
}

function gradeBlock(kicker, snap) {
  const letter = snap && snap.letter ? snap.letter : '?';
  const color = letterColor(letter);
  return '<div class="flip-grade"><span class="flip-k">' + esc(kicker) + '</span>'
    + '<div class="flip-letter" style="color:' + esc(color) + '">' + esc(letter) + '</div>'
    + '<div class="flip-date">' + esc(fmtDate(snap && snap.at)) + '</div>'
    + '<div class="flip-fail">' + esc(failedText(snap && snap.checks)) + '</div></div>';
}

function rowHtml(event) {
  const dir = flipDirection(event.then && event.then.letter, event.now && event.now.letter);
  const dirLabel = dir === 'down' ? 'flipped down' : dir === 'up' ? 'flipped up' : 'letter changed';
  const note = unknownNote(event);
  const badge = note
    ? '<span class="flip-badge">incomplete check</span> <span class="flip-where">' + esc(note) + '</span>'
    : '';
  const coin = coinHref(event.coinId);
  const coinLink = coin
    ? '<a class="btn" href="' + esc(coin) + '">coin page</a>'
    : '';
  const firstDiff = event.first && event.then && event.first.at !== event.then.at;
  const firstLine = firstDiff
    ? '<p class="flip-first">First receipt ' + esc(event.first.letter || '') + ' · ' + esc(fmtDate(event.first.at)) + '</p>'
    : '';
  const name = event.name ? ' · ' + event.name : '';
  return '<article class="flip-row">'
    + '<div class="flip-top"><div><a class="flip-sym" rel="nofollow" href="' + esc(checkHref(event)) + '">' + esc(symbolText(event)) + '</a>'
    + '<div class="flip-sub">' + esc(event.chain || '') + esc(name) + '</div></div>'
    + '<div>' + badge + (badge ? ' ' : '') + '<span class="flip-dir ' + esc(dir) + '">' + esc(dirLabel) + '</span></div></div>'
    + '<div class="flip-grades">' + gradeBlock('then', event.then) + gradeBlock('now', event.now) + '</div>'
    + firstLine
    + '<div class="flip-metrics"><div><b>liquidity since first</b> ' + esc(spanText(event.first && event.first.liq, event.now && event.now.liq, fmtMoney)) + '</div>'
    + '<div><b>price since first</b> ' + esc(spanText(event.first && event.first.px, event.now && event.now.px, fmtPrice)) + '</div></div>'
    + '<div class="flip-links"><a class="btn" rel="nofollow" href="' + esc(checkHref(event)) + '">ape check</a>' + coinLink + '</div>'
    + '</article>';
}

function emptyHtml(dir, total) {
  if (!total) {
    return '<div class="flip-empty">'
      + '<p>No grade changes are recorded yet.</p>'
      + '<p>Ape Check stores a snapshot when it grades a contract, and writes another only when that letter changes. This board lists those changes, newest first: the earlier grade and its date, the later grade, and how liquidity and price moved since the first snapshot. An incomplete check means a line on that receipt was unknown.</p>'
      + '<p>It is not a price-call scorecard. A letter change is not a prediction. <a href="/check">Open Ape Check</a> to grade a contract.</p>'
      + '</div>';
  }
  const which = dir === 'down' ? 'Flipped down means the later letter is worse.' : 'Flipped up means the later letter is better.';
  return '<div class="flip-empty"><p>No rows in this filter. ' + which + ' <a href="/flips">Show every flip</a>.</p></div>';
}

function chipsHtml(dir) {
  function chip(href, id, label) {
    const on = dir === id ? ' class="on"' : '';
    return '<a href="' + href + '"' + on + '>' + label + '</a>';
  }
  return '<nav class="flip-chips" aria-label="flip direction">'
    + chip('/flips', '', 'all')
    + chip('/flips?dir=down', 'down', 'flipped down')
    + chip('/flips?dir=up', 'up', 'flipped up')
    + '</nav>';
}

function renderFlipsHtml(events, query) {
  const dir = directionOf(query);
  const all = Array.isArray(events) ? events : [];
  const rows = dir
    ? all.filter((event) => flipDirection(event.then && event.then.letter, event.now && event.now.letter) === dir)
    : all;
  const body = chipsHtml(dir)
    + (rows.length ? '<div class="flip-list">' + rows.map(rowHtml).join('') + '</div>' : emptyHtml(dir, all.length))
    + '<p class="flip-note">Grades are snapshots from public data, not audits or financial advice. This board is not a price-call scorecard.</p>';
  const title = dir === 'down'
    ? 'Grade flips down — CIPHER'
    : dir === 'up'
      ? 'Grade flips up — CIPHER'
      : TITLE;
  const share = creditShare('Grade flips: earlier Ape Check receipt vs the later letter. Not a price call.', SITE + '/flips');
  return shell({
    title,
    heading: 'grade flips',
    description: DESCRIPTION,
    path: '/flips',
    canonical: SITE + '/flips',
    pageUrl: SITE + '/flips',
    image: SITE + '/og/flips.png',
    active: 'flips',
    alertsReady: alertsReady(),
    robots: dir ? 'noindex, follow' : 'index, follow',
    shareText: share,
    lede: 'Tokens whose Ape Check letter later changed. The earlier receipt sits next to the later one. Liquidity and price are the move since the first snapshot. Not a prediction.',
    extraHead: pageCss() + '<meta name="twitter:image:alt" content="' + esc(TITLE) + '">',
    body,
  });
}

async function renderFlipsPage(query) {
  let events = [];
  try { events = await listFlips(); }
  catch (err) { events = []; }
  return {
    status: 200,
    html: renderFlipsHtml(events, query),
    cacheControl: 'public, max-age=60, s-maxage=120, stale-while-revalidate=300',
  };
}

module.exports = {
  TOKEN_CAP,
  LOG_CAP,
  noteFlip,
  listFlips,
  planFlip,
  trimSpan,
  peekToken,
  readFlipRecord,
  resetFlipsMemory,
  renderFlipsHtml,
  renderFlipsPage,
  flipDirection,
  letterRank,
};
