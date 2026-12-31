// api/_controls.js — owner remote control of the pool system (pure planning, no I/O).
// Used by api/owner-pool.js. Every on/off command on this controller is a TOGGLE, so a
// command is planned only from a fresh reading, and only when the state differs from
// what the owner asked for (asking for "on" when it is already on sends nothing).
//
// Jandy's cloud often answers 502 to a command that the equipment then carries out, so
// the caller re-reads after sending and reports confirmed / not yet — it never re-sends
// a toggle on its own (that could flip it back).

export const POOL_SP_MIN = 60;
export const POOL_SP_MAX = 95;
export const SPA_SP_MIN = 80;
export const SPA_SP_MAX = 104;
export const SPA_HOURS = [1, 2, 3, 4];

// Jandy ColorLogic shows (subtype 4 on aux_2), index = set_light "light" value.
export const LIGHT_COLORS = [
  ['alpine_white', 'Alpine White', 1], ['sky_blue', 'Sky Blue', 2], ['cobalt_blue', 'Cobalt Blue', 3],
  ['caribbean_blue', 'Caribbean Blue', 4], ['spring_green', 'Spring Green', 5], ['emerald_green', 'Emerald Green', 6],
  ['emerald_rose', 'Emerald Rose', 7], ['magenta', 'Magenta', 8], ['violet', 'Violet', 9],
  ['slow_splash', 'Slow Color Splash', 10], ['fast_splash', 'Fast Color Splash', 11], ['america', 'America the Beautiful', 12],
  ['fat_tuesday', 'Fat Tuesday', 13], ['disco_tech', 'Disco Tech', 14],
];
const LIGHT_AUX = '2';
const LIGHT_SUBTYPE = 4;

// On/off controls: toggle command + how to read the current state from a status.
export const SWITCHES = {
  pool_pump:   { label: 'Pool pump',   cmd: 'set_pool_pump',   read: (s) => s.pool_pump },
  pool_heater: { label: 'Pool heater', cmd: 'set_pool_heater', read: (s) => s.pool_heater },
  pool_light:  { label: 'Pool light',  cmd: 'set_aux_2',       read: (s) => s.pool_light },
  air_blower:  { label: 'Air blower',  cmd: 'set_aux_1',       read: (s) => s.spa_jets },
  aux_3:       { label: 'Aux 3',       cmd: 'set_aux_3',       read: (s) => auxState(s, 'aux_3') },
};

function auxState(s, key) {
  const v = s && s.aux ? s.aux[key] : undefined;
  if (v === undefined || v === null || v === '') return null;
  return parseInt(v, 10) > 0 ? 'on' : 'off';
}

// The set points as the controller reports them (the parsed status fills a default
// spa set point when it is missing, so read the raw value).
export function setPoints(status) {
  const raw = (status && status._raw) || {};
  const n = (v) => { const x = parseInt(v, 10); return Number.isFinite(x) ? x : null; };
  return { pool: n(raw.pool_set_point), spa: n(raw.spa_set_point) };
}

const onOff = (v) => (v === true || v === 'on' || v === 1 || v === '1') ? 'on'
  : (v === false || v === 'off' || v === 0 || v === '0') ? 'off' : null;

