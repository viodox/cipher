'use strict';

const crypto = require('crypto');

// Telegram webhook for CIPHER Grade. It runs inside api/scan.js (mode=telegram).
// Missing TELEGRAM_BOT_TOKEN or TELEGRAM_WEBHOOK_SECRET returns 503 and does
// not throw. The bot token is never put in a URL path or a response body.
// Work finishes before the 200, because Vercel freezes the isolate once the
// response is sent. api/scan.js maxDuration is 30 seconds.

const { kvConfig } = require('./alerts-ready');
const { redisCmd } = require('./store');
const { parseTokenRef } = require('./token-ref');
const { normalizeChain } = require('./chains');
const { detectEvmChain } = require('./chain-detect');
const { readCachedOnly, checkToken } = require('./ape');
const { presentGrade } = require('./grade');
const { coinGeckoPaused } = require('./coingecko');
const { formatGradeDate } = require('./badge');
const { fmtMoney } = require('./format');
const { readFlipRecord } = require('./flips');
const { reserveFreshGrade, takeWindow } = require('./fresh-budget');
const { loadGradeOfDay } = require('./today');
const { SITE } = require('./chrome');

const USER_BURST = 3;
const USER_HOUR = 10;
const CHAT_HOUR = 20;
const AUTO_TTL_SEC = 90 * 24 * 60 * 60;
const PENDING_TTL_SEC = 5 * 60;
const OPTOUT_TTL_SEC = 180 * 24 * 60 * 60;

const SHORT = {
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

const CHAIN_WORD = {
  ethereum: 'eth',
  eth: 'eth',
  bsc: 'bsc',
  bnb: 'bsc',
  base: 'base',
  arbitrum: 'arb',
  arb: 'arb',
  sol: 'sol',
  solana: 'sol',
};

const flags = new Map();
let transport = null;

function resetTelegramState() {
  flags.clear();
  transport = null;
}

function setTelegramTransport(fn) {
  transport = typeof fn === 'function' ? fn : null;
}

function botToken() {
  return String(process.env.TELEGRAM_BOT_TOKEN || '').trim();
}

function webhookSecret() {
  return String(process.env.TELEGRAM_WEBHOOK_SECRET || '').trim();
}

function botUsername() {
  return String(process.env.TELEGRAM_BOT_USERNAME || '').replace(/^@/, '').trim();
}

function telegramEnabled() {
  return !!(botToken() && webhookSecret());
}

function deleteDelayMs() {
  if (process.env.TELEGRAM_DELETE_MS == null || process.env.TELEGRAM_DELETE_MS === '') return 4000;
  const n = Number(process.env.TELEGRAM_DELETE_MS);
  return Number.isFinite(n) && n >= 0 ? n : 4000;
}

function header(req, name) {
  const headers = req && req.headers;
  if (!headers) return '';
  const value = headers[name] || headers[name.toLowerCase()] || '';
  return Array.isArray(value) ? String(value[0] || '') : String(value || '');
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

function tgEsc(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function writeJson(res, status, body) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.status(status).json(body);
}

async function callTelegram(method, payload) {
  if (!botToken()) return { ok: false, description: 'disabled' };
  if (transport) return transport(method, payload);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch('https://api.telegram.org/bot' + botToken() + '/' + method, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload || {}),
    });
    let json = null;
    try { json = await res.json(); } catch (err) { json = null; }
    return json && typeof json === 'object' ? json : { ok: false };
  } catch (err) {
    return { ok: false };
  } finally {
    clearTimeout(timer);
  }
}

async function flagGet(key) {
  if (process.env.APE_STORE === 'memory' || !kvConfig()) {
    const row = flags.get(key);
    if (!row) return null;
    if (row.exp && Date.now() > row.exp) {
      flags.delete(key);
      return null;
    }
    return row.value;
  }
  const res = await redisCmd(['GET', key]);
  if (!res.ok || res.result == null || res.result === '') return null;
  return String(res.result);
}

