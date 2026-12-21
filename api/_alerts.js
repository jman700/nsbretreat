// api/_alerts.js — owner alert rules (pool not ready, offline, freeze, heater not heating…).
// CONTRACT (called once per minute from pool-health, after the reading is logged):
//   await runAlerts({ sb, status, reading, now, notifier });
// STUB — implemented by the alerts work.
export async function runAlerts() {
  return { raised: [], resolved: [] };
}
