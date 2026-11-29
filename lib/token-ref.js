'use strict';

// Turns a pasted address or a token-page URL into a chain and address.
// It never fetches the URL. Hosts outside the list are rejected.

const { normalizeChain, canonicalAddress, validAddress } = require('./chains');

const MAX_LEN = 2000;

const DEX_CHAINS = {
  ethereum: 'eth',
  eth: 'eth',
  bsc: 'bsc',
  bnb: 'bsc',
  binance: 'bsc',
  base: 'base',
  arbitrum: 'arb',
  arb: 'arb',
  solana: 'sol',
  sol: 'sol',
};

const GT_NETWORKS = {
  eth: 'eth',
  ethereum: 'eth',
  bsc: 'bsc',
  base: 'base',
  arbitrum: 'arb',
  solana: 'sol',
};

const EXPLORERS = {
  'etherscan.io': { chain: 'eth', kinds: new Set(['token', 'address']) },
  'bscscan.com': { chain: 'bsc', kinds: new Set(['token', 'address']) },
  'basescan.org': { chain: 'base', kinds: new Set(['token', 'address']) },
  'arbiscan.io': { chain: 'arb', kinds: new Set(['token', 'address']) },
  'solscan.io': { chain: 'sol', kinds: new Set(['token', 'account', 'address']) },
  'solana.fm': { chain: 'sol', kinds: new Set(['address']) },
  'explorer.solana.com': { chain: 'sol', kinds: new Set(['address']) },
};

function fail(error) {
  return { ok: false, error: error || 'That link is not a token URL this check can read.' };
}

function okResult(chain, address, source, needsChain) {
  return {
    ok: true,
    chain: chain || '',
    address,
    source,
    needsChain: !!needsChain,
  };
}

function cleanInput(value) {
  let text = String(value || '').trim();
  if (text.startsWith('<') && text.endsWith('>')) text = text.slice(1, -1).trim();
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    text = text.slice(1, -1).trim();
  }
  return text;
}

function bareAddress(text, chainHint) {
  if (/^0x[a-fA-F0-9]{40}$/.test(text)) {
    const address = text.toLowerCase();
    const hinted = normalizeChain(chainHint);
    if (hinted && hinted.kind === 'evm') return okResult(hinted.slug, address, 'address', false);
    return okResult('', address, 'address', true);
  }
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(text)) {
    const hinted = normalizeChain(chainHint);
    if (hinted && hinted.kind !== 'sol') return fail('That address does not match the chain.');
    return okResult('sol', text, 'address', false);
  }
  return null;
}

function hostName(url) {
  return String(url.hostname || '').toLowerCase().replace(/\.$/, '');
}

function stripWww(host) {
  return host.startsWith('www.') ? host.slice(4) : host;
}

function segmentsOf(url) {
  let path = url.pathname || '';
  try { path = decodeURIComponent(path); } catch (err) { /* keep the raw path */ }
  return path.split('/').filter(Boolean);
}

function acceptAddress(chainSlug, raw) {
  const chain = normalizeChain(chainSlug);
  if (!chain) return null;
  const address = canonicalAddress(chain, String(raw || '').trim().replace(/[),.;]+$/, ''));
  if (!validAddress(chain, address)) return null;
  return address;
}

function fromDex(url) {
  if (stripWww(hostName(url)) !== 'dexscreener.com') return null;
  const parts = segmentsOf(url);
  if (parts.length !== 2) return fail('That DexScreener link does not include one chain and one address.');
  const slug = DEX_CHAINS[String(parts[0] || '').toLowerCase()];
  if (!slug) return fail('That chain is not one this check grades.');
  const address = acceptAddress(slug, parts[1]);
  if (!address) return fail('That DexScreener link does not include a contract address.');
  return okResult(slug, address, 'dexscreener', false);
}

