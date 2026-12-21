// api/_ical_parse.js — minimal, dependency-free iCalendar (RFC 5545) parser for the
// Airbnb / VRBO availability feeds. Pure functions; no I/O.
//
// Only what the stay sync needs: VEVENT UID / SUMMARY / DESCRIPTION / DTSTART / DTEND.
// All-day dates (VALUE=DATE) map to 'YYYY-MM-DD'; DTEND is the checkout date.
//
// Privacy: the Airbnb DESCRIPTION carries the guest's phone digits. This module never
// returns DESCRIPTION — only the reservation code extracted from its URL.

// RFC 5545 §3.1: a line starting with a space or tab continues the previous one.
export function unfoldLines(text) {
  const raw = String(text || '').replace(/\r\n|\r/g, '\n').split('\n');
  const out = [];
  for (const line of raw) {
    if ((line.startsWith(' ') || line.startsWith('\t')) && out.length) {
      out[out.length - 1] += line.slice(1);
    } else {
      out.push(line);
    }
  }
  return out.filter((l) => l.length > 0);
}

// "NAME;P1=a;P2=\"x:y\":value" → { name, params: { P1: 'a', P2: 'x:y' }, value }
export function parseProperty(line) {
  let i = 0;
  let inQuote = false;
  for (; i < line.length; i++) {
    const c = line[i];
    if (c === '"') inQuote = !inQuote;
    else if (c === ':' && !inQuote) break;
  }
  if (i >= line.length) return null;
  const head = line.slice(0, i);
  const value = line.slice(i + 1);
  const parts = [];
  let cur = '';
  inQuote = false;
  for (const c of head) {
    if (c === '"') { inQuote = !inQuote; continue; }
    if (c === ';' && !inQuote) { parts.push(cur); cur = ''; continue; }
    cur += c;
  }
  parts.push(cur);
  const name = parts.shift().toUpperCase();
  const params = {};
  for (const p of parts) {
    const eq = p.indexOf('=');
    if (eq > 0) params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1);
  }
  return { name, params, value };
}

export function unescapeText(v) {
  return String(v).replace(/\\([\\;,nN])/g, (_, c) => (c === 'n' || c === 'N' ? '\n' : c));
}

function localDateOf(ms, tz) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(ms));
  const get = (t) => parts.find((p) => p.type === t).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

// DTSTART / DTEND value → 'YYYY-MM-DD' (property-local date).
// VALUE=DATE "20270108" → '2027-01-08'. A UTC date-time ("...T150000Z") is converted to
// the property's local date; a floating / TZID date-time keeps its written date.
export function parseIcalDate(prop, tz = 'America/New_York') {
  if (!prop) return null;
  const v = String(prop.value).trim();
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(v);
  if (!m) return null;
  const [, y, mo, d, hh, mi, ss, z] = m;
  if (hh !== undefined && z) {
    const ms = Date.UTC(+y, +mo - 1, +d, +hh, +mi, +ss);
    return localDateOf(ms, tz);
  }
  return `${y}-${mo}-${d}`;
}

export function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return t.toISOString().slice(0, 10);
}

// All VEVENTs as { uid, summary, description, start, end }.
export function parseEvents(text, tz = 'America/New_York') {
  const events = [];
  let cur = null;
  for (const line of unfoldLines(text)) {
    const p = parseProperty(line);
    if (!p) continue;
    if (p.name === 'BEGIN' && p.value.trim().toUpperCase() === 'VEVENT') { cur = {}; continue; }
    if (p.name === 'END' && p.value.trim().toUpperCase() === 'VEVENT') {
      if (cur) events.push(cur);
      cur = null;
      continue;
    }
    if (!cur) continue;
    if (p.name === 'UID') cur.uid = p.value.trim();
    else if (p.name === 'SUMMARY') cur.summary = unescapeText(p.value).trim();
    else if (p.name === 'DESCRIPTION') cur.description = unescapeText(p.value);
    else if (p.name === 'DTSTART') cur.start = parseIcalDate(p, tz);
    else if (p.name === 'DTEND') cur.end = parseIcalDate(p, tz);
  }
  return events.map((e) => ({
    uid: e.uid || null,
    summary: e.summary || '',
    description: e.description || '',
    start: e.start || null,
    end: e.end || (e.start ? addDays(e.start, 1) : null),
  }));
}

export function isCalendar(text) {
  return /BEGIN:VCALENDAR/i.test(String(text || '')) && /END:VCALENDAR/i.test(String(text || ''));
}

// "Reserved" (Airbnb) / "Reserved - Jane" (VRBO). Blocks ("Airbnb (Not available)",
// "Blocked", ...) are not reservations.
export function isReservation(summary) {
  return /^Reserved(\s*-|\s*$)/i.test(String(summary || '').trim());
}

// Airbnb reservation code from ".../reservations/details/<CODE>".
export function airbnbCode(description) {
  const m = /\/reservations\/details\/([A-Za-z0-9]+)/.exec(String(description || ''));
  return m ? m[1].toUpperCase() : null;
}

// VRBO "Reserved - <first name>" → first name. Digits are stripped as a guard so a
// feed that ever puts a phone number in the summary can't leak it into the label.
export function vrboName(summary) {
  const m = /^Reserved\s*-\s*(.*)$/i.exec(String(summary || '').trim());
  if (!m) return null;
  const name = m[1].replace(/[0-9]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40);
  return name || null;
}

// Reservations from one feed → [{ ical_uid, source, label, check_in, check_out }].
// Never includes DESCRIPTION (phone digits).
export function parseReservations(text, source, tz = 'America/New_York') {
  const out = [];
  for (const e of parseEvents(text, tz)) {
    if (!e.uid || !e.start || !e.end || e.end <= e.start) continue;
    if (!isReservation(e.summary)) continue;
    const label = source === 'airbnb' ? airbnbCode(e.description) : vrboName(e.summary);
    out.push({ ical_uid: e.uid, source, label: label || null, check_in: e.start, check_out: e.end });
  }
  return out;
}
