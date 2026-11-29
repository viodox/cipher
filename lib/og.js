'use strict';

const fs = require('fs');
const path = require('path');
const { Resvg } = require('@resvg/resvg-js');

const FONT_DIR = path.join(__dirname, '..', 'fonts');
const FONT_FILES = [
  path.join(FONT_DIR, 'Orbitron.ttf'),
  path.join(FONT_DIR, 'ShareTechMono-Regular.ttf'),
];

const STAMP_COLOR = {
  HONEYPOT: '#ff3355',
  RUGGED: '#ff3355',
  CAUTION: '#ffb400',
  CLEAN: '#00ff99',
  UNKNOWN: '#a8b8d4',
};

function xml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch])).replace(/[^\x09\x0A\x0D\x20-\uFFFF]/g, '');
}

function money(n) {
  if (n == null || !Number.isFinite(n)) return 'n/a';
  if (n >= 1e9) return '$' + (n / 1e9).toFixed(1) + 'B';
  if (n >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e3) return '$' + (n / 1e3).toFixed(1) + 'K';
  return '$' + Math.round(n).toLocaleString('en-US');
}

function tax(n) {
  if (n == null || !Number.isFinite(n)) return 'n/a';
  return (Math.round(n * 10) / 10) + '%';
}

function cardSvg(report) {
  const stamp = report.stamp || 'CAUTION';
  const color = STAMP_COLOR[stamp] || STAMP_COLOR.CAUTION;
  const symbol = xml((report.symbol || 'TOKEN').toString().slice(0, 16));
  const name = xml((report.name || '').toString().slice(0, 42));
  const chain = xml(report.chainName || '');
  const score = report.riskScore == null ? 'n/a' : String(report.riskScore);
  const reason = xml((report.reasons && report.reasons[0]) || 'Open the scan for the full flag list');
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg width="1200" height="630" viewBox="0 0 1200 630" xmlns="http://www.w3.org/2000/svg">
  <rect width="1200" height="630" fill="#060810"/>
  <rect x="28" y="28" width="1144" height="574" rx="16" fill="#0b0e1a" stroke="#243050"/>
  <rect x="28" y="28" width="1144" height="8" fill="${color}"/>
  <text x="64" y="108" fill="#00e5ff" font-family="Orbitron" font-size="22" font-weight="700">CIPHER // TOKEN SCAN</text>
  <text x="64" y="250" fill="${color}" font-family="Orbitron" font-size="92" font-weight="700">${xml(stamp)}</text>
  <text x="64" y="318" fill="#e8eef8" font-family="Share Tech Mono" font-size="34">${symbol}  ·  ${chain}</text>
  <text x="64" y="362" fill="#a8b8d4" font-family="Share Tech Mono" font-size="22">${name}</text>
  <rect x="64" y="400" width="250" height="108" rx="8" fill="#060810" stroke="#243050"/>
  <rect x="334" y="400" width="250" height="108" rx="8" fill="#060810" stroke="#243050"/>
  <rect x="604" y="400" width="250" height="108" rx="8" fill="#060810" stroke="#243050"/>
  <rect x="874" y="400" width="250" height="108" rx="8" fill="#060810" stroke="#243050"/>
  <text x="84" y="438" fill="#a8b8d4" font-family="Share Tech Mono" font-size="16">BUY TAX</text>
  <text x="84" y="482" fill="#e8eef8" font-family="Orbitron" font-size="32" font-weight="700">${xml(tax(report.buyTax))}</text>
  <text x="354" y="438" fill="#a8b8d4" font-family="Share Tech Mono" font-size="16">SELL TAX</text>
  <text x="354" y="482" fill="#e8eef8" font-family="Orbitron" font-size="32" font-weight="700">${xml(tax(report.sellTax))}</text>
  <text x="624" y="438" fill="#a8b8d4" font-family="Share Tech Mono" font-size="16">LIQUIDITY</text>
  <text x="624" y="482" fill="#e8eef8" font-family="Orbitron" font-size="32" font-weight="700">${xml(money(report.liquidityUsd))}</text>
  <text x="894" y="438" fill="#a8b8d4" font-family="Share Tech Mono" font-size="16">RISK</text>
  <text x="894" y="482" fill="${color}" font-family="Orbitron" font-size="32" font-weight="700">${xml(score)}</text>
  <text x="64" y="552" fill="#c9d4e6" font-family="Share Tech Mono" font-size="18">${reason}</text>
  <text x="64" y="584" fill="#a8b8d4" font-family="Share Tech Mono" font-size="16">ciphersignal.xyz  ·  not financial advice</text>
</svg>`;
}

function renderPng(svg) {
  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: 1200 },
    font: {
      fontFiles: FONT_FILES.filter((file) => fs.existsSync(file)),
      loadSystemFonts: false,
      defaultFontFamily: 'Share Tech Mono',
    },
  });
  return resvg.render().asPng();
}

function renderCard(report) {
  return renderPng(cardSvg(report || { stamp: 'CAUTION', symbol: '???', chainName: '', reasons: ['Scan unavailable'] }));
}

function linePct(value) {
  if (value == null || !Number.isFinite(Number(value))) return 'n/a';
  const n = Number(value);
  return (n > 0 ? '+' : '') + n.toFixed(1) + '%';
}

function moversSvg(data) {
  const gainers = (data && data.gainers ? data.gainers : []).slice(0, 4);
  const losers = (data && data.losers ? data.losers : []).slice(0, 4);
  function lines(rows, y0, color, xLabel, xValue) {
    if (!rows.length) {
      return `<text x="${xLabel}" y="${y0}" fill="#a8b8d4" font-family="Share Tech Mono" font-size="24">no rows</text>`;
    }
    return rows.map((row, index) => {
      const y = y0 + index * 42;
      const label = xml((row.symbol || '').slice(0, 10));
      return `<text x="${xLabel}" y="${y}" fill="${color}" font-family="Orbitron" font-size="28" font-weight="700">${label}</text>
  <text x="${xValue}" y="${y}" fill="#e8eef8" font-family="Share Tech Mono" font-size="26">${xml(linePct(row.change24h))}</text>`;
    }).join('');
  }
  const stamp = data && data.ok ? '24H BOARD' : 'UNAVAILABLE';
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg width="1200" height="630" viewBox="0 0 1200 630" xmlns="http://www.w3.org/2000/svg">
  <rect width="1200" height="630" fill="#060810"/>
  <rect x="28" y="28" width="1144" height="574" rx="16" fill="#0b0e1a" stroke="#243050"/>
  <rect x="28" y="28" width="1144" height="8" fill="#00e5ff"/>
  <text x="64" y="100" fill="#00e5ff" font-family="Orbitron" font-size="22" font-weight="700">CIPHER // TOP MOVERS</text>
  <text x="64" y="168" fill="#e8eef8" font-family="Orbitron" font-size="54" font-weight="700">${xml(stamp)}</text>
  <text x="64" y="230" fill="#a8b8d4" font-family="Share Tech Mono" font-size="18">GAINERS</text>
  <text x="640" y="230" fill="#a8b8d4" font-family="Share Tech Mono" font-size="18">LOSERS</text>
  ${lines(gainers, 280, '#00ff99', 64, 300)}
  ${lines(losers, 280, '#ff3355', 640, 900)}
  <text x="64" y="560" fill="#a8b8d4" font-family="Share Tech Mono" font-size="18">ciphersignal.xyz/movers  ·  not financial advice</text>
</svg>`;
}

