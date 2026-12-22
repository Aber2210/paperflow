// Probe: startup, table count, settings, models chain, inferTier, HTML/PPTX/CSV/BibTeX exports, backup zip
import fs from 'node:fs';
import path from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';
import { startServer, waitUp, stop, req, WORK } from './lib.mjs';

const s = startServer('core', 39110);
const res = {};
try {
  const health = await waitUp(s);
  res.health = health;
  // R1-C-15: table count
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(s.data, 'paperflow.sqlite'));
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(r => r.name);
  res.tables_all = tables;
  res.tables_business = tables.filter(n => !n.startsWith('papers_fts') && !n.startsWith('sqlite_'));
  db.close();
  // R1-C-14: stderr from startup
  res.stderr = s.err.join('');
  res.stdout = s.out.join('');
  // R1-C-04 / R1-C-07: default schedule + settings
  res.settings = (await req(s, 'GET', '/api/settings')).json;
  res.overview_schedule = (await req(s, 'GET', '/api/tracker/overview')).json?.schedule;
  res.overview_backfilled = (await req(s, 'GET', '/api/tracker/overview')).json?.backfilled;
  // R1-C-01: event ledger count
  const led = (await req(s, 'GET', '/api/tracker/event-ledger')).json;
  res.event_ledger_count = led?.items?.length;
  res.event_ledger_stats = led?.stats;
  res.post_event_ledger = (await req(s, 'POST', '/api/tracker/event-ledger', { problem: 'x' })).status;
  res.post_events = (await req(s, 'POST', '/api/tracker/events', { problem: 'probe-ev', stage: 'seed' })).status;
  res.get_events_noauth = 'skipped';
  // R1-C-08: POST /api/tracker/event-ledger status recorded above; GET SSE /api/tracker/events
  // R1-B-05 / R1-C-05: models & chain
  const pv = (await req(s, 'POST', '/api/providers', { name: 'probe', protocol: 'openai', base_url: 'http://127.0.0.1:9/v1', api_key: 'sk-probe-secret', enabled: true })).json;
  res.provider = { id: pv.id, has_key: pv.has_key, api_key_field: pv.api_key };
  await req(s, 'PUT', '/api/models', { providerId: pv.id, id: 'model-high', label: 'H', tier: 'high', enabled: true });
  await req(s, 'PUT', '/api/models', { providerId: pv.id, id: 'model-mid', label: 'M', tier: 'medium', enabled: true });
  await req(s, 'PUT', '/api/models', { providerId: pv.id, id: 'model-low', label: 'L', tier: 'low', enabled: true });
  res.models_api = (await req(s, 'GET', '/api/models')).json;
  // settings secrets
  await req(s, 'PUT', '/api/settings', { 'tracker.githubToken': 'ghp_PROBE_SECRET', 'tracker.openalexKey': 'oa_PROBE_SECRET' });
  res.settings_masked = (await req(s, 'GET', '/api/settings')).json;
  // R1-A-01: backup with foreign Host + Sec-Fetch-Site: same-origin, no Origin
  const bk = await req(s, 'GET', '/api/backup', undefined, { Host: 'evil.example:39110', 'Sec-Fetch-Site': 'same-origin' });
  res.backup_evil = { status: bk.status, len: bk.buf.length, ctype: bk.buf.slice(0,2).toString() };
  const zip = unzipSync(new Uint8Array(bk.buf));
  res.zip_entries = Object.keys(zip).filter(k => k === 'manifest.json' || k.startsWith('tables/'));
  const manifest = JSON.parse(strFromU8(zip['manifest.json']));
  res.zip_manifest_tables = manifest.tables;
  res.zip_manifest_restore = manifest.restore;
  const providersJson = JSON.parse(strFromU8(zip['tables/providers.json']));
  const settingsJson = JSON.parse(strFromU8(zip['tables/settings.json']));
  res.zip_provider_apikey_plain = providersJson.map(p => p.api_key);
  res.zip_settings_secret_rows = settingsJson.filter(r => /githubToken|openalexKey|presence/i.test(r.key)).map(r => r.key + '=' + r.value);
  // plaintext searches
  res.zip_has_ghp = Object.entries(zip).some(([k, v]) => k !== 'manifest.json' && k.startsWith('tables/') && strFromU8(v).includes('ghp_PROBE_SECRET'));
  res.zip_has_oa = Object.entries(zip).some(([k, v]) => k.startsWith('tables/') && strFromU8(v).includes('oa_PROBE_SECRET'));
  res.zip_has_sk = Object.entries(zip).some(([k, v]) => k.startsWith('tables/') && strFromU8(v).includes('sk-probe-secret'));
} catch (e) { res.error = e.stack || String(e); }
await stop(s);
fs.writeFileSync(path.join(WORK, 'probes', 'core.json'), JSON.stringify(res, null, 2));
console.log(JSON.stringify(res, null, 2));
