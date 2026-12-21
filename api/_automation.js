// api/_automation.js — pool-heat automation for paid stays + iCal stay sync.
// CONTRACT (called once per minute from pool-health, after reconcile):
//   await runAutomation({ sb, iaqua, status, now, notifier });
// STUB — implemented by the automation work.
export async function runAutomation() {
  return { action: 'none' };
}