async function flagSet(key, value, ttlSec) {
  const ttl = Math.max(1, Math.round(Number(ttlSec) || 60));
  if (process.env.APE_STORE === 'memory' || !kvConfig()) {
    flags.set(key, { value: String(value), exp: Date.now() + ttl * 1000 });
    return;
  }
  await redisCmd(['SET', key, String(value), 'EX', String(ttl)]);
}

async function flagDel(key) {
  flags.delete(key);
  if (process.env.APE_STORE === 'memory' || !kvConfig()) return;
  await redisCmd(['DEL', key]);
}

function secretKind(text) {
  const raw = String(text || '').trim();
  if (/^(0x)?[a-fA-F0-9]{64}$/.test(raw)) return 'key';
  const words = raw.split(/\s+/);
  if ((words.length === 12 || words.length === 24)
    && words.every((word) => /^[a-z]{3,8}$/.test(word))
    && new Set(words).size === words.length) return 'seed';
  return '';
}

function commandFrom(text, username) {
  const raw = String(text || '');
  const match = raw.match(/^\/([a-z0-9_]+)(?:@([A-Za-z0-9_]+))?/i);
  if (!match) return null;
  if (match[2] && (!username || match[2].toLowerCase() !== username.toLowerCase())) return null;
  return { name: match[1].toLowerCase(), rest: raw.slice(match[0].length).trim() };
}

function mentionsUs(text, username) {
  if (!username) return false;
  const name = username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('(?:^|\\s)@' + name + '\\b', 'i').test(String(text || ''));
}

function replyToUs(message, username) {
  const from = message && message.reply_to_message && message.reply_to_message.from;
  if (!from || !from.is_bot || !username) return false;
  return String(from.username || '').toLowerCase() === username.toLowerCase();
}

function dedupeRefs(refs) {
  const byAddress = new Map();
  refs.forEach((ref) => {
    if (!ref || !ref.ok || !ref.address) return;
    const evm = ref.needsChain || ref.chain !== 'sol';
    const key = evm ? String(ref.address).toLowerCase() : String(ref.address);
    const prev = byAddress.get(key);
    if (!prev || (prev.needsChain && !ref.needsChain)) byAddress.set(key, ref);
  });
  return [...byAddress.values()];
}

const CHAIN_WORD_SRC = 'ethereum|arbitrum|solana|base|eth|bsc|bnb|arb|sol';
const CHAIN_GAP = '(?:\\s*[:,]\\s*|\\s+)';

function pushHinted(refs, word, rawAddress) {
  const slug = CHAIN_WORD[String(word || '').toLowerCase()];
  if (!slug) return;
  const parsed = parseTokenRef(String(rawAddress || '').replace(/[),.;]+$/, ''), slug);
  if (parsed.ok && !parsed.needsChain) refs.push(parsed);
}

function findRefs(text) {
  const raw = String(text || '');
  const refs = [];
  (raw.match(/https?:\/\/[^\s<>"']+/gi) || []).forEach((url) => {
    const parsed = parseTokenRef(url.replace(/[),.;]+$/, ''));
    if (parsed.ok) refs.push(parsed);
  });
  (raw.match(/\/check\/[a-z0-9]+\/[^\s<>"']+/gi) || []).forEach((path) => {
    const parsed = parseTokenRef(path.replace(/[),.;]+$/, ''));
    if (parsed.ok) refs.push(parsed);
  });
  const evmBefore = new RegExp('\\b(' + CHAIN_WORD_SRC + ')' + CHAIN_GAP + '(0x[a-fA-F0-9]{40})\\b', 'gi');
  const evmAfter = new RegExp('\\b(0x[a-fA-F0-9]{40})' + CHAIN_GAP + '(' + CHAIN_WORD_SRC + ')\\b', 'gi');
  const solBefore = new RegExp('\\b(' + CHAIN_WORD_SRC + ')' + CHAIN_GAP + '([1-9A-HJ-NP-Za-km-z]{32,44})\\b', 'gi');
  const solAfter = new RegExp('\\b([1-9A-HJ-NP-Za-km-z]{32,44})' + CHAIN_GAP + '(' + CHAIN_WORD_SRC + ')\\b', 'gi');
  let match;
  while ((match = evmBefore.exec(raw))) pushHinted(refs, match[1], match[2]);
  while ((match = evmAfter.exec(raw))) pushHinted(refs, match[2], match[1]);
  while ((match = solBefore.exec(raw))) pushHinted(refs, match[1], match[2]);
  while ((match = solAfter.exec(raw))) pushHinted(refs, match[2], match[1]);
  (raw.match(/0x[a-fA-F0-9]{40}/g) || []).forEach((address) => {
    const parsed = parseTokenRef(address);
    if (parsed.ok) refs.push(parsed);
  });
  const trimmed = raw.trim();
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(trimmed)) {
    const parsed = parseTokenRef(trimmed);
    if (parsed.ok) refs.push(parsed);
  }
  return dedupeRefs(refs);
}

