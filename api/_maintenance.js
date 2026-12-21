// api/_maintenance.js — daily housekeeping (pool_readings rollup/retention).
// CONTRACT (called once per minute from pool-health; does its own once-a-day gating):
//   await runMaintenance({ sb, now });
// STUB — implemented by the alerts work.
export async function runMaintenance() {
  return { ran: false };
}
