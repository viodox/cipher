'use strict';

const { esc } = require('./http-util');
const { shell, SITE } = require('./chrome');
const { alertsReady } = require('./alerts-ready');

const BOOKMARKLET = "javascript:(function(){location.href='" + SITE + "/check?q='+encodeURIComponent(location.href);})();";

function telegramBlurb() {
  const username = String(process.env.TELEGRAM_BOT_USERNAME || '').replace(/^@/, '').trim();
  const safe = /^[A-Za-z0-9_]{5,32}$/.test(username) ? username : '';
  if (!safe) {
    return '<p class="tool-note">The public username is the env var TELEGRAM_BOT_USERNAME. Until that is set, this page does not invent a t.me link. Not financial advice.</p>';
  }
  return '<p class="tool-note"><a href="https://t.me/' + esc(safe) + '">Open @' + esc(safe) + '</a>. A deep link grades one contract in a private chat: https://t.me/' + esc(safe) + '?start=eth_YOUR_ADDRESS</p>'
    + '<p class="tool-note">Not financial advice. A letter is a snapshot.</p>';
}

function renderToolsPage() {
  const pattern = SITE + '/check?q=';
  const example = pattern + encodeURIComponent('https://dexscreener.com/ethereum/0x6982508145454ce325ddbe47a25d4ec3d2311933');
  const css = `<style>
.snip{background:#060810;border:1px solid #243050;border-radius:6px;padding:12px;overflow:auto;color:#e8eef8;font-size:14px;line-height:1.5;margin:0 0 1rem;white-space:pre-wrap}
.tool-steps{margin:0 0 1rem 1.1rem;color:var(--ink);font-size:16.5px;line-height:1.6}
.tool-steps li{margin:0 0 .45rem}
.bookmarklet{display:inline-block;margin:0 0 1rem}
.tool-note{color:var(--secondary);font-size:16px;line-height:1.6;margin:0 0 .8rem}
</style>`;
  const body = [
    '<h2>Bookmarklet</h2>',
    '<p class="tool-note">Drag this to the bookmarks bar. On a DexScreener token page or an explorer token page, click it. The browser opens the CIPHER check for the address in that page URL.</p>',
    '<a class="btn bookmarklet" href="' + esc(BOOKMARKLET) + '">CIPHER grade this page</a>',
    '<p class="tool-note">The bookmarklet code, if you would rather paste it yourself:</p>',
    '<pre class="snip">' + esc(BOOKMARKLET) + '</pre>',
    '<ol class="tool-steps">',
    '<li>Show the bookmarks bar.</li>',
    '<li>Drag “CIPHER grade this page” onto it.</li>',
    '<li>Open a token page whose URL contains the chain and contract.</li>',
    '<li>Click the bookmark. CIPHER reads that URL and opens the grade.</li>',
    '</ol>',
    '<h2>URL pattern</h2>',
    '<p class="tool-note">The same handoff without a bookmark. Put an address, a DexScreener URL, or an explorer URL after <b>q=</b>.</p>',
    '<pre class="snip">' + esc(pattern + '<address, DexScreener URL, or explorer URL>') + '</pre>',
    '<p class="tool-note">Example, already encoded:</p>',
    '<pre class="snip">' + esc(example) + '</pre>',
    '<h2>What the check accepts</h2>',
    '<p class="tool-note">A bare contract address (pick the chain when the address is 0x, since that shape is shared by Ethereum, BSC, Base, and Arbitrum). A DexScreener token or pair URL on dexscreener.com. An explorer token or address URL on Etherscan, BscScan, BaseScan, Arbiscan, Solscan, Solana.fm, or explorer.solana.com. A GeckoTerminal token URL. A CIPHER /check/ link. The address has to match that chain. The server does not fetch the page you pasted.</p>',
    '<p class="tool-note">A DexScreener pair URL carries the pair address, not always the token. A GeckoTerminal pool URL is refused, because that address is the pool. Unknown sites are refused.</p>',
    '<h2>Grade in Telegram</h2>',
    '<p class="tool-note">CIPHER Grade reads a contract in a chat and returns the A+ to F receipt. There is no token. A letter is a snapshot, not financial advice. In a group it stays silent unless someone uses /grade or /check, replies to the bot, or mentions it. Autograde is off until a chat admin turns it on.</p>',
    telegramBlurb(),
    '<h2>Embed a grade</h2>',
    '<p class="tool-note">A live iframe for a contract that was already graded. It shows the letter, the name, the date, and a link to the receipt. If the contract is not in the cache, the frame says not graded yet and does not start a grade. The SVG badge is unchanged.</p>',
    '<pre class="snip">&lt;iframe src="https://www.ciphersignal.xyz/embed/grade/eth/YOUR_ADDRESS" width="280" height="140" style="border:0;background:#060810" title="CIPHER grade"&gt;&lt;/iframe&gt;</pre>',
    '<p class="tool-note"><a href="/api/v1">Grade API docs</a> cover the cache read, the refresh rules, and the rate limits. A default read never starts a grade.</p>',
    '<p class="tool-note"><a href="/check">Open Ape Check</a> · <a href="/badge">embed a grade badge</a> · <a href="/today">Grade of the Day</a></p>',
    '<p class="tool-note">Not financial advice. The grade is a receipt of public checks, not a recommendation.</p>',
  ].join('');
  return {
    status: 200,
    html: shell({
      title: 'Tools',
      heading: 'Tools',
      description: 'A bookmarklet and a /check?q= link that open an Ape Check from a DexScreener or explorer URL. Not financial advice.',
      path: '/tools',
      active: 'tools',
      alertsReady: alertsReady(),
      lede: 'Send the page you are looking at to Ape Check. The bookmarklet and the q= link use the URL only. Not financial advice.',
      extraHead: css,
      body,
    }),
    cacheControl: 'public, max-age=300, s-maxage=300',
  };
}

module.exports = { BOOKMARKLET, renderToolsPage };
