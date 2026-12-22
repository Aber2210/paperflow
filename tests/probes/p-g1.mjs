// G1 复验探针（对应 D 席 R1-A-01 / R1-A-06 / R1-C-12）：Host 白名单 + 备份不含明文凭据
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';
import { startServer, waitUp, stop, req, WORK } from './lib.mjs';

const s = startServer('g1', 39121);
const raw = (method, p, headers) => new Promise((resolve, reject) => {
  const rq = http.request({ host: '127.0.0.1', port: s.port, path: p, method, headers }, (rs) => { const ch = []; rs.on('data', c => ch.push(c)); rs.on('end', () => resolve({ status: rs.statusCode, headers: rs.headers, buf: Buffer.concat(ch) })); });
  rq.on('error', reject); rq.end();
});
const out = {};
try {
  await waitUp(s);
  await req(s, 'POST', '/api/providers', { name: 'p', protocol: 'openai', base_url: 'http://127.0.0.1:9/v1', api_key: 'sk-evil-plain', enabled: true });
  await req(s, 'PUT', '/api/settings', { 'tracker.githubToken': 'ghp_EVILPLAIN', 'tracker.openalexKey': 'oa_EVILPLAIN' });
  const badHost = { Host: `evil.example:${s.port}`, 'Sec-Fetch-Site': 'same-origin' };
  const rBackupEvil = await raw('GET', '/api/backup', badHost);
  const rHealthEvil = await raw('GET', '/api/health', badHost);
  const rStaticEvil = await raw('GET', '/', badHost);
  const rCross = await raw('GET', '/api/health', { Host: `127.0.0.1:${s.port}`, 'Sec-Fetch-Site': 'cross-site' });
  const rBadOrigin = await raw('GET', '/api/health', { Host: `127.0.0.1:${s.port}`, Origin: 'https://evil.example' });
  const rGood = await raw('GET', '/api/health', { Host: `127.0.0.1:${s.port}` });
  const rLocalhost = await raw('GET', '/api/health', { Host: `localhost:${s.port}` });
  const rBackup = await raw('GET', '/api/backup', { Host: `127.0.0.1:${s.port}` });
  out.host = {
    evil_backup_status: rBackupEvil.status, evil_health_status: rHealthEvil.status, evil_static_status: rStaticEvil.status,
    cross_site_status: rCross.status, bad_origin_status: rBadOrigin.status, good_status: rGood.status, localhost_status: rLocalhost.status,
    evil_body: rBackupEvil.buf.toString('utf8').slice(0, 120),
  };
  out.backup_ok = { status: rBackup.status, is_zip: rBackup.buf.slice(0, 2).toString() === 'PK', bytes: rBackup.buf.length };
  if (rBackup.status === 200 && out.backup_ok.is_zip) {
    const zip = unzipSync(new Uint8Array(rBackup.buf));
    const prov = strFromU8(zip['tables/providers.json']);
    const setg = strFromU8(zip['tables/settings.json']);
    const dbBuf = Buffer.from(zip['paperflow.sqlite']);
    const scan = (buf, s) => buf.includes(Buffer.from(s));
    out.leak = {
      providers_json_plain: prov.includes('sk-evil-plain'),
      settings_json_github_plain: setg.includes('ghp_EVILPLAIN'),
      settings_json_openalex_plain: setg.includes('oa_EVILPLAIN'),
      sqlite_plain: scan(dbBuf, 'sk-evil-plain') || scan(dbBuf, 'ghp_EVILPLAIN') || scan(dbBuf, 'oa_EVILPLAIN'),
      providers_redacted: prov.includes('__REDACTED__'), settings_redacted: setg.includes('__REDACTED__'),
    };
    out.entries = Object.keys(zip);
  }
  out.settings_echo = (await req(s, 'GET', '/api/settings')).json;
} catch (e) { out.error = e.stack || String(e); }
await stop(s);
out.settings_echo = out.settings_echo && { githubToken: out.settings_echo['tracker.githubToken'], openalexKey: out.settings_echo['tracker.openalexKey'] };
fs.mkdirSync(path.join(WORK, 'probes'), { recursive: true });
fs.writeFileSync(path.join(WORK, 'probes', 'g1.json'), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
