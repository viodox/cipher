'use strict';

// Grade of the Day reads receipts Ape Check already cached. It does not
// score, and it does not call CoinGecko, DexScreener, or GoPlus.
//
// Upstash keys (free tier):
//   gotd:v1:YYYY-MM-DD   the locked pick for that Eastern Time day
//   gotd:v1:history      one compact row per pick, newest first, cap 60

const { esc } = require('./http-util');
const { kvConfig, alertsReady } = require('./alerts-ready');
const { redisCmd } = require('./store');
const { hashString } = require('./grade');
const { fmtMoney } = require('./format');
const { shell, SITE } = require('./chrome');
const { creditShare } = require('./share');
const { normalizeChain, canonicalAddress, validAddress } = require('./chains');
const { listCachedGradeReports } = require('./ape');

const FRESH_MS = 6 * 60 * 60 * 1000;
const HISTORY_CAP = 60;
const REPEAT_DAYS = 14;
const PICK_TTL_SEC = 40 * 24 * 60 * 60;
const CHECK_IDS = ['honeypot', 'mintable', 'owner', 'tax', 'liquidity', 'lp', 'holders', 'age', 'dump'];
const LETTER_RE = /^(A\+|A|A-|B\+|B|B-|C\+|C|C-|D\+|D|D-|F)$/;

const memory = { picks: new Map(), history: [] };

function resetTodayMemory() {
  memory.picks.clear();
  memory.history = [];
}

function useRedis() {
  if (process.env.APE_STORE === 'memory') return false;
  return Boolean(kvConfig());
}

function clone(value) {
  if (value == null) return null;
  return JSON.parse(JSON.stringify(value));
}

function etDate(ms) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(ms));
  const get = (type) => parts.find((part) => part.type === type).value;
  return get('year') + '-' + get('month') + '-' + get('day');
}

function shiftEtDate(date, days) {
  const noon = Date.parse(String(date || '') + 'T12:00:00Z');
  if (!Number.isFinite(noon)) return '';
  return etDate(noon + days * 86400000);
}

