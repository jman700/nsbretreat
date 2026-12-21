// pad-shell.js — one-section-per-screen routing, the hamburger bottom sheet,
// and prev/next buttons for the /pad house guide. The live pool controls,
// accordions, filters and WiFi copy stay in pad.js.

(function initPadShell() {
  var main     = document.getElementById('pad-main');
  var menu     = document.getElementById('pad-menu');
  var menuBtn  = document.getElementById('pad-menu-btn');
  var closeBtn = document.getElementById('pad-menu-close');
  var backdrop = document.getElementById('pad-menu-backdrop');
  var topbar   = document.getElementById('pad-topbar');
  if (!main || !menu) return;

  var sections = Array.prototype.slice.call(main.querySelectorAll('.pad-section[id]'));
  var ids      = sections.map(function(s) { return s.id; });
  var items    = Array.prototype.slice.call(menu.querySelectorAll('.menu-item[data-section]'));
  var baseTitle = document.title;
  var wide     = window.matchMedia('(min-width: 900px)');
  var reduce   = window.matchMedia('(prefers-reduced-motion: reduce)');

  // Old or friendly anchors that should land on a section.
  var ALIASES = {
    guide: 'local', 'local-guide': 'local', spa: 'pool', controls: 'pool',
    conditions: 'beach', weather: 'beach', tech: 'wifi', tv: 'wifi',
    checkout: 'checkin', 'check-in': 'checkin', safety: 'emergency', house: 'rules'
  };

  function resolve(hash) {
    var id = (hash || '').replace(/^#/, '');
    try { id = decodeURIComponent(id); } catch (e) {}
    if (ids.indexOf(id) !== -1) return id;
    if (ALIASES[id]) return ALIASES[id];
    // An anchor inside a section (e.g. #acc-checkout) opens that section.
    var el = id && document.getElementById(id);
    var sec = el && el.closest && el.closest('.pad-section[id]');
    if (sec) return sec.id;
    return ids[0];
  }

  // ── Prev / next buttons ──
  var CHEV_L = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>';
  var CHEV_R = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 18l6-6-6-6"/></svg>';

  function esc(t) {
    var d = document.createElement('div');
    d.textContent = t;
    return d.innerHTML;
  }

  sections.forEach(function(sec, i) {
    var prev = sections[i - 1], next = sections[i + 1];
    var nav = document.createElement('nav');
    nav.className = 'pager';
    nav.setAttribute('aria-label', 'More sections');
    var html = '';
    if (prev) {
      html += '<a class="pager-btn pager-prev" href="#' + prev.id + '" aria-label="Previous: ' + esc(prev.dataset.label) + '">' +
        CHEV_L + '<span>' + esc(prev.dataset.label) + '</span></a>';
    }
    if (next) {
      html += '<a class="pager-btn pager-next" href="#' + next.id + '" aria-label="Next: ' + esc(next.dataset.label) + '">' +
        '<span>' + esc(next.dataset.label) + '</span>' + CHEV_R + '</a>';
    }
    nav.innerHTML = html;
    sec.appendChild(nav);
  });

  // ── Routing ──
  var current = null;

  function show(id, opts) {
    opts = opts || {};
    var changed = id !== current;
    current = id;
    sections.forEach(function(sec) {
      var on = sec.id === id;
      sec.classList.toggle('is-active', on);
      sec.hidden = !on;
    });
    items.forEach(function(a) {
      if (a.dataset.section === id) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    });
    var sec = document.getElementById(id);
    var heading = sec && sec.querySelector('.large-title');
    if (heading) document.title = heading.textContent + ' — ' + baseTitle;
    if (changed || opts.forceTop) window.scrollTo(0, 0);
    if (opts.focus && heading) {
      try { heading.focus({ preventScroll: true }); } catch (e) { heading.focus(); }
    }
  }

  function route(opts) { show(resolve(location.hash), opts); }

  if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
  window.addEventListener('hashchange', function() { route({ focus: true, forceTop: true }); });
  route({ focus: false, forceTop: true });
  // The browser's own jump to the #hash target happens after this script runs.
  window.addEventListener('load', function() { if (location.hash) window.scrollTo(0, 0); });

  // Links to the current section (e.g. tapping "Pool & Spa" while on it) don't
  // fire hashchange — still close the sheet and go back to the top.
  document.addEventListener('click', function(e) {
    var a = e.target.closest && e.target.closest('a[href^="#"]');
    if (!a) return;
    if (a.classList.contains('skip-link')) {
      // Skip to the current section's title without touching the hash.
      e.preventDefault();
      var h = document.querySelector('.pad-section.is-active .large-title');
      if (h) h.focus();
      return;
    }
    var target = resolve(a.getAttribute('href'));
    var isSectionLink = ids.indexOf(target) !== -1 && a.getAttribute('href') !== '#';
    if (!isSectionLink) return;
    if (isOpen()) close(false);
    if ('#' + target === location.hash || (!location.hash && target === ids[0])) {
      e.preventDefault();
      show(target, { focus: true, forceTop: true });
    }
  });

  // "Checkout steps" tile link — open that accordion and bring it into view.
  document.querySelectorAll('[data-open-acc]').forEach(function(btn) {
    btn.addEventListener('click', function() {
      var item = document.getElementById(btn.getAttribute('data-open-acc'));
      var trig = item && item.querySelector('.acc-trigger');
      if (!trig) return;
      if (trig.getAttribute('aria-expanded') !== 'true') trig.click();
      item.scrollIntoView({ behavior: reduce.matches ? 'auto' : 'smooth', block: 'center' });
      trig.focus({ preventScroll: true });
    });
  });

  // ── Top bar: hairline once content scrolls under it ──
  if (topbar) {
    var onScroll = function() { topbar.classList.toggle('is-scrolled', window.scrollY > 4); };
    window.addEventListener('scroll', onScroll, { passive: true });
    onScroll();
  }

  // ── Bottom sheet ──
  var lastFocus = null;
  var lockedY = 0;
  var inertEls = [main, topbar].filter(Boolean);

  function isOpen() { return menu.classList.contains('is-open'); }

  function lockScroll() {
    lockedY = window.scrollY;
    document.body.style.position = 'fixed';
    document.body.style.top = (-lockedY) + 'px';
    document.body.style.left = '0';
    document.body.style.right = '0';
  }
  function unlockScroll(restore) {
    document.body.style.position = '';
    document.body.style.top = '';
    document.body.style.left = '';
    document.body.style.right = '';
    if (restore) window.scrollTo(0, lockedY);
  }

  function focusables() {
    return Array.prototype.slice.call(menu.querySelectorAll('a[href], button:not([disabled])'))
      .filter(function(el) { return el.offsetParent !== null; });
  }

  function open() {
    if (wide.matches || isOpen()) return;
    lastFocus = document.activeElement;
    menu.setAttribute('role', 'dialog');
    menu.setAttribute('aria-modal', 'true');
    menu.classList.add('is-open');
    if (backdrop) backdrop.classList.add('is-open');
    document.body.classList.add('sheet-open');
    if (menuBtn) menuBtn.setAttribute('aria-expanded', 'true');
    inertEls.forEach(function(el) { el.inert = true; el.setAttribute('aria-hidden', 'true'); });
    lockScroll();
    var cur = menu.querySelector('.menu-item[aria-current="page"]');
    (cur || closeBtn || menu).focus({ preventScroll: true });
  }

  // returnFocus: true for ×, Esc and the backdrop; false when a section was picked
  // (focus then moves to the new section's title instead).
  function close(returnFocus) {
    if (!isOpen()) return;
    menu.classList.remove('is-open');
    if (backdrop) backdrop.classList.remove('is-open');
    document.body.classList.remove('sheet-open');
    menu.removeAttribute('role');
    menu.removeAttribute('aria-modal');
    if (menuBtn) menuBtn.setAttribute('aria-expanded', 'false');
    inertEls.forEach(function(el) { el.inert = false; el.removeAttribute('aria-hidden'); });
    unlockScroll(returnFocus !== false);
    if (returnFocus !== false && menuBtn) menuBtn.focus({ preventScroll: true });
  }

  if (menuBtn) menuBtn.addEventListener('click', open);
  if (closeBtn) closeBtn.addEventListener('click', function() { close(true); });
  if (backdrop) backdrop.addEventListener('click', function() { close(true); });

  document.addEventListener('keydown', function(e) {
    if (!isOpen()) return;
    if (e.key === 'Escape') { e.preventDefault(); close(true); return; }
    if (e.key !== 'Tab') return;
    var f = focusables();
    if (!f.length) return;
    var first = f[0], last = f[f.length - 1];
    if (e.shiftKey && (document.activeElement === first || !menu.contains(document.activeElement))) {
      e.preventDefault(); last.focus();
    } else if (!e.shiftKey && (document.activeElement === last || !menu.contains(document.activeElement))) {
      e.preventDefault(); first.focus();
    }
  });

  // "Message your host" leaves the page — close the sheet behind it.
  var hostBtn = menu.querySelector('.menu-host');
  if (hostBtn) hostBtn.addEventListener('click', function() { close(false); });

  // Rotating a tablet into the sidebar layout while the sheet is open.
  var onWide = function() { if (wide.matches) close(false); };
  if (wide.addEventListener) wide.addEventListener('change', onWide);
  else if (wide.addListener) wide.addListener(onWide);
})();
