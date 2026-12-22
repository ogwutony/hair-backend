// lib/practical.js — the "Before you go" facts on a Duma venue review (cover, dress code,
// parking, best night…). Optional short text fields the author fills in from Edit post;
// the website shows them as a box on the review page and uses them in its search snippet.
// Used by PUT /api/duma/:id.

// Field → max length. Free text, because real answers vary ("$20 after 10 PM, free before").
const PRACTICAL_FIELDS = {
  bestNight: 120,     // "Wednesdays after midnight"
  cover: 120,         // "$20 at the door"
  dressCode: 120,     // "No strict dress code — business casual"
  age: 40,            // "21+"
  parking: 160,       // "Valet $15, or rideshare"
  reservations: 160,  // "Not needed; the line moves fast"
  music: 120,         // "Afrobeats and amapiano"
  food: 160,          // "Full kitchen until 1 AM"
  goodFor: 120,       // "Groups, dates"
};

const PRACTICAL_ERROR = 'practical must be an object of short text fields (bestNight, cover, dressCode, age, parking, reservations, music, food, goodFor) and visitedAt as YYYY-MM-DD';

// Returns { ok: true, value } — value is a clean object (empty fields dropped) or null when
// nothing is left — or { ok: false } for anything else. null / {} clear the facts.
function parsePractical(input, now = new Date()) {
  if (input === null || input === undefined) return { ok: true, value: null };
  if (typeof input !== 'object' || Array.isArray(input)) return { ok: false };
  const value = {};
  for (const [key, raw] of Object.entries(input)) {
    if (raw === null || raw === undefined || raw === '') continue;
    if (typeof raw !== 'string') return { ok: false };
    const text = raw.replace(/\s+/g, ' ').trim();
    if (!text) continue;
    if (key === 'visitedAt') {
      // The date of the visit the review describes: a real calendar date, not in the future
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
      const d = m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : null;
      if (!d || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3] || +m[1] < 2000) return { ok: false };
      if (d.getTime() > now.getTime() + 36 * 3600 * 1000) return { ok: false };
      value.visitedAt = text;
    } else if (Object.prototype.hasOwnProperty.call(PRACTICAL_FIELDS, key)) {
      value[key] = text.slice(0, PRACTICAL_FIELDS[key]);
    } else {
      return { ok: false };
    }
  }
  return { ok: true, value: Object.keys(value).length ? value : null };
}

module.exports = { parsePractical, PRACTICAL_FIELDS, PRACTICAL_ERROR };
