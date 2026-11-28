const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseRating } = require('./rating');

test('accepts whole numbers 1–5 and numeric strings', () => {
  for (const n of [1, 2, 3, 4, 5]) assert.deepEqual(parseRating(n), { ok: true, value: n });
  assert.deepEqual(parseRating('4'), { ok: true, value: 4 });
});

test('null, undefined and empty string mean no rating', () => {
  for (const v of [null, undefined, '']) assert.deepEqual(parseRating(v), { ok: true, value: null });
});

test('rejects anything else', () => {
  for (const v of [0, 6, -1, 3.5, '3.5', 'five', NaN, Infinity, true, {}, [4], ' ']) {
    assert.equal(parseRating(v).ok, false, `expected ${JSON.stringify(v)} to be rejected`);
  }
});
