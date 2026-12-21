// api/_notify.js — owner notifications: web push to every installed device, plus email.
// CONTRACT (used by pool-health, _alerts, _automation):
//   const notifier = makeNotifier({ sb, mailer });          // push defaults to sendPush
//   await notifier.alert({ title, body, url = '/admin', tag, email = false, emailTo });
//     → { pushed: boolean, emailed: boolean, push: sendPush result | null }
// Always pushes; emails only when `email` is true. Never throws: a failed channel is
// logged and the other still goes out. Both channels run in parallel so a slow push
// service can never delay a safety email.
import { sendPush } from './_push.js';

export function makeNotifier({ sb, mailer, push = sendPush } = {}) {
  return {
    async alert({ title, body = '', url = '/admin', tag, email = false, emailTo } = {}) {
      const out = { pushed: false, emailed: false, push: null };
      const tasks = [];
      if (push && sb) {
        tasks.push((async () => {
          try {
            out.push = await push(sb, { title, body, url, tag });
            out.pushed = !!(out.push && out.push.sent > 0);
          } catch (e) {
            console.error('[notify] push', e && e.message);
          }
        })());
      }
      if (email && mailer) {
        tasks.push((async () => {
          try {
            await mailer.sendAlert(title, body, emailTo);
            out.emailed = true;
          } catch (e) {
            console.error('[notify] email', e && e.message);
          }
        })());
      }
      await Promise.all(tasks);
      return out;
    },
  };
}
