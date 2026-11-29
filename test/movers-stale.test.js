'use strict';

const assert = require('assert');
const { test } = require('node:test');
const {
  rowFromMarket,
  withoutStaleQuotes,
  renderMoversPageFrom,
  QUOTE_MAX_AGE_MS,
} = require('../lib/movers');

test('stale CoinGecko quotes are not shown as live, and sENA is not labeled ENA', () => {
  const live = rowFromMarket({
    id: 'ethena-staked-ena',
    symbol: 'sENA',
    name: 'Staked ENA',
    current_price: 0.103,
    total_volume: 2000000,
    market_cap: 5000000,
    price_change_percentage_24h: 1.2,
    last_updated: new Date().toISOString(),
  });
  assert.equal(live.symbol, 'SENA');
  assert.notEqual(live.symbol, 'ENA');

  const vine = rowFromMarket({
    id: 'vine',
    symbol: 'vine',
    name: 'Vine',
    current_price: 0.009071,
    total_volume: 19777847,
    market_cap: 9070545,
    price_change_percentage_24h: 20.20598,
    last_updated: new Date(Date.now() - QUOTE_MAX_AGE_MS - 60 * 1000).toISOString(),
  });
  const wstar = rowFromMarket({
    id: 'wanted-star',
    symbol: 'wstar',
    name: 'Wanted Star',
    current_price: 0.005223,
    total_volume: 628582,
    market_cap: 5223494,
    price_change_percentage_24h: 656.47402,
    last_updated: '2026-11-26T12:00:00.000Z',
  });
  const split = withoutStaleQuotes([vine, wstar, live], Date.now());
  assert.equal(split.dropped, 2);
  assert.deepEqual(split.rows.map((row) => row.id), ['ethena-staked-ena']);

  const page = renderMoversPageFrom({
    ok: true,
    source: 'meme-token',
    updatedAt: '2026-11-26T12:00:00.000Z',
    universe: 1,
    note: 'A volume spike means today\'s trading is large compared with the coin\'s size. It is not a change versus yesterday.',
    gainers: split.rows.filter((row) => row.change24h > 0),
    losers: [],
    volumeSpikes: [],
    fresh: [],
    coins: split.rows,
    quoteDropped: split.dropped,
  });
  assert.match(page.html, /SENA/);
  assert.match(page.html, /older than 12 hours/);
  assert.equal(page.html.includes('656.5%'), false);
  assert.equal(page.html.includes('$19.78M'), false);
  assert.match(page.html, /2026-11-26 12:00:00 UTC/);
});
