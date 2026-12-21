// api/_readings.js — per-minute pool/spa telemetry snapshot (observation-only).
// Pure logic: persistence (insert) is injected. No hardware calls, no commands.
//
// One row per health-check run. Most values come from the iAqualink home-screen
// payload (status._raw), which reconcile never touches, so a row reflects what
// the system reported that minute. Jets/light come from the parsed aux states. Equipment states keep their raw codes
// (e.g. heater 0 = off, 1 = heating, 3 = enabled but not firing) instead of the
// on/off that _pool.js collapses them to.
//
// Note: pool/spa temps come from a sensor in the plumbing, so they only track
// the water while the matching pump is running. Filter on pool_pump / spa_pump
// when analysing.

// Raw keys stored in their own columns (or deliberately dropped) — everything
// else that carries a value lands in `extra`, so new fields are never lost.
const COLUMN_KEYS = new Set([
  'pool_temp', 'spa_temp', 'air_temp', 'pool_set_point', 'spa_set_point',
  'pool_pump', 'spa_pump', 'pool_heater', 'spa_heater', 'solar_heater',
  'freeze_protection', 'ph', 'orp', 'pool_salinity', 'spa_salinity',
  'pool_chill_set_point', 'swc_info',
  'response', // raw AQU hex frame — bulky and duplicates the parsed fields
]);

function int(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : null;
}

function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : null;
}

function isEmpty(v) {
  if (v === null || v === undefined || v === '') return true;
  if (Array.isArray(v)) return v.length === 0;
  if (typeof v === 'object') return Object.keys(v).length === 0;
  return false;
}

function onOff(v) {
  if (v === 'on') return true;
  if (v === 'off') return false;
  return null;
}

// Build one readings row from a fetchStatus() result.
// timerState: spa_timer.state before this run ('idle' | 'active' | 'shutting_off'), optional.
export function buildReading({ status, now, timerState = null }) {
  const raw = (status && status._raw) || {};
  const online = !!status && status.online !== false;
  const swc = (raw.swc_info && typeof raw.swc_info === 'object') ? raw.swc_info : {};

  const extra = {};
  for (const [k, v] of Object.entries(raw)) {
    if (COLUMN_KEYS.has(k) || isEmpty(v)) continue;
    extra[k] = v;
  }
  if (!online && status && status.error) extra.error = String(status.error).slice(0, 500);

  return {
    read_at:           new Date(now).toISOString(),
    online,
    air_temp:          int(raw.air_temp),
    pool_temp:         int(raw.pool_temp),
    spa_temp:          int(raw.spa_temp),
    pool_set_point:    int(raw.pool_set_point),
    spa_set_point:     int(raw.spa_set_point),
    pool_pump:         int(raw.pool_pump),
    spa_pump:          int(raw.spa_pump),
    pool_heater:       int(raw.pool_heater),
    spa_heater:        int(raw.spa_heater),
    solar_heater:      int(raw.solar_heater),
    freeze_protection: int(raw.freeze_protection),
    spa_jets:          online ? onOff(status.spa_jets) : null,
    pool_light:        online ? onOff(status.pool_light) : null,
    pool_light_color:  online ? (status.pool_light_color || null) : null,
    swc_present:       typeof swc.isswcPresent === 'boolean' ? swc.isswcPresent : null,
    swc_output_pct:    int(swc.swcPoolValue),
    swc_status:        swc.swcPoolStatus ? String(swc.swcPoolStatus) : null,
    ph:                num(raw.ph),
    orp:               int(raw.orp),
    pool_salinity:     int(raw.pool_salinity),
    spa_salinity:      int(raw.spa_salinity),
    timer_state:       timerState || null,
    extra:             Object.keys(extra).length ? extra : null,
  };
}

// Build and persist one reading. insert: async (row) => void.
export async function recordReading({ status, now, timerState, insert }) {
  const row = buildReading({ status, now, timerState });
  await insert(row);
  return row;
}
