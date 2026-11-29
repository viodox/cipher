'use strict';

// IndexNow tells Bing a URL changed. The key is public (Bing fetches the
// file at the site root) but the process reads it from INDEXNOW_KEY so the
// helper does not embed it. Pings are best-effort and are not awaited by
// the grade response.

const KEY_FILENAME = 'indexnow-key.txt';
const HOST = 'www.ciphersignal.xyz';
const SITE = 'https://www.ciphersignal.xyz';
const ENDPOINT = 'https://api.indexnow.org/indexnow';
const PING_MS = 1200;

function indexNowKey() {
  const key = String(process.env.INDEXNOW_KEY || '').trim();
  if (!/^[a-fA-F0-9]{8,128}$/.test(key)) return '';
  return key.toLowerCase();
}

// Ping only an indexable grade URL: the first time it enters the sitemap,
// or a later letter change while it still qualifies. A thin or incomplete
// receipt is not submitted.
function shouldNotifyIndexNow(sync, flip) {
  if (!sync || sync.uncertain || !sync.indexable || !sync.url) return false;
  if (sync.added) return true;
  return !!(flip && flip.action === 'change');
}

function indexNowPayload(urls, key) {
  const list = [];
  const seen = new Set();
  (Array.isArray(urls) ? urls : [urls]).forEach((url) => {
    const value = String(url || '');
    const abs = value.startsWith('https://') ? value : (value.startsWith('/') ? SITE + value : '');
    if (!abs.startsWith(SITE + '/check/')) return;
    if (seen.has(abs)) return;
    seen.add(abs);
    list.push(abs);
  });
  if (!key || !list.length) return null;
  return {
    host: HOST,
    key,
    keyLocation: SITE + '/' + KEY_FILENAME,
    urlList: list.slice(0, 100),
  };
}

function pingIndexNow(urls) {
  const payload = indexNowPayload(urls, indexNowKey());
  if (!payload) return Promise.resolve({ ok: false, skipped: true });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), PING_MS);
  return fetch(ENDPOINT, {
    method: 'POST',
    signal: ctrl.signal,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify(payload),
  }).then((res) => ({ ok: !!res.ok, status: res.status, skipped: false }))
    .catch(() => ({ ok: false, skipped: false }))
    .finally(() => clearTimeout(timer));
}

module.exports = {
  KEY_FILENAME,
  HOST,
  SITE,
  ENDPOINT,
  indexNowKey,
  shouldNotifyIndexNow,
  indexNowPayload,
  pingIndexNow,
};
