// js/admin-controls.js — owner app "Controls" screen (#pool/controls).
// Talks to /api/owner-pool (admin-only). Every switch shows the state the pool system
// reports; a tap sends one command, then the server re-reads to confirm. Jandy's cloud
// can lag, so an unconfirmed change is re-checked a few times before giving up.
(function () {
  'use strict';

  var box = null;
  var data = null;          // last GET/POST response
  var busy = {};            // action → true while a command is in flight
  var pending = {};         // action → wanted value, while waiting for the system to show it
  var spDraft = {};         // set point being adjusted, not sent yet
  var pollTimer = null, rechecks = [];
  var visible = false;
  var POLL_MS = 15000;

  var COLORS = [
    ['alpine_white', 'Alpine White', '#f4efe2'], ['sky_blue', 'Sky Blue', '#8fd3f4'], ['cobalt_blue', 'Cobalt Blue', '#1f4fbf'],
    ['caribbean_blue', 'Caribbean Blue', '#1aa7c9'], ['spring_green', 'Spring Green', '#3ddc84'], ['emerald_green', 'Emerald Green', '#1f9d5b'],
    ['emerald_rose', 'Emerald Rose', 'linear-gradient(135deg,#1f9d5b 50%,#e86a92 50%)'], ['magenta', 'Magenta', '#d43bc4'], ['violet', 'Violet', '#7b3fe4'],
    ['slow_splash', 'Slow Splash', 'conic-gradient(#1aa7c9,#3ddc84,#d43bc4,#7b3fe4,#1aa7c9)'],
    ['fast_splash', 'Fast Splash', 'conic-gradient(#e94b3c,#f5c242,#3ddc84,#1f4fbf,#e94b3c)'],
    ['america', 'America', 'linear-gradient(135deg,#c8102e 33%,#f4efe2 33% 66%,#1f4fbf 66%)'],
    ['fat_tuesday', 'Fat Tuesday', 'linear-gradient(135deg,#7b3fe4 33%,#f5c242 33% 66%,#1f9d5b 66%)'],
    ['disco_tech', 'Disco Tech', 'conic-gradient(red,orange,yellow,lime,cyan,blue,magenta,red)'],
  ];

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function flash(msg, isErr) { if (window.ownerToast) window.ownerToast(msg, isErr); }
  function deg(v) { return v == null ? '—' : v + '°'; }
  function sw(attrs, checked, disabled) {
    return '<label class="sw"><input type="checkbox" role="switch" ' + attrs + (checked ? ' checked' : '') + (disabled ? ' disabled' : '') + '><span></span></label>';
  }
  function fmtLeft(ms) {
    var m = Math.max(0, Math.round(ms / 60000));
    return m >= 60 ? Math.floor(m / 60) + ' h ' + (m % 60) + ' min' : m + ' min';
  }
  function fmtTime(iso) {
    return new Date(iso).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' });
  }

  function injectStyles() {
    if (document.getElementById('ctl-styles')) return;
    var css = [
      '.ctl-read{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}',
      '.ctl-read .tile-v{font-size:24px}',
      '.ctl-step{display:flex;align-items:center;gap:6px}',
      '.ctl-step button{width:36px;height:36px;border-radius:18px;border:none;background:var(--fill);color:var(--tint);font-size:20px;font-weight:600;line-height:1}',
      '.ctl-step button:disabled{opacity:.4}',
      '.ctl-step .v{min-width:3.2em;text-align:center;font-size:17px;font-variant-numeric:tabular-nums}',
      '.ctl-colors{display:grid;grid-template-columns:repeat(auto-fill,minmax(76px,1fr));gap:10px;padding:14px 16px}',
      '.ctl-color{display:flex;flex-direction:column;align-items:center;gap:6px;border:none;background:none;padding:0;font-size:12px;color:var(--label-2);line-height:1.2;text-align:center}',
      '.ctl-color .s{width:44px;height:44px;border-radius:22px;border:1px solid rgba(0,0,0,.08);box-shadow:inset 0 0 0 2px #fff}',
      '.ctl-color[aria-pressed="true"] .s{outline:3px solid var(--tint);outline-offset:2px}',
      '.ctl-color[aria-pressed="true"]{color:var(--label);font-weight:600}',
      '.ctl-color:disabled{opacity:.5}',
      '.ctl-sub{font-size:13px;color:var(--label-2)}',
      '.ctl-sub.wait{color:var(--gold-text)}',
      '.ctl-spa{display:flex;flex-direction:column;gap:10px;padding:12px 16px}',
      '.ctl-pause{display:flex;flex-wrap:wrap;gap:8px;padding:12px 16px}',
    ].join('\n');
    var st = document.createElement('style');
    st.id = 'ctl-styles';
    st.textContent = css;
    document.head.appendChild(st);
  }

  async function api(method, body) {
    var s = await sb.auth.getSession();
    var token = s && s.data && s.data.session && s.data.session.access_token;
    if (!token) throw new Error('Not signed in');
    var r = await fetch('/api/owner-pool', {
      method: method,
      headers: Object.assign({ Authorization: 'Bearer ' + token }, body ? { 'Content-Type': 'application/json' } : {}),
      body: body ? JSON.stringify(body) : undefined,
    });
    var j = await r.json().catch(function () { return {}; });
    if (!r.ok) { var e = new Error(j.error || ('HTTP ' + r.status)); e.json = j; throw e; }
    return j;
  }

  function merge(j) {
    data = Object.assign({}, data || {}, j);
    // A change we were waiting for has shown up → stop waiting for it.
    var s = data.status || {};
    Object.keys(pending).forEach(function (k) {
      var want = pending[k];
      var now = k === 'light_color' ? (s.pool_light === 'on' && (s.pool_light_color === want || (want === 'alpine_white' && !s.pool_light_color)))
        : k === 'pool_set_point' ? s.pool_set_point === want
        : k === 'spa_set_point' ? s.spa_set_point === want
        : s[k] === want;
      if (now) delete pending[k];
    });
  }

  function load() {
    return api('GET').then(function (j) { merge(j); render(); })
      .catch(function (e) {
        if (!data) box.innerHTML = '<div class="group"><p class="err-text">Could not reach the pool system: ' + esc(e.message) + '</p></div>';
        else flash('Could not refresh: ' + e.message, true);
      });
  }

  function send(action, value) {
    if (busy[action]) return;
    busy[action] = true;
    if (action !== 'hold' && action !== 'spa_stop' && action !== 'spa_start') pending[action] = value;
    render();
    api('POST', { action: action, value: value }).then(function (j) {
      busy[action] = false;
      if (action === 'pool_set_point' || action === 'spa_set_point') delete spDraft[action];
      merge(j);
      if (j.confirmed || j.already) { delete pending[action]; flash(j.label ? j.label + (j.already ? ' (already)' : '') : 'Done'); }
      else if (j.note) flash(j.note);
      else flash('Done');
      render();
      if (!j.confirmed && pending[action] !== undefined) scheduleRechecks(action);
      if (action === 'spa_start' || action === 'spa_stop') scheduleRechecks(null);
    }).catch(function (e) {
      busy[action] = false;
      delete pending[action];
      if (e.json && e.json.status) merge({ status: e.json.status });
      render();
      flash(e.message, true);
    });
  }

  // Re-read at 10 s, 25 s and 45 s; give up on a change that never shows.
  function scheduleRechecks(action) {
    [10000, 25000, 45000].forEach(function (ms, i) {
      rechecks.push(setTimeout(function () {
        if (!visible) return;
        load().then(function () {
          if (i === 2 && action && pending[action] !== undefined) {
            delete pending[action];
            render();
            flash('The pool system didn’t show that change. Check it and try again.', true);
          }
        });
      }, ms));
    });
  }

  // ── Render ─────────────────────────────────────────────────────────────────
  function switchRow(action, label, on, sub) {
    var waiting = pending[action] !== undefined;
    var shown = waiting ? pending[action] === 'on' : on === 'on';
    var subText = busy[action] ? 'Sending…' : waiting ? 'Waiting for the pool system…' : (sub || '');
    return '<div class="field-row"><div class="row-text"><span class="t">' + esc(label) + '</span>' +
      (subText ? '<span class="ctl-sub' + (busy[action] || waiting ? ' wait' : '') + '">' + esc(subText) + '</span>' : '') + '</div>' +
      sw('data-ctl="' + action + '" aria-label="' + esc(label) + '"', shown, busy[action] || on == null || !online()) + '</div>';
  }
  function stepRow(action, label, value, min, max) {
    var v = spDraft[action] !== undefined ? spDraft[action] : (pending[action] !== undefined ? pending[action] : value);
    var changed = spDraft[action] !== undefined && spDraft[action] !== value;
    var dis = busy[action] || v == null || !online();
    return '<div class="field-row"><div class="row-text"><span class="t">' + esc(label) + '</span>' +
      (busy[action] ? '<span class="ctl-sub wait">Sending…</span>' : pending[action] !== undefined ? '<span class="ctl-sub wait">Waiting for the pool system…</span>' : '') + '</div>' +
      '<div class="ctl-step"><button type="button" data-step="' + action + '" data-d="-1" aria-label="Lower" ' + (dis || v <= min ? 'disabled' : '') + '>−</button>' +
      '<span class="v">' + (v == null ? '—' : v + '°F') + '</span>' +
      '<button type="button" data-step="' + action + '" data-d="1" aria-label="Raise" ' + (dis || v >= max ? 'disabled' : '') + '>+</button>' +
      (changed ? '<button type="button" class="btn-sm fill" data-setsp="' + action + '" style="width:auto;border-radius:18px;font-size:15px;padding:0 12px">Set</button>' : '') +
      '</div></div>';
  }
  function online() { return !!(data && data.status && data.status.online); }

  function render() {
    if (!box || !data) return;
    var s = data.status || {};
    var spa = data.spa || {};
    var auto = data.automation || {};
    var html = '';

    if (!s.online) html += '<div class="banner warn" role="status">The pool system is offline right now (its internet link drops now and then). Controls come back when it reconnects.</div>';
    var holdUntil = auto.hold_until && Date.parse(auto.hold_until) > Date.now() ? auto.hold_until : null;
    if (holdUntil) html += '<div class="banner info" role="status">Automation paused until ' + esc(fmtTime(holdUntil)) + '. Nothing you switch here will be undone by it before then.</div>';
    else if (auto.enabled) html += '<div class="banner info" role="status">Pool-heat automation is on. If you switch the pool pump or heater by hand it leaves your change alone, but you can pause it below.</div>';

    // Readings
    html += '<div class="tiles ctl-read">' +
      '<div class="tile"><div class="tile-l">Pool</div><div class="tile-v' + (s.pool_pump === 'on' ? '' : ' muted') + '">' + deg(s.pool_pump === 'on' ? s.pool_temp : null) + '</div><div class="tile-s">' + (s.pool_pump === 'on' ? 'live' : 'pump off') + '</div></div>' +
      '<div class="tile"><div class="tile-l">Spa</div><div class="tile-v' + (s.spa_mode === 'on' ? '' : ' muted') + '">' + deg(s.spa_mode === 'on' ? s.spa_temp : null) + '</div><div class="tile-s">' + (s.spa_mode === 'on' ? 'live' : 'spa off') + '</div></div>' +
      '<div class="tile"><div class="tile-l">Air</div><div class="tile-v">' + deg(s.air_temp) + '</div><div class="tile-s">' + (s.freeze_protection ? 'freeze protect' : '&nbsp;') + '</div></div>' +
      '</div>';

    // Pool
    var heatSub = s.pool_heater === 'on' ? (s.pool_heater_code === 1 ? 'Heating' : 'On — at temperature or waiting for the pump') : 'Off';
    html += '<section class="section"><h2 class="section-h">Pool</h2><div class="group">' +
      switchRow('pool_pump', 'Pump', s.pool_pump, s.pool_pump === 'on' ? 'Running' : 'Off') +
      switchRow('pool_heater', 'Heater', s.pool_heater, heatSub) +
      stepRow('pool_set_point', 'Heat to', s.pool_set_point, 60, 95) +
      '</div><p class="footnote">The heater only heats while the pump runs. The pool system’s own schedule runs the pump 4 AM–8 PM during heated stays and 8 AM–8 PM otherwise.</p></section>';

    // Spa
    var spaLine;
    if (spa.state === 'active' && spa.end_time) spaLine = 'On · ' + fmtLeft(spa.end_time - Date.now()) + ' left';
    else if (spa.state === 'shutting_off') spaLine = 'Turning off…';
    else if (s.spa_mode === 'on' || s.spa_heater === 'on') spaLine = 'On (started from the Jandy app)';
    else spaLine = 'Off';
    var spaOn = spa.state === 'active' || s.spa_heater === 'on';
    html += '<section class="section"><h2 class="section-h">Spa</h2><div class="group">' +
      '<div class="field-row"><div class="row-text"><span class="t">Hot tub</span><span class="ctl-sub">' + esc(spaLine) +
        (s.spa_heater === 'on' && s.spa_heater_code === 1 ? ' · heating' : '') + '</span></div>' +
        (spaOn ? '<button type="button" class="btn-sm red" data-spa-stop ' + (busy.spa_stop ? 'disabled' : '') + '>' + (busy.spa_stop ? 'Stopping…' : 'Turn off') + '</button>' : '') + '</div>' +
      (spaOn ? '' : '<div class="ctl-spa"><span class="ctl-sub">Heat the hot tub for</span><div class="seg" role="group" aria-label="Spa hours">' +
        [1, 2, 3, 4].map(function (h) { return '<button type="button" data-spa-start="' + h + '" ' + (busy.spa_start || !online() ? 'disabled' : '') + '>' + h + ' h</button>'; }).join('') +
        '</div>' + (busy.spa_start ? '<span class="ctl-sub wait">Starting…</span>' : '') + '</div>') +
      stepRow('spa_set_point', 'Heat to', s.spa_set_point, 80, 104) +
      switchRow('air_blower', 'Air blower (bubbles)', s.air_blower, s.air_blower === 'on' ? 'On' : 'Off') +
      '</div><p class="footnote">Turning the hot tub on switches the valves to the spa and starts its heater; it turns itself off when the time is up. Spa mode left on without heat goes back to the pool after 30 minutes.</p></section>';

    // Lights
    var cur = s.pool_light === 'on' ? (s.pool_light_color || null) : null;
    if (pending.light_color) cur = pending.light_color;
    html += '<section class="section"><h2 class="section-h">Pool light</h2><div class="group">' +
      switchRow('pool_light', 'Light', s.pool_light, s.pool_light === 'on' ? 'On' + (s.pool_light_color ? ' · ' + colorName(s.pool_light_color) : '') : 'Off · on its schedule 5:45–11 PM') +
      '<div class="ctl-colors" role="group" aria-label="Light color">' +
        COLORS.map(function (c) {
          return '<button type="button" class="ctl-color" data-color="' + c[0] + '" aria-pressed="' + (cur === c[0]) + '" ' + (busy.light_color || !online() ? 'disabled' : '') + '>' +
            '<span class="s" style="background:' + c[2] + '"></span>' + esc(c[1]) + '</button>';
        }).join('') +
      '</div></div><p class="footnote">Picking a color turns the light on with that color or show.' + (busy.light_color || pending.light_color ? ' Changing color…' : '') + '</p></section>';

    // Other equipment
    if (s.aux_3 != null) {
      html += '<section class="section"><h2 class="section-h">Other</h2><div class="group">' +
        switchRow('aux_3', 'Aux 3', s.aux_3, 'Spare relay on the pool system (not labelled)') + '</div></section>';
    }

    // Automation pause
    html += '<section class="section"><h2 class="section-h">Automation</h2><div class="group">' +
      '<div class="field-row"><div class="row-text"><span class="t">' + (holdUntil ? 'Paused until ' + esc(fmtTime(holdUntil)) : auto.enabled ? 'Running' : 'Off (Settings)') + '</span>' +
        '<span class="ctl-sub">Pool-heat automation for paid stays</span></div>' +
        (holdUntil ? '<button type="button" class="btn-sm" data-hold="0" ' + (busy.hold ? 'disabled' : '') + '>Resume</button>' : '') + '</div>' +
      (holdUntil || !auto.enabled ? '' : '<div class="ctl-pause"><span class="ctl-sub" style="width:100%">Pause it while you work on the pool:</span>' +
        [1, 2, 4, 8].map(function (h) { return '<button type="button" class="btn-sm" data-hold="' + h + '" ' + (busy.hold ? 'disabled' : '') + '>' + h + ' h</button>'; }).join('') + '</div>') +
      '</div><p class="footnote">While paused it sends nothing; afterwards it re-checks everything and carries on.</p></section>';

    if (data.at) html += '<p class="footnote" style="text-align:center">Updated ' + esc(new Date(data.at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', second: '2-digit' })) + ' · refreshes every 15 s</p>';
    box.innerHTML = html;
  }
  function colorName(k) { for (var i = 0; i < COLORS.length; i++) if (COLORS[i][0] === k) return COLORS[i][1]; return k; }

  // ── Events ─────────────────────────────────────────────────────────────────
  function bind() {
    box.addEventListener('change', function (e) {
      var t = e.target;
      if (t && t.matches('input[data-ctl]')) send(t.getAttribute('data-ctl'), t.checked ? 'on' : 'off');
    });
    box.addEventListener('click', function (e) {
      var t = e.target.closest('button');
      if (!t || t.disabled) return;
      if (t.hasAttribute('data-step')) {
        var a = t.getAttribute('data-step');
        var s = data.status || {};
        var base = spDraft[a] !== undefined ? spDraft[a] : s[a];
        if (base == null) return;
        var lim = a === 'pool_set_point' ? [60, 95] : [80, 104];
        spDraft[a] = Math.min(lim[1], Math.max(lim[0], base + Number(t.getAttribute('data-d'))));
        if (spDraft[a] === s[a]) delete spDraft[a];
        render();
      } else if (t.hasAttribute('data-setsp')) {
        var k = t.getAttribute('data-setsp');
        send(k, spDraft[k]);
      } else if (t.hasAttribute('data-color')) {
        send('light_color', t.getAttribute('data-color'));
      } else if (t.hasAttribute('data-spa-start')) {
        send('spa_start', Number(t.getAttribute('data-spa-start')));
      } else if (t.hasAttribute('data-spa-stop')) {
        if (confirm('Turn the hot tub off?')) send('spa_stop', null);
      } else if (t.hasAttribute('data-hold')) {
        send('hold', Number(t.getAttribute('data-hold')));
      }
    });
  }

  function start() {
    visible = true;
    if (!box) {
      box = document.getElementById('owner-controls');
      if (!box) return;
      injectStyles();
      bind();
    }
    load();
    clearInterval(pollTimer);
    pollTimer = setInterval(function () {
      if (!document.hidden && !Object.keys(busy).some(function (k) { return busy[k]; })) load();
    }, POLL_MS);
  }
  function stop() {
    visible = false;
    clearInterval(pollTimer);
    rechecks.forEach(clearTimeout);
    rechecks = [];
  }

  window.addEventListener('owner-route', function (e) {
    var r = e.detail || {};
    if (r.route === 'pool/controls') start(); else if (visible) stop();
  });
  // Opened straight on #pool/controls (route event may have fired before this loaded).
  document.addEventListener('DOMContentLoaded', function () {
    var r = window.ownerRouter && window.ownerRouter.current && window.ownerRouter.current();
    if (r && r.route === 'pool/controls') start();
  });
  window.ownerControls = { start: start, stop: stop };
})();