function startRef(rest) {
  const match = String(rest || '').match(/^(eth|bsc|base|arb|sol)_(.+)$/i);
  if (!match) return null;
  const parsed = parseTokenRef(match[2], match[1]);
  return parsed.ok ? parsed : null;
}

function previousLine(report, record) {
  const shown = presentGrade(Object.assign({}, report || {}));
  if (!record || !record.first || !record.latest) return '';
  if (!record.first.letter || !record.latest.letter) return '';
  if (record.first.letter === record.latest.letter) return '';
  const current = String(shown.letter || '');
  const old = record.first.letter === current ? record.latest : record.first;
  if (!old || !old.letter || old.letter === current) return '';
  const date = formatGradeDate(new Date(Number(old.at)).toISOString());
  return 'Previously ' + old.letter + ' on ' + (date || 'an earlier receipt') + '.';
}

function receiptHtml(report, extras) {
  const shown = presentGrade(Object.assign({}, report || {}));
  const lines = [];
  const bits = ['<b>' + tgEsc(shown.letter || '?') + '</b>'];
  if (shown.score != null && shown.score !== '') bits.push(tgEsc(shown.score));
  if (shown.symbol) bits.push(tgEsc('$' + String(shown.symbol).replace(/^\$/, '')));
  if (shown.chainName || shown.chain) bits.push(tgEsc(shown.chainName || shown.chain));
  lines.push(bits.join(' · '));
  const checks = (Array.isArray(shown.checks) ? shown.checks : []).map((row) => {
    const status = row && (row.status === 'pass' || row.status === 'fail' || row.status === 'unknown') ? row.status : 'unknown';
    const name = SHORT[row && row.id] || (row && row.id) || 'check';
    return status + ' ' + name;
  });
  if (checks.length) lines.push(tgEsc(checks.join(' · ')));
  if (shown.unverified) lines.push(tgEsc(shown.unverified));
  if ((shown.unknown || 0) > 0) lines.push('The letter is incomplete.');
  const liq = shown.liquidityUsd == null || shown.liquidityUsd === '' ? null : Number(shown.liquidityUsd);
  if (Number.isFinite(liq)) lines.push(tgEsc('Liquidity ' + fmtMoney(liq)));
  const date = formatGradeDate(shown.updatedAt);
  if (date) lines.push(tgEsc('Updated ' + date));
  if (extras && extras.detected) lines.push(tgEsc('Detected on ' + extras.detected + '.'));
  if (extras && extras.previous) lines.push(tgEsc(extras.previous));
  if (extras && extras.note) lines.push(tgEsc(extras.note));
  const sources = Array.isArray(shown.sources) ? shown.sources : [];
  if (coinGeckoPaused() && (shown.priceFromCg || sources.indexOf('CoinGecko') !== -1)) {
    lines.push('Market data is stale.');
  }
  lines.push('Not financial advice. A letter is a snapshot.');
  return lines.join('\n');
}

function checkUrl(report) {
  return SITE + '/check/' + report.chain + '/' + encodeURIComponent(report.address);
}

function cardUrl(report) {
  return SITE + '/og/check/' + report.chain + '/' + encodeURIComponent(report.address) + '.png';
}