function fromGeckoTerminal(url) {
  if (stripWww(hostName(url)) !== 'geckoterminal.com') return null;
  const parts = segmentsOf(url);
  if (parts.length < 3 || String(parts[1] || '').toLowerCase() !== 'tokens') {
    return fail('That GeckoTerminal link is not a token page. A pool address is not the token.');
  }
  const slug = GT_NETWORKS[String(parts[0] || '').toLowerCase()];
  if (!slug) return fail('That chain is not one this check grades.');
  const address = acceptAddress(slug, parts[2]);
  if (!address) return fail('That GeckoTerminal link does not include a contract address.');
  return okResult(slug, address, 'geckoterminal', false);
}

function fromExplorer(url) {
  const spec = EXPLORERS[stripWww(hostName(url))];
  if (!spec) return null;
  const parts = segmentsOf(url);
  if (parts.length < 2) return fail('That explorer link does not include a contract address.');
  if (!spec.kinds.has(String(parts[0] || '').toLowerCase())) {
    return fail('That explorer page is not a token or contract address.');
  }
  const address = acceptAddress(spec.chain, parts[1]);
  if (!address) return fail('That explorer link does not include a contract address.');
  return okResult(spec.chain, address, 'explorer', false);
}

function fromCipher(url) {
  if (stripWww(hostName(url)) !== 'ciphersignal.xyz') return null;
  const parts = segmentsOf(url);
  if (parts[0] !== 'check' || parts.length < 3) return fail('That CIPHER link is not a grade page.');
  const chain = normalizeChain(parts[1]);
  if (!chain) return fail('That chain is not one this check grades.');
  const address = acceptAddress(chain.slug, parts[2]);
  if (!address) return fail('That CIPHER link does not include a contract address.');
  return okResult(chain.slug, address, 'cipher', false);
}

function fromPath(text) {
  if (!text.startsWith('/')) return null;
  let url;
  try { url = new URL(text, 'https://www.ciphersignal.xyz'); }
  catch (err) { return fail('That link is not a token URL this check can read.'); }
  return fromCipher(url);
}

function parseTokenRef(input, chainHint) {
  const text = cleanInput(input);
  if (!text) return fail('Paste a contract address or a token URL.');
  if (text.length > MAX_LEN) return fail('That text is too long to be a token URL.');
  if (/[\u0000-\u001f\u007f]/.test(text)) return fail('That link is not a token URL this check can read.');
  if (/^(javascript|data|file|blob|vbscript):/i.test(text)) return fail('That link is not a token URL this check can read.');

  const bare = bareAddress(text, chainHint);
  if (bare) return bare;

  const pathOnly = fromPath(text);
  if (pathOnly) return pathOnly;

  let href = text;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(href)) {
    if (/^[a-z0-9.-]+\.[a-z]{2,}(\/|$)/i.test(href)) href = 'https://' + href;
    else return fail('That link is not a token URL this check can read.');
  }

  let url;
  try { url = new URL(href); }
  catch (err) { return fail('That link is not a token URL this check can read.'); }
  if (url.username || url.password) return fail('That link is not a token URL this check can read.');
  if (url.protocol !== 'https:') return fail('That link is not a token URL this check can read.');
  if (url.port && url.port !== '443') return fail('That link is not a token URL this check can read.');

  const dex = fromDex(url);
  if (dex) return dex;
  const gecko = fromGeckoTerminal(url);
  if (gecko) return gecko;
  const explorer = fromExplorer(url);
  if (explorer) return explorer;
  const cipher = fromCipher(url);
  if (cipher) return cipher;
  return fail('That link is not a DexScreener, explorer, or CIPHER token URL. Nothing was fetched.');
}

function looksLinked(value) {
  const text = cleanInput(value);
  if (!text) return false;
  if (/^0x[a-fA-F0-9]{40}$/.test(text)) return false;
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(text)) return false;
  return /[:/.]/.test(text);
}

module.exports = { parseTokenRef, looksLinked, cleanInput };
