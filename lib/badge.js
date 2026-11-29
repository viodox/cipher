'use strict';

// The embed reads one cached Ape Check. A miss draws "not graded yet"
// and does not start a new grade or call an upstream feed.

const { esc } = require('./http-util');
const { shell, SITE } = require('./chrome');
const { alertsReady } = require('./alerts-ready');
const { readCachedOnly } = require('./ape');
const { normalizeChain, canonicalAddress, validAddress } = require('./chains');

const LETTER_RE = /^(A\+|A|A-|B\+|B|B-|C\+|C|C-|D\+|D|D-|F)$/;
const WIDTH = 280;
const HEIGHT = 56;

function xml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch])).replace(/[^\x09\x0A\x0D\x20-\uFFFF]/g, '');
}

function letterColor(letter) {
  const head = String(letter || '').charAt(0);
  if (head === 'A') return '#00ff99';
  if (head === 'B') return '#00e5ff';
  if (head === 'C') return '#ffb400';
  if (head === 'D') return '#ff7a45';
  return '#ff3355';
}

function formatGradeDate(iso) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'America/New_York',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }).format(new Date(ms)).replace(/,/g, '');
}

function shortAddress(chain, address) {
  const text = String(address || '');
  if (!text) return '';
  if (text.length <= 12) return text;
  return text.slice(0, 6) + '…' + text.slice(-4);
}

function badgeModel(report) {
  if (!report || report.ok === false) return null;
  const letter = String(report.letter || '');
  if (!LETTER_RE.test(letter)) return null;
  const name = String(report.name || report.symbol || '').replace(/\s+/g, ' ').trim();
  if (!name) return null;
  return {
    letter,
    name: name.slice(0, 18),
    date: formatGradeDate(report.updatedAt),
    chain: report.chain || '',
    address: report.address || '',
  };
}

function frame(label, inner) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}" role="img" aria-label="${xml(label)}">
  <title>${xml(label)}</title>
  <rect width="${WIDTH}" height="${HEIGHT}" rx="6" fill="#060810" stroke="#00e5ff" stroke-width="1.5"/>
  ${inner}
</svg>`;
}

function liveSvg(model) {
  const color = letterColor(model.letter);
  const rail = model.letter.length > 2 ? 16 : model.letter.length > 1 ? 20 : 26;
  const date = model.date ? ' · ' + model.date : '';
  const label = 'CIPHER grade ' + model.letter + ' for ' + model.name;
  const inner = [
    '<rect width="52" height="' + HEIGHT + '" rx="6" fill="' + color + '"/>',
    '<rect x="46" width="12" height="' + HEIGHT + '" fill="' + color + '"/>',
    '<text x="26" y="37" text-anchor="middle" fill="#041018" font-family="ui-monospace, monospace" font-size="' + rail + '" font-weight="700">' + xml(model.letter) + '</text>',
    '<text x="66" y="24" fill="#e8eef8" font-family="ui-monospace, monospace" font-size="15">' + xml(model.name) + '</text>',
    '<text x="66" y="43" fill="#00e5ff" font-family="ui-monospace, monospace" font-size="12">CIPHER grade' + xml(date) + '</text>',
  ].join('');
  return frame(label, inner);
}

function emptySvg(chainInput, addressInput) {
  const chain = normalizeChain(chainInput);
  let hint = '';
  if (chain) {
    const address = canonicalAddress(chain, addressInput);
    if (validAddress(chain, address)) hint = shortAddress(chain.slug, address);
  }
  const inner = [
    '<text x="14" y="24" fill="#e8eef8" font-family="ui-monospace, monospace" font-size="14">CIPHER grade</text>',
    '<text x="14" y="43" fill="#00e5ff" font-family="ui-monospace, monospace" font-size="13">not graded yet' + (hint ? xml(' · ' + hint) : '') + '</text>',
  ].join('');
  return frame(hint ? 'CIPHER grade, not graded yet, ' + hint : 'CIPHER grade, not graded yet', inner);
}

function badgeSvg(report, chain, address) {
  const model = badgeModel(report);
  return model ? liveSvg(model) : emptySvg(chain, address);
}

async function renderBadge(chain, address) {
  let report = null;
  try { report = await readCachedOnly(chain, address); }
  catch (err) { report = null; }
  const model = badgeModel(report);
  return {
    status: 200,
    svg: model ? liveSvg(model) : emptySvg(chain, address),
    graded: !!model,
    cacheControl: model
      ? 'public, max-age=300, s-maxage=3600, stale-while-revalidate=86400'
      : 'public, max-age=120, s-maxage=300, stale-while-revalidate=600',
  };
}

function snippetBox(text) {
  return '<pre class="snip">' + esc(text) + '</pre>';
}

function renderBadgePage() {
  const sample = SITE + '/badge/eth/0x0000000000000000000000000000000000000000.svg';
  const htmlSnippet = '<a href="https://www.ciphersignal.xyz/check/eth/YOUR_ADDRESS"><img src="https://www.ciphersignal.xyz/badge/eth/YOUR_ADDRESS.svg" width="280" height="56" alt="CIPHER grade"></a>';
  const mdSnippet = '[![CIPHER grade](https://www.ciphersignal.xyz/badge/eth/YOUR_ADDRESS.svg)](https://www.ciphersignal.xyz/check/eth/YOUR_ADDRESS)';
  const css = `<style>
