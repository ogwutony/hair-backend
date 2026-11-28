// lib/rating.js — optional 1–5 star rating on Duma perspective posts.
// Used by POST /api/duma/culture and PUT /api/duma/:id. The website puts it in
// the Review JSON-LD on /duma/:id so rated venue reviews can show stars in Google.

// Returns { ok: true, value } where value is an integer 1–5 or null (no rating),
// or { ok: false } for anything else. Accepts numbers and numeric strings.
// null, undefined and '' all mean "no rating".
function parseRating(input) {
  if (input === null || input === undefined || input === '') return { ok: true, value: null };
  const n = typeof input === 'string' && /^\s*\d+\s*$/.test(input) ? Number(input) : input;
  if (typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 5) return { ok: true, value: n };
  return { ok: false };
}

const RATING_ERROR = 'rating must be a whole number from 1 to 5, or null';

module.exports = { parseRating, RATING_ERROR };