function gradeMarkup(report) {
  const url = checkUrl(report);
  return {
    inline_keyboard: [
      [
        { text: 'Open receipt', url },
        { text: 'Share', url: 'https://t.me/share/url?url=' + encodeURIComponent(url) },
      ],
      [{ text: 'Grade another', callback_data: 'again' }],
    ],
  };
}

function gradeCaption(report, extras) {
  const shown = presentGrade(Object.assign({}, report || {}));
  const symbol = shown.symbol ? '$' + String(shown.symbol).replace(/^\$/, '') : '';
  const bits = [shown.letter || '?'];
  if (shown.score != null && shown.score !== '') bits.push(String(shown.score));
  if (symbol) bits.push(symbol);
  if (shown.chainName || shown.chain) bits.push(shown.chainName || shown.chain);
  const lines = ['<b>' + tgEsc(bits[0]) + '</b>' + (bits.length > 1 ? ' · ' + bits.slice(1).map((part) => tgEsc(part)).join(' · ') : '')];
  if (shown.unverified) lines.push(tgEsc(shown.unverified));
  if (extras && extras.detected) lines.push(tgEsc('Detected on ' + extras.detected + '.'));
  if (extras && extras.previous) lines.push(tgEsc(extras.previous));
  const nfa = 'Not financial advice. A letter is a snapshot.';
  const note = extras && extras.note ? tgEsc(extras.note) : '';
  const kept = lines.concat(nfa).join('\n');
  if (!note) return kept.length > 1024 ? kept.slice(0, 1023) + '…' : kept;
  const room = 1024 - (kept.length + 1);
  if (room < 1) return kept.length > 1024 ? kept.slice(0, 1023) + '…' : kept;
  const body = note.length > room ? note.slice(0, Math.max(0, room - 1)) + '…' : note;
  const text = lines.concat(body, nfa).join('\n');
  return text.length > 1024 ? text.slice(0, 1023) + '…' : text;
}

async function sendGrade(chatId, report, extras, edit) {
  const caption = gradeCaption(report, extras);
  const sent = await callTelegram('sendPhoto', {
    chat_id: chatId,
    photo: cardUrl(report),
    caption,
    parse_mode: 'HTML',
    reply_markup: gradeMarkup(report),
  });
  if (sent && sent.ok) {
    if (edit && edit.message_id) {
      await callTelegram('deleteMessage', { chat_id: chatId, message_id: edit.message_id });
    }
    return sent;
  }
  const text = receiptHtml(report, extras);
  const markup = gradeMarkup(report);
  if (edit && edit.message_id) {
    const edited = await callTelegram('editMessageText', {
      chat_id: chatId,
      message_id: edit.message_id,
      text,
      parse_mode: 'HTML',
      reply_markup: markup,
      disable_web_page_preview: true,
    });
    if (edited && edited.ok) return edited;
  }
  return callTelegram('sendMessage', {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    reply_markup: markup,
    disable_web_page_preview: true,
  });
}

async function sendText(chatId, text, extra) {
  return callTelegram('sendMessage', Object.assign({
    chat_id: chatId,
    text,
    disable_web_page_preview: true,
  }, extra || {}));
}

async function sendReceipt(chatId, report, extras, edit) {
  return sendGrade(chatId, report, extras, edit);
}

async function gradeAllowance(userId, chatId, isGroup) {
  const burst = await takeWindow('tg:rl:user:' + userId + ':m', 60, USER_BURST);
  if (!burst.ok) return burst;
  const hour = await takeWindow('tg:rl:user:' + userId + ':h', 3600, USER_HOUR);
  if (!hour.ok) return hour;
  if (isGroup) {
    const chat = await takeWindow('tg:rl:chat:' + chatId + ':h', 3600, CHAT_HOUR);
    if (!chat.ok) return Object.assign({ chat: true }, chat);
  }
  return { ok: true };
}