function liquidityNumber(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function memberOf(report) {
  const chain = normalizeChain(report && report.chain);
  if (!chain) return '';
  return chain.slug + ':' + canonicalAddress(chain, report.address);
}

function completeChecks(checks) {
  if (!Array.isArray(checks) || checks.length !== CHECK_IDS.length) return false;
  const seen = new Set();
  for (let i = 0; i < checks.length; i++) {
    const row = checks[i];
    if (!row || CHECK_IDS.indexOf(row.id) === -1 || seen.has(row.id)) return false;
    if (row.status !== 'pass' && row.status !== 'fail') return false;
    if (!String(row.label || '').trim()) return false;
    seen.add(row.id);
  }
  return seen.size === CHECK_IDS.length;
}

function qualificationError(report, now) {
  if (!report || report.ok === false) return 'incomplete';
  const chain = normalizeChain(report.chain);
  if (!chain) return 'incomplete';
  const address = canonicalAddress(chain, report.address);
  if (!validAddress(chain, address)) return 'incomplete';
  if (!LETTER_RE.test(String(report.letter || ''))) return 'incomplete';
  const score = Number(report.score);
  if (!Number.isFinite(score) || score < 0 || score > 100) return 'incomplete';
  if (!String(report.symbol || '').trim() || !String(report.name || '').trim()) return 'incomplete';
  if (String(report.name).trim() === 'Unknown token') return 'suspect';
  const unknown = Number(report.unknown) || 0;
  if (unknown > 0 || String(report.unverified || '').trim()) return 'unverified';
  if (!completeChecks(report.checks)) return 'incomplete';
  if (liquidityNumber(report.liquidityUsd) == null) return 'incomplete';
  if (report.thinPool || report.priceFromCg || report.priceUnchecked) return 'suspect';
  if (Number(report.rejectedPools) > 0) return 'suspect';
  const at = Date.parse(report.updatedAt);
  const clock = Number.isFinite(now) ? now : Date.now();
  if (!Number.isFinite(at)) return 'stale';
  const age = clock - at;
  if (age < -5 * 60 * 1000 || age > FRESH_MS) return 'stale';
  return '';
}

function whyFromReceipt(report) {
  const checks = Array.isArray(report && report.checks) ? report.checks : [];
  const failed = checks.filter((row) => row && row.status === 'fail');
  const sentences = [];
  const verdicts = Array.isArray(report && report.verdicts) ? report.verdicts : [];
  const verdict = verdicts.find((line) => typeof line === 'string' && line.trim());
  if (verdict) {
    const text = verdict.trim();
    sentences.push(/[.!?]$/.test(text) ? text : text + '.');
  }
  if (failed.length) {
    const bits = failed.map((row) => {
      const label = String(row.label || row.id || '').trim();
      const detail = String(row.detail || '').trim().replace(/\.$/, '');
      if (!label) return '';
      return detail ? label + ' (' + detail + ')' : label;
    }).filter(Boolean);
    if (bits.length) sentences.push('Failed on this receipt: ' + bits.join('; ') + '.');
  } else if (!verdict && checks.some((row) => row && row.status === 'pass')) {
    sentences.push('Every check on this receipt passed.');
  }
  const liquidity = liquidityNumber(report && report.liquidityUsd);
  if (liquidity != null) sentences.push('Liquidity on the receipt is ' + fmtMoney(liquidity) + '.');
  return sentences.join(' ');
}

function pickCandidate(reports, date, blocked, now) {
  const ready = [];
  const seen = new Set();
  (Array.isArray(reports) ? reports : []).forEach((report) => {
    if (qualificationError(report, now)) return;
    const member = memberOf(report);
    if (!member || seen.has(member)) return;
    if (blocked && blocked.has(member)) return;
    seen.add(member);
    ready.push(report);
  });
  ready.sort((a, b) => {
    const left = memberOf(a);
    const right = memberOf(b);
    const ha = hashString(String(date) + '|' + left);
    const hb = hashString(String(date) + '|' + right);
    if (ha !== hb) return ha < hb ? -1 : 1;
    if (left < right) return -1;
    if (left > right) return 1;
    return 0;
  });
  return ready[0] || null;
}

function snapshot(report, date, now) {
  const chain = normalizeChain(report.chain);
  const address = canonicalAddress(chain, report.address);
  const checks = report.checks.map((row) => ({
    id: String(row.id),
    label: String(row.label).slice(0, 80),
    status: row.status,
    detail: String(row.detail || '').slice(0, 240),
  }));
  const verdicts = (Array.isArray(report.verdicts) ? report.verdicts : [])
    .filter((line) => typeof line === 'string' && line.trim())
    .slice(0, 4)
    .map((line) => line.trim().slice(0, 400));
  const record = {
    date,
    chain: chain.slug,
    chainName: String(report.chainName || chain.name).slice(0, 40),
    address,
    symbol: String(report.symbol || '').replace(/^\$/, '').slice(0, 16),
    name: String(report.name || '').slice(0, 80),
    letter: String(report.letter).slice(0, 3),
    score: Number(report.score),
    checks,
    verdicts,
    liquidityUsd: liquidityNumber(report.liquidityUsd),
    updatedAt: String(report.updatedAt),
    pickedAt: new Date(now).toISOString(),
  };
  record.why = whyFromReceipt(record);
  return record;
}

function compactHistory(record) {
  return {
    date: record.date,
    chain: record.chain,
    address: record.address,
    symbol: record.symbol,
    name: record.name,
    letter: record.letter,
    score: record.score,
  };
}

function parseHistory(raw) {
  try {
    const row = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!row || !/^\d{4}-\d{2}-\d{2}$/.test(String(row.date || ''))) return null;
    if (!row.chain || !row.address || !row.letter) return null;
    return compactHistory(row);
  } catch (err) {
    return null;
  }
}

function parseStored(raw, date) {
  try {
    const row = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!row || row.date !== date || !row.chain || !row.address || !row.letter) return null;
    if (!Array.isArray(row.checks) || !row.checks.length) return null;
    return row;
  } catch (err) {
    return null;
  }
}

function blockedMembers(history, date) {
  const window = new Set();
  for (let i = 1; i <= REPEAT_DAYS; i++) window.add(shiftEtDate(date, -i));
  const blocked = new Set();
  (history || []).forEach((row) => {
    if (!row || !window.has(row.date)) return;
    blocked.add(row.chain + ':' + row.address);
  });
  return blocked;
}

function pastHistory(rows, date) {
  return (rows || []).filter((row) => row && row.date && row.date !== date);
}

async function readHistory() {
  if (!useRedis()) return memory.history.slice();
  const got = await redisCmd(['LRANGE', 'gotd:v1:history', '0', String(HISTORY_CAP - 1)]);
  if (!got.ok || !Array.isArray(got.result)) return memory.history.slice();
  const rows = [];
  const seen = new Set();
  got.result.forEach((raw) => {
    const row = parseHistory(raw);
    if (!row) return;
    const id = row.date + '|' + row.chain + ':' + row.address;
    if (seen.has(id)) return;
    seen.add(id);
    rows.push(row);
  });
  return rows;
}

async function readStored(date) {
  if (!useRedis()) return clone(memory.picks.get(date));
  const got = await redisCmd(['GET', 'gotd:v1:' + date]);
  if (!got.ok || got.result == null || got.result === '') return null;
  return parseStored(got.result, date);
}

