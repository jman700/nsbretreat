// api/_test_fake_sb.js — TEST-ONLY in-memory stand-in for the supabase-js v2 query
// builder (the subset the automation uses). Not imported by any route.
//
//   const sb = makeFakeSb({ stays: [...], owner_settings: [{ id: 1, ... }] });
//   sb.tables.stays            // live rows
//   sb.calls                   // [{ table, op, ... }] for assertions
//   sb.failOn['stays.select'] = 'boom'   // make an operation return { error }

export function makeFakeSb(initial = {}) {
  const tables = {};
  const nextId = {};
  for (const [name, rows] of Object.entries(initial)) {
    tables[name] = rows.map((r) => ({ ...r }));
    nextId[name] = Math.max(0, ...tables[name].map((r) => Number(r.id) || 0)) + 1;
  }
  const calls = [];
  const failOn = {};

  function from(table) {
    if (!tables[table]) { tables[table] = []; nextId[table] = 1; }
    const q = { op: 'select', filters: [], order: null, limit: null, single: null, payload: null };

    const match = (row) => q.filters.every((f) => f(row));
    const run = () => {
      const key = `${table}.${q.op}`;
      calls.push({ table, op: q.op, payload: q.payload, filters: q.filterDesc });
      if (failOn[key]) return { data: null, error: { message: failOn[key] } };
      const rows = tables[table];
      if (q.op === 'insert') {
        const list = Array.isArray(q.payload) ? q.payload : [q.payload];
        for (const r of list) {
          if (table === 'stays' && r.ical_uid && rows.some((x) => x.ical_uid === r.ical_uid)) {
            return { data: null, error: { message: 'duplicate key value violates unique constraint "stays_ical_uid_key"' } };
          }
        }
        const inserted = list.map((r) => {
          const row = { pool_heat: table === 'stays' ? false : undefined, cancelled: table === 'stays' ? false : undefined, notes: null, ...r, id: nextId[table]++ };
          for (const k of Object.keys(row)) if (row[k] === undefined) delete row[k];
          rows.push(row);
          return { ...row };
        });
        return { data: inserted, error: null };
      }
      if (q.op === 'update') {
        const hit = rows.filter(match);
        for (const r of hit) Object.assign(r, JSON.parse(JSON.stringify(q.payload)));
        return { data: hit.map((r) => ({ ...r })), error: null };
      }
      if (q.op === 'delete') {
        const keep = rows.filter((r) => !match(r));
        const n = rows.length - keep.length;
        tables[table] = keep;
        return { data: null, error: null, count: n };
      }
      let out = rows.filter(match).map((r) => JSON.parse(JSON.stringify(r)));
      if (q.order) {
        const { col, asc } = q.order;
        out.sort((a, b) => (a[col] < b[col] ? -1 : a[col] > b[col] ? 1 : 0) * (asc ? 1 : -1));
      }
      if (q.limit !== null) out = out.slice(0, q.limit);
      if (q.single) return { data: out[0] || null, error: null };
      return { data: out, error: null };
    };

    q.filterDesc = [];
    const b = {
      select() { return b; },
      insert(p) { q.op = 'insert'; q.payload = p; return b; },
      update(p) { q.op = 'update'; q.payload = p; return b; },
      delete() { q.op = 'delete'; return b; },
      eq(c, v) { q.filterDesc.push(`${c}=${v}`); q.filters.push((r) => r[c] === v); return b; },
      neq(c, v) { q.filters.push((r) => r[c] !== v); return b; },
      gte(c, v) { q.filterDesc.push(`${c}>=${v}`); q.filters.push((r) => r[c] >= v); return b; },
      lte(c, v) { q.filters.push((r) => r[c] <= v); return b; },
      in(c, vs) { q.filterDesc.push(`${c} in ${vs}`); q.filters.push((r) => vs.includes(r[c])); return b; },
      not(c, op, v) {
        if (op === 'is' && v === null) q.filters.push((r) => r[c] !== null && r[c] !== undefined);
        else q.filters.push((r) => r[c] !== v);
        return b;
      },
      order(col, { ascending = true } = {}) { q.order = { col, asc: ascending }; return b; },
      limit(n) { q.limit = n; return b; },
      maybeSingle() { q.single = true; return b; },
      single() { q.single = true; return b; },
      then(res, rej) { try { return Promise.resolve(run()).then(res, rej); } catch (e) { return Promise.reject(e).then(res, rej); } },
    };
    return b;
  }

  return { from, tables, calls, failOn };
}
