// 开发辅助：打印任意 API 的响应结构（键/样例），用于前端联调
//   node scripts/peek.mjs /api/bootstrap [深度]
const BASE = process.env.PAPERFLOW_URL || 'http://127.0.0.1:3000';
const p = process.argv[2] || '/api/bootstrap'; const depth = +(process.argv[3] || 3);
const r = await fetch(BASE + p); const d = await r.json();
const shape = (v, d) => Array.isArray(v) ? (v.length ? [`len=${v.length}`, shape(v[0], d - 1)] : []) : v && typeof v === 'object' ? (d <= 0 ? '{…}' : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, typeof x === 'string' && x.length > 120 ? x.slice(0, 120) + '…(' + x.length + ')' : shape(x, d - 1)]))) : v;
console.log(JSON.stringify(shape(d, depth), null, 1).slice(0, +process.argv[4] || 6000));