async function savePick(date, record) {
  const compact = compactHistory(record);
  if (!useRedis()) {
    if (!memory.picks.has(date)) {
      memory.picks.set(date, clone(record));
      memory.history = [compact].concat(memory.history.filter((row) => row.date !== date)).slice(0, HISTORY_CAP);
    }
    return clone(memory.picks.get(date));
  }
  const set = await redisCmd(['SET', 'gotd:v1:' + date, JSON.stringify(record), 'NX', 'EX', String(PICK_TTL_SEC)]);
  if (set.ok && set.result != null) {
    await redisCmd(['LPUSH', 'gotd:v1:history', JSON.stringify(compact)]);
    await redisCmd(['LTRIM', 'gotd:v1:history', '0', String(HISTORY_CAP - 1)]);
    memory.picks.set(date, clone(record));
    return clone(record);
  }
  const existing = await readStored(date);
  if (existing) {
    memory.picks.set(date, existing);
    return existing;
  }
  return clone(record);
}

async function loadGradeOfDay(opts) {
  const now = opts && Number.isFinite(opts.now) ? opts.now : Date.now();
  const date = etDate(now);
  const history = await readHistory();
  const stored = await readStored(date);
  if (stored) {
    return { date, pick: stored, history: pastHistory(history, date), empty: false, reason: '' };
  }
  const reports = opts && Array.isArray(opts.reports) ? opts.reports : await listCachedGradeReports();
  const blocked = blockedMembers(history, date);
  const picked = pickCandidate(reports, date, blocked, now);
  if (!picked) {
    const fresh = (reports || []).some((report) => !qualificationError(report, now));
    return {
      date,
      pick: null,
      history: pastHistory(history, date),
      empty: true,
      reason: fresh ? 'repeat' : 'none',
    };
  }
  const record = snapshot(picked, date, now);
  const saved = await savePick(date, record);
  const nextHistory = await readHistory();
  return {
    date,
    pick: saved || record,
    history: pastHistory(nextHistory, date),
    empty: false,
    reason: '',
  };
}

function pageCss() {
  return `<style>
.grade-hero{display:flex;align-items:center;gap:18px;margin:0 0 1rem}
.grade-letter{font-family:Orbitron,monospace;font-weight:900;font-size:108px;line-height:.85;letter-spacing:-.04em}
.grade-sym{font-family:Orbitron,monospace;font-size:28px;color:var(--text);letter-spacing:.06em}
.grade-meta{color:var(--secondary);font-size:16px;margin-top:6px;line-height:1.6}
.why{border-left:3px solid var(--accent);padding:8px 12px;margin:0 0 12px;color:var(--ink);font-size:16.5px;line-height:1.6}
.receipt{list-style:none;display:grid;gap:6px;margin:0}
.receipt li{display:grid;grid-template-columns:minmax(140px,190px) 84px 1fr;gap:8px;align-items:baseline;background:var(--bg);border:1px solid var(--border);border-radius:6px;padding:8px 10px;font-size:16px;line-height:1.6}
.receipt b{font-weight:400;letter-spacing:.08em;text-transform:uppercase;font-size:11px}
.receipt .pass b{color:var(--pos)}.receipt .fail b{color:var(--neg)}
.receipt em{font-style:normal;color:var(--secondary)}
.liq{margin:.4rem 0 1rem;color:var(--ink);font-size:16.5px}
.board a.row{display:grid;grid-template-columns:72px 1fr auto;gap:10px;align-items:center;text-decoration:none;color:inherit;padding:10px 4px;border-bottom:1px solid var(--border)}
.board a.row:hover{color:var(--accent)}
.board .letter{font-family:Orbitron,monospace;font-size:22px;font-weight:700}
.empty-day{background:var(--surface);border:1px solid var(--border2);border-radius:8px;padding:1rem 1.1rem;color:var(--ink);font-size:16.5px;line-height:1.6}
.today-foot{margin-top:1rem;font-size:15px;color:var(--secondary);line-height:1.6}
@media(max-width:700px){.grade-letter{font-size:76px}.receipt li{grid-template-columns:1fr;gap:2px}}
</style>`;
}

function receiptHtml(checks) {
  return '<ul class="receipt">' + (checks || []).map((row) => (
    '<li class="' + esc(row.status) + '"><span>' + esc(row.label) + '</span><b>' + esc(row.status) + '</b><em>' + esc(row.detail || '') + '</em></li>'
  )).join('') + '</ul>';
}

