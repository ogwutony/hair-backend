const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parsePractical } = require('./practical');

const now = new Date('2026-12-22T12:00:00Z');

test('keeps known fields, trimmed and collapsed; drops empty ones', () => {
  assert.deepEqual(parsePractical({ cover: '  $20   at the door ', dressCode: '', age: '21+', visitedAt: '2026-12-19' }, now),
    { ok: true, value: { cover: '$20 at the door', age: '21+', visitedAt: '2026-12-19' } });
});

test('null, undefined, {} and all-empty fields clear the facts', () => {
  for (const v of [null, undefined, {}, { cover: '', parking: '   ' }]) assert.deepEqual(parsePractical(v, now), { ok: true, value: null });
});

test('long text is cut to the field limit', () => {
  assert.equal(parsePractical({ age: 'x'.repeat(100) }, now).value.age.length, 40);
});

test('rejects unknown fields, non-strings, arrays and bad or future dates', () => {
  for (const v of [[], 'cover', { price: '$5' }, { cover: 20 }, { visitedAt: '12/19/2026' }, { visitedAt: '2026-02-30' },
    { visitedAt: '2027-01-15' }, { visitedAt: '1999-01-01' }, { cover: { $gt: '' } }]) {
    assert.equal(parsePractical(v, now).ok, false, `expected ${JSON.stringify(v)} to be rejected`);
  }
});