// → { error } | { already: true, label } | { commands: [{ cmd, params }], label, check(status) → bool }
export function planControl(action, value, status) {
  if (!status || status.online === false) return { error: 'The pool system is offline right now — try again in a minute.' };

  if (SWITCHES[action]) {
    const sw = SWITCHES[action];
    const want = onOff(value);
    if (!want) return { error: 'value must be on or off' };
    const now = sw.read(status);
    if (now === null || now === undefined) return { error: `${sw.label}: its state isn’t reported, so it can’t be switched safely.` };
    const label = `${sw.label} ${want}`;
    if (now === want) return { already: true, label };
    return { label, commands: [{ cmd: sw.cmd, params: {} }], check: (s) => sw.read(s) === want };
  }

  if (action === 'light_color') {
    const c = LIGHT_COLORS.find((x) => x[0] === value);
    if (!c) return { error: 'unknown light color' };
    return {
      label: `Pool light: ${c[1]}`,
      commands: [{ cmd: 'set_light', params: { aux: LIGHT_AUX, light: c[2], subtype: LIGHT_SUBTYPE } }],
      check: (s) => s.pool_light === 'on' && (s.pool_light_color === c[0] || (c[0] === 'alpine_white' && !s.pool_light_color)),
    };
  }

  if (action === 'pool_set_point' || action === 'spa_set_point') {
    const t = parseInt(value, 10);
    const pool = action === 'pool_set_point';
    const [min, max] = pool ? [POOL_SP_MIN, POOL_SP_MAX] : [SPA_SP_MIN, SPA_SP_MAX];
    if (!Number.isFinite(t) || t < min || t > max) return { error: `${pool ? 'Pool' : 'Spa'} set point must be ${min}–${max}°F` };
    const sp = setPoints(status);
    // set_temps sets both: temp1 = spa, temp2 = pool. The other one is sent unchanged.
    if (pool && sp.spa === null) return { error: 'The spa set point isn’t reported, so the pool set point can’t be changed safely.' };
    if (!pool && sp.pool === null) return { error: 'The pool set point isn’t reported, so the spa set point can’t be changed safely.' };
    const label = `${pool ? 'Pool' : 'Spa'} set point ${t}°F`;
    if ((pool ? sp.pool : sp.spa) === t) return { already: true, label };
    const params = pool ? { temp1: sp.spa, temp2: t } : { temp1: t, temp2: sp.pool };
    return { label, commands: [{ cmd: 'set_temps', params }], check: (s) => (pool ? setPoints(s).pool : setPoints(s).spa) === t };
  }

  // Spa session: spa mode + spa heater on, with the safety timer (api/_pool.js) set
  // first so the reconcile loop treats it as a timed session, not a stray turn-on.
  if (action === 'spa_start') {
    const h = Number(value);
    if (!SPA_HOURS.includes(h)) return { error: `hours must be one of ${SPA_HOURS.join(', ')}` };
    const commands = [];
    if (status.spa_pump !== 'on') commands.push({ cmd: 'set_spa_pump', params: {} });
    if (status.spa_heater !== 'on') commands.push({ cmd: 'set_spa_heater', params: {} });
    return { label: `Spa on for ${h} h`, hours: h, commands, check: (s) => s.spa_pump === 'on' && s.spa_heater === 'on' };
  }

  return { error: `unknown control: ${action}` };
}

// What the owner app shows. Only the fields it needs (no raw dump).
export function publicStatus(status) {
  if (!status || status.online === false) return { online: false, error: status && status.error || null };
  const raw = status._raw || {};
  const sp = setPoints(status);
  const n = (v) => { const x = parseInt(v, 10); return Number.isFinite(x) ? x : null; };
  const swc = raw.swc_info && typeof raw.swc_info === 'object' ? raw.swc_info : null;
  return {
    online: true,
    pool_temp: status.pool_temp, spa_temp: status.spa_temp, air_temp: n(raw.air_temp),
    pool_pump: status.pool_pump, pool_heater: status.pool_heater, pool_heater_code: n(raw.pool_heater),
    spa_mode: status.spa_pump, spa_heater: status.spa_heater, spa_heater_code: n(raw.spa_heater),
    air_blower: status.spa_jets, pool_light: status.pool_light, pool_light_color: status.pool_light_color || null,
    aux_3: auxState(status, 'aux_3'),
    pool_set_point: sp.pool, spa_set_point: sp.spa,
    freeze_protection: n(raw.freeze_protection),
    swc_output_pct: swc ? n(swc.swcPoolValue) : null,
  };
}