.snip{background:#060810;border:1px solid #243050;border-radius:6px;padding:12px;overflow:auto;color:#e8eef8;font-size:14px;line-height:1.5;margin:0 0 1rem}
.badge-sample{background:#060810;border:1px solid #243050;border-radius:8px;padding:12px;margin:0 0 1rem}
.badge-note{color:var(--secondary);font-size:16px;line-height:1.6;margin:0 0 .8rem}
</style>`;
  const body = [
    '<p class="badge-note">Replace <b>eth</b> and <b>YOUR_ADDRESS</b> with the chain slug (eth, bsc, base, arb, sol) and the contract. The image is the cached Ape Check: letter, name, the words CIPHER grade, and the grade date. If that contract is not in the cache, the image says not graded yet. That miss does not start a grade.</p>',
    '<div class="badge-sample"><img src="' + esc(sample) + '" width="280" height="56" alt="CIPHER grade, not graded yet"><p class="badge-note">The zero address above is not a cached grade, so the badge says not graded yet.</p></div>',
    '<h2>HTML</h2>',
    snippetBox(htmlSnippet),
    '<h2>Markdown</h2>',
    snippetBox(mdSnippet),
    '<h2>Live widget</h2>',
    '<p class="badge-note">The SVG above stays cache-only. For a small HTML frame with the letter, the name, the date, and a link to the receipt, use the iframe. A miss says not graded yet and does not start a grade.</p>',
    '<pre class="snip">&lt;iframe src="https://www.ciphersignal.xyz/embed/grade/eth/YOUR_ADDRESS" width="280" height="140" style="border:0;background:#060810" title="CIPHER grade"&gt;&lt;/iframe&gt;</pre>',
    '<p class="badge-note"><a href="/api/v1">Grade API</a> · <a href="/tools">tools</a></p>',
    '<p class="badge-note"><a href="/today">Grade of the Day</a> · <a href="/tools">bookmarklet</a> · <a href="/check">ape check</a></p>',
    '<p class="badge-note">Not financial advice. The badge repeats a cached receipt. It is not a prediction and not a recommendation.</p>',
  ].join('');
  return {
    status: 200,
    html: shell({
      title: 'Grade badge',
      heading: 'Grade badge',
      description: 'Embed a CIPHER grade badge. The image reads a cached Ape Check and says not graded yet when the contract is not cached. Not financial advice.',
      path: '/badge',
      active: 'badge',
      alertsReady: alertsReady(),
      lede: 'A small SVG for a contract that was already graded. Cached data only. Not financial advice.',
      extraHead: css,
      body,
    }),
    cacheControl: 'public, max-age=300, s-maxage=300',
  };
}

module.exports = {
  badgeModel,
  badgeSvg,
  liveSvg,
  emptySvg,
  formatGradeDate,
  renderBadge,
  renderBadgePage,
};
