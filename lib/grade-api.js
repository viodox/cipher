'use strict';

// Public grade API and the iframe widget. A default read never starts a grade.
// A refresh runs checkToken only after the caller is allowed and the shared
// fresh-grade budget still has room. The SVG badge contract is unchanged.

const crypto = require('crypto');
const { esc } = require('./http-util');
const { shell, SITE } = require('./chrome');
const { alertsReady } = require('./alerts-ready');
const { sendDenied, clientIp } = require('./traffic');
const { normalizeChain, canonicalAddress, validAddress } = require('./chains');
const { readCachedOnly, checkToken } = require('./ape');
const { presentGrade, letterColor } = require('./grade');
const { coinGeckoPaused } = require('./coingecko');
const { formatGradeDate } = require('./badge');
const { takeRead, reserveFreshGrade } = require('./fresh-budget');

const DISCLAIMER = 'Not financial advice. A letter is a snapshot, not a forecast.';
const CG_URL = 'https://www.coingecko.com/en/api?utm_source=ciphersignal&utm_medium=referral';
const SITE_HOSTS = new Set(['ciphersignal.xyz', 'www.ciphersignal.xyz']);

// Hostile crawler signatures stay blocked. Ordinary HTTP clients are allowed
// on this route because it is the documented programmatic read. Other CIPHER
// routes still refuse curl and python-requests through lib/traffic.js.
const ATTACK_UA = /headless|phantomjs|puppeteer|playwright|selenium|slimerjs|cypress|semrush|ahrefs|mj12bot|dotbot|petalbot|bytespider|gptbot|claudebot|ccbot|amazonbot|dataforseo|blexbot|serpstat|seekport|zgrab|masscan|sqlmap|nikto/i;

const HIT_CACHE = 'public, max-age=60, s-maxage=300, stale-while-revalidate=600';
const MISS_CACHE = 'public, max-age=30, s-maxage=60';

function header(req, name) {
  const headers = req && req.headers;
  if (!headers) return '';
  const value = headers[name] || headers[name.toLowerCase()] || '';
  return Array.isArray(value) ? String(value[0] || '') : String(value || '');
}

function attackUa(req) {
  return ATTACK_UA.test(header(req, 'user-agent'));
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (left.length !== right.length) {
    crypto.timingSafeEqual(left, Buffer.alloc(left.length));
    return false;
  }
  return crypto.timingSafeEqual(left, right);
}

function hostOf(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  try { return new URL(raw).hostname.toLowerCase(); }
  catch (err) { return ''; }
}

function requestHost(req) {
  const raw = header(req, 'x-forwarded-host') || header(req, 'host');
  return String(raw).split(',')[0].trim().split(':')[0].toLowerCase();
}

function refreshAllowed(req) {
  const originHost = hostOf(header(req, 'origin'));
  const refererHost = hostOf(header(req, 'referer') || header(req, 'referrer'));
  if (SITE_HOSTS.has(originHost) || SITE_HOSTS.has(refererHost)) return true;
  const host = requestHost(req);
  if (originHost && host && originHost === host) return true;
  const secret = String(process.env.GRADE_API_REFRESH_SECRET || '');
  const given = header(req, 'x-grade-refresh-secret');
  if (secret && given && safeEqual(secret, given)) return true;
  return false;
}

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
  };
}

function jsonResult(status, body, cors, cacheControl, extra) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': cacheControl || 'no-store',
    'X-Robots-Tag': 'noindex',
    'X-Content-Type-Options': 'nosniff',
  };
  if (cors) Object.assign(headers, corsHeaders());
  if (extra) Object.assign(headers, extra);
  return { status, json: body, headers };
}

function publicChecks(checks) {
  return (Array.isArray(checks) ? checks : []).map((row) => ({
    id: String((row && row.id) || ''),
    label: String((row && row.label) || ''),
    status: row && (row.status === 'pass' || row.status === 'fail' || row.status === 'unknown') ? row.status : 'unknown',
    detail: String((row && row.detail) || '').slice(0, 180),
  }));
}

