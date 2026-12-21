// admin-sw.js — service worker for the NSB Retreat owner app (registered by js/admin-push.js).
// Push notifications only. Deliberately NO fetch handler: its scope is "/", so it must
// never intercept or cache requests of the public site.
'use strict';

self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (event) { event.waitUntil(self.clients.claim()); });

self.addEventListener('push', function (event) {
  var data = {};
  try { data = event.data ? event.data.json() : {}; } catch (e) {
    data = { body: event.data ? event.data.text() : '' };
  }
  var title = data.title || 'NSB Retreat';
  var options = {
    body: data.body || '',
    icon: '/assets/icons/owner-192.png',
    badge: '/assets/icons/owner-192.png',
    data: { url: data.url || '/admin' }
  };
  if (data.tag) { options.tag = data.tag; options.renotify = true; }
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', function (event) {
  event.notification.close();
  var target = new URL((event.notification.data && event.notification.data.url) || '/admin', self.location.origin).href;
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
    for (var i = 0; i < list.length; i++) {
      var c = list[i];
      if (new URL(c.url).origin === self.location.origin && 'focus' in c) {
        if (c.url !== target && 'navigate' in c) {
          return c.navigate(target).then(function (nc) { return (nc || c).focus(); }).catch(function () { return c.focus(); });
        }
        return c.focus();
      }
    }
    if (self.clients.openWindow) return self.clients.openWindow(target);
  }));
});
