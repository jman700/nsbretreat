import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildReading, recordReading } from './_readings.js';

// Shape of a real get_home payload (2026-12-21), as parseHomeScreen keeps it in _raw.
const RAW = {
  status: 'Online',
  response: "AQU='70','0E 00 01'",
  system_type: '0', temp_scale: 'F',
  spa_temp: '', pool_temp: '85', air_temp: '71',
  spa_set_point: '102', pool_set_point: '90',
  cover_pool: '', freeze_protection: '0',
  spa_pump: '0', pool_pump: '1', spa_heater: '0', pool_heater: '1',
  solar_heater: '', spa_salinity: '', pool_salinity: '', orp: '', ph: '',
  is_icl_present: 'absent', icl_custom_color_info: [], heatpump_info: {},
  pool_chill_set_point: '',
  swc_info: { isswcPresent: true, swcPoolValue: 80, swcPoolStatus: 'running' },
  relay_count: '4',
};
const NOW = Date.UTC(2026, 11, 21, 15, 18, 0);
const online = (over = {}) => ({
  online: true, spa_jets: 'off', pool_light: 'off', pool_light_color: null, _raw: RAW, ...over,
});

test('maps temps, set points and raw equipment codes', () => {
  const r = buildReading({ status: online(), now: NOW, timerState: 'idle' });
  assert.equal(r.read_at, '2026-12-21T15:18:00.000Z');
  assert.equal(r.online, true);
  assert.equal(r.pool_temp, 85);
  assert.equal(r.air_temp, 71);
  assert.equal(r.spa_temp, null);          // blank while in pool mode
  assert.equal(r.pool_set_point, 90);
  assert.equal(r.spa_set_point, 102);
  assert.equal(r.pool_pump, 1);
  assert.equal(r.pool_heater, 1);
  assert.equal(r.spa_heater, 0);
  assert.equal(r.solar_heater, null);
  assert.equal(r.freeze_protection, 0);
  assert.equal(r.timer_state, 'idle');
});

test('keeps heater code 3 (enabled, not firing) distinct from 1 (heating)', () => {
  const r = buildReading({ status: online({ _raw: { ...RAW, pool_heater: '3' } }), now: NOW });
  assert.equal(r.pool_heater, 3);
});

test('maps salt chlorinator, aux states and blank chemistry', () => {
  const r = buildReading({ status: online({ spa_jets: 'on', pool_light: 'on', pool_light_color: 'violet' }), now: NOW });
  assert.equal(r.swc_present, true);
  assert.equal(r.swc_output_pct, 80);
  assert.equal(r.swc_status, 'running');
  assert.equal(r.spa_jets, true);
  assert.equal(r.pool_light, true);
  assert.equal(r.pool_light_color, 'violet');
  assert.equal(r.ph, null);
  assert.equal(r.orp, null);
  assert.equal(r.pool_salinity, null);
});

test('parses chemistry when the controller reports it', () => {
  const r = buildReading({ status: online({ _raw: { ...RAW, ph: '7.4', orp: '650', pool_salinity: '3200' } }), now: NOW });
  assert.equal(r.ph, 7.4);
  assert.equal(r.orp, 650);
  assert.equal(r.pool_salinity, 3200);
});

test('extra keeps unmapped non-empty fields, drops blanks and the hex frame', () => {
  const r = buildReading({ status: online({ _raw: { ...RAW, new_sensor: '12' } }), now: NOW });
  assert.deepEqual(r.extra, {
    status: 'Online', system_type: '0', temp_scale: 'F', is_icl_present: 'absent', relay_count: '4', new_sensor: '12',
  });
});

test('offline status → online=false row with nulls and the error kept', () => {
  const r = buildReading({ status: { online: false, error: 'timeout', _raw: {} }, now: NOW });
  assert.equal(r.online, false);
  assert.equal(r.pool_temp, null);
  assert.equal(r.spa_jets, null);
  assert.deepEqual(r.extra, { error: 'timeout' });
});

test('recordReading inserts the built row once', async () => {
  const rows = [];
  const row = await recordReading({ status: online(), now: NOW, timerState: 'active', insert: async (x) => rows.push(x) });
  assert.equal(rows.length, 1);
  assert.equal(rows[0], row);
  assert.equal(rows[0].timer_state, 'active');
});
