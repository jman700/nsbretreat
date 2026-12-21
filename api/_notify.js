// api/_notify.js — owner notifications: email (Resend) + web push.
// CONTRACT (used by pool-health, _alerts, _automation):
//   const notifier = makeNotifier({ sb, mailer });
//   await notifier.alert({ title, body, url = '/admin', tag, email = false, emailTo });
// Never throws: a failed channel is logged and the others still go out.
// STUB — push is added by the push/PWA work; today it only emails.
export function makeNotifier({ sb, mailer }) {
  return {
    async alert({ title, body = '', url = '/admin', tag, email = false, emailTo } = {}) {
      if (email && mailer) {
        try { await mailer.sendAlert(title, body, emailTo); } catch (e) { console.error('[notify] email', e.message); }
      }
    },
  };
}