async function warnSecret(chatId) {
  const sent = await sendText(chatId, 'Never paste a seed phrase or a private key. CIPHER does not want it, and this message will be removed.');
  const messageId = sent && sent.result && sent.result.message_id;
  if (!messageId) return;
  const delay = deleteDelayMs();
  if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
  await callTelegram('deleteMessage', { chat_id: chatId, message_id: messageId });
}

async function sendToday(chatId) {
  let model = null;
  try { model = await loadGradeOfDay(); }
  catch (err) { model = null; }
  const pick = model && model.pick;
  if (!pick || !pick.chain || !pick.address || !pick.letter) {
    await sendText(chatId, 'No complete grade is locked for today.\n' + SITE + '/today\n\nNot financial advice. A letter is a snapshot.');
    return;
  }
  const symbol = pick.symbol ? '$' + String(pick.symbol).replace(/^\$/, '') : (pick.name || 'token');
  const url = SITE + '/check/' + pick.chain + '/' + pick.address;
  await sendText(chatId, [
    pick.letter + ' · ' + symbol + ' · ' + (pick.chainName || pick.chain),
    'Grade of the Day. Cached receipt only.',
    'Not financial advice. A letter is a snapshot.',
  ].join('\n'), {
    reply_markup: { inline_keyboard: [[{ text: 'Open receipt', url }]] },
  });
}

async function toggleAutograde(message, rest) {
  const chatId = message.chat.id;
  if (message.chat.type === 'private') {
    await sendText(chatId, 'Autograde is for groups. A chat admin runs /autograde on.');
    return;
  }
  const member = await callTelegram('getChatMember', { chat_id: chatId, user_id: message.from.id });
  const status = member && member.result && member.result.status;
  if (status !== 'creator' && status !== 'administrator') {
    await sendText(chatId, 'Only a chat admin can change autograde.');
    return;
  }
  const mode = String(rest || '').trim().toLowerCase();
  if (mode === 'on') {
    await flagSet('tg:autograde:' + chatId, '1', AUTO_TTL_SEC);
    await sendText(chatId, 'Autograde is on. I will grade the first contract in a message.\n\nNot financial advice.');
    return;
  }
  if (mode === 'off') {
    await flagDel('tg:autograde:' + chatId);
    await sendText(chatId, 'Autograde is off.');
    return;
  }
  const current = await flagGet('tg:autograde:' + chatId);
  await sendText(chatId, 'Autograde is ' + (current === '1' ? 'on' : 'off') + '. A chat admin can send /autograde on or /autograde off.');
}

async function askChain(chatId, userId, address, note) {
  await flagSet('tg:pending-chain:' + userId, address, PENDING_TTL_SEC);
  const lead = note ? note + '\n' : '';
  await sendText(chatId, lead + 'Which chain is this contract on?', {
    reply_markup: {
      inline_keyboard: [
        [
          { text: 'Ethereum', callback_data: 'eth:' + address },
          { text: 'BSC', callback_data: 'bsc:' + address },
        ],
        [
          { text: 'Base', callback_data: 'base:' + address },
          { text: 'Arbitrum', callback_data: 'arb:' + address },
        ],
      ],
    },
  });
}

async function overLimit(chatId, ref, autograde, chatCapped) {
  if (autograde && chatCapped) {
    await flagDel('tg:autograde:' + chatId);
    await sendText(chatId, 'Autograde is off. This chat hit the hourly grade cap. A chat admin can turn it back on with /autograde on.\n\nNot financial advice.');
    return;
  }
  if (autograde) return;
  let cached = null;
  if (ref && ref.chain && ref.address && !ref.needsChain) {
    try { cached = await readCachedOnly(ref.chain, ref.address); }
    catch (err) { cached = null; }
  }
  if (cached && cached.letter) {
    await sendReceipt(chatId, cached, { note: 'Over the grade limit. This is the cached receipt.' });
    return;
  }
  const href = ref && ref.chain && ref.address && !ref.needsChain
    ? SITE + '/check/' + ref.chain + '/' + ref.address
    : SITE + '/check';
  await sendText(chatId, 'Over the grade limit. Open the check: ' + href + '\n\nNot financial advice. A letter is a snapshot.');
}

