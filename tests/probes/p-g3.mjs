// G3 复验：chainFor('high') 首项为 high 档；Agent 领取者归属（当前领取者 200 / 其他 409）；inferTier 名称口径
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startServer, waitUp, stop, req, WORK } from './lib.mjs';

const s = startServer('g3', 39123);
const out = {};
try {
  await waitUp(s);
  const pv = (await req(s, 'POST', '/api/providers', { name: 'probe', protocol: 'openai', base_url: 'http://127.0.0.1:9/v1', api_key: 'x', enabled: true })).json;
  for (const [tier, id] of [['high', 'model-high'], ['medium', 'model-mid'], ['low', 'model-low']]) await req(s, 'PUT', '/api/models', { providerId: pv.id, id, label: id, tier, enabled: true, context_window: 200000 });
  const m = (await req(s, 'GET', '/api/models')).json;
  out.chainHigh = m.chainHigh; out.chainLow = m.chainLow;
  // Agent 归属：alice 先领取 → bob 提交 409 → alice 提交 200；再测过期重发：alice 领取后被回收、bob 重领 → alice 提交 409
  const db = new DatabaseSync(path.join(s.data, 'paperflow.sqlite'));
  const schema = JSON.stringify({ type: 'json', fields: { markdown: 'md' }, required: ['markdown'] });
  const t = new Date().toISOString();
  for (const id of ['at_g3_1', 'at_g3_2']) db.prepare("INSERT INTO agent_tasks(id,run_id,paper_id,node_key,title,instruction,context,schema,est_tokens,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)").run(id, null, null, 'block01', 'probe ' + id, 'instr', '{}', schema, 10, 'pending', t);
  const c1 = (await req(s, 'GET', '/api/agent/next?agent=alice')).json;
  const t1 = c1.id;
  const bob1 = await req(s, 'POST', `/api/agent/tasks/${t1}/submit`, { result: JSON.stringify({ markdown: '# ok' }), reviewer: 'bob', agent: 'bob' });
  const none = await req(s, 'POST', `/api/agent/tasks/${t1}/submit`, { result: JSON.stringify({ markdown: '# ok' }), reviewer: 'nobody' });
  const alice1 = await req(s, 'POST', `/api/agent/tasks/${t1}/submit`, { result: JSON.stringify({ markdown: '# ok' }), reviewer: 'alice', agent: 'alice' });
  // 过期重发：carol 先领取 at_g3_2 → 租约过期 → dave 重领 → carol 提交 409，dave 提交 200
  const cOld = (await req(s, 'GET', '/api/agent/next?agent=carol')).json;
  db.prepare("UPDATE agent_tasks SET claimed_at=? WHERE id=?").run(new Date(Date.now() - 30 * 60e3).toISOString(), 'at_g3_2');
  const c2 = (await req(s, 'GET', '/api/agent/next?agent=dave')).json;
  const oldSubmit = await req(s, 'POST', '/api/agent/tasks/at_g3_2/submit', { result: JSON.stringify({ markdown: '# ok' }), reviewer: 'carol', agent: 'carol' });
  const newSubmit = await req(s, 'POST', '/api/agent/tasks/at_g3_2/submit', { result: JSON.stringify({ markdown: '# ok' }), reviewer: 'dave', agent: 'dave' });
  out.agent = {
    claim1: { id: c1.id, claimed_by: c1.claimed_by, redispatched: c1.redispatched },
    bob_on_alice_task: { status: bob1.status, error: bob1.json?.error },
    nobody_on_alice_task: none.status,
    alice_on_alice_task: { status: alice1.status, body: alice1.json },
    oldClaim: { id: cOld.id, claimed_by: cOld.claimed_by },
    reClaim: { id: c2.id, claimed_by: c2.claimed_by, redispatched: c2.redispatched },
    old_claimer_after_redispatch: { status: oldSubmit.status, error: oldSubmit.json?.error },
    new_claimer_after_redispatch: { status: newSubmit.status, body: newSubmit.json },
  };
  db.close();
} catch (e) { out.error = e.stack || String(e); }
await stop(s);
fs.writeFileSync(path.join(WORK, 'probes', 'g3.json'), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
