// js/admin-push.js — owner app: install-on-iPhone guidance, web push on/off, devices,
// test notification and recent alerts. Renders into #owner-push (Settings → Notifications),
// #owner-push-devices and #owner-push-alerts (pushed screens); uses the global `sb`
// (browser supabase client, signed in as an admin). Sets window.ownerPush = { load }.
//
// iPhone notes: web push needs iOS 16.4+, and only works in the web app opened from the
// home screen (Share → Add to Home Screen). Permission must be requested from a tap,
// so the service worker and the VAPID key are prepared on load and the tap handler
// calls Notification.requestPermission() first thing.
(function () {
  'use strict';

  var SW_URL = '/admin-sw.js';
  var TZ = 'America/New_York';
  var state = { gen: 0, key: null, reg: null, sub: null, email: null, busy: false };

  // ── Helpers ───────────────────────────────────────────────────────────────
  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function fmtTime(v) {
    if (v == null || v === '') return '';
    var d = new Date(typeof v === 'number' ? v : String(v));
    if (isNaN(d.getTime())) return '';
    try {
      return d.toLocaleString('en-US', { timeZone: TZ, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    } catch (e) { return d.toLocaleString(); }
  }
  function isIOS() {
    var ua = navigator.userAgent || '';
    return /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }
  function isStandalone() {
    return (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || window.navigator.standalone === true;
  }
  function pushSupported() {
    return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && window.isSecureContext !== false;
  }
  function urlB64ToUint8Array(b64) {
    var pad = '='.repeat((4 - (b64.length % 4)) % 4);
    var raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
    var out = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }
  function bufToUrlB64(buf) {
    if (!buf) return '';
    var bytes = new Uint8Array(buf), s = '';
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function deviceName(ua) {
    ua = ua || '';
    var dev = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android'
      : /Macintosh|Mac OS X/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows PC' : /Linux/.test(ua) ? 'Linux' : 'Device';
    var br = /Edg\//.test(ua) ? 'Edge' : /CriOS|Chrome\//.test(ua) ? 'Chrome' : /FxiOS|Firefox\//.test(ua) ? 'Firefox'
      : /Safari\//.test(ua) ? 'Safari' : '';
    if (dev === 'iPhone' || dev === 'iPad') br = br === 'Safari' || !br ? 'home-screen app' : br;
    return br ? dev + ' · ' + br : dev;
  }
  function msg(id, text, kind) {
    var el = $(id);
    if (!el) return;
    el.textContent = text || '';
    el.className = 'footnote op-msg' + (kind ? ' msg-' + kind : '');
  }

  // ── Styles (push-specific; shared building blocks live in admin.html) ────────
  function injectStyles() {
    if ($('owner-push-styles')) return;
    var css = [
      '.op-install ol{margin:6px 0 0 1.2rem;font-size:15px;line-height:1.6}',
      '.op-install h3{font-size:17px;font-weight:600}',
      '.op-install p{font-size:15px;color:var(--label-2);line-height:1.4;margin-top:4px}',
      '.op-sev{width:10px;height:10px;border-radius:5px;flex-shrink:0;margin-top:6px}',
      '.op-sev-critical{background:var(--red)}.op-sev-warning{background:#d39a12}.op-sev-info{background:#2f6690}',
      '.op-msg{min-height:1em}'
    ].join('\n');
    var style = document.createElement('style');
    style.id = 'owner-push-styles';
    style.textContent = css;
    document.head.appendChild(style);
  }

  // ── Skeleton ──────────────────────────────────────────────────────────────
  // Settings → Notifications lives in #owner-push; the device list and the alert history
  // are pushed screens (#owner-push-devices, #owner-push-alerts).
  function renderSkeleton(root) {
    var ios = isIOS(), standalone = isStandalone();
    var install = '';
    if (ios && !standalone) {
      install =
        '<section class="section"><h2 class="section-h">Install on iPhone</h2>' +
        '<div class="card op-install">' +
          '<h3>Add NSB Owner to your Home Screen</h3>' +
          '<p>Notifications on iPhone only work in the installed app (iOS 16.4 or later).</p>' +
          '<ol><li>In Safari, tap <strong>Share</strong> &rarr; <strong>Add to Home Screen</strong>.</li>' +
          '<li>Open <strong>NSB Owner</strong> from the home screen and sign in.</li>' +
          '<li>Turn on <strong>Notifications</strong> in Settings there.</li></ol>' +
        '</div></section>';
    }
    var thisName = ios ? (/iPad/.test(navigator.userAgent || '') ? 'This iPad' : 'This iPhone') : 'This device';
    root.innerHTML = install +
      '<section class="section"><h2 class="section-h">Notifications</h2>' +
        '<div class="group">' +
          '<div class="field-row" style="padding-top:8px;padding-bottom:8px">' +
            '<div class="row-text"><span class="t" id="op-switch-l">' + thisName + '</span>' +
            '<span class="s op-status" id="op-status">Checking&hellip;</span></div>' +
            '<label class="sw"><input type="checkbox" role="switch" id="op-enable" aria-labelledby="op-switch-l" aria-describedby="op-status" disabled><span></span></label>' +
          '</div>' +
          '<a class="row" href="#settings/devices"><span class="row-title">Devices</span><span class="row-value" id="op-dev-count"></span>' + chev() + '</a>' +
          '<a class="row" href="#settings/alerts"><span class="row-title">Recent alerts</span><span class="row-value" id="op-alert-count"></span>' + chev() + '</a>' +
          '<button type="button" class="row tint" id="op-test">Send test notification</button>' +
        '</div>' +
        '<p id="op-help" class="footnote"></p>' +
        '<p id="op-msg" class="footnote op-msg" role="status"></p>' +
      '</section>';
    var devBox = $('owner-push-devices');
    if (devBox) devBox.innerHTML =
      '<div id="op-devices" class="group"><p class="dash-loading">Loading&hellip;</p></div>' +
      '<p id="op-others" class="footnote"></p>' +
      '<p class="footnote">Each phone or computer gets its own notifications. Turn them on from Settings on each device.</p>';
    var alBox = $('owner-push-alerts');
    if (alBox) alBox.innerHTML = '<div id="op-alerts" class="group"><p class="dash-loading">Loading&hellip;</p></div>' +
      '<p class="footnote">The last 20 pool and spa alerts. Open alerts resolve on their own when the problem clears.</p>';
    $('op-enable').addEventListener('click', onSwitch);
    $('op-test').addEventListener('click', onTest);
  }
  function chev() { return (window.ownerUI && window.ownerUI.chevron) || ''; }

  // ── Push state ────────────────────────────────────────────────────────────
  async function fetchKey() {
    if (state.key) return state.key;
    var r = await fetch('/api/push-key', { cache: 'no-store' });
    if (!r.ok) throw new Error('push key unavailable (' + r.status + ')');
    var j = await r.json();
    if (!j.publicKey) throw new Error('push key missing');
    state.key = j.publicKey;
    return state.key;
  }

  async function prepare() {
    // Registering the worker is harmless (no fetch handler) and keeps the tap handler short.
    state.reg = await navigator.serviceWorker.register(SW_URL, { scope: '/' });
    state.sub = await state.reg.pushManager.getSubscription();
    try { await fetchKey(); } catch (e) { console.warn('[ownerPush]', e.message); }
    // A subscription made with an older VAPID key can no longer receive pushes: renew it.
    if (state.sub && state.key && state.sub.options && state.sub.options.applicationServerKey &&
        bufToUrlB64(state.sub.options.applicationServerKey) !== state.key && Notification.permission === 'granted') {
      try { await state.sub.unsubscribe(); } catch (e) { /* ignore */ }
      state.sub = await subscribe();
    }
    // Keep the server row in sync (e.g. if it was removed after an expiry).
    if (state.sub && Notification.permission === 'granted') {
      try { await saveSubscription(state.sub); } catch (e) { console.warn('[ownerPush] sync', e.message); }
    }
  }

  async function subscribe() {
    var key = await fetchKey();
    var reg = state.reg || await navigator.serviceWorker.register(SW_URL, { scope: '/' });
    state.reg = reg;
    return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64ToUint8Array(key) });
  }

  async function saveSubscription(sub) {
    var j = sub.toJSON();
    var row = {
      endpoint: j.endpoint,
      p256dh: j.keys && j.keys.p256dh,
      auth: j.keys && j.keys.auth,
      user_agent: (navigator.userAgent || '').slice(0, 400)
    };
    var res = await sb.from('push_subscriptions').upsert(row, { onConflict: 'endpoint' });
    if (res.error) throw new Error(res.error.message);
  }

  function renderStatus() {
    var st = $('op-status'), help = $('op-help'), btn = $('op-enable');
    if (!st) return;
    var ios = isIOS(), standalone = isStandalone();
    btn.checked = false;
    btn.disabled = true;
    st.className = 's op-status';
    if (!pushSupported()) {
      if (ios && !standalone) {
        st.textContent = 'Not available in Safari';
        help.textContent = 'Install the app to your home screen (see above), then turn notifications on from there.';
      } else if (ios) {
        st.textContent = 'Not supported on this iOS version';
        help.textContent = 'Web notifications need iOS 16.4 or later. Update iOS, then reopen the app.';
      } else {
        st.textContent = 'Not supported in this browser';
        help.textContent = 'This browser cannot receive web push notifications. Alert emails still arrive as usual.';
      }
      return;
    }
    var perm = Notification.permission;
    if (perm === 'denied') {
      st.className = 's op-status msg-err';
      st.textContent = 'Blocked on this device';
      help.textContent = ios
        ? 'Turn them back on in iPhone Settings → Notifications → NSB Owner, then reopen the app.'
        : 'Allow notifications for this site in your browser settings, then reload.';
      return;
    }
    btn.disabled = state.busy;
    if (state.sub && perm === 'granted') {
      btn.checked = true;
      st.textContent = 'On — pool and spa alerts arrive here';
      help.textContent = 'Turn the switch off to stop notifications on this device only.';
      return;
    }
    st.textContent = 'Off on this device';
    help.textContent = 'Turn on to get pool and spa alerts on this device as notifications.';
  }

  // The switch: on = ask permission + subscribe (must start from the tap), off = unsubscribe.
  function onSwitch(e) {
    var input = e.target;
    if (input.checked) { onEnable(); return; }
    if (!confirm('Stop notifications on this device?')) { input.checked = true; return; }
    turnOffHere();
  }

  async function turnOffHere() {
    var sub = state.sub;
    state.busy = true;
    renderStatus();
    try {
      if (sub) {
        try { await sub.unsubscribe(); } catch (e) { /* ignore */ }
        var res = await sb.from('push_subscriptions').delete().eq('endpoint', sub.endpoint);
        if (res.error) throw new Error(res.error.message);
      }
      state.sub = null;
      msg('op-msg', 'Notifications turned off on this device.', 'ok');
    } catch (e) {
      msg('op-msg', 'Could not turn off: ' + (e && e.message ? e.message : e), 'err');
    }
    state.busy = false;
    renderStatus();
    loadDevices();
  }

  async function onEnable() {
    if (state.busy) return;
    state.busy = true;
    var btn = $('op-enable');
    btn.disabled = true;
    msg('op-msg', '');
    try {
      // Must be the first thing the tap does (iOS requires a user gesture).
      var perm = await Notification.requestPermission();
      if (perm !== 'granted') {
        msg('op-msg', perm === 'denied' ? 'Notifications were blocked.' : 'Notifications were not allowed.', 'err');
        return;
      }
      $('op-status').textContent = 'Turning on…';
      var sub = await subscribe();
      await saveSubscription(sub);
      state.sub = sub;
      msg('op-msg', 'Notifications are on. Tap “Send test notification” to check.', 'ok');
      loadDevices();
    } catch (e) {
      console.error('[ownerPush] enable', e);
      msg('op-msg', 'Could not turn on notifications: ' + (e && e.message ? e.message : e), 'err');
    } finally {
      state.busy = false;
      renderStatus();
    }
  }

  async function onTest() {
    var btn = $('op-test');
    btn.disabled = true;
    msg('op-msg', 'Sending…');
    try {
      var s = await sb.auth.getSession();
      var token = s && s.data && s.data.session && s.data.session.access_token;
      if (!token) throw new Error('not signed in');
      var r = await fetch('/api/push-test', { method: 'POST', headers: { Authorization: 'Bearer ' + token } });
      var j = {};
      try { j = await r.json(); } catch (e) { /* ignore */ }
      if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
      if (!j.total) {
        msg('op-msg', 'No devices have notifications turned on yet.', 'err');
      } else {
        var parts = ['Sent to ' + j.sent + ' of ' + j.total + ' device' + (j.total === 1 ? '' : 's') + '.'];
        if (j.removed) parts.push(j.removed + ' expired device' + (j.removed === 1 ? ' was' : 's were') + ' removed.');
        if (j.failed) parts.push(j.failed + ' failed.');
        msg('op-msg', parts.join(' '), j.sent ? 'ok' : 'err');
      }
      loadDevices();
    } catch (e) {
      msg('op-msg', 'Test failed: ' + (e && e.message ? e.message : e), 'err');
    } finally {
      btn.disabled = false;
    }
  }

  // ── Devices ───────────────────────────────────────────────────────────────
  async function loadDevices() {
    var box = $('op-devices'), others = $('op-others'), count = $('op-dev-count');
    if (!box) return;
    var gen = state.gen;
    var res = await sb.from('push_subscriptions')
      .select('id, created_at, user_email, endpoint, user_agent, last_success_at, failure_count')
      .order('created_at', { ascending: true });
    if (gen !== state.gen) return;
    if (res.error) { box.innerHTML = '<p class="err-text">Could not load devices.</p>'; return; }
    var rows = res.data || [];
    var mine = rows.filter(function (r) { return !state.email || r.user_email === state.email; });
    var otherCount = rows.length - mine.length;
    var current = state.sub ? state.sub.endpoint : null;
    if (count) count.textContent = String(mine.length);
    if (!mine.length) {
      box.innerHTML = '<p class="empty">No devices yet. Turn on notifications on each phone you want alerts on.</p>';
    } else {
      box.innerHTML = mine.map(function (r) {
        var isThis = current && r.endpoint === current;
        var sub = 'Added ' + esc(fmtTime(r.created_at));
        sub += r.last_success_at ? ' · last delivered ' + esc(fmtTime(r.last_success_at)) : ' · nothing delivered yet';
        if (r.failure_count > 0) sub += ' · <span class="msg-err">' + esc(r.failure_count) + ' failed</span>';
        var name = deviceName(r.user_agent);
        return '<div class="row">' +
          '<div class="row-text"><span class="t m">' + esc(name) +
            (isThis ? ' <span class="chip good">This device</span>' : '') + '</span>' +
            '<span class="s">' + sub + '</span></div>' +
          '<button type="button" class="btn-sm red" data-id="' + esc(r.id) + '" data-this="' + (isThis ? '1' : '') + '" aria-label="Remove ' + esc(name) + '">Remove</button>' +
        '</div>';
      }).join('');
      Array.prototype.forEach.call(box.querySelectorAll('button[data-id]'), function (b) {
        b.addEventListener('click', function () { removeDevice(b.getAttribute('data-id'), b.getAttribute('data-this') === '1', b); });
      });
    }
    others.textContent = otherCount > 0
      ? 'Plus ' + otherCount + ' device' + (otherCount === 1 ? '' : 's') + ' of the other owner. Test notifications go to all devices.'
      : '';
  }

  async function removeDevice(id, isThis, btn) {
    if (!confirm(isThis ? 'Stop notifications on this device?' : 'Remove this device? It will stop getting notifications.')) return;
    btn.disabled = true;
    try {
      if (isThis && state.sub) {
        try { await state.sub.unsubscribe(); } catch (e) { /* ignore */ }
        state.sub = null;
      }
      var res = await sb.from('push_subscriptions').delete().eq('id', id);
      if (res.error) throw new Error(res.error.message);
      msg('op-msg', isThis ? 'Notifications turned off on this device.' : 'Device removed.', 'ok');
      if (window.ownerToast) window.ownerToast(isThis ? 'Notifications off on this device' : 'Device removed');
    } catch (e) {
      msg('op-msg', 'Could not remove: ' + (e && e.message ? e.message : e), 'err');
      if (window.ownerToast) window.ownerToast('Could not remove the device', true);
    }
    renderStatus();
    loadDevices();
  }

  // ── Recent alerts ─────────────────────────────────────────────────────────
  async function loadAlerts() {
    var box = $('op-alerts');
    if (!box) return;
    var gen = state.gen;
    var res = await sb.from('owner_alerts')
      .select('id, created_at, kind, severity, title, body, resolved_at')
      .order('created_at', { ascending: false })
      .limit(20);
    if (gen !== state.gen) return;
    if (res.error) { box.innerHTML = '<p class="err-text">Could not load alerts.</p>'; return; }
    var rows = res.data || [];
    var openCount = rows.filter(function (a) { return !a.resolved_at; }).length;
    var cnt = $('op-alert-count');
    if (cnt) cnt.textContent = openCount ? openCount + ' open' : rows.length ? 'None open' : '';
    var dot = $('bell-dot');
    if (dot) dot.hidden = !openCount;
    var bell = $('bell-btn');
    if (bell) bell.setAttribute('aria-label', openCount ? 'Recent alerts, ' + openCount + ' open' : 'Recent alerts');
    if (!rows.length) { box.innerHTML = '<p class="empty">No alerts yet.</p>'; return; }
    box.innerHTML = rows.map(function (a) {
      var sev = ['critical', 'warning', 'info'].indexOf(a.severity) >= 0 ? a.severity : 'warning';
      var open = !a.resolved_at;
      var sub = esc(fmtTime(a.created_at));
      if (!open) sub += ' · resolved ' + esc(fmtTime(a.resolved_at));
      return '<div class="row" style="align-items:flex-start">' +
        '<span class="op-sev op-sev-' + sev + '" aria-hidden="true"></span>' +
        '<div class="row-text"><span class="t m">' + esc(a.title) + '</span>' +
          (a.body ? '<span class="s">' + esc(a.body) + '</span>' : '') +
          '<span class="s">' + sub + '</span>' +
          '<span style="margin-top:4px"><span class="chip ' + (sev === 'critical' ? 'bad' : sev === 'warning' ? 'warn' : '') + '">' + esc(sev.charAt(0).toUpperCase() + sev.slice(1)) + '</span> ' +
          '<span class="chip ' + (open ? 'bad">Open' : 'good">Resolved') + '</span></span>' +
        '</div></div>';
    }).join('');
  }

  // ── Entry point ───────────────────────────────────────────────────────────
  async function load() {
    var root = $('owner-push');
    if (!root || typeof sb === 'undefined' || state.busy) return;
    state.gen++;
    var gen = state.gen;
    injectStyles();
    renderSkeleton(root);
    try {
      var u = await sb.auth.getUser();
      state.email = u && u.data && u.data.user ? u.data.user.email : null;
    } catch (e) { state.email = null; }
    if (gen !== state.gen) return;
    if (pushSupported()) {
      try { await prepare(); } catch (e) { console.warn('[ownerPush] prepare', e); }
      if (gen !== state.gen) return;
    }
    renderStatus();
    loadDevices().catch(function (e) { console.error('[ownerPush] devices', e); });
    loadAlerts().catch(function (e) { console.error('[ownerPush] alerts', e); });
  }

  window.ownerPush = { load: load };
})();