async function chainFromReceipt(address) {
  const slugs = ['eth', 'bsc', 'base', 'arb'];
  const hits = [];
  await Promise.all(slugs.map(async (slug) => {
    let report = null;
    try { report = await readCachedOnly(slug, address); }
    catch (err) { report = null; }
    if (report && report.letter) {
      const chain = normalizeChain(slug);
      hits.push({ slug, name: (chain && chain.name) || report.chainName || slug });
    }
  }));
  if (hits.length !== 1) return null;
  return hits[0];
}

async function gradeRef(chat, from, ref, opts) {
  const options = opts || {};
  const userId = String(from.id);
  const chatId = chat.id;
  const group = chat.type !== 'private';
  const allowance = await gradeAllowance(userId, chatId, group);
  if (!allowance.ok) {
    await overLimit(chatId, ref, !!options.autograde, !!allowance.chat);
    return;
  }
  if (options.autograde) await flagSet('tg:autograde:' + chatId, '1', AUTO_TTL_SEC);
  if (!ref || ref.needsChain || !ref.chain) {
    if (!ref || !ref.address) {
      await sendText(chatId, 'Paste a contract after /grade.');
      return;
    }
    let detectedName = '';
    if (/^0x[a-fA-F0-9]{40}$/.test(ref.address)) {
      const slug = await detectEvmChain(ref.address);
      const chain = slug ? normalizeChain(slug) : null;
      if (chain && chain.kind === 'evm') {
        ref = Object.assign({}, ref, { chain: chain.slug, chainName: chain.name, needsChain: false });
        detectedName = chain.name;
      }
    }
    if (!ref.chain || ref.needsChain) {
      const prior = await chainFromReceipt(ref.address);
      if (prior) {
        ref = Object.assign({}, ref, { chain: prior.slug, chainName: prior.name, needsChain: false });
        detectedName = prior.name;
      }
    }
    if (!ref.chain || ref.needsChain) {
      await askChain(chatId, userId, ref.address, options.extraNote || '');
      return;
    }
    options.detected = detectedName;
  }

  let cached = null;
  try { cached = await readCachedOnly(ref.chain, ref.address); }
  catch (err) { cached = null; }
  if (cached && cached.letter && !options.refresh) {
    let record = null;
    try { record = await readFlipRecord(ref.chain, ref.address); }
    catch (err) { record = null; }
    await sendReceipt(chatId, cached, {
      note: options.extraNote || '',
      previous: previousLine(cached, record),
      detected: options.detected || '',
    });
    return;
  }

  const budget = await reserveFreshGrade('tg-user:' + userId);
  if (!budget.ok) {
    if (cached && cached.letter) {
      await sendReceipt(chatId, cached, {
        note: 'Fresh grades are paused for this hour. This is the cached receipt.',
        detected: options.detected || '',
      });
    } else {
      await sendText(chatId, 'The fresh-grade budget is used up. Open the check: ' + SITE + '/check/' + ref.chain + '/' + ref.address + '\n\nNot financial advice. A letter is a snapshot.');
    }
    return;
  }

  const wait = await sendText(chatId, 'Grading…');
  const messageId = wait && wait.result && wait.result.message_id;
  let report = null;
  try {
    report = await checkToken(ref.chain, ref.address, options.refresh ? { refresh: true } : undefined);
  } catch (err) {
    report = null;
  }
  if (!report || !report.ok) {
    const text = 'The grade did not finish. The letter is incomplete because a feed did not answer.\n' + SITE + '/check/' + ref.chain + '/' + ref.address + '\n\nNot financial advice. A letter is a snapshot.';
    if (messageId) {
      const edited = await callTelegram('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text,
        disable_web_page_preview: true,
      });
      if (edited && edited.ok) return;
    }
    await sendText(chatId, text);
    return;
  }
  let record = null;
  try { record = await readFlipRecord(ref.chain, ref.address); }
  catch (err) { record = null; }
  await sendReceipt(chatId, report, {
    note: options.extraNote || '',
    previous: previousLine(report, record),
    detected: options.detected || '',
  }, messageId ? { message_id: messageId } : null);
}

