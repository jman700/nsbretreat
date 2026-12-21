// js/admin-push.js — owner app: install-on-iPhone guidance, web push on/off, devices,
// test notification and recent alerts. Renders into #owner-push; uses the global `sb`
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
    el.className = 'op-msg' + (kind ? ' op-msg-' + kind : '');
  }

  // ── Styles (scoped to .op-*; injected once) ───────────────────────────────
  function injectStyles() {
    if ($('owner-push-styles')) return;
    var css = [
      '.op-wrap{display:flex;flex-direction:column;gap:0.875rem}',
      '.op-card{background:var(--white,#fff);border-radius:var(--radius,14px);box-shadow:var(--shadow);padding:1.1rem 1.25rem;display:flex;flex-direction:column;gap:0.625rem}',
      '.op-card h3{font-family:var(--font-serif);font-size:1.1rem;font-weight:600}',
      '.op-note{font-size:0.85rem;color:var(--charcoal-light,#6b6460);line-height:1.55}',
      '.op-install{background:var(--blush,#f9ece8);border:1px solid var(--tan,#d4c4b0)}',
      '.op-install ol{margin:0.25rem 0 0 1.2rem;font-size:0.88rem;line-height:1.7}',
      '.op-row{display:flex;flex-wrap:wrap;gap:0.5rem;align-items:center}',
      '.op-btn{border:none;border-radius:var(--radius-sm,8px);padding:0.65rem 1.1rem;font-family:var(--font-sans);font-size:0.85rem;font-weight:600;cursor:pointer;background:var(--accent,#b8967e);color:#fff;-webkit-tap-highlight-color:transparent}',
      '.op-btn:disabled{opacity:0.5;cursor:not-allowed}',
      '.op-btn-ghost{background:rgba(107,100,96,0.1);color:var(--charcoal,#2d2926);border:1px solid rgba(107,100,96,0.25)}',
      '.op-btn-del{background:rgba(220,53,69,0.08);color:#b91c1c;border:1px solid rgba(220,53,69,0.25);padding:0.4rem 0.75rem;font-size:0.75rem}',
      '.op-status{font-size:0.85rem;font-weight:600}',
      '.op-on{color:#166534}.op-off{color:var(--charcoal-light,#6b6460)}.op-bad{color:#b91c1c}',
      '.op-msg{font-size:0.82rem;color:var(--charcoal-light,#6b6460);min-height:1em}',
      '.op-msg-ok{color:#166534}.op-msg-err{color:#b91c1c}',
      '.op-list{display:flex;flex-direction:column;gap:0.5rem}',
      '.op-item{display:flex;justify-content:space-between;align-items:flex-start;gap:0.75rem;padding:0.6rem 0;border-top:1px solid var(--sand,#e8ddd0)}',
      '.op-item:first-child{border-top:none;padding-top:0}',
      '.op-item-main{min-width:0;flex:1}',
      '.op-item-title{font-size:0.88rem;font-weight:600;word-break:break-word}',
      '.op-item-sub{font-size:0.75rem;color:var(--charcoal-light,#6b6460);margin-top:2px;line-height:1.45;word-break:break-word}',
      '.op-tag{display:inline-block;font-size:0.65rem;text-transform:uppercase;letter-spacing:0.08em;padding:2px 7px;border-radius:999px;margin-left:6px;vertical-align:middle;font-weight:600}',
      '.op-tag-this{background:rgba(184,150,126,0.18);color:#8a6a52}',
      '.op-sev-critical{background:rgba(220,53,69,0.12);color:#b91c1c}',
      '.op-sev-warning{background:rgba(234,179,8,0.16);color:#854d0e}',
      '.op-sev-info{background:rgba(59,130,246,0.12);color:#1e40af}',
      '.op-state-open{background:rgba(220,53,69,0.08);color:#b91c1c}',
      '.op-state-resolved{background:rgba(34,197,94,0.12);color:#166534}'
    ].join('\n');
    var style = document.createElement('style');
    style.id = 'owner-push-styles';
    style.textContent = css;
    document.head.appendChild(style);
  }

  // ── Skeleton ──────────────────────────────────────────────────────────────
  function renderSkeleton(root) {
    var ios = isIOS(), standalone = isStandalone();
    var install = '';
    if (ios && !standalone) {
      install =
        '<div class="op-card op-install">' +
          '<h3>Install on iPhone</h3>' +
          '<p class="op-note">Notifications on iPhone only work in the installed app (iOS 16.4 or later).</p>' +
          '<ol><li>In Safari, tap <strong>Share</strong> &rarr; <strong>Add to Home Screen</strong>.</li>' +
          '<li>Open <strong>NSB Owner</strong> from the home screen and sign in.</li>' +
          '<li>Tap <strong>Turn on notifications</strong> there.</li></ol>' +
        '</div>';
    }
    root.innerHTML =
      '<div class="op-wrap">' + install +
        '<div class="op-card">' +
          '<h3>Notifications</h3>' +
          '<div id="op-status" class="op-status op-off">Checking&hellip;</div>' +
          '<p id="op-help" class="op-note"></p>' +
          '<div class="op-row">' +
            '<button type="button" class="op-btn" id="op-enable" style="display:none">Turn on notifications</button>' +
            '<button type="button" class="op-btn op-btn-ghost" id="op-test">Send test notification</button>' +
          '</div>' +
          '<div id="op-msg" class="op-msg"></div>' +
        '</div>' +
        '<div class="op-card">' +
          '<h3>Your devices</h3>' +
          '<div id="op-devices" class="op-list"><p class="op-note">Loading&hellip;</p></div>' +
          '<p id="op-others" class="op-note"></p>' +
        '</div>' +
        '<div class="op-card">' +
          '<h3>Recent alerts</h3>' +
          '<div id="op-alerts" class="op-list"><p class="op-note">Loading&hellip;</p></div>' +
        '</div>' +
      '</div>';
    $('op-enable').addEventListener('click', onEnable);
    $('op-test').addEventListener('click', onTest);
  }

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
    btn.style.display = 'none';
    if (!pushSupported()) {
      st.className = 'op-status op-off';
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
      st.className = 'op-status op-bad';
      st.textContent = 'Blocked on this device';
      help.textContent = ios
        ? 'Turn them back on in iPhone Settings → Notifications → NSB Owner, then reopen the app.'
        : 'Allow notifications for this site in your browser settings, then reload.';
      return;
    }
    if (state.sub && perm === 'granted') {
      st.className = 'op-status op-on';
      st.textContent = 'On for this device';
      help.textContent = 'Pool and spa alerts will appear here as notifications.';
      return;
    }
    st.className = 'op-status op-off';
    st.textContent = 'Off on this device';
    help.textContent = 'Get pool and spa alerts on this device as notifications.';
    btn.style.display = '';
    btn.disabled = state.busy;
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
      btn.textContent = 'Turning on…';
      var sub = await subscribe();
      await saveSubscription(sub);
      state.sub = sub;
      msg('op-msg', 'Notifications are on. Tap "Send test notification" to check.', 'ok');
      loadDevices();
    } catch (e) {
      console.error('[ownerPush] enable', e);
      msg('op-msg', 'Could not turn on notifications: ' + (e && e.message ? e.message : e), 'err');
    } finally {
      state.busy = false;
      btn.textContent = 'Turn on notifications';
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
    var box = $('op-devices'), others = $('op-others');
    if (!box) return;
    var gen = state.gen;
    var res = await sb.from('push_subscriptions')
      .select('id, created_at, user_email, endpoint, user_agent, last_success_at, failure_count')
      .order('created_at', { ascending: true });
    if (gen !== state.gen) return;
    if (res.error) { box.innerHTML = '<p class="op-note op-bad">Could not load devices.</p>'; return; }
    var rows = res.data || [];
    var mine = rows.filter(function (r) { return !state.email || r.user_email === state.email; });
    var otherCount = rows.length - mine.length;
    var current = state.sub ? state.sub.endpoint : null;
    if (!mine.length) {
      box.innerHTML = '<p class="op-note">No devices yet. Turn on notifications on each phone you want alerts on.</p>';
    } else {
      box.innerHTML = mine.map(function (r) {
        var isThis = current && r.endpoint === current;
        var sub = 'Added ' + esc(fmtTime(r.created_at));
        sub += r.last_success_at ? ' · last delivered ' + esc(fmtTime(r.last_success_at)) : ' · nothing delivered yet';
        if (r.failure_count > 0) sub += ' · <span class="op-bad">' + esc(r.failure_count) + ' failed</span>';
        return '<div class="op-item">' +
          '<div class="op-item-main"><div class="op-item-title">' + esc(deviceName(r.user_agent)) +
            (isThis ? '<span class="op-tag op-tag-this">This device</span>' : '') + '</div>' +
            '<div class="op-item-sub">' + sub + '</div></div>' +
          '<button type="button" class="op-btn op-btn-del" data-id="' + esc(r.id) + '" data-this="' + (isThis ? '1' : '') + '">Remove</button>' +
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
    } catch (e) {
      msg('op-msg', 'Could not remove: ' + (e && e.message ? e.message : e), 'err');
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
    if (res.error) { box.innerHTML = '<p class="op-note op-bad">Could not load alerts.</p>'; return; }
    var rows = res.data || [];
    if (!rows.length) { box.innerHTML = '<p class="op-note">No alerts yet.</p>'; return; }
    box.innerHTML = rows.map(function (a) {
      var sev = ['critical', 'warning', 'info'].indexOf(a.severity) >= 0 ? a.severity : 'warning';
      var open = !a.resolved_at;
      var sub = esc(fmtTime(a.created_at));
      if (!open) sub += ' · resolved ' + esc(fmtTime(a.resolved_at));
      return '<div class="op-item"><div class="op-item-main">' +
        '<div class="op-item-title">' + esc(a.title) +
          '<span class="op-tag op-sev-' + sev + '">' + esc(sev) + '</span>' +
          '<span class="op-tag ' + (open ? 'op-state-open">Open' : 'op-state-resolved">Resolved') + '</span></div>' +
        (a.body ? '<div class="op-item-sub">' + esc(a.body) + '</div>' : '') +
        '<div class="op-item-sub">' + sub + '</div>' +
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
