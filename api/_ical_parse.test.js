import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  unfoldLines, parseProperty, parseEvents, parseReservations, isReservation,
  airbnbCode, vrboName, parseIcalDate, isCalendar,
} from './_ical_parse.js';

// Made-up fixtures shaped like the real feeds. Phone digits are fake (5550).
const AIRBNB = [
  'BEGIN:VCALENDAR',
  'PRODID;X-RICAL-TZSOURCE=TZINFO:-//Airbnb Inc//Hosting Calendar 1.0//EN',
  'VERSION:2.0',
  'BEGIN:VEVENT',
  'DTEND;VALUE=DATE:20270111',
  'DTSTART;VALUE=DATE:20270108',
  'UID:1418fb94e984-aaaa1111bbbb2222cccc3333dddd4444@airbnb.com',
  'DESCRIPTION:Reservation URL: https://www.airbnb.com/hosting/reservations/d',
  ' etails/HMTEST1234\\nPhone Number (Last 4 Digits): 5550',
  'SUMMARY:Reserved',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'DTEND;VALUE=DATE:20270120',
  'DTSTART;VALUE=DATE:20270115',
  'UID:1418fb94e984-eeee5555ffff6666@airbnb.com',
  'SUMMARY:Airbnb (Not available)',
  'END:VEVENT',
  'END:VCALENDAR',
].join('\r\n');

const VRBO = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'BEGIN:VEVENT',
  'UID:6d1d7c2a-0000-4000-8000-000000000001',
  'DTSTAMP:20261221T120000Z',
  'DTSTART;VALUE=DATE:20270201',
  'DTEND;VALUE=DATE:20270205',
  'SUMMARY:Reserved - Testguest',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:6d1d7c2a-0000-4000-8000-000000000002',
  'DTSTART;VALUE=DATE:20270210',
  'DTEND;VALUE=DATE:20270212',
  'SUMMARY:Blocked',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:6d1d7c2a-0000-4000-8000-000000000003',
  'DTSTART;VALUE=DATE:20270301',
  'DTEND;VALUE=DATE:20270303',
  'SUMMARY:Reserved - Sam 5550123',
  'END:VEVENT',
  'END:VCALENDAR',
].join('\n');

test('unfoldLines joins continuation lines (space and tab), CRLF and LF', () => {
  assert.deepEqual(unfoldLines('A:1\r\n 23\r\nB:x\n\ty\nC:z'), ['A:123', 'B:xy', 'C:z']);
});

test('parseProperty handles params and quoted colons', () => {
  assert.deepEqual(parseProperty('DTSTART;VALUE=DATE:20270108'), { name: 'DTSTART', params: { VALUE: 'DATE' }, value: '20270108' });
  const p = parseProperty('X-FOO;ALTREP="http://a:b";LANG=en:hello:world');
  assert.equal(p.params.ALTREP, 'http://a:b');
  assert.equal(p.value, 'hello:world');
});

test('parseIcalDate: DATE, UTC date-time → local date, floating date-time', () => {
  assert.equal(parseIcalDate({ value: '20270108' }), '2027-01-08');
  // 03:00Z on Jan 9 is still Jan 8 in New York.
  assert.equal(parseIcalDate({ value: '20270109T030000Z' }), '2027-01-08');
  assert.equal(parseIcalDate({ value: '20270109T030000' }), '2027-01-09');
  assert.equal(parseIcalDate({ value: 'garbage' }), null);
});

test('Airbnb: keeps "Reserved", drops "Not available", label = reservation code from folded URL', () => {
  const r = parseReservations(AIRBNB, 'airbnb');
  assert.equal(r.length, 1);
  assert.deepEqual(r[0], {
    ical_uid: '1418fb94e984-aaaa1111bbbb2222cccc3333dddd4444@airbnb.com',
    source: 'airbnb', label: 'HMTEST1234', check_in: '2027-01-08', check_out: '2027-01-11',
  });
});

test('never returns the phone digits from DESCRIPTION', () => {
  const r = parseReservations(AIRBNB, 'airbnb');
  const json = JSON.stringify(r);
  assert.ok(!json.includes('5550'));
  assert.ok(!json.includes('Phone'));
  assert.ok(!('description' in r[0]));
});

test('VRBO: label = first name, Blocked dropped, digits stripped from names', () => {
  const r = parseReservations(VRBO, 'vrbo');
  assert.equal(r.length, 2);
  assert.equal(r[0].label, 'Testguest');
  assert.equal(r[0].check_in, '2027-02-01');
  assert.equal(r[0].check_out, '2027-02-05'); // DTEND = checkout date
  assert.equal(r[1].label, 'Sam');
  assert.ok(!JSON.stringify(r).includes('5550'));
});

test('isReservation filters summaries', () => {
  assert.ok(isReservation('Reserved'));
  assert.ok(isReservation('Reserved - Ana'));
  assert.ok(!isReservation('Airbnb (Not available)'));
  assert.ok(!isReservation('Blocked'));
  assert.ok(!isReservation('Not Reserved'));
  assert.ok(!isReservation('ReservedX'));
  assert.ok(!isReservation(''));
});

test('airbnbCode / vrboName edge cases', () => {
  assert.equal(airbnbCode('no url here'), null);
  assert.equal(airbnbCode('https://www.airbnb.com/hosting/reservations/details/hmabc123'), 'HMABC123');
  assert.equal(vrboName('Reserved - '), null);
  assert.equal(vrboName('Reserved'), null);
});

test('events without UID, with bad dates, or end ≤ start are skipped; missing DTEND = +1 day', () => {
  const text = [
    'BEGIN:VCALENDAR',
    'BEGIN:VEVENT', 'SUMMARY:Reserved', 'DTSTART;VALUE=DATE:20270101', 'DTEND;VALUE=DATE:20270103', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:a', 'SUMMARY:Reserved', 'DTSTART;VALUE=DATE:20270105', 'DTEND;VALUE=DATE:20270105', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:b', 'SUMMARY:Reserved', 'DTSTART;VALUE=DATE:20270107', 'END:VEVENT',
    'END:VCALENDAR',
  ].join('\n');
  const r = parseReservations(text, 'airbnb');
  assert.equal(r.length, 1);
  assert.equal(r[0].ical_uid, 'b');
  assert.equal(r[0].check_out, '2027-01-08');
  assert.equal(r[0].label, null);
});

test('parseEvents unescapes text; isCalendar detects calendars', () => {
  const ev = parseEvents('BEGIN:VCALENDAR\nBEGIN:VEVENT\nUID:x\nSUMMARY:a\\, b\\; c\nEND:VEVENT\nEND:VCALENDAR');
  assert.equal(ev[0].summary, 'a, b; c');
  assert.ok(isCalendar(AIRBNB));
  assert.ok(!isCalendar('<html>error</html>'));
});