async function handleCommand(message, command) {
  const chatId = message.chat.id;
  const name = command.name;
  if (name === 'start') {
    await sendText(chatId, 'CIPHER Grade reads a contract and returns the A+ to F receipt.\n\nPaste a contract, a DexScreener URL, or a CIPHER /check link. Put the chain in front (eth, bsc, base, arb, sol) when you know it. A bare 0x address is graded when one chain has the liquidity, and I ask only when that is unclear.\n\nNot financial advice. A letter is a snapshot.', {
      reply_markup: { inline_keyboard: [[{ text: 'Open Ape Check', url: SITE + '/check' }]] },
    });
    const ref = startRef(command.rest);
    if (ref) await gradeRef(message.chat, message.from, ref, {});
    return;
  }
  if (name === 'help') {
    await sendText(chatId, '/grade or /check plus a contract or token URL. Add the chain if you know it: eth, bsc, base, arb, or sol.\n/today is the Grade of the Day, from cache.\n/source is the site and the code.\n/stop ignores autograde for you in this chat.\n/autograde on is for chat admins.\n\nNot financial advice. A letter is a snapshot.');
    return;
  }
  if (name === 'source') {
    await sendText(chatId, SITE + '\nhttps://github.com/viodox/cipher\n\nNot financial advice.');
    return;
  }
  if (name === 'today') {
    await sendToday(chatId);
    return;
  }
  if (name === 'stop' || name === 'optout') {
    if (message.chat.type === 'private') {
      await sendText(chatId, 'There is no autograde in a private chat. Block the bot if you want these messages to stop.');
      return;
    }
    await flagSet('tg:optout:' + chatId + ':' + message.from.id, '1', OPTOUT_TTL_SEC);
    await sendText(chatId, 'Autograde will ignore your messages in this chat. A chat admin can remove the bot if you want it gone.');
    return;
  }
  if (name === 'autograde') {
    await toggleAutograde(message, command.rest);
    return;
  }
  if (name === 'grade' || name === 'check') {
    const refs = findRefs(command.rest);
    if (!refs.length) {
      await sendText(chatId, 'Paste a contract after /grade.');
      return;
    }
    await gradeRef(message.chat, message.from, refs[0], {
      refresh: /\brefresh\b/i.test(command.rest),
      extraNote: refs.length > 1 ? 'Graded the first contract in that message.' : '',
    });
    return;
  }
  await sendText(chatId, 'Try /grade and a contract. /help lists the commands.');
}

async function handleMessage(message) {
  if (!message || !message.chat || !message.from || message.from.is_bot) return;
  if (message.sticker && !message.text && !message.caption) return;
  const text = String(message.text || message.caption || '');
  if (!text.trim()) return;
  if (secretKind(text)) {
    await warnSecret(message.chat.id);
    return;
  }
  const username = botUsername();
  const command = commandFrom(text, username);
  if ((message.forward_origin || message.forward_from || message.forward_date) && !command) return;
  if (/^\/[a-z0-9_]+@/i.test(text) && !command) return;
  if (command) {
    await handleCommand(message, command);
    return;
  }

  const group = message.chat.type !== 'private';
  const reply = replyToUs(message, username);
  const mention = mentionsUs(text, username);
  let autograde = false;
  if (group && !reply && !mention) {
    const opted = await flagGet('tg:optout:' + message.chat.id + ':' + message.from.id);
    const flag = await flagGet('tg:autograde:' + message.chat.id);
    autograde = flag === '1' && opted !== '1';
    if (!autograde) return;
  }

  const pending = await flagGet('tg:pending-chain:' + message.from.id);
  const chainWord = CHAIN_WORD[text.trim().toLowerCase()];
  if (pending && chainWord && (!group || reply || mention || autograde)) {
    const parsed = parseTokenRef(pending, chainWord);
    if (parsed.ok && !parsed.needsChain) {
      await flagDel('tg:pending-chain:' + message.from.id);
      await gradeRef(message.chat, message.from, parsed, { autograde });
      return;
    }
  }

  const refs = findRefs(text);
  if (!refs.length) {
    if (!group) await sendText(message.chat.id, 'Paste a contract or a token URL. /help lists the commands.');
    return;
  }
  await gradeRef(message.chat, message.from, refs[0], {
    autograde,
    extraNote: refs.length > 1 ? 'Graded the first contract in that message.' : '',
  });
}

