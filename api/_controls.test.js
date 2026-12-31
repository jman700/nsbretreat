import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planControl, publicStatus, LIGHT_COLORS } from './_controls.js';
import { ownerPool } from './owner-pool.js';

const st = (over = {}, raw = {}) => ({
  online: true, pool_temp: 85, spa_temp: null, pool_pump: 'on', pool_heater: 'off', spa_pump: 'off', spa_heater: 'off',
  spa_jets: 'off', pool_light: 'off', pool_light_color: null, aux: { aux_1: '0', aux_2: '0', aux_3: '0' },
  _raw: { pool_set_point: '90', spa_set_point: '102', air_temp: '70', pool_heater: '0', ...raw }, ...over,
});

test('switch: sends the toggle only when the state differs', () => {
  assert.equal(planControl('pool_pump', 'on', st()).already, true);
  const p = planControl('pool_pump', 'off', st());
  assert.deepEqual(p.commands, [{ cmd: 'set_pool_pump', params: {} }]);
  assert.equal(p.check(st({ pool_pump: 'off' })), true);
  assert.equal(p.check(st()), false);
  assert.deepEqual(planControl('air_blower', 'on', st()).commands, [{ cmd: 'set_aux_1', params: {} }]);
  assert.deepEqual(planControl('pool_light', true, st()).commands, [{ cmd: 'set_aux_2', params: {} }]);
  assert.deepEqual(planControl('aux_3', 'on', st()).commands, [{ cmd: 'set_aux_3', params: {} }]);
});

test('switch: offline or unknown state → error, nothing planned', () => {
  assert.ok(planControl('pool_pump', 'off', { online: false }).error);
  assert.ok(planControl('aux_3', 'on', st({ aux: {} })).error);
  assert.ok(planControl('pool_pump', 'maybe', st()).error);
  assert.ok(planControl('rm_rf', 'on', st()).error);
});

test('set points: set_temps keeps the other one unchanged; ranges enforced', () => {
  assert.deepEqual(planControl('pool_set_point', 88, st()).commands, [{ cmd: 'set_temps', params: { temp1: 102, temp2: 88 } }]);
  assert.deepEqual(planControl('spa_set_point', 100, st()).commands, [{ cmd: 'set_temps', params: { temp1: 100, temp2: 90 } }]);
  assert.equal(planControl('pool_set_point', 90, st()).already, true);
  assert.ok(planControl('spa_set_point', 110, st()).error);
  assert.ok(planControl('pool_set_point', 88, st({}, { spa_set_point: '' })).error, 'unknown spa set point → refuse');
});

test('light color and spa start', () => {
  const c = planControl('light_color', 'magenta', st());
  assert.deepEqual(c.commands, [{ cmd: 'set_light', params: { aux: '2', light: 8, subtype: 4 } }]);
  assert.equal(LIGHT_COLORS.length, 14);
  const s = planControl('spa_start', 2, st());
  assert.deepEqual(s.commands.map((x) => x.cmd), ['set_spa_pump', 'set_spa_heater']);
  assert.equal(s.hours, 2);
  assert.ok(planControl('spa_start', 9, st()).error);
});

test('publicStatus exposes only the app fields', () => {
  const p = publicStatus(st());
  assert.equal(p.pool_set_point, 90);
  assert.equal(p.spa_set_point, 102);
  assert.equal(p.air_temp, 70);
  assert.equal(p.aux_3, 'off');
  assert.equal(p._raw, undefined);
});

// ── endpoint core with fakes ────────────────────────────────────────────────
function fakeSb(admin = true) {
  const tables = { spa_timer: [{ id: 1, state: 'idle', end_time: 0 }], owner_settings: [{ id: 1, automation_enabled: true }], automation_log: [], admins: admin ? [{ email: 'o@x.test' }] : [] };
  const q = (t) => {
    const ctx = { t, filters: [], op: 'select', row: null };
    const api = {
      select() { return api; }, eq(k, v) { ctx.filters.push([k, v]); return api; },
      maybeSingle() { const rows = tables[t].filter((r) => ctx.filters.every(([k, v]) => r[k] === v)); return Promise.resolve({ data: rows[0] || null, error: null }); },
      insert(row) { tables[t].push(row); return Promise.resolve({ error: null }); },
      upsert(row) { const i = tables[t].findIndex((r) => r.id === row.id); if (i >= 0) tables[t][i] = { ...tables[t][i], ...row }; else tables[t].push(row); return Promise.resolve({ error: null }); },
      update(patch) { return { eq: (k, v) => { tables[t].forEach((r) => { if (r[k] === v) Object.assign(r, patch); }); return Promise.resolve({ error: null }); } }; },
    };
    return api;
  };
  return { tables, from: q, auth: { getUser: async (tok) => ({ data: tok === 'good' ? { user: { email: 'o@x.test' } } : null, error: tok === 'good' ? null : new Error('bad') }) } };
}
const home = (s) => ({ home_screen: [{ status: 'Online' }, { pool_pump: s.pool_pump ? '1' : '0' }, { pool_heater: '0' }, { spa_pump: '0' }, { spa_heater: '0' }, { pool_set_point: '90' }, { spa_set_point: '102' }] });
function fakeIaqua({ fail502 = false } = {}) {
  const s = { pool_pump: true }; const sent = [];
  return {
    sent,
    async command(cmd, params) {
      if (cmd === 'get_home') return home(s);
      if (cmd === 'get_devices') return { devices_screen: [] };
      sent.push(cmd);
      if (cmd === 'set_pool_pump') s.pool_pump = !s.pool_pump;
      if (fail502) throw new Error(`iAqualink command "${cmd}" failed: 502 {"message": "Internal server error"}`);
      return {};
    },
  };
}
const noSleep = async () => {};

test('endpoint: non-admins are refused', async () => {
  const out = await ownerPool({ method: 'GET', authorization: 'Bearer bad', sb: fakeSb(), iaqua: fakeIaqua() });
  assert.equal(out.code, 401);
});

test('endpoint: a 502 that worked is reported confirmed, sent once, logged', async () => {
  const sb = fakeSb(); const iaqua = fakeIaqua({ fail502: true });
  const out = await ownerPool({ method: 'POST', body: { action: 'pool_pump', value: 'off' }, authorization: 'Bearer good', sb, iaqua, sleep: noSleep });
  assert.equal(out.code, 200);
  assert.equal(out.json.confirmed, true);
  assert.deepEqual(iaqua.sent, ['set_pool_pump']);
  assert.match(sb.tables.automation_log[0].detail, /Pool pump off — confirmed/);
});

test('endpoint: already in that state → nothing sent; hold and spa stop write their rows', async () => {
  const sb = fakeSb(); const iaqua = fakeIaqua();
  const a = await ownerPool({ method: 'POST', body: { action: 'pool_pump', value: 'on' }, authorization: 'Bearer good', sb, iaqua, sleep: noSleep });
  assert.equal(a.json.already, true);
  assert.equal(iaqua.sent.length, 0);
  const h = await ownerPool({ method: 'POST', body: { action: 'hold', value: 2 }, authorization: 'Bearer good', sb, iaqua, now: 1000 });
  assert.equal(sb.tables.owner_settings[0].automation_hold_until, new Date(1000 + 2 * 3600e3).toISOString());
  assert.ok(h.json.automation.hold_until);
  await ownerPool({ method: 'POST', body: { action: 'spa_stop' }, authorization: 'Bearer good', sb, iaqua });
  assert.equal(sb.tables.spa_timer[0].state, 'shutting_off');
});
