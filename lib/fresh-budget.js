'use strict';

// Shared fresh-grade budget for the public grade API and the Telegram bot.
// Counters are coarse: a hashed caller and one global hour bucket.
// No chain, address, or message text is stored.

const crypto = require('crypto');
const { kvConfig } = require('./alerts-ready');
const { redisPipeline } = require('./store');

const READ_MAX = 60;
const READ_WINDOW_SEC = 10 * 60;
const FRESH_PER_10_MIN = 5;
const FRESH_10_MIN_SEC = 10 * 60;
const FRESH_PER_HOUR = 20;
const FRESH_HOUR_SEC = 60 * 60;
const FRESH_GLOBAL_PER_HOUR = 200;

const buckets = new Map();

function resetFreshBudget() {
  buckets.clear();
}

function hashIp(ip) {
  const value = String(ip || '').trim() || 'none';
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, 20);
}

function hourStamp(now) {
  return new Date(now || Date.now()).toISOString().slice(0, 13);
}

function memoryIncr(key, windowSec) {
  const now = Date.now();
  let row = buckets.get(key);
  if (!row || now >= row.exp) row = { count: 0, exp: now + windowSec * 1000 };
  row.count += 1;
  buckets.set(key, row);
  return row.count;
}

async function incrWindow(key, windowSec) {
  if (process.env.APE_STORE === 'memory' || !kvConfig()) return memoryIncr(key, windowSec);
  const rows = await redisPipeline([['INCR', key]]);
  const count = rows && Number(rows[0]);
  if (!Number.isFinite(count)) return memoryIncr(key, windowSec);
  if (count === 1) await redisPipeline([['EXPIRE', key, String(windowSec)]]);
  return count;
}

function limited(count, max, retryAfter, scope) {
  if (count > max) return { ok: false, retryAfter, scope, count };
  return null;
}

async function takeRead(ip) {
  const count = await incrWindow('gradeapi:read:' + hashIp(ip), READ_WINDOW_SEC);
  return limited(count, READ_MAX, READ_WINDOW_SEC, 'read') || { ok: true, count };
}

async function takeWindow(key, windowSec, max) {
  const count = await incrWindow(key, windowSec);
  if (count > max) return { ok: false, retryAfter: windowSec, count };
  return { ok: true, count };
}

async function reserveFreshGrade(ip) {
  const hash = hashIp(ip);
  const ten = await incrWindow('gradeapi:rl:' + hash + ':10m', FRESH_10_MIN_SEC);
  const tenLimit = limited(ten, FRESH_PER_10_MIN, FRESH_10_MIN_SEC, 'ip');
  if (tenLimit) return tenLimit;
  const hour = await incrWindow('gradeapi:rl:' + hash + ':1h', FRESH_HOUR_SEC);
  const hourLimit = limited(hour, FRESH_PER_HOUR, FRESH_HOUR_SEC, 'ip');
  if (hourLimit) return hourLimit;
  const global = await incrWindow('grade:fresh:' + hourStamp(), FRESH_HOUR_SEC);
  const globalLimit = limited(global, FRESH_GLOBAL_PER_HOUR, FRESH_HOUR_SEC, 'global');
  if (globalLimit) return globalLimit;
  return { ok: true };
}

module.exports = {
  READ_MAX,
  READ_WINDOW_SEC,
  FRESH_PER_10_MIN,
  FRESH_PER_HOUR,
  FRESH_GLOBAL_PER_HOUR,
  resetFreshBudget,
  hashIp,
  takeRead,
  takeWindow,
  reserveFreshGrade,
};
