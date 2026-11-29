'use strict';

const assert = require('assert');
const { test } = require('node:test');
const { gradeFacts, isBuyGrade, isSkipGrade } = require('../lib/grade');

const clean = {
  honeypot: false,
  mintable: false,
  ownerRenounced: true,
  buyTax: 0,
  sellTax: 0,
  liquidityUsd: 5e6,
  lpLockedOrBurned: true,
  top10Pct: 20,
  ageHours: 400,
  change24h: -2,
};

test('a honeypot is an automatic F', () => {
  const grade = gradeFacts(Object.assign({}, clean, { honeypot: true }), 'eth|0xabc');
  assert.equal(grade.letter, 'F');
  assert.equal(grade.autoF, true);
  assert.equal(grade.score, 0);
  assert.ok(grade.verdicts[0].toLowerCase().indexOf('scam') === -1);
});

test('a clean blue chip stays at A+', () => {
  const grade = gradeFacts(clean, 'eth|pepe');
  assert.equal(grade.letter, 'A+');
  assert.equal(grade.score, 100);
  assert.equal(isBuyGrade(grade.letter), true);
});

test('missing fields stay unknown and cannot be a perfect grade', () => {
  const grade = gradeFacts({
    honeypot: false,
    mintable: null,
    ownerRenounced: null,
    buyTax: null,
    sellTax: null,
    liquidityUsd: null,
    lpLockedOrBurned: null,
    top10Pct: null,
    ageHours: null,
    change24h: null,
  }, 'seed');
  const unknown = grade.checks.filter((row) => row.status === 'unknown');
  assert.equal(unknown.length, 8);
  unknown.forEach((row) => assert.ok(row.detail));
  assert.equal(grade.unknown, 8);
  assert.equal(grade.score, 69);
  assert.equal(grade.letter, 'D+');
  assert.equal(grade.unverified, 'Unverified: 8 checks unknown');
  assert.notEqual(grade.letter, 'A+');
});

test('one unknown check caps the grade at A- and three cap it at B', () => {
  const one = gradeFacts(Object.assign({}, clean, { ownerRenounced: null }), 'one');
  assert.equal(one.unknown, 1);
  assert.equal(one.score, 92);
  assert.equal(one.letter, 'A-');
  assert.equal(one.unverified, 'Unverified: 1 check unknown');
  const three = gradeFacts(Object.assign({}, clean, {
    ownerRenounced: null,
    buyTax: null,
    sellTax: null,
    lpLockedOrBurned: null,
  }), 'three');
  assert.equal(three.unknown, 3);
  assert.equal(three.score, 86);
  assert.equal(three.letter, 'B');
  assert.equal(three.unverified, 'Unverified: 3 checks unknown');
});

test('tax, thin liquidity, and a dump move the letter', () => {
  const grade = gradeFacts(Object.assign({}, clean, {
    buyTax: 12,
    liquidityUsd: 1000,
    change24h: -60,
  }), 'seed-2');
  assert.equal(grade.score, 50);
  assert.equal(grade.letter, 'F');
  assert.equal(isSkipGrade(grade.letter), true);
  assert.equal(grade.verdicts.length, 3);
});

test('the same seed always picks the same verdict line', () => {
  const a = gradeFacts(Object.assign({}, clean, { mintable: true }), 'same');
  const b = gradeFacts(Object.assign({}, clean, { mintable: true }), 'same');
  assert.equal(a.verdicts[0], b.verdicts[0]);
});
