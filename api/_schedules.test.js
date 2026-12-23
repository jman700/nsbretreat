import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeScheduleList, buildEdit, readSchedules, runOne, runScheduleRequests, parseHHMM } from './_schedules.js';
import { makeFakeSb } from './_test_fake_sb.js';

const EPS = ['r-api-v2', 'p-api-v2', 'p-api-v2-bare', 'prm-v1-bare'];
const LIST = (pumpStart = [8, 0]) => ({
  is_error: false, count: 2, totalCount: 2, pageNum: 1, isNewScheduleAllowed: true, response: 'success',
  scheduleList: [
    { id: 11, deviceId: 1, startHrs: pumpStart[0], startMins: pumpStart[1], stopHrs: 20, stopMins: 0, scheduleDays: 'All Days', vspId: 0 },
    { id: 12, deviceId: 2, startHrs: 17, startMins: 45, stopHrs: 23, stopMins: 0, scheduleDays: 'All Days', vspId: 0 },
  ],
});

// A fake equipment that serves schedules on one endpoint only and applies edits.
function fakeEquipment({ servedBy = 'p-api-v2', applyEdits = true, failEdit = false, offlineFor = 0 } = {}) {
  let start = [8, 0];
  const calls = [];
  let offline = offlineFor;
  const callVia = async (ep, cmd, params) => {
    calls.push({ ep, cmd, params });
    if (offline > 0 && cmd !== 'get_home') { offline--; return { serial: 'X', device_status: 'Offline', is_error: true, response: 'Offline' }; }
    if (cmd === 'get_home') return { attached_system_fw_version: '3.0', home_screen: [] };
    if (ep !== servedBy) {
      if (cmd === 'get_schedule_list') return { message: 'unknown command' };
      throw new Error('wrong endpoint');
    }
    if (cmd === 'get_schedule_list') {
      // Zero-based pages, one schedule per page (exercises paging).
      const all = LIST(start);
      const i = Number(params.pageNum);
      return { ...all, count: all.scheduleList[i] ? 1 : 0, scheduleList: all.scheduleList[i] ? [all.scheduleList[i]] : [] };
    }
    if (cmd === 'get_master_device_list') return { deviceList: [{ id: 1, name: 'Filter Pump' }, { id: 2, name: 'Pool Light' }] };
    if (cmd === 'do_schedule_operation') {
      if (failEdit) throw new Error('iAqualink command "do_schedule_operation" failed: 502');
      if (applyEdits) start = [params.startHrs, params.startMins];
      return LIST(start);
    }
    throw new Error('unexpected ' + cmd);
  };
  return { callVia, calls };
}
const fast = { sleep: async () => {}, verifyWaitMs: 0, waitMs: 0 };

test('normalizeScheduleList / parseHHMM', () => {
  assert.equal(normalizeScheduleList({ foo: 1 }), null);
  const l = normalizeScheduleList(LIST([4, 5]));
  assert.deepEqual(l.schedules[0], { id: 11, deviceId: 1, start: '04:05', stop: '20:00', days: 'All Days', vspId: 0 });
  assert.deepEqual(parseHHMM('4:30'), { h: 4, m: 30 });
  assert.equal(parseHHMM('24:00'), null);
  assert.equal(parseHHMM('4:3'), null);
});

test('buildEdit copies device and days, validates times', () => {
  const cur = normalizeScheduleList(LIST()).schedules[0];
  const e = buildEdit(cur, { start: '04:00' });
  assert.deepEqual(e.params, { operation: 'Edit', scheduleId: '11', deviceId: 1, startHrs: 4, startMins: 0, stopHrs: 20, stopMins: 0, scheduleDays: 'All Days' });
  assert.match(buildEdit(cur, { start: '4am' }).error, /bad start/);
});

test('readSchedules probes endpoints in order and reports each attempt', async () => {
  const eq = fakeEquipment({ servedBy: 'p-api-v2-bare' });
  const r = await readSchedules(eq.callVia, EPS);
  assert.equal(r.endpoint, 'p-api-v2-bare');
  assert.deepEqual(r.attempts.map((a) => a.ok), [false, false, true]);
  const r2 = await readSchedules(eq.callVia, EPS, 'p-api-v2-bare');
  assert.equal(r2.attempts.length, 1);
});

test('list: schedules, device names and the get_home header', async () => {
  const eq = fakeEquipment();
  const out = await runOne({ op: 'list' }, { callVia: eq.callVia, endpointIds: EPS, ...fast });
  assert.equal(out.status, 'done');
  assert.equal(out.result.endpoint, 'p-api-v2');
  assert.equal(out.result.schedules.length, 2);
  assert.equal(out.result.devices[0].name, 'Filter Pump');
  assert.equal(out.result.home_meta.attached_system_fw_version, '3.0');
  assert.ok(!eq.calls.some((c) => c.cmd === 'do_schedule_operation'));
});

