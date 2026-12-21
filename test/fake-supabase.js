// test/fake-supabase.js — tiny in-memory stand-in for the supabase-js v2 query builder.
// Supports only what the owner-app server modules use: select / insert / upsert
// (onConflict + ignoreDuplicates) / update / delete({ count }), filters eq, is, not(…,'is',null),
// lt, lte, gte, or('a.is.null,b.gte.X'), order, limit, maybeSingle, and rpc().
// Test helper, not a test file.

function cmp(a, b) {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  const da = Date.parse(a);
  const db = Date.parse(b);
  if (Number.isFinite(da) && Number.isFinite(db)) return da - db;
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
}

function parseOrCond(cond) {
  const [col, op, ...rest] = cond.split('.');
  const val = rest.join('.');
  if (op === 'is' && val === 'null') return (r) => r[col] === null || r[col] === undefined;
  if (op === 'gte') return (r) => r[col] != null && cmp(r[col], val) >= 0;
  if (op === 'lt') return (r) => r[col] != null && cmp(r[col], val) < 0;
  if (op === 'eq') return (r) => String(r[col]) === val;
  throw new Error('fake or(): unsupported ' + cond);
}

export function makeFakeSupabase(tables = {}, { rpc = {}, fail = {}, clock = () => Date.now() } = {}) {
  const db = {};
  const nextId = {};
  for (const [name, rows] of Object.entries(tables)) {
    db[name] = rows.map((r) => ({ ...r }));
    nextId[name] = rows.reduce((m, r) => Math.max(m, r.id || 0), 0) + 1;
  }
  const calls = [];

  function builder(table) {
    const st = { op: 'select', filters: [], order: null, limit: null, single: false, returning: false, payload: null, opts: {} };
    const rows = () => (db[table] ||= []);
    const b = {
      select(cols) { if (st.op === 'select') st.cols = cols; else st.returning = true; return b; },
      insert(p) { st.op = 'insert'; st.payload = p; return b; },
      upsert(p, opts = {}) { st.op = 'upsert'; st.payload = p; st.opts = opts; return b; },
      update(p) { st.op = 'update'; st.payload = p; return b; },
      delete(opts = {}) { st.op = 'delete'; st.opts = opts; return b; },
      eq(c, v) { st.filters.push((r) => r[c] === v); return b; },
      is(c, v) { st.filters.push((r) => (v === null ? r[c] === null || r[c] === undefined : r[c] === v)); return b; },
      not(c, op, v) {
        if (op !== 'is' || v !== null) throw new Error('fake not(): unsupported');
        st.filters.push((r) => r[c] !== null && r[c] !== undefined); return b;
      },
      lt(c, v) { st.filters.push((r) => r[c] != null && cmp(r[c], v) < 0); return b; },
      lte(c, v) { st.filters.push((r) => r[c] != null && cmp(r[c], v) <= 0); return b; },
      gte(c, v) { st.filters.push((r) => r[c] != null && cmp(r[c], v) >= 0); return b; },
      or(expr) { const fs = expr.split(',').map(parseOrCond); st.filters.push((r) => fs.some((f) => f(r))); return b; },
      order(c, { ascending = true } = {}) { st.order = { c, ascending }; return b; },
      limit(n) { st.limit = n; return b; },
      maybeSingle() { st.single = true; return b; },
      then(resolve, reject) { return Promise.resolve().then(run).then(resolve, reject); },
    };

    function run() {
      calls.push({ table, op: st.op, payload: st.payload, opts: st.opts });
      if (fail[table] && (fail[table] === true || fail[table] === st.op)) return { data: null, error: { message: `fake ${table} ${st.op} failed` } };
      const match = (r) => st.filters.every((f) => f(r));
      if (st.op === 'select') {
        let out = rows().filter(match);
        if (st.order) out.sort((a, b) => cmp(a[st.order.c], b[st.order.c]) * (st.order.ascending ? 1 : -1));
        if (st.limit != null) out = out.slice(0, st.limit);
        out = out.map((r) => ({ ...r }));
        return { data: st.single ? out[0] || null : out, error: null };
      }
      if (st.op === 'insert' || st.op === 'upsert') {
        const list = Array.isArray(st.payload) ? st.payload : [st.payload];
        const inserted = [];
        for (const p of list) {
          const key = st.opts.onConflict;
          const existing = key ? rows().find((r) => r[key] === p[key]) : null;
          if (existing) {
            if (st.op === 'upsert' && !st.opts.ignoreDuplicates) { Object.assign(existing, p); inserted.push({ ...existing }); }
            continue;
          }
          const row = { id: nextId[table] = (nextId[table] || 1), created_at: new Date(clock()).toISOString(), resolved_at: null, ...p };
          nextId[table]++;
          rows().push(row);
          inserted.push({ ...row });
        }
        return { data: st.returning ? inserted : null, error: null };
      }
      if (st.op === 'update') {
        const hit = rows().filter(match);
        for (const r of hit) Object.assign(r, st.payload);
        return { data: st.returning ? hit.map((r) => ({ ...r })) : null, error: null };
      }
      if (st.op === 'delete') {
        const keep = rows().filter((r) => !match(r));
        const count = rows().length - keep.length;
        db[table] = keep;
        return { data: null, error: null, count: st.opts.count ? count : null };
      }
      throw new Error('fake: unknown op ' + st.op);
    }
    return b;
  }

  return {
    _db: db,
    _calls: calls,
    from: (t) => builder(t),
    async rpc(name, args) {
      calls.push({ rpc: name, args });
      const fn = rpc[name];
      if (!fn) return { data: null, error: { message: 'no such function ' + name } };
      try { return { data: await fn(args), error: null }; } catch (e) { return { data: null, error: { message: e.message } }; }
    },
  };
}
