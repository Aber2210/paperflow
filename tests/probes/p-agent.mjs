// Probe R1-A-05: agent claim lease + submit by old claimant / current claimant / never-claimed
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startServer, waitUp, stop, req, WORK } from './lib.mjs';

const s = startServer('agent', 39111);
const res = {};
try {
  await waitUp(s);
  // insert 2 pending tasks directly (agent task creation path is covered by engine probe)
  const db = new DatabaseSync(path.join(s.data, 'paperflow.sqlite'));
  const schema = JSON.stringify({ type: 'json', fields: { markdown: 'md' }, required: ['markdown'] });
  const t = new Date().toISOString();
  for (const id of ['at_probe_1', 'at_probe_2']) db.prepare("INSERT INTO agent_tasks(id,run_id,paper_id,node_key,title,instruction,context,schema,est_tokens,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)").run(id, null, null, 'block01', 'probe ' + id, 'instr', '{}', schema, 10, 'pending', t);
  // old claim: at_probe_1 claimed 30 minutes ago (lease expired)
  db.prepare("UPDATE agent_tasks SET claimed_at=? WHERE id=?").run(new Date(Date.now() - 30 * 60e3).toISOString(), 'at_probe_1');
  // current claimer claims: should get at_probe_1 (expired lease) -> redispatched
  const c1 = (await req(s, 'GET', '/api/agent/next')).json;
  res.claim1 = { id: c1.id, redispatched: c1.redispatched, claimed_at: c1.claimed_at, leaseMs: c1.leaseMs };
  const c2 = (await req(s, 'GET', '/api/agent/next')).json;
  res.claim2 = { id: c2.id, redispatched: c2.redispatched, claimed_at: c2.claimed_at };
  const c3 = (await req(s, 'GET', '/api/agent/next')).json;
  res.claim3 = { task: c3.task, message: c3.message };
  // submit current claimed task at_probe_1 by a "never claimed" caller (no identity in API at all)
  const payload = { result: JSON.stringify({ markdown: '# probe ok' }), reviewer: 'never-claimed-caller' };
  const sub1 = await req(s, 'POST', '/api/agent/tasks/at_probe_1/submit', payload);
  res.submit_by_never_claimer_on_claimed_task = { status: sub1.status, body: sub1.json };
  // submit at_probe_2 (still pending, never claimed) by "old claimer"
  const sub2 = await req(s, 'POST', '/api/agent/tasks/at_probe_2/submit', { result: JSON.stringify({ markdown: '# probe ok2' }), reviewer: 'old-claimer' });
  res.submit_by_old_claimer_on_unclaimed_task = { status: sub2.status, body: sub2.json };
  res.rows = db.prepare('SELECT id,status,claimed_at,reviewer FROM agent_tasks ORDER BY id').all();
  res.submit_routes = 'POST /api/agent/tasks/:id/submit body keys only result/text + reviewer; llm/index.mjs submitAgentTask checks status only';
  db.close();
} catch (e) { res.error = e.stack || String(e); }
await stop(s);
fs.writeFileSync(path.join(WORK, 'probes', 'agent.json'), JSON.stringify(res, null, 2));
console.log(JSON.stringify(res, null, 2));