function nullableNumber(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function publicGrade(report, checkUrl) {
  const shown = presentGrade(Object.assign({}, report));
  const sources = Array.isArray(shown.sources) ? shown.sources.map((item) => String(item)) : [];
  const cg = sources.indexOf('CoinGecko') !== -1 || !!shown.priceFromCg;
  const paused = coinGeckoPaused();
  const market = {
    priceUsd: nullableNumber(shown.priceUsd),
    change24h: nullableNumber(shown.change24h),
    liquidityUsd: nullableNumber(shown.liquidityUsd),
    source: shown.priceFromCg ? 'coingecko' : (shown.priceUsd != null && shown.priceUsd !== '' ? 'pool' : null),
    stale: !!(paused && cg),
    coingecko: paused ? 'paused' : (cg ? 'included' : 'not_used'),
  };
  if (market.stale) {
    market.note = 'CoinGecko is paused. A figure sourced from it is not a live keyed quote.';
  }
  const body = {
    ok: true,
    letter: shown.letter || '',
    score: shown.score,
    unknown: shown.unknown || 0,
    unverified: shown.unverified || '',
    chain: shown.chain,
    chainName: shown.chainName || '',
    address: shown.address,
    symbol: shown.symbol || '',
    name: shown.name || '',
    checks: publicChecks(shown.checks),
    liquidityUsd: market.liquidityUsd,
    updatedAt: shown.updatedAt || '',
    cached: shown.cached !== false,
    checkUrl,
    cardUrl: SITE + '/og/check/' + shown.chain + '/' + shown.address + '.png',
    disclaimer: DISCLAIMER,
    snapshot: 'A letter is a snapshot of public checks. Unknown checks stay on the receipt.',
    market,
    sources,
  };
  if (cg) {
    body.attribution = {
      name: 'CoinGecko',
      text: 'Market data by CoinGecko',
      url: CG_URL,
    };
  }
  return body;
}

function checkUrlFor(chain, address) {
  return SITE + '/check/' + chain.slug + '/' + address;
}

async function gradeApiResult(req) {
  const method = String((req && req.method) || 'GET').toUpperCase();
  if (attackUa(req)) return { deny: true, status: 403 };
  if (method === 'OPTIONS') {
    return { status: 204, empty: true, headers: Object.assign({ 'Cache-Control': 'no-store' }, corsHeaders()) };
  }
  if (method !== 'GET' && method !== 'POST' && method !== 'HEAD') {
    return jsonResult(405, { ok: false, error: 'method_not_allowed', disclaimer: DISCLAIMER }, false, 'no-store');
  }

  const read = await takeRead(clientIp(req));
  if (!read.ok) {
    return jsonResult(429, {
      ok: false,
      error: 'rate_limited',
      scope: 'read',
      disclaimer: DISCLAIMER,
    }, method !== 'POST', 'no-store', { 'Retry-After': String(read.retryAfter) });
  }

  const query = (req && req.query) || {};
  const chain = normalizeChain(query.chain);
  if (!chain) {
    return jsonResult(400, { ok: false, error: 'unsupported_chain', disclaimer: DISCLAIMER }, method !== 'POST', 'no-store');
  }
  const address = canonicalAddress(chain, query.address);
  if (!validAddress(chain, address)) {
    return jsonResult(400, {
      ok: false,
      error: 'invalid_address',
      chain: chain.slug,
      disclaimer: DISCLAIMER,
    }, method !== 'POST', 'no-store');
  }

  const checkUrl = checkUrlFor(chain, address);
  let cached = null;
  try { cached = await readCachedOnly(chain.slug, address); }
  catch (err) { cached = null; }
  if (cached && cached.letter) {
    return jsonResult(200, publicGrade(cached, checkUrl), method !== 'POST', HIT_CACHE);
  }

  const refresh = method === 'POST' || String(query.refresh || '') === '1';
  if (!refresh) {
    return jsonResult(404, {
      ok: false,
      error: 'not_graded',
      checkUrl,
      disclaimer: DISCLAIMER,
    }, true, MISS_CACHE);
  }
  if (!refreshAllowed(req)) {
    return jsonResult(403, {
      ok: false,
      error: 'refresh_forbidden',
      checkUrl,
      disclaimer: DISCLAIMER,
    }, false, 'no-store');
  }

  const fresh = await reserveFreshGrade(clientIp(req));
  if (!fresh.ok) {
    return jsonResult(429, {
      ok: false,
      error: 'rate_limited',
      scope: fresh.scope,
      checkUrl,
      disclaimer: DISCLAIMER,
    }, false, 'no-store', { 'Retry-After': String(fresh.retryAfter) });
  }

  let report = null;
  try { report = await checkToken(chain.slug, address); }
  catch (err) { report = null; }
  if (!report || !report.ok) {
    return jsonResult((report && report.status) || 502, {
      ok: false,
      error: report && report.busy ? 'busy' : 'unavailable',
      checkUrl,
      disclaimer: DISCLAIMER,
    }, false, 'no-store');
  }
  return jsonResult(200, publicGrade(Object.assign({}, report, { cached: false }), checkUrl), false, 'no-store');
}

function writeResult(res, result) {
  const headers = result.headers || {};
  Object.keys(headers).forEach((name) => res.setHeader(name, headers[name]));
  if (result.empty) {
    res.status(result.status).end();
    return;
  }
  if (result.json !== undefined) {
    res.status(result.status).json(result.json);
    return;
  }
  res.status(result.status).send(result.body || '');
}

async function handleGradeApi(req, res) {
  let result;
  try { result = await gradeApiResult(req); }
  catch (err) {
    result = jsonResult(500, { ok: false, error: 'unavailable', disclaimer: DISCLAIMER }, false, 'no-store');
  }
  if (result.deny) {
    sendDenied(res);
    return;
  }
  writeResult(res, result);
}

function embedCss() {
  return `<style>
html,body{margin:0;background:#060810;color:#e8eef8}
body{font-family:ui-monospace,monospace}
.card{box-sizing:border-box;width:280px;min-height:120px;padding:10px 12px;background:#0b0e1a;border:1px solid #243050;border-radius:6px}
.letter{font-size:28px;font-weight:700;line-height:1;letter-spacing:.04em}
.letter.miss{color:#00e5ff;font-size:15px;letter-spacing:.02em}
.name{margin-top:4px;font-size:14px;color:#e8eef8}
.meta{margin-top:2px;font-size:12px;color:#a8b8d4}
.unknown{margin-top:4px;font-size:12px;color:#ffb400}
a{color:#00e5ff;font-size:12px}
.nfa{margin-top:6px;font-size:11px;line-height:1.35;color:#a8b8d4}
</style>`;
}

function embedDocument(model) {
  const letter = model.letter
    ? '<div class="letter" style="color:' + esc(letterColor(model.letter)) + '">' + esc(model.letter) + '</div>'
    : '<div class="letter miss">' + esc(model.heading || 'not graded yet') + '</div>';
  const name = model.name
    ? '<div class="name">' + esc(model.name) + (model.symbol ? ' · $' + esc(model.symbol) : '') + '</div>'
    : '';
  const meta = model.date ? '<div class="meta">' + esc(model.date) + '</div>' : '';
  const unknown = model.unverified ? '<div class="unknown">' + esc(model.unverified) + '</div>' : '';
  const link = '<a href="' + esc(model.href) + '">' + esc(model.link) + '</a>';
  return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>CIPHER grade</title>'
    + embedCss()
    + '</head><body><div class="card">'
    + letter + name + meta + unknown
    + '<div class="meta">' + link + '</div>'
    + '<p class="nfa">' + esc(DISCLAIMER) + '</p>'
    + '</div></body></html>';
}

function embedHeaders(cacheControl, extra) {
  return Object.assign({
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': cacheControl,
    'X-Robots-Tag': 'noindex',
    'Content-Security-Policy': 'frame-ancestors *',
    'X-Content-Type-Options': 'nosniff',
  }, corsHeaders(), extra || {});
}

async function renderGradeEmbed(req) {
  if (attackUa(req)) return { deny: true, status: 403 };
  const read = await takeRead(clientIp(req));
  if (!read.ok) {
    return {
      status: 429,
      html: embedDocument({
        letter: '',
        heading: 'Slow down',
        name: 'Too many reads from this network',
        date: '',
        unverified: '',
        href: SITE + '/check',
        link: 'Open Ape Check',
      }),
      headers: embedHeaders('no-store', { 'Retry-After': String(read.retryAfter) }),
    };
  }
  const query = (req && req.query) || {};
  const chain = normalizeChain(query.chain);
  const address = chain ? canonicalAddress(chain, query.address) : '';
  const valid = !!(chain && validAddress(chain, address));
  const href = valid ? checkUrlFor(chain, address) : SITE + '/check';
  let cached = null;
  if (valid) {
    try { cached = await readCachedOnly(chain.slug, address); }
    catch (err) { cached = null; }
  }
  if (!cached || !cached.letter) {
    return {
      status: 200,
      html: embedDocument({
        letter: '',
        name: valid ? '' : 'Unsupported contract',
        date: '',
        unverified: '',
        href,
        link: valid ? 'Open Ape Check' : 'Open Ape Check',
      }),
      headers: embedHeaders(MISS_CACHE),
    };
  }
  const shown = presentGrade(Object.assign({}, cached));
  return {
    status: 200,
    html: embedDocument({
      letter: shown.letter,
      name: String(shown.name || shown.symbol || '').slice(0, 32),
      symbol: shown.symbol || '',
      date: formatGradeDate(shown.updatedAt),
      unverified: shown.unverified || '',
      href,
      link: 'Open receipt',
    }),
    headers: embedHeaders(HIT_CACHE),
  };
}

function iframeSnippet() {
  return '<iframe src="https://www.ciphersignal.xyz/embed/grade/eth/YOUR_ADDRESS" width="280" height="140" style="border:0;background:#060810" title="CIPHER grade"></iframe>';
}

function renderGradeDocs() {
  const css = `<style>
.snip{background:#060810;border:1px solid #243050;border-radius:6px;padding:12px;overflow:auto;color:#e8eef8;font-size:14px;line-height:1.5;margin:0 0 1rem;white-space:pre-wrap}
.doc h2{margin-top:1.1rem}
.doc p,.doc li{color:var(--secondary);font-size:16.5px;line-height:1.65}
.doc ul{margin:0 0 1rem 1.2rem}
.doc li{margin:0 0 .35rem}
</style>`;
  const body = [
    '<div class="doc">',
    '<p>This is a cache-first read of an Ape Check receipt. The letter is A+ through F. Unknown checks stay in the payload. A+ is only possible when every check ran. Nothing here is a price call or a buy signal.</p>',
    '<h2>Read a cached grade</h2>',
    '<p><b>GET /api/v1/grade/{chain}/{address}</b> returns the public receipt when one is already cached: letter, score, unknown count, each check (pass, fail, or unknown), liquidity, <b>updatedAt</b>, and links to the receipt and the share card. A miss is <b>404</b> with <b>error: not_graded</b> and <b>checkUrl</b>. That miss does not grade the contract and does not call GoPlus, DexScreener, GeckoTerminal, or CoinGecko.</p>',
    '<pre class="snip">GET https://www.ciphersignal.xyz/api/v1/grade/eth/0x6982508145454ce325ddbe47a25d4ec3d2311933</pre>',
    '<p>Chains are eth, bsc, base, arb, and sol. An address that does not match the chain is <b>400 invalid_address</b> and does not leave the server.</p>',
    '<h2>Refresh</h2>',
    '<p><b>POST</b> the same path, or <b>GET</b> it with <b>refresh=1</b>, may run a grade when the 6-hour receipt is missing. If that receipt is still cached, the response is the cache and nothing upstream is called. Anonymous refresh from another website is rejected (<b>403 refresh_forbidden</b>). A refresh is accepted from https://www.ciphersignal.xyz (the Origin or Referer host), from the same host as the request, or with the header <b>x-grade-refresh-secret</b>. The secret is the optional env var <b>GRADE_API_REFRESH_SECRET</b>. Without that variable, only same-origin refresh works. There is no public key signup.</p>',
    '<h2>Rate limits</h2>',
    '<ul>',
    '<li>Cache reads, including the iframe: 60 per IP per 10 minutes.</li>',
    '<li>Fresh grades: 5 per IP per 10 minutes, 20 per IP per hour, and 200 per hour across every caller. The Telegram bot shares that global hour.</li>',
    '<li>Over the limit the status is <b>429</b> and <b>Retry-After</b> is set. A cached receipt is still returned when one exists, because a hit does not spend the fresh budget.</li>',
    '</ul>',
    '<h2>CORS</h2>',
    '<p>Cache reads and the iframe send <b>Access-Control-Allow-Origin: *</b>. The refresh path does not, so a random page cannot spend the CoinGecko and GoPlus budget.</p>',
    '<h2>CoinGecko</h2>',
    '<p>When the receipt includes CoinGecko market data, the JSON has an <b>attribution</b> object and this link: <a href="' + esc(CG_URL) + '">CoinGecko</a>. If the demo key is paused, the grade still uses GoPlus, DexScreener, and GeckoTerminal. <b>market.stale</b> is true when a CoinGecko figure is not a live keyed quote. <b>market.coingecko</b> is <b>paused</b> in that case. A pool price is labeled <b>pool</b>, not CoinGecko.</p>',
    '<h2>Embed</h2>',
    '<p>The iframe is cache-only, the same rule as the SVG badge. A miss says not graded yet and links to Ape Check.</p>',
    '<pre class="snip">' + esc(iframeSnippet()) + '</pre>',
    '<p><a href="/badge">SVG badge</a> · <a href="/tools">tools</a> · <a href="/check">ape check</a></p>',
    '<p>' + esc(DISCLAIMER) + ' Unknown checks stay visible.</p>',
    '</div>',
  ].join('');
  return {
    status: 200,
    html: shell({
      title: 'Grade API',
      heading: 'Grade API',
      description: 'Cache-first JSON for an Ape Check grade. A miss does not start a grade. Refresh is same-origin or a server secret. Not financial advice.',
      path: '/api/v1',
      canonical: SITE + '/api/v1',
      active: '',
      alertsReady: alertsReady(),
      robots: 'index, follow',
      lede: 'Read a cached A+ to F receipt. A miss returns not graded and does not start a grade. Not financial advice.',
      extraHead: css,
      body,
    }),
    cacheControl: 'public, max-age=300, s-maxage=300',
  };
}

module.exports = {
  DISCLAIMER,
  iframeSnippet,
  publicGrade,
  refreshAllowed,
  gradeApiResult,
  handleGradeApi,
  renderGradeEmbed,
  renderGradeDocs,
};