function historyHtml(rows) {
  if (!rows || !rows.length) return '<p class="hint">No earlier picks yet.</p>';
  return '<div class="board">' + rows.map((row) => {
    const href = '/check/' + row.chain + '/' + row.address;
    const klass = 'grade-' + String(row.letter || 'F').charAt(0).toLowerCase();
    return '<a class="row" href="' + esc(href) + '"><span class="letter ' + klass + '">' + esc(row.letter) + '</span><span><b>$' + esc(row.symbol || 'TOKEN') + '</b><span class="sub" style="display:block;color:var(--muted)">' + esc(row.date) + ' · ' + esc(row.name || row.chain) + '</span></span><span style="color:var(--muted)">that day</span></a>';
  }).join('') + '</div>';
}

function emptyCopy(reason) {
  if (reason === 'repeat') {
    return 'Every complete grade still in the cache was already the Grade of the Day in the last 14 Eastern Time days. Nothing new qualified. This page does not invent a stand-in.';
  }
  return 'No qualifying token today. Grade of the Day uses a cached Ape Check only when every check is filled in (no Unverified line), the receipt is still inside the grade cache window, and the receipt is not marked thin, price-unchecked, or otherwise suspect. Nothing in that cache cleared the bar.';
}

function renderTodayHtml(model) {
  const date = (model && model.date) || '';
  const pick = model && model.pick;
  const history = (model && model.history) || [];
  const description = pick
    ? 'Grade of the Day is $' + pick.symbol + ' at ' + pick.letter + ' (' + pick.score + '/100), copied from a cached complete Ape Check. Not financial advice.'
    : 'Grade of the Day is one cached Ape Check with a complete receipt. Nothing qualified for this Eastern Time day. Not financial advice.';
  const share = pick
    ? creditShare('Grade of the Day: $' + pick.symbol + ' ' + pick.letter + ' (' + pick.score + '/100).\nCached receipt only. Not a call.', SITE + '/today')
    : creditShare('Grade of the Day.\nNo complete cached receipt qualified. Not a call.', SITE + '/today');
  const feature = pick
    ? [
      '<article class="card">',
      '<p class="hint">' + esc(date) + ' · Eastern Time · one stored receipt</p>',
      '<div class="grade-hero"><div class="grade-letter grade-' + esc(String(pick.letter).charAt(0).toLowerCase()) + '">' + esc(pick.letter) + '</div>',
      '<div><div class="grade-sym">$' + esc(pick.symbol) + '</div>',
      '<div class="grade-meta">' + esc(pick.name) + '<br>' + esc(pick.chainName || pick.chain) + ' · score ' + esc(String(pick.score)) + '/100</div></div></div>',
      '<p class="liq">Liquidity ' + esc(fmtMoney(pick.liquidityUsd)) + '</p>',
      '<p class="why">' + esc(pick.why || '') + '</p>',
      '<h2>checks</h2>',
      receiptHtml(pick.checks),
      '<p class="actions"><a class="btn" href="' + esc('/check/' + pick.chain + '/' + pick.address) + '">open the full check</a></p>',
      '</article>',
    ].join('')
    : '<div class="empty-day"><p>' + esc(emptyCopy(model && model.reason)) + '</p></div>';
  const body = [
    feature,
    '<section class="card"><h2>earlier picks</h2>',
    '<p class="hint">Each row is the token locked for that Eastern Time day. The letter is the one stored that day.</p>',
    historyHtml(history),
    '</section>',
    '<p class="today-foot">Not financial advice. The grade is the cached receipt. It is not a prediction and not a recommendation to buy or sell.</p>',
  ].join('');
  return shell({
    title: 'Grade of the Day',
    heading: 'Grade of the Day',
    description,
    path: '/today',
    image: SITE + '/og/today.png',
    active: 'today',
    alertsReady: alertsReady(),
    shareText: share,
    shareLabel: 'Post this on X',
    shareIntent: 'post',
    lede: 'One token already graded and still in the cache, locked for the Eastern Time day. A complete receipt only: no Unverified line, and no stale or suspect data. Not financial advice.',
    extraHead: pageCss() + '<meta name="twitter:image:alt" content="Grade of the Day">',
    body,
  });
}

async function renderTodayPage(opts) {
  const model = await loadGradeOfDay(opts);
  return {
    status: 200,
    html: renderTodayHtml(model),
    model,
    cacheControl: model.pick
      ? 'public, max-age=300, s-maxage=300, stale-while-revalidate=600'
      : 'public, max-age=60, s-maxage=60',
  };
}

module.exports = {
  FRESH_MS,
  REPEAT_DAYS,
  etDate,
  shiftEtDate,
  qualificationError,
  whyFromReceipt,
  pickCandidate,
  snapshot,
  blockedMembers,
  loadGradeOfDay,
  renderTodayHtml,
  renderTodayPage,
  resetTodayMemory,
};
