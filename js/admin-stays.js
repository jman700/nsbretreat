// js/admin-stays.js — owner app: stays + pool-heat automation (admin page).
// window.ownerStays.load() renders into #owner-stays using the global `sb`
// (browser supabase client; RLS lets only is_admin() users through).
//
// Sections: automation settings · plan preview · current & upcoming stays (pool-heat
// toggle) · add a direct booking · recent automation log.
(function () {
  'use strict';

  var TZ = 'America/New_York';
  var root = null;
  var data = { settings: null, stays: [], log: [] };
  var showAddForm = false;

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
  function fmtDate(d) {
    var a = d.split('-').map(Number);
    return new Date(Date.UTC(a[0], a[1] - 1, a[2])).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });
  }
  function fmtStamp(iso) {
    if (!iso) return '—';
    return new Date(iso).toLocaleString('en-US', { timeZone: TZ, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  }
  function hhmm(t, dflt) { var m = /^(\d{1,2}):(\d{2})/.exec(String(t || '')); return m ? pad(+m[1]) + ':' + m[2] : dflt; }
  function fmtClock(t) {
    var m = /^(\d{1,2}):(\d{2})/.exec(String(t || '')); if (!m) return t;
    var h = +m[1]; return (h % 12 === 0 ? 12 : h % 12) + ':' + m[2] + ' ' + (h < 12 ? 'AM' : 'PM');
  }
  function flash(msg, isErr) {
    var el = document.getElementById('os-flash');
    if (!el) return;
    el.textContent = msg;
    el.className = 'os-flash show' + (isErr ? ' err' : '');
    clearTimeout(flash._t);
    flash._t = setTimeout(function () { el.className = 'os-flash'; }, 3000);
  }

  // ── Styles (scoped, os- prefix) ─────────────────────────────────────────────
  function injectStyles() {
    if (document.getElementById('os-styles')) return;
    var css = [
      '.os-wrap{display:flex;flex-direction:column;gap:1rem}',
      '.os-card{background:var(--white);border-radius:var(--radius);box-shadow:var(--shadow);padding:1.1rem 1.1rem}',
      '.os-card h3{font-family:var(--font-serif);font-size:1.15rem;font-weight:600;margin-bottom:.6rem}',
      '.os-sub{font-size:.75rem;color:var(--charcoal-light)}',
      '.os-banner{border-radius:var(--radius-sm);padding:.7rem .85rem;font-size:.85rem;line-height:1.45;margin-bottom:.9rem;font-weight:500}',
      '.os-banner.off{background:#eeeae7;color:var(--charcoal);border:1.5px solid var(--tan)}',
      '.os-banner.dry{background:#fff5db;color:#7a5600;border:1.5px solid #f0d58a}',
      '.os-banner.live{background:#e5f6ea;color:#14532d;border:1.5px solid #9fd8b0}',
      '.os-banner strong{display:block;font-size:.95rem;letter-spacing:.02em}',
      '.os-switch-row{display:flex;justify-content:space-between;align-items:center;gap:1rem;padding:.65rem 0;border-bottom:1px solid var(--sand)}',
      '.os-switch-row:last-of-type{border-bottom:0}',
      '.os-switch-label{font-size:.9rem;font-weight:500}',
      '.os-switch-label small{display:block;font-weight:400;font-size:.74rem;color:var(--charcoal-light);margin-top:2px}',
      '.os-tg{position:relative;display:inline-block;width:50px;height:30px;flex-shrink:0}',
      '.os-tg input{opacity:0;width:0;height:0;position:absolute}',
      '.os-tg span{position:absolute;inset:0;background:var(--tan);border-radius:30px;transition:background .15s;cursor:pointer}',
      '.os-tg span:before{content:"";position:absolute;width:24px;height:24px;left:3px;top:3px;background:#fff;border-radius:50%;transition:transform .15s;box-shadow:0 1px 3px rgba(0,0,0,.2)}',
      '.os-tg input:checked+span{background:var(--accent)}',
      '.os-tg input:checked+span:before{transform:translateX(20px)}',
      '.os-tg input:disabled+span{opacity:.45;cursor:not-allowed}',
      '.os-tg.dry input:checked+span{background:#d99a00}',
      '.os-grid{display:grid;grid-template-columns:1fr 1fr;gap:.75rem;margin-top:.9rem}',
      '@media(min-width:620px){.os-grid{grid-template-columns:repeat(4,1fr)}}',
      '.os-field{display:flex;flex-direction:column;gap:.3rem;min-width:0}',
      '.os-field label{font-size:.68rem;text-transform:uppercase;letter-spacing:.08em;color:var(--charcoal-light)}',
      '.os-input{border:1.5px solid var(--tan);border-radius:var(--radius-sm);padding:.6rem .7rem;font-family:var(--font-sans);font-size:16px;color:var(--charcoal);background:var(--white);width:100%;min-width:0}',
      '.os-input:focus{border-color:var(--accent);outline:none}',
      '.os-btn{border:0;border-radius:var(--radius-sm);padding:.65rem 1.1rem;font-family:var(--font-sans);font-size:.85rem;font-weight:500;cursor:pointer;background:var(--charcoal);color:#fff}',
      '.os-btn.ghost{background:rgba(107,100,96,.1);color:var(--charcoal);border:1px solid rgba(107,100,96,.25)}',
      '.os-btn.danger{background:rgba(220,53,69,.08);color:#b91c1c;border:1px solid rgba(220,53,69,.25);padding:.4rem .75rem;font-size:.78rem}',
      '.os-btn:disabled{opacity:.5;cursor:not-allowed}',
      '.os-actions{display:flex;gap:.5rem;flex-wrap:wrap;margin-top:.9rem;align-items:center}',
      '.os-summary{font-size:.9rem;line-height:1.5;margin-bottom:.6rem}',
      '.os-plan{list-style:none;display:flex;flex-direction:column;gap:.35rem}',
      '.os-plan li{font-size:.85rem;padding:.5rem .7rem;background:var(--blush);border-radius:var(--radius-sm);line-height:1.4}',
      '.os-plan li.end{background:#f3f0ed;color:var(--charcoal-light)}',
      '.os-warn{background:#fdecec;color:#991b1b;border:1px solid #f5c2c2;border-radius:var(--radius-sm);padding:.6rem .75rem;font-size:.82rem;margin-bottom:.7rem}',
      '.os-stays{display:flex;flex-direction:column;gap:.6rem}',
      '.os-stay{border:1px solid var(--sand);border-radius:var(--radius-sm);padding:.75rem .8rem;display:flex;justify-content:space-between;align-items:center;gap:.75rem}',
      '.os-stay.now{border-color:var(--accent);background:#fdf8f6}',
      '.os-stay.cancelled .os-stay-dates,.os-stay.cancelled .os-stay-label{text-decoration:line-through;opacity:.55}',
      '.os-stay-main{min-width:0;flex:1}',
      '.os-stay-dates{font-weight:600;font-size:.92rem}',
      '.os-stay-meta{display:flex;gap:.35rem;flex-wrap:wrap;align-items:center;margin-top:.3rem;font-size:.78rem;color:var(--charcoal-light)}',
      '.os-stay-label{font-size:.82rem;color:var(--charcoal);word-break:break-word}',
      '.os-stay-side{display:flex;flex-direction:column;align-items:flex-end;gap:.35rem;flex-shrink:0}',
      '.os-heat-lbl{font-size:.68rem;text-transform:uppercase;letter-spacing:.06em;color:var(--charcoal-light)}',
      '.os-badge{display:inline-block;font-size:.66rem;font-weight:600;text-transform:uppercase;letter-spacing:.06em;padding:.15rem .45rem;border-radius:20px}',
      '.os-badge.airbnb{background:#ffe4e6;color:#be123c}',
      '.os-badge.vrbo{background:#dbeafe;color:#1d4ed8}',
      '.os-badge.manual{background:#ede9e4;color:#57534e}',
      '.os-badge.now{background:var(--accent);color:#fff}',
      '.os-badge.cx{background:#fdecec;color:#b91c1c}',
      '.os-badge.heat{background:#ffedd5;color:#c2410c}',
      '.os-badge.dry{background:#fff5db;color:#7a5600}',
      '.os-badge.fail{background:#fdecec;color:#b91c1c}',
      '.os-badge.ok{background:#e5f6ea;color:#166534}',
      '.os-log{list-style:none;display:flex;flex-direction:column}',
      '.os-log li{padding:.55rem 0;border-bottom:1px solid var(--sand);font-size:.8rem;line-height:1.4}',
      '.os-log li:last-child{border-bottom:0}',
      '.os-log-top{display:flex;gap:.4rem;align-items:center;flex-wrap:wrap}',
      '.os-log-act{font-weight:600}',
      '.os-log-time{color:var(--charcoal-light);margin-left:auto;font-size:.74rem;white-space:nowrap}',
      '.os-log-detail{color:var(--charcoal-light);word-break:break-word;margin-top:.15rem}',
      '.os-empty{font-size:.85rem;color:var(--charcoal-light);padding:.4rem 0}',
      '.os-flash{position:fixed;left:50%;bottom:1.25rem;transform:translateX(-50%) translateY(150%);background:var(--charcoal);color:#fff;padding:.6rem 1rem;border-radius:20px;font-size:.85rem;transition:transform .2s;z-index:300;max-width:90vw}',
      '.os-flash.show{transform:translateX(-50%) translateY(0)}',
      '.os-flash.err{background:#b91c1c}',
      '.os-check{display:flex;align-items:center;gap:.5rem;font-size:.88rem;margin-top:.75rem}',
      '.os-check input{width:20px;height:20px}'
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

  // ── Render ─────────────────────────────────────────────────────────────────
  function modeBanner(s) {
    if (!s.automation_enabled) {
      return '<div class="os-banner off"><strong>Automation is OFF</strong>Nothing is sent to the pool. The plan below is a preview only.</div>';
    }
    if (s.dry_run !== false) {
      return '<div class="os-banner dry"><strong>DRY RUN</strong>Commands the automation would send are written to the log below. Nothing is sent to the pool.</div>';
    }
    return '<div class="os-banner live"><strong>LIVE</strong>The automation switches the pool heater, pump and set point for stays marked “Pool heat”.</div>';
  }

  function toggle(id, checked, extraClass, disabled) {
    return '<label class="os-tg' + (extraClass ? ' ' + extraClass : '') + '"><input type="checkbox" id="' + id + '"' +
      (checked ? ' checked' : '') + (disabled ? ' disabled' : '') + '><span></span></label>';
  }

  function field(id, label, type, value, attrs) {
    return '<div class="os-field"><label for="' + id + '">' + esc(label) + '</label>' +
      '<input class="os-input" id="' + id + '" type="' + type + '" value="' + esc(value) + '"' + (attrs || '') + '></div>';
  }

  function renderSettings(s) {
    return '<div class="os-card">' +
      '<h3>Pool-heat automation</h3>' +
      modeBanner(s) +
      '<div class="os-switch-row"><div class="os-switch-label">Automation<small>Master switch. Off = preview only; equipment is left as it is.</small></div>' +
        toggle('os-enabled', !!s.automation_enabled) + '</div>' +
      '<div class="os-switch-row"><div class="os-switch-label">Dry run<small>Log intended commands, send nothing. Turn off to go live.</small></div>' +
        toggle('os-dry', s.dry_run !== false, 'dry') + '</div>' +
      '<div class="os-grid">' +
        field('os-target', 'Target °F', 'number', s.pool_target_temp, ' min="60" max="95" step="1" inputmode="numeric"') +
        field('os-arrive', 'Ready on arrival', 'time', hhmm(s.checkin_ready_time, '16:00')) +
        field('os-morning', 'Ready each morning', 'time', hhmm(s.morning_ready_time, '08:00')) +
        field('os-checkout', 'Heating ends (checkout)', 'time', hhmm(s.checkout_time, '10:00')) +
        field('os-heat', 'Heat-up °F / hr', 'number', s.heat_rate_f_per_hr, ' min="0.2" max="10" step="0.1" inputmode="decimal"') +
        field('os-cool', 'Cool-down °F / hr', 'number', s.cool_rate_f_per_hr, ' min="0" max="5" step="0.1" inputmode="decimal"') +
        field('os-buffer', 'Safety buffer (min)', 'number', s.preheat_buffer_minutes, ' min="0" max="600" step="5" inputmode="numeric"') +
      '</div>' +
      '<div class="os-actions"><button class="os-btn" id="os-save">Save settings</button>' +
        '<span class="os-sub">Calendar sync: ' + esc(fmtStamp(s.last_ical_sync_at)) + '</span></div>' +
    '</div>';
  }

  function renderPlan(s) {
    var st = s.automation_state || {};
    var pv = st.preview;
    var warn = '';
    var exec = st.exec || {};
    var names = { pool_heater: 'pool heater', pool_pump: 'pool pump', pool_set_point: 'pool set point' };
    Object.keys(exec).forEach(function (k) {
      if (exec[k] && exec[k].gaveUp) warn += '<div class="os-warn">The ' + esc(names[k] || k) + ' did not respond after 3 tries. The automation stopped retrying; check the iAqualink app.</div>';
    });
    if (st.setTempsBlocked) warn += '<div class="os-warn">Set-point changes are paused: a set point command changed the spa instead of the pool. Check both set points, then switch automation off and on to re-enable.</div>';
    if (st.spaPaused) warn += '<div class="os-warn" style="background:#fff5db;color:#7a5600;border-color:#f0d58a">Spa in use — the automation is waiting until the spa session ends.</div>';

    var body;
    if (!pv) {
      body = '<p class="os-empty">No plan yet — it appears after the next automation run (every minute).</p>';
    } else {
      var items = (pv.items || []).map(function (it) {
        return '<li class="' + (it.kind === 'end' ? 'end' : '') + '">' + esc(it.text) + '</li>';
      }).join('');
      body = '<p class="os-summary">' + esc(pv.summary) + '</p>' +
        (items ? '<ul class="os-plan">' + items + '</ul>' : '') +
        '<p class="os-sub" style="margin-top:.6rem">Updated ' + esc(fmtStamp(pv.generated_at)) +
        ' · estimated pool ' + (pv.est_temp === null || pv.est_temp === undefined ? 'unknown (assumes the longest pre-heat)' : esc(pv.est_temp) + '°F') +
        ' · times are estimates and are re-calculated every minute.</p>';
    }
    return '<div class="os-card"><h3>Plan</h3>' + warn + body + '</div>';
  }

  function renderStays() {
    var today = todayLocal();
    var list = data.stays.map(function (x) {
      var n = nights(x.check_in, x.check_out);
      var isNow = !x.cancelled && x.check_in <= today && x.check_out >= today;
      var srcLabel = x.source === 'airbnb' ? 'Airbnb' : x.source === 'vrbo' ? 'VRBO' : 'Direct';
      var srcCls = x.source === 'airbnb' || x.source === 'vrbo' ? x.source : 'manual';
      return '<div class="os-stay' + (x.cancelled ? ' cancelled' : '') + (isNow ? ' now' : '') + '">' +
        '<div class="os-stay-main">' +
          '<div class="os-stay-dates">' + esc(fmtDate(x.check_in)) + ' → ' + esc(fmtDate(x.check_out)) + '</div>' +
          '<div class="os-stay-meta"><span class="os-badge ' + srcCls + '">' + srcLabel + '</span>' +
            (isNow ? '<span class="os-badge now">Now</span>' : '') +
            (x.cancelled ? '<span class="os-badge cx">Cancelled</span>' : '') +
            '<span>' + n + ' night' + (n === 1 ? '' : 's') + '</span></div>' +
          (x.label ? '<div class="os-stay-label">' + esc(x.label) + '</div>' : '') +
          (x.notes ? '<div class="os-sub">' + esc(x.notes) + '</div>' : '') +
        '</div>' +
        '<div class="os-stay-side"><span class="os-heat-lbl">Pool heat</span>' +
          toggle('os-heat-' + x.id, !!x.pool_heat, '', !!x.cancelled).replace('<input ', '<input data-heat="' + x.id + '" ') +
          (x.source === 'manual' ? '<button class="os-btn danger" data-del="' + x.id + '">Delete</button>' : '') +
        '</div>' +
      '</div>';
    }).join('');

    var form = showAddForm
      ? '<div class="os-card" style="box-shadow:none;border:1px solid var(--sand);margin-top:.8rem;padding:.9rem">' +
          '<div class="os-grid" style="margin-top:0">' +
            field('os-add-in', 'Check-in', 'date', '') +
            field('os-add-out', 'Check-out', 'date', '') +
          '</div>' +
          '<div class="os-grid" style="grid-template-columns:1fr">' +
            field('os-add-label', 'Label (e.g. direct booking name)', 'text', '', ' maxlength="60"') +
            field('os-add-notes', 'Notes', 'text', '', ' maxlength="200"') +
          '</div>' +
          '<label class="os-check"><input type="checkbox" id="os-add-heat"> Pool heat paid</label>' +
          '<div class="os-actions"><button class="os-btn" id="os-add-save">Add stay</button>' +
          '<button class="os-btn ghost" id="os-add-cancel">Cancel</button></div>' +
        '</div>'
      : '';

    return '<div class="os-card"><h3>Stays</h3>' +
      '<p class="os-sub" style="margin-bottom:.7rem">Current and next 120 days. Airbnb/VRBO stays sync from the calendars every 30 min. Turn on “Pool heat” for guests who paid for it.</p>' +
      (list ? '<div class="os-stays">' + list + '</div>' : '<p class="os-empty">No stays in this window.</p>') +
      (showAddForm ? form : '<div class="os-actions"><button class="os-btn ghost" id="os-add-open">+ Add direct booking</button></div>') +
    '</div>';
  }

  function renderLog() {
    var rows = data.log.map(function (l) {
      return '<li><div class="os-log-top"><span class="os-log-act">' + esc(l.action) + '</span>' +
        (l.dry_run ? '<span class="os-badge dry">Dry run</span>' : '') +
        (l.success ? '' : '<span class="os-badge fail">Failed</span>') +
        (l.stay_id ? '<span class="os-sub">stay #' + esc(l.stay_id) + '</span>' : '') +
        '<span class="os-log-time">' + esc(fmtStamp(l.created_at)) + '</span></div>' +
        (l.detail ? '<div class="os-log-detail">' + esc(l.detail) + '</div>' : '') + '</li>';
    }).join('');
    return '<div class="os-card"><h3>Automation log</h3>' +
      (rows ? '<ul class="os-log">' + rows + '</ul>' : '<p class="os-empty">Nothing logged yet.</p>') +
      '<div class="os-actions"><button class="os-btn ghost" id="os-refresh">Refresh</button></div></div>';
  }

  function render() {
    if (!root) return;
    var s = data.settings;
    if (!s) {
      root.innerHTML = '<div class="os-card"><p class="os-empty">Owner settings not found. Has the owner-app migration been applied?</p></div>';
      return;
    }
    root.innerHTML = '<div class="os-wrap">' + renderSettings(s) + renderPlan(s) + renderStays() + renderLog() + '</div>' +
      '<div class="os-flash" id="os-flash"></div>';
    bind();
  }

  // ── Actions ────────────────────────────────────────────────────────────────
  function saveSettings(patch, okMsg) {
    patch.updated_at = new Date().toISOString();
    return sb.from('owner_settings').update(patch).eq('id', 1).then(function (r) {
      if (r.error) throw r.error;
      for (var k in patch) data.settings[k] = patch[k];
      render();
      flash(okMsg || 'Saved');
    }).catch(function (e) { render(); flash('Save failed: ' + (e.message || e), true); });
  }

  function onEnabled(e) {
    var on = e.target.checked;
    var s = data.settings;
    if (on && s.dry_run === false &&
        !confirm('Turn automation ON in LIVE mode?\n\nIt will switch the real pool heater, pump and set point for stays marked “Pool heat”.')) {
      e.target.checked = false; return;
    }
    saveSettings({ automation_enabled: on }, on ? 'Automation on' : 'Automation off — equipment left as it is');
  }

  function onDry(e) {
    var dry = e.target.checked;
    if (!dry && data.settings.automation_enabled &&
        !confirm('Go LIVE?\n\nThe automation will send real commands to the pool heater, pump and set point.')) {
      e.target.checked = true; return;
    }
    saveSettings({ dry_run: dry }, dry ? 'Dry run on — nothing will be sent' : 'LIVE — commands will be sent');
  }

  function num(id) { var v = parseFloat(document.getElementById(id).value); return isFinite(v) ? v : NaN; }
  function val(id) { return (document.getElementById(id).value || '').trim(); }

  function onSave() {
    var target = num('os-target'), heat = num('os-heat'), cool = num('os-cool'), buf = num('os-buffer');
    var arrive = val('os-arrive'), morning = val('os-morning'), checkout = val('os-checkout');
    var errs = [];
    if (!(target >= 60 && target <= 95) || Math.round(target) !== target) errs.push('Target must be a whole number 60–95 °F');
    if (!(heat >= 0.2 && heat <= 10)) errs.push('Heat-up rate must be 0.2–10 °F/hr');
    if (!(cool >= 0 && cool <= 5)) errs.push('Cool-down rate must be 0–5 °F/hr');
    if (!(buf >= 0 && buf <= 600)) errs.push('Buffer must be 0–600 min');
    if (!/^\d{2}:\d{2}$/.test(arrive) || !/^\d{2}:\d{2}$/.test(morning) || !/^\d{2}:\d{2}$/.test(checkout)) errs.push('All three times are required');
    else if (morning >= checkout) errs.push('Morning-ready time must be before checkout time');
    if (errs.length) { flash(errs[0], true); return; }
    saveSettings({
      pool_target_temp: target, heat_rate_f_per_hr: heat, cool_rate_f_per_hr: cool,
      preheat_buffer_minutes: Math.round(buf),
      checkin_ready_time: arrive, morning_ready_time: morning, checkout_time: checkout
    }, 'Settings saved — the plan updates within a minute');
  }

  function onHeat(e) {
    var id = Number(e.target.getAttribute('data-heat'));
    var on = e.target.checked;
    e.target.disabled = true;
    sb.from('stays').update({ pool_heat: on, updated_at: new Date().toISOString() }).eq('id', id).then(function (r) {
      if (r.error) throw r.error;
      data.stays.forEach(function (x) { if (x.id === id) x.pool_heat = on; });
      render();
      flash(on ? 'Pool heat on for this stay' : 'Pool heat off for this stay');
    }).catch(function (err) { render(); flash('Save failed: ' + (err.message || err), true); });
  }

  function onDelete(e) {
    var id = Number(e.target.getAttribute('data-del'));
    var stay = data.stays.filter(function (x) { return x.id === id; })[0];
    if (!stay || stay.source !== 'manual') return; // only direct bookings can be deleted
    if (!confirm('Delete this direct booking (' + fmtDate(stay.check_in) + ' → ' + fmtDate(stay.check_out) + ')?')) return;
    sb.from('stays').delete().eq('id', id).eq('source', 'manual').then(function (r) {
      if (r.error) throw r.error;
      data.stays = data.stays.filter(function (x) { return x.id !== id; });
      render();
      flash('Stay deleted');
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
      showAddForm = false;
      return refresh().then(function () { flash('Stay added'); });
    }).catch(function (err) { btn.disabled = false; flash('Add failed: ' + (err.message || err), true); });
  }

  function bind() {
    var on = function (id, ev, fn) { var el = document.getElementById(id); if (el) el.addEventListener(ev, fn); };
    on('os-enabled', 'change', onEnabled);
    on('os-dry', 'change', onDry);
    on('os-save', 'click', onSave);
    on('os-refresh', 'click', function () { refresh(); });
    on('os-add-open', 'click', function () { showAddForm = true; render(); });
    on('os-add-cancel', 'click', function () { showAddForm = false; render(); });
    on('os-add-save', 'click', onAdd);
    root.querySelectorAll('input[data-heat]').forEach(function (el) { el.addEventListener('change', onHeat); });
    root.querySelectorAll('button[data-del]').forEach(function (el) { el.addEventListener('click', onDelete); });
  }

  function refresh() {
    return fetchAll().then(render).catch(function (e) {
      if (root) root.innerHTML = '<div class="os-card"><p class="os-empty">Could not load stays: ' + esc(e.message || e) + '</p></div>';
    });
  }

  window.ownerStays = {
    load: function () {
      root = document.getElementById('owner-stays');
      if (!root || typeof sb === 'undefined') return Promise.resolve();
      injectStyles();
      return refresh();
    }
  };
})();