async function handleCallback(query) {
  if (!query || !query.from || query.from.is_bot) return;
  await callTelegram('answerCallbackQuery', { callback_query_id: query.id });
  if (String(query.data || '') === 'again') {
    if (query.message && query.message.chat) {
      await sendText(query.message.chat.id, 'Paste a contract or a token URL.');
    }
    return;
  }
  const match = String(query.data || '').match(/^(eth|bsc|base|arb):(0x[a-fA-F0-9]{40})$/);
  if (!match || !query.message || !query.message.chat) return;
  const parsed = parseTokenRef(match[2], match[1]);
  if (!parsed.ok || parsed.needsChain) return;
  await flagDel('tg:pending-chain:' + query.from.id);
  await gradeRef(query.message.chat, query.from, parsed, {});
}

async function dispatchUpdate(update) {
  if (!update || typeof update !== 'object') return;
  if (update.callback_query) {
    await handleCallback(update.callback_query);
    return;
  }
  if (update.message) await handleMessage(update.message);
}

function updateFrom(req) {
  const body = req && req.body;
  if (body && typeof body === 'object') return body;
  if (typeof body === 'string' && body.trim()) return JSON.parse(body);
  return null;
}

async function handleTelegram(req, res) {
  try {
    if (!telegramEnabled()) {
      writeJson(res, 503, { ok: false, error: 'telegram_disabled' });
      return;
    }
    if (String((req && req.method) || 'GET').toUpperCase() !== 'POST') {
      writeJson(res, 405, { ok: false, error: 'method_not_allowed' });
      return;
    }
    if (!safeEqual(webhookSecret(), header(req, 'x-telegram-bot-api-secret-token'))) {
      writeJson(res, 401, { ok: false, error: 'unauthorized' });
      return;
    }
    let update = null;
    try { update = updateFrom(req); }
    catch (err) { update = null; }
    try { await dispatchUpdate(update); }
    catch (err) { /* the update can contain a secret; do not log it */ }
    writeJson(res, 200, { ok: true });
  } catch (err) {
    try { writeJson(res, 503, { ok: false, error: 'telegram_disabled' }); }
    catch (inner) { /* the response was already started */ }
  }
}

async function handleTelegramSetup(req, res) {
  try {
    if (!telegramEnabled()) {
      writeJson(res, 503, { ok: false, error: 'telegram_disabled' });
      return;
    }
    if (String((req && req.method) || '').toUpperCase() !== 'POST') {
      writeJson(res, 405, { ok: false, error: 'method_not_allowed' });
      return;
    }
    if (!safeEqual(webhookSecret(), header(req, 'x-telegram-setup-secret'))) {
      writeJson(res, 401, { ok: false, error: 'unauthorized' });
      return;
    }
    const result = await callTelegram('setWebhook', {
      url: SITE + '/api/telegram',
      secret_token: webhookSecret(),
      allowed_updates: ['message', 'callback_query', 'my_chat_member'],
    });
    writeJson(res, result && result.ok ? 200 : 502, { ok: !!(result && result.ok) });
  } catch (err) {
    try { writeJson(res, 503, { ok: false, error: 'telegram_disabled' }); }
    catch (inner) { /* the response was already started */ }
  }
}

module.exports = {
  resetTelegramState,
  setTelegramTransport,
  telegramEnabled,
  secretKind,
  findRefs,
  commandFrom,
  receiptHtml,
  gradeCaption,
  previousLine,
  handleTelegram,
  handleTelegramSetup,
};
