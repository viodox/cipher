'use strict';

// Qualifying grade URLs for sitemap-receipts.xml. Newest first, capped.
// Upstash key (free tier):
//   seo:receipts:v1   zset, score is the time the receipt last qualified, cap 300
// A member is "{chain}:{address}". The sitemap is built from this set only.
// It does not invent tokens, and it does not list /scan/ or /og/.

const { kvConfig } = require('./alerts-ready');
const { redisPipeline } = require('./store');
const { normalizeChain, validAddress } = require('./chains');
const { receiptIndexable, receiptPath, SITE } = require('./indexable');

const RECEIPT_SITEMAP_CAP = 300;
const INDEX_KEY = 'seo:receipts:v1';

const memory = new Map();
let lastScore = 0;

function resetReceiptIndex() {
  memory.clear();
  lastScore = 0;
}

function nextScore() {
  const now = Date.now();
  const score = now > lastScore ? now : lastScore + 1;
  lastScore = score;
  return score;
}

function useRedis() {
  if (process.env.APE_STORE === 'memory') return false;
  return Boolean(kvConfig());
}

function memberOf(chain, address) {
  return chain + ':' + address;
}

function pathFromMember(member) {
  const raw = String(member || '');
  const cut = raw.indexOf(':');
  if (cut <= 0) return '';
  const chain = normalizeChain(raw.slice(0, cut));
  const address = raw.slice(cut + 1);
  if (!chain || !validAddress(chain, address)) return '';
  return '/check/' + chain.slug + '/' + address;
}

function xmlEscape(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

function lastmod(at) {
  const n = Number(at);
  if (!Number.isFinite(n) || n <= 0) return '';
  return new Date(n).toISOString().slice(0, 10);
}

function trimMemory() {
  while (memory.size > RECEIPT_SITEMAP_CAP) {
    const oldest = memory.keys().next().value;
    memory.delete(oldest);
  }
}

function syncMemory(member, url, indexable) {
  const had = memory.has(member);
  if (!indexable) {
    if (had) memory.delete(member);
    return { indexable: false, added: false, removed: had, url, uncertain: false };
  }
  if (had) memory.delete(member);
  memory.set(member, nextScore());
  trimMemory();
  const kept = memory.has(member);
  return { indexable: kept, added: kept && !had, removed: false, url, uncertain: false };
}

function takeScores(flat) {
  const out = [];
  if (!Array.isArray(flat)) return out;
  for (let i = 0; i < flat.length; i += 2) {
    const member = flat[i];
    const at = Number(flat[i + 1]);
    if (typeof member === 'string' && Number.isFinite(at)) out.push({ member, at });
  }
  return out;
}

async function syncRedis(member, url, indexable) {
  if (!indexable) {
    const rows = await redisPipeline([['ZREM', INDEX_KEY, member]]);
    if (!rows) return { indexable: false, added: false, removed: false, url, uncertain: true };
    return { indexable: false, added: false, removed: Number(rows[0]) === 1, url, uncertain: false };
  }
  const now = nextScore();
  const rows = await redisPipeline([
    ['ZADD', INDEX_KEY, String(now), member],
    ['ZCARD', INDEX_KEY],
  ]);
  if (!rows) return { indexable: true, added: false, removed: false, url, uncertain: true };
  const count = Number(rows[1]);
  if (Number.isFinite(count) && count > RECEIPT_SITEMAP_CAP) {
    await redisPipeline([['ZREMRANGEBYRANK', INDEX_KEY, '0', String(count - RECEIPT_SITEMAP_CAP - 1)]]);
  }
  return { indexable: true, added: Number(rows[0]) === 1, removed: false, url, uncertain: false };
}

async function syncReceiptIndex(report) {
  const chain = normalizeChain(report && report.chain);
  const address = report && report.address;
  if (!chain || !validAddress(chain, address)) {
    return { indexable: false, added: false, removed: false, url: '', uncertain: false };
  }
  const member = memberOf(chain.slug, address);
  const indexable = receiptIndexable(report);
  const url = indexable ? receiptPath(report) : ('/check/' + chain.slug + '/' + address);
  if (!useRedis()) return syncMemory(member, indexable ? url : '', indexable);
  return syncRedis(member, indexable ? url : '', indexable);
}

function listMemory() {
  const rows = [];
  memory.forEach((at, member) => {
    const path = pathFromMember(member);
    if (path) rows.push({ path, at });
  });
  rows.reverse();
  return rows.slice(0, RECEIPT_SITEMAP_CAP);
}

async function listIndexableReceipts() {
  if (useRedis()) {
    const rows = await redisPipeline([
      ['ZRANGE', INDEX_KEY, '+inf', '-inf', 'BYSCORE', 'REV', 'LIMIT', '0', String(RECEIPT_SITEMAP_CAP), 'WITHSCORES'],
    ]);
    if (rows) {
      return takeScores(rows[0]).map((row) => {
        const path = pathFromMember(row.member);
        return path ? { path, at: row.at } : null;
      }).filter(Boolean);
    }
  }
  return listMemory();
}

function acceptablePath(value) {
  const match = String(value || '').match(/^\/check\/([a-z0-9]+)\/([^/]+)$/);
  if (!match) return false;
  const chain = normalizeChain(match[1]);
  return !!(chain && chain.slug === match[1] && validAddress(chain, match[2]));
}

function receiptSitemapXml(rows) {
  const urls = (Array.isArray(rows) ? rows : []).map((row) => {
    if (!row || !acceptablePath(row.path)) return '';
    const loc = xmlEscape(SITE + row.path);
    const mod = lastmod(row.at);
    return '  <url><loc>' + loc + '</loc>' + (mod ? '<lastmod>' + mod + '</lastmod>' : '') + '</url>';
  }).filter(Boolean).join('\n');
  return '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
    + urls + (urls ? '\n' : '') + '</urlset>\n';
}

async function buildReceiptSitemap() {
  const rows = await listIndexableReceipts();
  return receiptSitemapXml(rows);
}

module.exports = {
  RECEIPT_SITEMAP_CAP,
  INDEX_KEY,
  resetReceiptIndex,
  syncReceiptIndex,
  listIndexableReceipts,
  receiptSitemapXml,
  buildReceiptSitemap,
};
