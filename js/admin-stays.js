// js/admin-stays.js — owner app: stays + pool-heat automation (admin page).
// window.ownerStays.load() renders, using the global `sb` (browser supabase client; RLS lets
// only is_admin() users through), into these containers of admin.html:
//   #owner-stays          Stays tab: Upcoming/Past, "Staying now" card, Next up (pool-heat
//                         switches), calendar-sync note, Heating plan + Automation log rows
//   #owner-plan           Pool tab: the next few plan steps
//   #owner-plan-full      Stays → Heating plan: mode, warnings, summary, every step
//   #owner-log            Stays → Automation log
//   #owner-add            Stays → Add booking (direct bookings)
//   #owner-stay-detail    Stays → one stay (#stays/stay/<id>)
//   #owner-auto           Settings: automation switches + times (autosaved)
//   #owner-rates-settings Settings → Heating rates: heat-up / cool-down inputs (autosaved)
(function () {
  'use strict';

  var TZ = 'America/New_York';
  var box = {};
  var data = { settings: null, stays: [], log: [], past: null };
  var listView = 'upcoming';         // Stays tab segmented control
  var detailId = null;               // #stays/stay/<id>
  var bound = false;
  var fees = {};                     // stayId → [guest_fees rows] (loaded per stay detail)
  var feeEdit = null;                // { stayId, id (null = new), draft }
  var FEE_KINDS = [['pool_heat', 'Pool heating'], ['hot_tub', 'Hot tub'], ['pet', 'Pet fee'], ['cleaning', 'Cleaning'], ['other', 'Other']];
  var FEE_PER_NIGHT = 40;            // the listed pool-heating price, used only as a hint

  // ── Utilities ──────────────────────────────────────────────────────────────
  function esc(s) {
    return String(s === null || s === undefined ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function todayLocal() {
    var p = {};
    new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' })
      .formatToParts(new Date()).forEach(function (x) { p[x.type] = x.value; });
    return p.year + '-' + p.month + '-' + p.day;
  }
  function addDays(d, n) {
    var a = d.split('-').map(Number);
    return new Date(Date.UTC(a[0], a[1] - 1, a[2] + n)).toISOString().slice(0, 10);
  }
  function nights(a, b) {
    var x = a.split('-').map(Number), y = b.split('-').map(Number);
    return Math.round((Date.UTC(y[0], y[1] - 1, y[2]) - Date.UTC(x[0], x[1] - 1, x[2])) / 86400000);
  }
  function dateObj(d) { var a = d.split('-').map(Number); return new Date(Date.UTC(a[0], a[1] - 1, a[2])); }
  function fmtDate(d) {
    return dateObj(d).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });
  }
  function fmtShort(d) { return dateObj(d).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' }); }
  function fmtStamp(iso) {
    if (!iso) return '—';
    return new Date(iso).toLocaleString('en-US', { timeZone: TZ, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  }
  function fmtAgo(iso) {
    if (!iso) return 'never';
    var min = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
    if (min < 1) return 'just now';
    if (min < 60) return min + ' min ago';
    if (min < 24 * 60) return Math.round(min / 60) + ' h ago';
    return fmtStamp(iso);
  }
  function hhmm(t, dflt) { var m = /^(\d{1,2}):(\d{2})/.exec(String(t || '')); return m ? pad(+m[1]) + ':' + m[2] : dflt; }
  function fmtClock(t) {
    var m = /^(\d{1,2}):(\d{2})/.exec(String(t || '')); if (!m) return t;
    var h = +m[1]; return (h % 12 === 0 ? 12 : h % 12) + (m[2] === '00' ? '' : ':' + m[2]) + ' ' + (h < 12 ? 'AM' : 'PM');
  }
  function flash(msg, isErr) { if (window.ownerToast) window.ownerToast(msg, isErr); }
  function chevron() { return (window.ownerUI && window.ownerUI.chevron) || ''; }
  function isCode(label) { return /^[A-Z0-9]{8,}$/.test(String(label || '')); }
  function srcLabel(x) { return x.source === 'airbnb' ? 'Airbnb' : x.source === 'vrbo' ? 'VRBO' : 'Direct'; }
  // Guest-facing name: the label unless it is a booking code (Airbnb confirmation codes).
  function stayTitle(x) {
    if (x.label && !isCode(x.label)) return x.label;
    return x.source === 'manual' ? 'Direct booking' : srcLabel(x) + ' guest';
  }
  function sw(attrs, checked, disabled, extraClass) {
    return '<label class="sw' + (extraClass ? ' ' + extraClass : '') + '"><input type="checkbox" role="switch" ' + attrs +
      (checked ? ' checked' : '') + (disabled ? ' disabled' : '') + '><span></span></label>';
  }
  function goBackFrom(route) {
    var a = document.querySelector('.screen[data-route="' + route + '"] a[data-back]');
    if (a) a.click(); else location.hash = '#' + route.split('/')[0];
  }

  var ICONS = {
    sun: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>',
    home: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 11l9-7 9 7"/><path d="M5 10v10h14V10"/><path d="M10 20v-5h4v5"/></svg>',
    power: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 3v8"/><path d="M6.3 7.3a8 8 0 1 0 11.4 0"/></svg>',
    clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 8v4l3 2"/><circle cx="12" cy="12" r="9"/></svg>',
    list: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01"/></svg>',
  };

  // ── Styles (stays-specific; shared building blocks live in admin.html) ────────
  function injectStyles() {
    if (document.getElementById('os-styles')) return;
    var css = [
      '.os-date{width:44px;display:flex;flex-direction:column;align-items:center;line-height:1.1;flex-shrink:0}',
      '.os-date .m{font-size:11px;font-weight:700;color:var(--gold-text);letter-spacing:.3px;text-transform:uppercase}',
      '.os-date .d{font-size:20px;font-weight:600;font-variant-numeric:tabular-nums}',
      '.os-cx .row-text .t,.os-cx .os-date{text-decoration:line-through;opacity:.6}',
      '.os-now{display:flex;flex-direction:column;gap:10px}',
      '.os-now-top{display:flex;justify-content:space-between;align-items:center;gap:8px}',
      '.os-now-k{font-size:12px;font-weight:700;color:var(--tint);letter-spacing:.4px;text-transform:uppercase}',
      '.os-now-main{display:flex;flex-direction:column;gap:2px;color:var(--label);border-radius:8px}',
      '.os-now-name{font-size:22px;font-weight:700;overflow-wrap:anywhere}',
      '.os-now-dates{font-size:15px;color:var(--label-2)}',
      '.os-now-heat{display:flex;align-items:center;justify-content:space-between;gap:12px;padding-top:12px;border-top:.5px solid var(--sep)}',
      '.os-now-heat .row-text .t{font-size:15px;font-weight:600}',
      '.os-mode-row .row-text .s{max-width:34em}',
    ].join('\n');
    var st = document.createElement('style');
    st.id = 'os-styles';
    st.textContent = css;
    document.head.appendChild(st);
  }

  // ── Data ───────────────────────────────────────────────────────────────────
  function fetchAll() {
    var today = todayLocal();
    return Promise.all([
      sb.from('owner_settings').select('*').eq('id', 1).maybeSingle(),
      sb.from('stays').select('*')
        .gte('check_out', addDays(today, -1))
        .lte('check_in', addDays(today, 120))
        .order('check_in', { ascending: true }),
      sb.from('automation_log').select('*').order('created_at', { ascending: false }).limit(50)
    ]).then(function (r) {
      for (var i = 0; i < r.length; i++) if (r[i].error) throw r[i].error;
      data.settings = r[0].data;
      data.stays = r[1].data || [];
      data.log = r[2].data || [];
    });
  }

  function fetchPast() {
    var today = todayLocal();
    return sb.from('stays').select('*')
      .lt('check_out', today)
      .gte('check_out', addDays(today, -365))
      .order('check_in', { ascending: false })
      .limit(60)
      .then(function (r) {
        if (r.error) throw r.error;
        data.past = r.data || [];
      });
  }

  // ── Automation mode ────────────────────────────────────────────────────────
  function mode(s) {
    if (!s.automation_enabled) return { key: 'off', label: 'Off', chip: '', text: 'Automation is off. Nothing is sent to the pool; the plan is a preview only.' };
    if (s.dry_run !== false) return { key: 'dry', label: 'Dry run', chip: 'warn', text: 'Dry run: commands the automation would send are written to the log. Nothing is sent to the pool.' };
    return { key: 'live', label: 'Live', chip: 'good', text: 'Live: the automation switches the pool heater, pump and set point for stays with Pool heat on.' };
  }

  // ── Plan ───────────────────────────────────────────────────────────────────
  // "Tue Dec 22: pump on ~6:10 AM for 8:00 AM" -> { day: 'Tue Dec 22', what: 'Pump on ~6:10 AM for 8:00 AM' }
  function splitPlanText(text) {
    var m = /^([^:]+?):\s*(.*)$/.exec(String(text || ''));
    var what = m ? m[2] : String(text || '');
    return { day: m ? m[1] : '', what: what.charAt(0).toUpperCase() + what.slice(1) };
  }
  function planRow(it) {
    var p = splitPlanText(it.text);
    var icon = it.kind === 'end' ? '<span class="ricon ri-dark">' + ICONS.power + '</span>'
      : it.kind === 'arrival' ? '<span class="ricon ri-green">' + ICONS.home + '</span>'
      : '<span class="ricon ri-heat">' + ICONS.sun + '</span>';
    return '<div class="row">' + icon + '<div class="row-text"><span class="t m">' + esc(p.what) + '</span>' +
      (p.day ? '<span class="s">' + esc(p.day) + '</span>' : '') + '</div></div>';
  }
  function planWarnings(s) {
    var st = s.automation_state || {};
    var out = [];
    if (s.automation_hold_until && Date.parse(s.automation_hold_until) > Date.now()) {
      out.push({ cls: 'warn', text: 'Automation paused until ' + esc(new Date(s.automation_hold_until).toLocaleTimeString('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' })) + ' (Pool → Controls).' });
    }
    var exec = st.exec || {};
    var names = { pool_heater: 'pool heater', pool_pump: 'pool pump', pool_set_point: 'pool set point' };
    Object.keys(exec).forEach(function (k) {
      if (exec[k] && exec[k].gaveUp) out.push({ cls: 'bad', text: 'The ' + esc(names[k] || k) + ' did not respond after 3 tries. The automation stopped retrying; check the iAqualink app.' });
    });
    if (st.setTempsBlocked) out.push({ cls: 'bad', text: 'Set-point changes are paused: a set point command changed the spa instead of the pool. Check both set points, then switch automation off and on to re-enable.' });
    if (st.spaPaused) out.push({ cls: 'warn', text: 'Spa in use — the automation is waiting until the spa session ends.' });
    return out.map(function (w) { return '<div class="banner ' + w.cls + '" role="status">' + w.text + '</div>'; }).join('');
  }

  function renderPlanPool() {
    if (!box.plan) return;
    var s = data.settings;
    if (!s) { box.plan.innerHTML = ''; return; }
    var pv = (s.automation_state || {}).preview;
    var md = mode(s);
    var items = pv && pv.items ? pv.items.slice(0, 3) : [];
    var html = '<section class="section"><h2 class="section-h">Coming up</h2>' + planWarnings(s);
    html += '<div class="group icons">' +
      (items.length ? items.map(planRow).join('') : '<div class="row"><div class="row-text"><span class="s">' +
        (pv ? 'No heated stays coming up.' : 'No plan yet — it appears after the next automation run (every minute).') + '</span></div></div>') +
      '<a class="row" href="#stays/plan"><span class="ricon ri-green">' + ICONS.clock + '</span>' +
        '<span class="row-title">Heating plan</span><span class="chip ' + md.chip + '">' + esc(md.label) + '</span>' + chevron() + '</a>' +
      '</div></section>';
    box.plan.innerHTML = html;
  }

  function renderPlanFull() {
    if (!box.planFull) return;
    var s = data.settings;
    if (!s) { box.planFull.innerHTML = '<p class="empty">Owner settings not found.</p>'; return; }
    var pv = (s.automation_state || {}).preview;
    var md = mode(s);
    var html = '<div class="banner info" role="status"><span class="chip ' + md.chip + '">' + esc(md.label) + '</span><span>' + esc(md.text) + '</span></div>' +
      planWarnings(s);
    if (!pv) {
      html += '<div class="group"><p class="empty">No plan yet — it appears after the next automation run (every minute).</p></div>';
    } else {
      html += '<section class="section"><h2 class="section-h">Right now</h2><div class="card" style="font-size:15px;line-height:1.45">' + esc(pv.summary) + '</div></section>';
      var items = pv.items || [];
      html += '<section class="section"><h2 class="section-h">Steps</h2>' +
        (items.length ? '<div class="group icons">' + items.map(planRow).join('') + '</div>' : '<div class="group"><p class="empty">Nothing scheduled.</p></div>') +
        '<p class="footnote">' + (pv.generated_at ? 'Updated ' + esc(fmtStamp(pv.generated_at)) + ' · e' : 'E') + 'stimated pool ' + (pv.est_temp === null || pv.est_temp === undefined ? 'unknown (assumes the longest pre-heat)' : esc(pv.est_temp) + '°F') +
        '. Times are estimates and are re-calculated every minute.</p></section>';
    }
    html += '<div class="group"><a class="row" href="#settings"><span class="row-title">Automation settings</span>' + chevron() + '</a></div>';
    box.planFull.innerHTML = html;
  }

  // ── Stays tab ──────────────────────────────────────────────────────────────
  function stayRow(x, opts) {
    opts = opts || {};
    var n = nights(x.check_in, x.check_out);
    var d = dateObj(x.check_in);
    var title = stayTitle(x);
    var sub = [];
    if (title === x.label) sub.push(srcLabel(x));
    sub.push(n + ' night' + (n === 1 ? '' : 's'));
    sub.push('until ' + fmtShort(x.check_out));
    if (x.cancelled) sub.unshift('Cancelled');
    var badge = '<span class="os-date" aria-hidden="true"><span class="m">' + d.toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short' }) +
      '</span><span class="d">' + d.getUTCDate() + '</span></span>';
    var name = title + ', ' + fmtDate(x.check_in);
    var trail = opts.past
      ? (x.pool_heat ? '<span class="chip heat" style="margin-right:16px">Pool heat</span>' : '')
      : sw('data-heat="' + x.id + '" aria-label="Pool heat for ' + esc(name) + '"', !!x.pool_heat, !!x.cancelled);
    return '<div class="row-wrap' + (x.cancelled ? ' os-cx' : '') + '">' +
      '<a class="row-link" href="#stays/stay/' + encodeURIComponent(x.id) + '" aria-label="' + esc(name + ' to ' + fmtDate(x.check_out) + (x.cancelled ? ', cancelled' : '')) + '">' + badge +
        '<span class="row-text"><span class="t m">' + esc(title) + '</span><span class="s">' + esc(sub.join(' · ')) + '</span></span></a>' +
      trail + '</div>';
  }

  function nowCard(x, today) {
    var n = nights(x.check_in, x.check_out);
    var done = Math.max(0, Math.min(n, nights(x.check_in, today)));
    var pct = n ? Math.round(done / n * 100) : 0;
    var s = data.settings || {};
    var title = stayTitle(x);
    var heatSub = x.pool_heat
      ? 'Paid · heater off at ' + fmtClock(hhmm(s.checkout_time, '10:00')) + ' ' + fmtShort(x.check_out)
      : 'Off — turn on if the guest paid for heating';
    return '<section class="card os-now" aria-label="Staying now">' +
      '<div class="os-now-top"><span class="os-now-k">Staying now</span><span class="chip">' + esc(srcLabel(x)) + '</span></div>' +
      '<a class="os-now-main" href="#stays/stay/' + encodeURIComponent(x.id) + '"><span class="os-now-name">' + esc(title) + '</span>' +
        '<span class="os-now-dates">' + esc(fmtDate(x.check_in)) + ' – ' + esc(fmtDate(x.check_out)) + ' · ' + n + ' night' + (n === 1 ? '' : 's') + '</span></a>' +
      '<div class="bar" role="img" aria-label="Night ' + Math.min(n, done + 1) + ' of ' + n + '"><i style="width:' + pct + '%"></i></div>' +
      '<div class="os-now-heat"><div class="row-text"><span class="t">Pool heat</span><span class="s">' + esc(heatSub) + '</span></div>' +
        sw('data-heat="' + x.id + '" aria-label="Pool heat for ' + esc(title) + '"', !!x.pool_heat, false) + '</div>' +
      '</section>';
  }

  function renderStaysTab() {
    if (!box.stays) return;
    var s = data.settings;
    var seg = '<div class="seg" role="group" aria-label="Show stays">' +
      '<button type="button" data-view="upcoming" aria-pressed="' + (listView === 'upcoming') + '">Upcoming</button>' +
      '<button type="button" data-view="past" aria-pressed="' + (listView === 'past') + '">Past</button></div>';
    var html = seg;
    if (listView === 'past') {
      if (!data.past) html += '<div class="dash-loading">Loading&hellip;</div>';
      else html += '<section class="section"><h2 class="section-h">Past year</h2>' +
        (data.past.length ? '<div class="group">' + data.past.map(function (x) { return stayRow(x, { past: true }); }).join('') + '</div>'
                          : '<div class="group"><p class="empty">No past stays in the last year.</p></div>') + '</section>';
    } else {
      var today = todayLocal();
      var now = data.stays.filter(function (x) { return !x.cancelled && x.check_in <= today && x.check_out >= today; });
      var next = data.stays.filter(function (x) { return now.indexOf(x) < 0 && x.check_out >= today; });
      html += now.map(function (x) { return nowCard(x, today); }).join('');
      html += '<section class="section"><h2 class="section-h">Next up</h2>' +
        (next.length ? '<div class="group">' + next.map(function (x) { return stayRow(x); }).join('') + '</div>'
                     : '<div class="group"><p class="empty">No stays in the next 120 days.</p></div>') +
        '<p class="footnote">Synced from Airbnb and VRBO ' + esc(fmtAgo(s && s.last_ical_sync_at)) +
        ' (every 30 min). Turn on Pool heat for guests who paid — the pool is warm by ' +
        esc(fmtClock(hhmm(s && s.checkin_ready_time, '16:00'))) + ' on arrival day.</p></section>';
    }
    if (s) {
      var md = mode(s);
      var pv = (s.automation_state || {}).preview;
      var nextStep = pv && pv.items && pv.items[0] ? splitPlanText(pv.items[0].text) : null;
      var planSub = 'Automation ' + md.label.toLowerCase() + (nextStep ? ' · ' + (nextStep.day ? nextStep.day + ': ' : '') + nextStep.what.charAt(0).toLowerCase() + nextStep.what.slice(1) : '');
      html += '<div class="group icons">' +
        '<a class="row" href="#stays/plan"><span class="ricon ri-green">' + ICONS.clock + '</span>' +
          '<span class="row-text"><span class="t">Heating plan</span><span class="s">' + esc(planSub) + '</span></span>' + chevron() + '</a>' +
        '<a class="row" href="#stays/log"><span class="ricon ri-dark">' + ICONS.list + '</span>' +
          '<span class="row-title">Automation log</span><span class="row-value">' + (data.log.length ? data.log.length : '') + '</span>' + chevron() + '</a>' +
        '</div>';
    }
    box.stays.innerHTML = html;
  }

  // ── Stay detail ────────────────────────────────────────────────────────────
  function findStay(id) {
    var all = data.stays.concat(data.past || []);
    for (var i = 0; i < all.length; i++) if (String(all[i].id) === String(id)) return all[i];
    return null;
  }

  function renderStayDetail() {
    if (!box.detail) return;
    if (detailId === null) { box.detail.innerHTML = ''; return; }
    var x = findStay(detailId);
    if (!x) {
      box.detail.innerHTML = data.settings
        ? '<div class="group"><p class="empty">This stay isn’t in the current list.</p></div>'
        : '<div class="dash-loading">Loading&hellip;</div>';
      return;
    }
    var s = data.settings || {};
    var n = nights(x.check_in, x.check_out);
    var title = stayTitle(x);
    var isPast = x.check_out < todayLocal();
    var rows = [
      ['Check-in', fmtDate(x.check_in) + ', ' + fmtClock(hhmm(s.checkin_ready_time, '16:00'))],
      ['Check-out', fmtDate(x.check_out) + ', ' + fmtClock(hhmm(s.checkout_time, '10:00'))],
      ['Nights', String(n)],
      ['Booked on', srcLabel(x)],
    ];
    if (x.label && isCode(x.label)) rows.push(['Booking code', x.label]);
    var html = '<div class="card"><div class="os-now-top"><span class="os-now-k">' + (x.cancelled ? 'Cancelled' : isPast ? 'Past stay' : 'Stay') + '</span>' +
      '<span class="chip">' + esc(srcLabel(x)) + '</span></div>' +
      '<div class="os-now-name" style="margin-top:6px">' + esc(title) + '</div>' +
      '<div class="os-now-dates">' + esc(fmtDate(x.check_in)) + ' – ' + esc(fmtDate(x.check_out)) + '</div></div>';
    html += '<div class="group">' + rows.map(function (r) {
      return '<div class="row"><span class="row-title">' + esc(r[0]) + '</span><span class="row-value" style="white-space:normal">' + esc(r[1]) + '</span></div>';
    }).join('') + (x.notes ? '<div class="row"><div class="row-text"><span class="s">Notes</span><span class="t" style="font-size:15px">' + esc(x.notes) + '</span></div></div>' : '') + '</div>';
    html += '<section class="section"><div class="group"><div class="field-row"><span class="lbl">Pool heat</span>' +
      sw('data-heat="' + x.id + '" aria-label="Pool heat for ' + esc(title) + '"', !!x.pool_heat, !!x.cancelled || isPast) + '</div></div>' +
      '<p class="footnote">' + (x.pool_heat ? 'Paid heating: the pool is warm by ' + esc(fmtClock(hhmm(s.checkin_ready_time, '16:00'))) +
        ' on arrival and each morning by ' + esc(fmtClock(hhmm(s.morning_ready_time, '08:00'))) + '.' : 'Turn on for guests who paid for pool heating.') + '</p></section>';
    html += feesSection(x, n);
    if (x.source === 'manual') {
      html += '<div class="group"><button type="button" class="row destructive" data-del="' + x.id + '">Delete booking</button></div>';
    }
    captureFeeDraft();
    box.detail.innerHTML = html;
    if (fees[x.id] === undefined) loadFees(x.id);
    var amt = document.getElementById('os-fee-amount');
    if (amt && feeEdit && feeEdit.focus) { feeEdit.focus = false; amt.focus(); }
  }

  // ── Fees paid by the guest ────────────────────────────────────────────────
  function money(v) { v = Number(v) || 0; return '$' + (v % 1 ? v.toFixed(2) : String(v)); }
  function feeKindLabel(k) { for (var i = 0; i < FEE_KINDS.length; i++) if (FEE_KINDS[i][0] === k) return FEE_KINDS[i][1]; return k; }

  function loadFees(stayId) {
    fees[stayId] = null; // loading
    return sb.from('guest_fees').select('*').eq('stay_id', stayId).order('created_at', { ascending: true })
      .then(function (r) {
        if (r.error) throw r.error;
        fees[stayId] = r.data || [];
      })
      .catch(function (err) { fees[stayId] = { error: err.message || String(err) }; })
      .then(function () { if (String(detailId) === String(stayId)) renderStayDetail(); });
  }

  // Keep what the owner typed when the detail is re-rendered under them.
  function captureFeeDraft() {
    if (!feeEdit || !document.getElementById('os-fee-amount')) return;
    feeEdit.draft = { kind: val('os-fee-kind'), amount: val('os-fee-amount'), paid_on: val('os-fee-date'), note: val('os-fee-note') };
  }

  function feeForm(stayId, f) {
    var d = (feeEdit && feeEdit.draft) || {
      kind: f ? f.kind : 'pool_heat', amount: f ? String(Number(f.amount)) : '', paid_on: f && f.paid_on ? f.paid_on : '', note: f && f.note ? f.note : ''
    };
    return '<div class="field-row"><label for="os-fee-kind">Fee</label><select class="in-val" id="os-fee-kind" style="width:auto">' +
        FEE_KINDS.map(function (k) { return '<option value="' + k[0] + '"' + (d.kind === k[0] ? ' selected' : '') + '>' + k[1] + '</option>'; }).join('') +
      '</select></div>' +
      '<div class="field-row"><label for="os-fee-amount">Amount</label><span class="in-unit" style="margin:0">$</span><input class="in-val" id="os-fee-amount" type="number" min="0" step="0.01" inputmode="decimal" placeholder="0" value="' + esc(d.amount) + '"></div>' +
      '<div class="field-row"><label for="os-fee-date">Paid on</label><input class="in-val" id="os-fee-date" type="date" value="' + esc(d.paid_on) + '"></div>' +
      '<div class="field-row stack"><label for="os-fee-note">Note</label><input class="in-text" id="os-fee-note" type="text" maxlength="200" autocomplete="off" placeholder="Optional" value="' + esc(d.note) + '"></div>' +
      '<div class="actions-bar">' +
        '<button type="button" data-fee-cancel="' + stayId + '">Cancel</button>' +
        (f ? '<button type="button" class="red" data-fee-del="' + f.id + '">Delete</button>' : '') +
        '<button type="button" data-fee-save="' + stayId + '" style="font-weight:600">Save</button>' +
      '</div>';
  }

  function feesSection(x, n) {
    var list = fees[x.id];
    var head = '<section class="section"><h2 class="section-h">Fees paid</h2>';
    if (list === undefined || list === null) return head + '<div class="group"><div class="dash-loading">Loading&hellip;</div></div></section>';
    if (list.error) return head + '<div class="group"><p class="err-text">Could not load fees: ' + esc(list.error) + '</p></div></section>';
    var editing = feeEdit && String(feeEdit.stayId) === String(x.id);
    var rows = list.map(function (f) {
      if (editing && feeEdit.id === f.id) return feeForm(x.id, f);
      var sub = [f.paid_on ? 'Paid ' + fmtShort(f.paid_on) : '', f.note || ''].filter(Boolean).join(' · ');
      return '<button type="button" class="row" data-fee-edit="' + f.id + '" aria-label="Edit ' + esc(feeKindLabel(f.kind)) + ' fee">' +
        '<div class="row-text"><span class="t">' + esc(feeKindLabel(f.kind)) + '</span>' + (sub ? '<span class="s">' + esc(sub) + '</span>' : '') + '</div>' +
        '<span class="row-value">' + esc(money(f.amount)) + '</span>' + chevron() + '</button>';
    });
    if (list.length > 1) {
      var tot = list.reduce(function (a, f) { return a + Number(f.amount || 0); }, 0);
      rows.push('<div class="row"><span class="row-title" style="font-weight:600">Total</span><span class="row-value" style="color:var(--label);font-weight:600">' + esc(money(tot)) + '</span></div>');
    }
    if (editing && feeEdit.id === null) rows.push(feeForm(x.id, null));
    else rows.push('<button type="button" class="row" data-fee-add="' + x.id + '" style="color:var(--tint);font-weight:500">+ Add a fee</button>');
    var hasHeat = list.some(function (f) { return f.kind === 'pool_heat'; });
    var note = x.pool_heat && !hasHeat
      ? 'No pool-heating fee entered yet — the heating reports count it at the listed $' + FEE_PER_NIGHT + '/night (' + money(n * FEE_PER_NIGHT) + '). Add what the guest actually paid.'
      : 'What the guest paid for extras. Pool-heating fees feed the heating cost reports.';
    return head + '<div class="group">' + rows.join('') + '</div><p class="footnote">' + esc(note) + '</p></section>';
  }

  function onFeeSave(stayId) {
    var kind = val('os-fee-kind') || 'pool_heat';
    var amountStr = val('os-fee-amount');
    var amount = Number(amountStr);
    if (amountStr === '' || !isFinite(amount) || amount < 0) { flash('Enter the amount paid', true); return; }
    var row = { stay_id: Number(stayId), kind: kind, amount: Math.round(amount * 100) / 100, paid_on: val('os-fee-date') || null, note: val('os-fee-note') || null };
    var id = feeEdit && feeEdit.id;
    var q = id
      ? sb.from('guest_fees').update(Object.assign({}, row, { updated_at: new Date().toISOString() })).eq('id', id)
      : sb.from('guest_fees').insert(row);
    q.then(function (r) {
      if (r.error) throw r.error;
      feeEdit = null;
      flash(id ? 'Fee updated' : 'Fee added');
      return loadFees(stayId);
    }).catch(function (err) { flash('Not saved: ' + (err.message || err), true); });
  }

  function onFeeDelete(feeId) {
    if (!confirm('Delete this fee?')) return;
    var stayId = feeEdit && feeEdit.stayId;
    sb.from('guest_fees').delete().eq('id', feeId).then(function (r) {
      if (r.error) throw r.error;
      feeEdit = null;
      flash('Fee deleted');
      return loadFees(stayId);
    }).catch(function (err) { flash('Delete failed: ' + (err.message || err), true); });
  }

  // ── Add a direct booking ──────────────────────────────────────────────────
  function renderAdd() {
    if (!box.add) return;
    box.add.innerHTML =
      '<section class="section"><h2 class="section-h">Direct booking</h2><div class="group">' +
        '<div class="field-row"><label for="os-add-in">Check-in</label><input class="in-val" id="os-add-in" type="date"></div>' +
        '<div class="field-row"><label for="os-add-out">Check-out</label><input class="in-val" id="os-add-out" type="date"></div>' +
        '<div class="field-row stack"><label for="os-add-label">Name (e.g. guest or booking name)</label><input class="in-text" id="os-add-label" type="text" maxlength="60" autocomplete="off"></div>' +
        '<div class="field-row stack"><label for="os-add-notes">Notes</label><input class="in-text" id="os-add-notes" type="text" maxlength="200" autocomplete="off"></div>' +
        '<div class="field-row"><span class="lbl" id="os-add-heat-l">Pool heat paid</span>' + sw('id="os-add-heat" aria-labelledby="os-add-heat-l"', false, false) + '</div>' +
      '</div><p class="footnote">Airbnb and VRBO bookings sync on their own — add only bookings made directly with you.</p></section>' +
      '<button type="button" class="btn-fill" id="os-add-save">Add stay</button>';
    document.getElementById('os-add-save').addEventListener('click', onAdd);
  }

  // ── Automation log ─────────────────────────────────────────────────────────
  function renderLog() {
    if (!box.log) return;
    var rows = data.log.map(function (l) {
      var act = String(l.action || '').replace(/_/g, ' ');
      act = act.charAt(0).toUpperCase() + act.slice(1);
      var chips = (l.dry_run ? '<span class="chip warn">Dry run</span> ' : '') + (l.success ? '' : '<span class="chip bad">Failed</span> ');
      var sub = [];
      if (l.detail) sub.push(esc(l.detail));
      if (l.stay_id) sub.push('stay #' + esc(l.stay_id));
      return '<div class="row" style="align-items:flex-start"><div class="row-text"><span class="t m">' + esc(act) + '</span>' +
        (sub.length ? '<span class="s">' + sub.join(' · ') + '</span>' : '') + '</div>' +
        '<div class="row-trail"><span class="s">' + esc(fmtStamp(l.created_at)) + '</span>' + (chips ? '<span>' + chips + '</span>' : '') + '</div></div>';
    }).join('');
    box.log.innerHTML = rows ? '<div class="group">' + rows + '</div><p class="footnote" style="margin-top:6px">The last 50 entries, newest first.</p>'
                             : '<div class="group"><p class="empty">Nothing logged yet.</p></div>';
  }

  // ── Settings (autosaved) ───────────────────────────────────────────────────
  var DEFAULT_NOTE = 'Changes save as you make them. The plan recalculates every minute.';
  function fieldRow(id, label, type, value, attrs, unit) {
    return '<div class="field-row"><label for="' + id + '">' + esc(label) + '</label>' +
      '<input class="in-val" id="' + id + '" type="' + type + '" value="' + esc(value) + '"' + (attrs || '') + '>' +
      (unit ? '<span class="in-unit" aria-hidden="true">' + unit + '</span>' : '') + '</div>';
  }

  function renderAuto() {
    if (!box.auto) return;
    var s = data.settings;
    if (!s) {
      box.auto.innerHTML = '<div class="group"><p class="empty">Owner settings not found. Has the owner-app migration been applied?</p></div>';
      if (box.ratesSettings) box.ratesSettings.innerHTML = '';
      return;
    }
    var md = mode(s);
    box.auto.innerHTML = '<section class="section"><h2 class="section-h">Pool heating automation</h2>' +
      '<div class="group">' +
        '<div class="row os-mode-row"><span class="row-title">Status</span><span class="pill ' + md.chip + '" id="os-mode-pill">' + esc(md.label) + '</span></div>' +
        '<div class="field-row"><span class="lbl" id="os-enabled-l">Automation</span>' + sw('id="os-enabled" aria-labelledby="os-enabled-l"', !!s.automation_enabled) + '</div>' +
        '<div class="field-row"><span class="lbl" id="os-dry-l">Dry run</span>' + sw('id="os-dry" aria-labelledby="os-dry-l"', s.dry_run !== false, false, 'dry') + '</div>' +
        fieldRow('os-target', 'Target', 'number', s.pool_target_temp, ' min="60" max="95" step="1" inputmode="numeric" style="width:3.5em"', '°F') +
        fieldRow('os-arrive', 'Warm on arrival by', 'time', hhmm(s.checkin_ready_time, '16:00')) +
        fieldRow('os-morning', 'Warm each morning by', 'time', hhmm(s.morning_ready_time, '08:00')) +
        fieldRow('os-checkout', 'Heater off at checkout', 'time', hhmm(s.checkout_time, '10:00')) +
        fieldRow('os-buffer', 'Safety buffer', 'number', s.preheat_buffer_minutes, ' min="0" max="600" step="5" inputmode="numeric" style="width:3.5em"', 'min') +
        '<a class="row" href="#settings/rates"><span class="row-title">Heat-up &amp; cool-down rates</span>' +
          '<span class="row-value" id="os-rates-val">' + esc(rateVal(s)) + '</span>' + chevron() + '</a>' +
      '</div>' +
      '<p class="footnote" id="os-mode-text">' + esc(md.text) + '</p>' +
      '<p class="footnote os-save-status" role="status">' + DEFAULT_NOTE + '</p></section>' +
      '<section class="section"><h2 class="section-h">Pump schedule on the pool system</h2>' +
      '<div class="group">' +
        '<div class="field-row"><span class="lbl" id="os-psched-l">Manage it for heated stays</span>' + sw('id="os-psched" aria-labelledby="os-psched-l"', s.pump_schedule_enabled !== false) + '</div>' +
        fieldRow('os-hstart', 'Pump start, heated stays', 'time', hhmm(s.heated_pump_start, '04:00')) +
        fieldRow('os-nstart', 'Pump start, normal', 'time', hhmm(s.normal_pump_start, '08:00')) +
        fieldRow('os-nstop', 'Pump stop', 'time', hhmm(s.normal_pump_stop, '20:00')) +
        '<div class="row"><span class="row-title">On the equipment now</span><span class="row-value" id="os-psched-val">' + esc(pumpSchedStatus(s)) + '</span></div>' +
      '</div>' +
      '<p class="footnote">The pool system runs this schedule by itself, even without internet. From noon the day before a “Pool heat” stay until checkout, the Filter Pump starts early so the heater warms the pool overnight; after checkout it goes back to normal. Every change is re-checked; if one doesn’t take you get a push and an email. Times are the pool system’s clock, as the iAqualink app shows them.</p>' +
      '<p class="footnote os-save-status" role="status">' + DEFAULT_NOTE + '</p></section>';

    if (box.ratesSettings) {
      box.ratesSettings.innerHTML = '<section class="section"><h2 class="section-h">Used by the automation</h2><div class="group">' +
        fieldRow('os-heat', 'Heat-up', 'number', s.heat_rate_f_per_hr, ' min="0.2" max="10" step="0.1" inputmode="decimal" style="width:4em"', '°F/hr') +
        fieldRow('os-cool', 'Overnight cool-down', 'number', s.cool_rate_f_per_hr, ' min="0" max="5" step="0.1" inputmode="decimal" style="width:4em"', '°F/hr') +
        '</div><p class="footnote">How fast the pool warms with the heater firing, and how fast it cools overnight with the pump off. The automation starts heating early enough for the slower case, plus the safety buffer.</p>' +
        '<p class="footnote os-save-status" role="status">' + DEFAULT_NOTE + '</p></section>';
    }
    bindAuto();
  }
  function pumpSchedStatus(s) {
    var p = (s.automation_state || {}).pumpSchedule;
    if (!s.automation_enabled || s.pump_schedule_enabled === false) return 'Not managed';
    if (!p) return 'Checking…';
    var seen = p.lastSeen ? fmtClock(p.lastSeen.start) + ' – ' + fmtClock(p.lastSeen.stop) : '';
    if (p.confirmed) return seen + ' ✓';
    if (p.overridden) return seen + ' (set by hand)';
    var want = fmtClock(p.start) + ' – ' + fmtClock(p.stop);
    if (p.note) return 'Setting ' + want + ' — ' + p.note;
    return 'Setting ' + want + (p.sends ? ' (sent ' + p.sends + '×, re-checking)' : '…');
  }
  function rateVal(s) {
    function f(v) { return v === null || v === undefined || v === '' ? '—' : String(Number(v)); }
    return f(s.heat_rate_f_per_hr) + ' / ' + f(s.cool_rate_f_per_hr);
  }

  function updateModeBits() {
    var s = data.settings;
    if (!s) return;
    var md = mode(s);
    var pill = document.getElementById('os-mode-pill');
    if (pill) { pill.className = 'pill ' + md.chip; pill.textContent = md.label; }
    var t = document.getElementById('os-mode-text');
    if (t) t.textContent = md.text;
    var rv = document.getElementById('os-rates-val');
    if (rv) rv.textContent = rateVal(s);
    var pv = document.getElementById('os-psched-val');
    if (pv) pv.textContent = pumpSchedStatus(s);
  }

  var statusTimer = null;
  function setSaveStatus(kind, text) {
    clearTimeout(statusTimer);
    Array.prototype.forEach.call(document.querySelectorAll('.os-save-status'), function (el) {
      el.className = 'footnote os-save-status' + (kind === 'ok' ? ' ok' : kind === 'err' ? ' err' : '');
      el.textContent = text || DEFAULT_NOTE;
    });
    if (kind === 'ok') statusTimer = setTimeout(function () { setSaveStatus('', DEFAULT_NOTE); }, 4000);
  }

  // Patch to owner_settings, then refresh everything that shows settings (but never the
  // form the owner is typing in).
  function saveSettings(patch, okMsg, opts) {
    opts = opts || {};
    patch.updated_at = new Date().toISOString();
    setSaveStatus('', 'Saving…');
    return sb.from('owner_settings').update(patch).eq('id', 1).then(function (r) {
      if (r.error) throw r.error;
      for (var k in patch) data.settings[k] = patch[k];
      updateModeBits();
      renderOthers();
      setSaveStatus('ok', '✓ ' + (okMsg || 'Saved'));
      if (opts.toast) flash(okMsg || 'Saved');
      try { window.dispatchEvent(new CustomEvent('owner-settings-changed', { detail: patch })); } catch (e) { /* old browser */ }
    }).catch(function (e) {
      setSaveStatus('err', 'Not saved: ' + (e.message || e));
      if (opts.revert) opts.revert();
    });
  }

  function onEnabled(e) {
    var on = e.target.checked;
    var s = data.settings;
    if (on && s.dry_run === false &&
        !confirm('Turn automation ON in LIVE mode?\n\nIt will switch the real pool heater, pump and set point for stays marked “Pool heat”.')) {
      e.target.checked = false; return;
    }
    saveSettings({ automation_enabled: on }, on ? 'Automation on' : 'Automation off — equipment left as it is',
      { toast: true, revert: function () { e.target.checked = !on; } });
  }

  function onDry(e) {
    var dry = e.target.checked;
    if (!dry && data.settings.automation_enabled &&
        !confirm('Go LIVE?\n\nThe automation will send real commands to the pool heater, pump and set point.')) {
      e.target.checked = true; return;
    }
    saveSettings({ dry_run: dry }, dry ? 'Dry run on — nothing will be sent' : 'LIVE — commands will be sent',
      { toast: true, revert: function () { e.target.checked = !dry; } });
  }

  function num(id) { var el = document.getElementById(id); var v = el ? parseFloat(el.value) : NaN; return isFinite(v) ? v : NaN; }
  function val(id) { var el = document.getElementById(id); return el ? (el.value || '').trim() : ''; }

  // Validate every field; returns { errs, patch } with only the changed values.
  function collectSettings() {
    var s = data.settings;
    var target = num('os-target'), heat = num('os-heat'), cool = num('os-cool'), buf = num('os-buffer');
    var arrive = val('os-arrive'), morning = val('os-morning'), checkout = val('os-checkout');
    var hstart = val('os-hstart') || hhmm(s.heated_pump_start, '04:00');
    var nstart = val('os-nstart') || hhmm(s.normal_pump_start, '08:00');
    var nstop = val('os-nstop') || hhmm(s.normal_pump_stop, '20:00');
    if (!document.getElementById('os-heat')) { heat = Number(s.heat_rate_f_per_hr); cool = Number(s.cool_rate_f_per_hr); }
    var errs = [];
    if (!(target >= 60 && target <= 95) || Math.round(target) !== target) errs.push('Target must be a whole number 60–95 °F');
    if (!(heat >= 0.2 && heat <= 10)) errs.push('Heat-up rate must be 0.2–10 °F/hr');
    if (!(cool >= 0 && cool <= 5)) errs.push('Cool-down rate must be 0–5 °F/hr');
    if (!(buf >= 0 && buf <= 600)) errs.push('Safety buffer must be 0–600 min');
    if (!/^\d{2}:\d{2}$/.test(arrive) || !/^\d{2}:\d{2}$/.test(morning) || !/^\d{2}:\d{2}$/.test(checkout)) errs.push('All three times are required');
    else if (morning >= checkout) errs.push('“Warm each morning by” must be before checkout time');
    if (!/^\d{2}:\d{2}$/.test(hstart) || !/^\d{2}:\d{2}$/.test(nstart) || !/^\d{2}:\d{2}$/.test(nstop)) errs.push('All pump schedule times are required');
    else if (hstart >= nstop || nstart >= nstop) errs.push('Pump start times must be before the pump stop time');
    var next = {
      pool_target_temp: target, heat_rate_f_per_hr: heat, cool_rate_f_per_hr: cool,
      preheat_buffer_minutes: Math.round(buf),
      checkin_ready_time: arrive, morning_ready_time: morning, checkout_time: checkout,
      heated_pump_start: hstart, normal_pump_start: nstart, normal_pump_stop: nstop
    };
    var patch = {};
    Object.keys(next).forEach(function (k) {
      var cur = s[k];
      var same = /_(time|start|stop)$/.test(k) ? hhmm(cur, '') === next[k] : Number(cur) === next[k];
      if (!same) patch[k] = next[k];
    });
    return { errs: errs, patch: patch };
  }

  var saveTimer = null;
  function scheduleSave(delay) {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(autoSave, delay);
  }
  function autoSave() {
    if (!data.settings) return;
    var c = collectSettings();
    if (c.errs.length) { setSaveStatus('err', c.errs[0]); return; }
    if (!Object.keys(c.patch).length) { setSaveStatus('', DEFAULT_NOTE); return; }
    saveSettings(c.patch, 'Saved — the plan updates within a minute');
  }

  function bindAuto() {
    var on = function (id, ev, fn) { var el = document.getElementById(id); if (el) el.addEventListener(ev, fn); };
    on('os-enabled', 'change', onEnabled);
    on('os-dry', 'change', onDry);
    on('os-psched', 'change', function (e) {
      var v = e.target.checked;
      saveSettings({ pump_schedule_enabled: v }, v ? 'Pump schedule managed for heated stays' : 'Pump schedule left as it is',
        { toast: true, revert: function () { e.target.checked = !v; } });
    });
    ['os-target', 'os-arrive', 'os-morning', 'os-checkout', 'os-buffer', 'os-heat', 'os-cool', 'os-hstart', 'os-nstart', 'os-nstop'].forEach(function (id) {
      on(id, 'input', function () { scheduleSave(1000); });
      on(id, 'change', function () { scheduleSave(250); });
      on(id, 'blur', function () { if (saveTimer) scheduleSave(0); });
    });
  }

  // ── Stay actions ───────────────────────────────────────────────────────────
  function onHeat(e) {
    var id = Number(e.target.getAttribute('data-heat'));
    var on = e.target.checked;
    e.target.disabled = true;
    sb.from('stays').update({ pool_heat: on, updated_at: new Date().toISOString() }).eq('id', id).then(function (r) {
      if (r.error) throw r.error;
      data.stays.concat(data.past || []).forEach(function (x) { if (x.id === id) x.pool_heat = on; });
      renderStayBits();
      flash(on ? 'Pool heat on for this stay' : 'Pool heat off for this stay');
    }).catch(function (err) { renderStayBits(); flash('Save failed: ' + (err.message || err), true); });
  }

  function onDelete(e) {
    var id = Number(e.target.getAttribute('data-del'));
    var stay = findStay(id);
    if (!stay || stay.source !== 'manual') return; // only direct bookings can be deleted
    if (!confirm('Delete this direct booking (' + fmtDate(stay.check_in) + ' → ' + fmtDate(stay.check_out) + ')?')) return;
    sb.from('stays').delete().eq('id', id).eq('source', 'manual').then(function (r) {
      if (r.error) throw r.error;
      data.stays = data.stays.filter(function (x) { return x.id !== id; });
      if (data.past) data.past = data.past.filter(function (x) { return x.id !== id; });
      renderStayBits();
      flash('Stay deleted');
      goBackFrom('stays/stay');
    }).catch(function (err) { flash('Delete failed: ' + (err.message || err), true); });
  }

  function onAdd() {
    var ci = val('os-add-in'), co = val('os-add-out');
    if (!ci || !co) { flash('Pick check-in and check-out dates', true); return; }
    if (co <= ci) { flash('Check-out must be after check-in', true); return; }
    var btn = document.getElementById('os-add-save');
    btn.disabled = true;
    sb.from('stays').insert({
      source: 'manual', check_in: ci, check_out: co,
      label: val('os-add-label') || null, notes: val('os-add-notes') || null,
      pool_heat: document.getElementById('os-add-heat').checked
    }).then(function (r) {
      if (r.error) throw r.error;
      renderAdd();
      return refresh().then(function () { flash('Stay added'); goBackFrom('stays/add'); });
    }).catch(function (err) { btn.disabled = false; flash('Add failed: ' + (err.message || err), true); });
  }

  // ── Render orchestration ───────────────────────────────────────────────────
  function renderStayBits() { renderStaysTab(); renderStayDetail(); }
  function renderOthers() { renderStaysTab(); renderPlanPool(); renderPlanFull(); renderLog(); renderStayDetail(); }
  function render() {
    renderOthers();
    // Don't rebuild the settings form under the owner's fingers.
    var a = document.activeElement;
    var typing = a && a.id && /^os-(target|arrive|morning|checkout|buffer|heat|cool|hstart|nstart|nstop)$/.test(a.id);
    if (!typing) renderAuto(); else updateModeBits();
  }

  function bindOnce() {
    if (bound) return;
    bound = true;
    // Delegated: these elements are re-rendered often.
    document.addEventListener('change', function (e) {
      var t = e.target;
      if (t && t.matches && t.matches('input[data-heat]')) onHeat(e);
    });
    document.addEventListener('click', function (e) {
      var fb = e.target.closest && e.target.closest('button[data-fee-add], button[data-fee-edit], button[data-fee-save], button[data-fee-del], button[data-fee-cancel]');
      if (fb) {
        if (fb.hasAttribute('data-fee-add')) { feeEdit = { stayId: detailId, id: null, focus: true }; renderStayDetail(); }
        else if (fb.hasAttribute('data-fee-edit')) { feeEdit = { stayId: detailId, id: Number(fb.getAttribute('data-fee-edit')), focus: true }; renderStayDetail(); }
        else if (fb.hasAttribute('data-fee-cancel')) { feeEdit = null; renderStayDetail(); }
        else if (fb.hasAttribute('data-fee-save')) onFeeSave(fb.getAttribute('data-fee-save'));
        else onFeeDelete(Number(fb.getAttribute('data-fee-del')));
        return;
      }
      var t = e.target.closest && e.target.closest('button[data-del], .seg button[data-view], #os-refresh');
      if (!t) return;
      if (t.id === 'os-refresh') {
        t.disabled = true;
        refresh().then(function () { t.disabled = false; flash('Log refreshed'); });
      } else if (t.hasAttribute('data-del')) {
        onDelete({ target: t });
      } else {
        listView = t.getAttribute('data-view');
        renderStaysTab();
        if (listView === 'past' && !data.past) {
          fetchPast().then(renderStaysTab).catch(function (err) {
            data.past = [];
            renderStaysTab();
            flash('Could not load past stays: ' + (err.message || err), true);
          });
        }
      }
    });
    window.addEventListener('owner-route', function (e) {
      var r = e.detail || {};
      if (r.route === 'stays/stay') {
        if (String(detailId) !== String(r.param)) feeEdit = null;
        detailId = r.param;
        delete fees[r.param];   // fresh fees each time the stay is opened
        renderStayDetail();
      }
    });
    // Learned rates saved on the rates screen (js/admin-charts.js) — reflect them here.
    window.addEventListener('owner-settings-changed', function (e) {
      var d = (e && e.detail) || {};
      if (!data.settings) return;
      ['heat_rate_f_per_hr', 'cool_rate_f_per_hr'].forEach(function (k) {
        if (d[k] === undefined || Number(data.settings[k]) === Number(d[k])) return;
        data.settings[k] = d[k];
        var el = document.getElementById(k === 'heat_rate_f_per_hr' ? 'os-heat' : 'os-cool');
        if (el && document.activeElement !== el) el.value = d[k];
      });
      updateModeBits();
    });
  }

  function refresh() {
    return fetchAll().then(render).catch(function (e) {
      var msg = '<div class="group"><p class="err-text">Could not load stays: ' + esc(e.message || e) + '</p></div>';
      ['stays', 'auto', 'planFull', 'log'].forEach(function (k) { if (box[k]) box[k].innerHTML = msg; });
    });
  }

  window.ownerStays = {
    load: function () {
      box = {
        stays: document.getElementById('owner-stays'),
        plan: document.getElementById('owner-plan'),
        planFull: document.getElementById('owner-plan-full'),
        log: document.getElementById('owner-log'),
        add: document.getElementById('owner-add'),
        detail: document.getElementById('owner-stay-detail'),
        auto: document.getElementById('owner-auto'),
        ratesSettings: document.getElementById('owner-rates-settings'),
      };
      if (!box.stays || typeof sb === 'undefined') return Promise.resolve();
      injectStyles();
      bindOnce();
      if (box.add && !box.add.firstChild) renderAdd();
      var r = window.ownerRouter && window.ownerRouter.current();
      if (r && r.route === 'stays/stay') detailId = r.param;
      renderStayDetail();
      return refresh();
    }
  };
})();