test('edit: sends one Edit, re-reads, confirms', async () => {
  const eq = fakeEquipment();
  const out = await runOne({ op: 'edit', params: { scheduleId: 11, start: '04:00' } }, { callVia: eq.callVia, endpointIds: EPS, ...fast });
  assert.equal(out.status, 'done');
  assert.equal(out.result.verified, true);
  assert.equal(out.result.before[0].start, '08:00');
  assert.equal(out.result.after[0].start, '04:00');
  assert.equal(eq.calls.filter((c) => c.cmd === 'do_schedule_operation').length, 1);
});

test('edit: not applied → error "does not show the change"; failure → error; unknown id → nothing sent', async () => {
  let eq = fakeEquipment({ applyEdits: false });
  let out = await runOne({ op: 'edit', params: { scheduleId: 11, start: '04:00' } }, { callVia: eq.callVia, endpointIds: EPS, ...fast });
  assert.equal(out.status, 'error');
  assert.match(out.error, /does not show/);
  eq = fakeEquipment({ failEdit: true });
  out = await runOne({ op: 'edit', params: { scheduleId: 11, start: '04:00' } }, { callVia: eq.callVia, endpointIds: EPS, ...fast });
  assert.match(out.error, /502/);
  eq = fakeEquipment();
  out = await runOne({ op: 'edit', params: { scheduleId: 99, start: '04:00' } }, { callVia: eq.callVia, endpointIds: EPS, ...fast });
  assert.match(out.error, /no schedule with id 99/);
  assert.ok(!eq.calls.some((c) => c.cmd === 'do_schedule_operation'));
});

test('edit already in place → nothing sent', async () => {
  const eq = fakeEquipment();
  const out = await runOne({ op: 'edit', params: { scheduleId: 11, start: '08:00' } }, { callVia: eq.callVia, endpointIds: EPS, ...fast });
  assert.equal(out.result.unchanged, true);
  assert.ok(!eq.calls.some((c) => c.cmd === 'do_schedule_operation'));
});

test('runScheduleRequests: runs the oldest pending request once, records result and log', async () => {
  const sb = makeFakeSb({
    pool_schedule_requests: [
      { id: 1, op: 'list', params: {}, status: 'pending' },
      { id: 2, op: 'edit', params: { scheduleId: 11, start: '04:00' }, status: 'pending' },
    ],
    automation_log: [],
  });
  const eq = fakeEquipment();
  const r1 = await runScheduleRequests({ sb, callVia: eq.callVia, endpointIds: EPS, opts: fast });
  assert.deepEqual([r1.id, r1.status], [1, 'done']);
  const r2 = await runScheduleRequests({ sb, callVia: eq.callVia, endpointIds: EPS, opts: fast });
  assert.deepEqual([r2.id, r2.status], [2, 'done']);
  const r3 = await runScheduleRequests({ sb, callVia: eq.callVia, endpointIds: EPS, opts: fast });
  assert.equal(r3.ran, false);
  const rows = sb.tables.pool_schedule_requests;
  assert.equal(rows[1].result.after[0].start, '04:00');
  assert.equal(sb.tables.automation_log.length, 2);
  assert.match(sb.tables.automation_log[1].detail, /04:00–20:00 All Days: confirmed/);
});

test('offline: brief dropout is re-read on the same endpoint; a long one → retry, nothing sent', async () => {
  let eq = fakeEquipment({ servedBy: 'r-api-v2', offlineFor: 2 });
  let out = await runOne({ op: 'edit', params: { scheduleId: 11, start: '04:00' } }, { callVia: eq.callVia, endpointIds: EPS, ...fast });
  assert.equal(out.status, 'done');
  assert.ok(eq.calls.every((c) => c.ep === 'r-api-v2'));
  eq = fakeEquipment({ servedBy: 'r-api-v2', offlineFor: 100 });
  out = await runOne({ op: 'edit', params: { scheduleId: 11, start: '04:00' } }, { callVia: eq.callVia, endpointIds: EPS, ...fast });
  assert.equal(out.status, 'retry');
  assert.ok(!eq.calls.some((c) => c.cmd === 'do_schedule_operation'));
  assert.ok(eq.calls.every((c) => c.ep === 'r-api-v2'));
});

test('queue: retry puts the request back as pending with tries+1, then gives up at MAX_TRIES', async () => {
  const sb = makeFakeSb({ pool_schedule_requests: [{ id: 1, op: 'list', params: {}, status: 'pending', tries: 0 }], automation_log: [] });
  const runOneFn = async () => ({ status: 'retry', error: 'controller offline (nothing sent)', result: null });
  const r = await runScheduleRequests({ sb, callVia: null, endpointIds: EPS, runOneFn });
  assert.equal(r.status, 'retry');
  assert.deepEqual([sb.tables.pool_schedule_requests[0].status, sb.tables.pool_schedule_requests[0].tries], ['pending', 1]);
  for (let i = 0; i < 30; i++) await runScheduleRequests({ sb, callVia: null, endpointIds: EPS, runOneFn });
  const row = sb.tables.pool_schedule_requests[0];
  assert.equal(row.status, 'error');
  assert.equal(row.tries, 20);
  assert.match(row.error, /gave up after 20 tries/);
});
