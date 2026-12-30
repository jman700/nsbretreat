// Heating cost from a gas bill. The functions live inline in admin.html, so pull them out by name.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const html = fs.readFileSync(new URL('../admin.html', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const pick = (name) => {
  const m = html.match(new RegExp(`\\n    function ${name}\\([\\s\\S]*?\\n    }\\n`)) ||
            html.match(new RegExp(`\\n    function ${name}\\(.*}\\n`));
  assert.ok(m, `${name} not found in admin.html`);
  return m[0];
};
const start = html.match(/var HEAT_LOG_START = '[^']+';/)[0];
const names = ['heatSessionSeconds', 'heatPeriodBounds', 'heatClippedSeconds', 'heatFullyLogged', 'gasCostPerTherm', 'heatComputeMonth'];
const api = new Function(`${start}\n${names.map(pick).join('\n')}\nreturn { ${names.join(', ')} };`)();

const session = (iso, hours, type = 'spa') => {
  const at = new Date(iso).getTime();
  return { heater_type: type, started_at: at, ended_at: at + hours * 3600000, duration_seconds: hours * 3600 };
};
const near = (a, b) => assert.ok(Math.abs(a - b) < 0.005, `expected ${b}, got ${a}`);
const nov = { period_month: '2026-11', service_start: '2026-10-16', service_end: '2026-11-12',
              therms: 45.26, cost_usd: 128.38, fixed_charge: 31.52, baseline_therms: 5 };

test('cost per therm leaves out the fixed charge', () => {
  near(api.gasCostPerTherm(nov), 2.14);
  near(api.gasCostPerTherm({ ...nov, fixed_charge: 0 }), 2.8365);
  near(api.gasCostPerTherm({ ...nov, fixed_charge: undefined }), 2.8365);
  assert.equal(api.gasCostPerTherm({ therms: 0, cost_usd: 31.52, fixed_charge: 31.52 }), null);
});

test('heating cost uses gas above base therms at that rate', () => {
  const all = [session('2026-10-20T12:00:00', 64.1)];
  const m = api.heatComputeMonth(all, nov, all);
  near(m.estCost, 86.16);
  near(m.costPerHr, 1.344);
});

test('a bill starting before heater logging gets hours but no cost', () => {
  const jul = { ...nov, period_month: '2026-07', service_start: '2026-06-17', service_end: '2026-07-16' };
  const all = [session('2026-07-05T12:00:00', 13.9)];
  const m = api.heatComputeMonth(all, jul, all);
  near(m.totalHrs, 13.9);
  assert.equal(m.costPerHr, null);
  assert.equal(m.estCost, null);
  assert.equal(api.heatFullyLogged({ period_month: '2026-07', service_start: null }), true);
  assert.equal(api.heatFullyLogged({ period_month: '2026-06', service_start: null }), false);
});