function coinSvg(coin) {
  const symbol = xml('$' + ((coin && coin.symbol) || 'TOKEN').toString().slice(0, 14));
  const name = xml(((coin && coin.name) || 'Coin').toString().slice(0, 42));
  const change = coin && coin.change24h;
  const color = change == null ? '#a8b8d4' : (change >= 0 ? '#00ff99' : '#ff3355');
  const price = coin && coin.price != null && Number.isFinite(Number(coin.price)) ? coin.price : null;
  let priceText = 'n/a';
  if (price != null) {
    const abs = Math.abs(price);
    priceText = abs >= 1 ? '$' + abs.toLocaleString('en-US', { maximumFractionDigits: 2 }) : (abs >= 0.0001 ? '$' + abs.toFixed(6) : '$' + abs.toExponential(2));
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg width="1200" height="630" viewBox="0 0 1200 630" xmlns="http://www.w3.org/2000/svg">
  <rect width="1200" height="630" fill="#060810"/>
  <rect x="28" y="28" width="1144" height="574" rx="16" fill="#0b0e1a" stroke="#243050"/>
  <rect x="28" y="28" width="1144" height="8" fill="${color}"/>
  <text x="64" y="108" fill="#00e5ff" font-family="Orbitron" font-size="22" font-weight="700">CIPHER // COIN</text>
  <text x="64" y="240" fill="#e8eef8" font-family="Orbitron" font-size="84" font-weight="700">${symbol}</text>
  <text x="64" y="300" fill="#a8b8d4" font-family="Share Tech Mono" font-size="28">${name}</text>
  <text x="64" y="420" fill="#e8eef8" font-family="Orbitron" font-size="64" font-weight="700">${xml(priceText)}</text>
  <text x="64" y="490" fill="${color}" font-family="Share Tech Mono" font-size="36">${xml(linePct(change))}  24H</text>
  <text x="64" y="560" fill="#a8b8d4" font-family="Share Tech Mono" font-size="18">ciphersignal.xyz/coin/${xml((coin && coin.id) || '')}  ·  not financial advice</text>
</svg>`;
}

function renderMoversCard(data) {
  return renderPng(moversSvg(data || { ok: false }));
}

function renderCoinCard(coin) {
  return renderPng(coinSvg(coin || { symbol: '???', name: 'Unavailable', id: '' }));
}

const APE_FACT = {
  honeypot: "Can't sell",
  mintable: 'Mint is on',
  owner: 'Owner still set',
  tax: 'Tax over 10%',
  liquidity: 'Liquidity under $10k',
  lp: 'LP not locked',
  holders: 'Top 10 over 50%',
  age: 'Pool under 24h',
  dump: 'Down over 50%',
};

function apeFactLines(report) {
  const lines = [];
  if (report && report.unverified) lines.push(String(report.unverified));
  (report.checks || []).forEach((row) => {
    if (row.status === 'fail' && APE_FACT[row.id]) lines.push(APE_FACT[row.id]);
  });
  if (lines.length < 3 && report.liquidityUsd != null) lines.push('Liquidity ' + money(report.liquidityUsd));
  if (lines.length < 3 && report.buyTax != null) lines.push('Buy tax ' + tax(report.buyTax));
  if (lines.length < 3 && report.sellTax != null) lines.push('Sell tax ' + tax(report.sellTax));
  if (lines.length < 3 && report.change24h != null) lines.push('24h ' + linePct(report.change24h));
  while (lines.length < 3) lines.push('Public on-chain data');
  return lines.slice(0, 3);
}

function apeSvg(report, logoHref) {
  const letter = String((report && report.letter) || '?').slice(0, 3);
  const head = letter.charAt(0);
  const color = head === 'A' ? '#00ff99' : head === 'B' ? '#00e5ff' : head === 'C' ? '#ffb400' : head === 'D' ? '#ff7a45' : '#ff3355';
  const symbol = xml('$' + String((report && report.symbol) || 'TOKEN').replace(/^\$/, '').slice(0, 14));
  const name = xml(String((report && (report.name || report.chainName)) || '').slice(0, 42));
  const facts = apeFactLines(report || {});
  const unverified = xml(String((report && report.unverified) || '').slice(0, 48));
  const verdict = xml(String((report && report.verdicts && report.verdicts[0]) || (report && report.error) || 'Public contract data only.').slice(0, 110));
  const letterSize = letter.length > 2 ? 132 : letter.length > 1 ? 168 : 210;
  const logo = logoHref
    ? `<clipPath id="logoClip"><circle cx="132" cy="168" r="34"/></clipPath>
  <circle cx="132" cy="168" r="36" fill="#111625" stroke="#243050"/>
  <image href="${xml(logoHref)}" x="96" y="132" width="72" height="72" clip-path="url(#logoClip)"/>`
    : '';
  const symbolX = logoHref ? 186 : 72;
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg width="1200" height="630" viewBox="0 0 1200 630" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <radialGradient id="glow" cx="18%" cy="58%" r="55%">
      <stop offset="0%" stop-color="${color}" stop-opacity="0.28"/>
      <stop offset="70%" stop-color="#060810" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="1200" height="630" fill="#060810"/>
  <rect width="1200" height="630" fill="url(#glow)"/>
  <rect x="28" y="28" width="1144" height="574" rx="18" fill="#0b0e1a" fill-opacity="0.92" stroke="#243050"/>
  <rect x="28" y="28" width="1144" height="8" fill="${color}"/>
  <text x="72" y="92" fill="#00e5ff" font-family="Orbitron" font-size="22" font-weight="700">CIPHER // APE CHECK</text>
  <text x="1128" y="92" fill="#a8b8d4" font-family="Share Tech Mono" font-size="18" text-anchor="end">ciphersignal.xyz</text>
  ${logo}
  <text x="${symbolX}" y="160" fill="#d8e8ff" font-family="Orbitron" font-size="42" font-weight="700">${symbol}</text>
  <text x="${symbolX}" y="198" fill="#c9d4e6" font-family="Share Tech Mono" font-size="22">${name}</text>
  <text x="64" y="470" fill="${color}" font-family="Orbitron" font-size="${letterSize}" font-weight="700">${xml(letter)}</text>
  <text x="430" y="300" fill="#a8b8d4" font-family="Share Tech Mono" font-size="16">01</text>
  <text x="470" y="300" fill="#d8e8ff" font-family="Share Tech Mono" font-size="28">${xml(facts[0])}</text>
  <text x="430" y="356" fill="#a8b8d4" font-family="Share Tech Mono" font-size="16">02</text>
  <text x="470" y="356" fill="#d8e8ff" font-family="Share Tech Mono" font-size="28">${xml(facts[1])}</text>
  <text x="430" y="412" fill="#a8b8d4" font-family="Share Tech Mono" font-size="16">03</text>
  <text x="470" y="412" fill="#d8e8ff" font-family="Share Tech Mono" font-size="28">${xml(facts[2])}</text>
  ${unverified ? `<text x="430" y="468" fill="#ffb400" font-family="Share Tech Mono" font-size="22">${unverified}</text>` : ''}
  <text x="72" y="548" fill="#c8d8f0" font-family="Share Tech Mono" font-size="20">${verdict}</text>
  <text x="72" y="582" fill="#a8b8d4" font-family="Share Tech Mono" font-size="16">Contract safety grade, not price prediction. Not financial advice.</text>
</svg>`;
}

function renderApeCard(report, logoHref) {
  return renderPng(apeSvg(report || { letter: '?', symbol: 'TOKEN', verdicts: ['Check unavailable'] }, logoHref || ''));
}

function smartMoneySvg(feed) {
  const rows = (feed && feed.buys ? feed.buys : []).slice(0, 4);
  const lines = rows.length
    ? rows.map((row, index) => {
      const y = 250 + index * 64;
      const letter = xml(row.letter || '·');
      const label = xml('$' + String(row.symbol || 'TOKEN').slice(0, 12) + '  ·  ' + String(row.walletName || '').slice(0, 22));
      return '<text x="72" y="' + y + '" fill="#e8eef8" font-family="Share Tech Mono" font-size="28">' + label + '</text>' +
        '<text x="1040" y="' + y + '" fill="#00e5ff" font-family="Orbitron" font-size="28" text-anchor="end">' + letter + '</text>';
    }).join('')
    : '<text x="72" y="320" fill="#e8eef8" font-family="Share Tech Mono" font-size="32">Public wallets · last 24 hours</text>';
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg width="1200" height="630" viewBox="0 0 1200 630" xmlns="http://www.w3.org/2000/svg">
  <rect width="1200" height="630" fill="#060810"/>
  <rect x="28" y="28" width="1144" height="574" rx="18" fill="#0b0e1a" stroke="#243050"/>
  <rect x="28" y="28" width="1144" height="8" fill="#00e5ff"/>
  <text x="72" y="110" fill="#00e5ff" font-family="Orbitron" font-size="22" font-weight="700">CIPHER // SMART MONEY</text>
  <text x="72" y="168" fill="#e4eef8" font-family="Orbitron" font-size="42" font-weight="700">Public inflows · 24h</text>
  ${lines}
  <text x="72" y="560" fill="#a8b8d4" font-family="Share Tech Mono" font-size="18">ciphersignal.xyz/smart-money  ·  public checks, not a call</text>
</svg>`;
}

function renderSmartMoneyCard(feed) {
  return renderPng(smartMoneySvg(feed || { buys: [] }));
}

function fortuneSvg(model) {
  const winner = model && model.winner;
  const symbol = xml('$' + String((winner && winner.symbol) || 'COIN').replace(/^\$/, '').slice(0, 14));
  const name = xml(String((winner && winner.name) || 'A random coin from the market list').slice(0, 48));
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg width="1200" height="630" viewBox="0 0 1200 630" xmlns="http://www.w3.org/2000/svg">
  <rect width="1200" height="630" fill="#060810"/>
  <rect x="28" y="28" width="1144" height="574" rx="18" fill="#0b0e1a" stroke="#243050"/>
  <rect x="28" y="28" width="1144" height="8" fill="#00e5ff"/>
  <text x="72" y="110" fill="#00e5ff" font-family="Orbitron" font-size="22" font-weight="700">CIPHER // FORTUNE</text>
  <text x="72" y="190" fill="#e4eef8" font-family="Orbitron" font-size="54" font-weight="700">${symbol}</text>
  <text x="72" y="240" fill="#c9d4e6" font-family="Share Tech Mono" font-size="28">${name}</text>
  <text x="72" y="340" fill="#e8eef8" font-family="Share Tech Mono" font-size="30">Spin the wheel. Land on a random coin.</text>
  <text x="72" y="392" fill="#e8eef8" font-family="Share Tech Mono" font-size="30">Today’s decoded breakdown. Free. For fun.</text>
  <text x="72" y="470" fill="#00e5ff" font-family="Orbitron" font-size="22">NOT A PREDICTION</text>
  <text x="72" y="560" fill="#a8b8d4" font-family="Share Tech Mono" font-size="18">ciphersignal.xyz/cipher-fortune</text>
</svg>`;
}

function renderFortuneCard(model) {
  return renderPng(fortuneSvg(model || { winner: null }));
}

function flipLetterColor(letter) {
  const head = String(letter || '').charAt(0);
  if (head === 'A') return '#00ff99';
  if (head === 'B') return '#00e5ff';
  if (head === 'C') return '#ffb400';
  if (head === 'D') return '#ff7a45';
  return '#ff3355';
}

function flipsSvg(events) {
  const rows = (Array.isArray(events) ? events : []).slice(0, 4);
  const lines = rows.length
    ? rows.map((event, index) => {
      const y = 248 + index * 68;
      const symbol = xml('$' + String((event && event.symbol) || 'TOKEN').replace(/^\$/, '').slice(0, 12));
      const thenLetter = xml(String((event && event.then && event.then.letter) || '?'));
      const nowLetter = xml(String((event && event.now && event.now.letter) || '?'));
      const color = flipLetterColor(event && event.now && event.now.letter);
      return '<text x="72" y="' + y + '" fill="#e8eef8" font-family="Orbitron" font-size="32" font-weight="700">' + symbol + '</text>'
        + '<text x="460" y="' + y + '" fill="#a8b8d4" font-family="Share Tech Mono" font-size="30">' + thenLetter + '</text>'
        + '<text x="600" y="' + y + '" fill="#c9d4e6" font-family="Share Tech Mono" font-size="28">→</text>'
        + '<text x="680" y="' + y + '" fill="' + color + '" font-family="Orbitron" font-size="32" font-weight="700">' + nowLetter + '</text>';
    }).join('')
    : '<text x="72" y="300" fill="#e8eef8" font-family="Share Tech Mono" font-size="32">Waiting for a letter to change</text>'
      + '<text x="72" y="352" fill="#c9d4e6" font-family="Share Tech Mono" font-size="24">Earlier receipt vs later grade</text>';
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg width="1200" height="630" viewBox="0 0 1200 630" xmlns="http://www.w3.org/2000/svg">
  <rect width="1200" height="630" fill="#060810"/>
  <rect x="28" y="28" width="1144" height="574" rx="18" fill="#0b0e1a" stroke="#243050"/>
  <rect x="28" y="28" width="1144" height="8" fill="#00e5ff"/>
  <text x="72" y="110" fill="#00e5ff" font-family="Orbitron" font-size="22" font-weight="700">CIPHER // GRADE FLIPS</text>
  <text x="72" y="168" fill="#e4eef8" font-family="Orbitron" font-size="36" font-weight="700">Earlier receipt vs later letter</text>
  ${lines}
  <text x="72" y="548" fill="#e8eef8" font-family="Share Tech Mono" font-size="20">Not a price call. Public snapshots, not an audit.</text>
  <text x="72" y="582" fill="#a8b8d4" font-family="Share Tech Mono" font-size="16">ciphersignal.xyz/flips</text>
</svg>`;
}

function renderFlipsCard(events) {
  return renderPng(flipsSvg(events || []));
}

function todayLetterColor(letter) {
  const head = String(letter || '').charAt(0);
  if (head === 'A') return '#00ff99';
  if (head === 'B') return '#00e5ff';
  if (head === 'C') return '#ffb400';
  if (head === 'D') return '#ff7a45';
  return '#ff3355';
}

function cardLine(text, limit) {
  const raw = String(text || '').replace(/\s+/g, ' ').trim();
  const dot = raw.indexOf('. ');
  const sentence = dot === -1 ? raw : raw.slice(0, dot + 1);
  if (sentence.length <= limit) return sentence;
  return sentence.slice(0, limit - 1).trim() + '…';
}

function todaySvg(model) {
  const pick = model && model.pick;
  const date = xml(String((model && model.date) || ''));
  if (!pick) {
    return `<?xml version="1.0" encoding="UTF-8"?>
<svg width="1200" height="630" viewBox="0 0 1200 630" xmlns="http://www.w3.org/2000/svg">
  <rect width="1200" height="630" fill="#060810"/>
  <rect x="28" y="28" width="1144" height="574" rx="18" fill="#0b0e1a" stroke="#243050"/>
  <rect x="28" y="28" width="1144" height="8" fill="#00e5ff"/>
  <text x="72" y="110" fill="#00e5ff" font-family="Orbitron" font-size="22" font-weight="700">CIPHER // GRADE OF THE DAY</text>
  <text x="72" y="250" fill="#e8eef8" font-family="Orbitron" font-size="48" font-weight="700">No complete grade today</text>
  <text x="72" y="320" fill="#c9d4e6" font-family="Share Tech Mono" font-size="28">${date} · Eastern Time</text>
  <text x="72" y="390" fill="#e8eef8" font-family="Share Tech Mono" font-size="26">Nothing cached cleared the bar.</text>
  <text x="72" y="560" fill="#a8b8d4" font-family="Share Tech Mono" font-size="18">Not financial advice. ciphersignal.xyz/today</text>
</svg>`;
  }
  const letter = String(pick.letter || '?').slice(0, 3);
  const color = todayLetterColor(letter);
  const symbol = xml('$' + String(pick.symbol || 'TOKEN').replace(/^\$/, '').slice(0, 14));
  const name = xml(String(pick.name || '').slice(0, 42));
  const score = xml(String(pick.score) + '/100');
  const liq = xml('Liquidity ' + money(Number(pick.liquidityUsd)));
  const why = xml(cardLine(pick.why, 78));
  const letterSize = letter.length > 2 ? 120 : letter.length > 1 ? 150 : 180;
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg width="1200" height="630" viewBox="0 0 1200 630" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <radialGradient id="todayGlow" cx="18%" cy="58%" r="55%">
      <stop offset="0%" stop-color="${color}" stop-opacity="0.28"/>
      <stop offset="70%" stop-color="#060810" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="1200" height="630" fill="#060810"/>
  <rect width="1200" height="630" fill="url(#todayGlow)"/>
  <rect x="28" y="28" width="1144" height="574" rx="18" fill="#0b0e1a" fill-opacity="0.92" stroke="#243050"/>
  <rect x="28" y="28" width="1144" height="8" fill="${color}"/>
  <text x="72" y="100" fill="#00e5ff" font-family="Orbitron" font-size="22" font-weight="700">CIPHER // GRADE OF THE DAY</text>
  <text x="1128" y="100" fill="#a8b8d4" font-family="Share Tech Mono" font-size="18" text-anchor="end">${date}</text>
  <text x="72" y="180" fill="#e8eef8" font-family="Orbitron" font-size="48" font-weight="700">${symbol}</text>
  <text x="72" y="220" fill="#c9d4e6" font-family="Share Tech Mono" font-size="24">${name}</text>
  <text x="72" y="470" fill="${color}" font-family="Orbitron" font-size="${letterSize}" font-weight="700">${xml(letter)}</text>
  <text x="430" y="340" fill="#e8eef8" font-family="Share Tech Mono" font-size="32">${score}</text>
  <text x="430" y="392" fill="#e8eef8" font-family="Share Tech Mono" font-size="28">${liq}</text>
  <text x="72" y="530" fill="#c8d8f0" font-family="Share Tech Mono" font-size="20">${why}</text>
  <text x="72" y="574" fill="#a8b8d4" font-family="Share Tech Mono" font-size="16">Not financial advice. Cached receipt, not a prediction.</text>
</svg>`;
}

function renderTodayCard(model) {
  return renderPng(todaySvg(model || { pick: null, date: '' }));
}

module.exports = { renderCard, renderMoversCard, renderCoinCard, renderApeCard, renderSmartMoneyCard, renderFortuneCard, renderFlipsCard, renderTodayCard, todaySvg, apeFactLines, apeSvg };
